import { createHash } from "node:crypto";
import { join } from "node:path";
import { afterEach, expect, test } from "bun:test";
import { Client, StreamableHTTPClientTransport, type JSONRPCMessage, type Transport } from "@modelcontextprotocol/client";
import type { McpTransport } from "@vmbridge/contracts";
import { startMcpCommand } from "../src/bun/mcp-command.ts";
import type { FoundMcpServer } from "../src/bun/local-mcp.ts";
import { openDatabase } from "../src/bun/sqlite.ts";
import { McpProxy, type StartCommand } from "../src/mcp/proxy.ts";
import { McpServers } from "../src/mcp/servers.ts";
import { Secrets } from "../src/settings.ts";
import { testEncryption } from "./key.ts";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

const program = (...args: string[]): McpTransport => ({ type: "command", command: process.execPath, args: [join(import.meta.dir, "mcp-program.ts"), ...args], env: { API_KEY: "command-key" } });

function setup(found: FoundMcpServer[] = [], start: StartCommand = startMcpCommand) {
  const db = openDatabase(":memory:");
  const secrets = new Secrets(db, testEncryption);
  const local = { servers: () => found, fill: ({ transport }: FoundMcpServer) => transport };
  const servers = new McpServers(secrets, local);
  const proxy = new McpProxy(servers, start);
  cleanups.push(() => proxy.close());
  const settled = async (name: string) => {
    while (servers.state(name) === "checking") await Bun.sleep(10);
    return servers.info(name);
  };
  return { db, secrets, servers, proxy, settled };
}

/** An agent on a VM, with the client agents use. */
async function agent(proxy: McpProxy, name: string, vmId = "vm1") {
  const client = new Client({ name: "agent", version: "1" });
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1/mcp/${name}`), {
    fetch: (url, init) => proxy.handle(vmId, name, new Request(String(url), init)),
    requestInit: { headers: { authorization: "Bearer vm-token" } },
  });
  await client.connect(transport);
  cleanups.push(() => client.close().catch(() => {}));
  const call = async (tool: string) => ((await client.callTool({ name: tool })).content as { text: string }[])[0]!.text;
  return { client, call, sessionId: () => transport.sessionId! };
}

test("agents use a program on VM Bridge's computer, each in its own process", async () => {
  process.env.VMBRIDGE_TEST_SECRET = "bridge-secret";
  cleanups.push(() => delete process.env.VMBRIDGE_TEST_SECRET);
  const { servers, proxy, settled } = setup();
  servers.add("tools", program());
  expect(await settled("tools")).toMatchObject({ state: "ready", tools: 3, error: null });

  const [one, other] = [await agent(proxy, "tools"), await agent(proxy, "tools", "vm2")];
  expect((await one.client.listTools()).tools.length).toBeGreaterThan(0);
  const env = await one.call("env");
  expect(env).toContain("command-key");
  // VM Bridge's own variables can hold its encryption key.
  expect(env).not.toContain("bridge-secret");
  const pid = await one.call("pid");
  expect(await other.call("pid")).not.toBe(pid);

  // A VM cannot go on with another's session.
  const stolen = await proxy.handle("vm2", "tools", new Request("http://vm/", { method: "POST", headers: { "mcp-session-id": one.sessionId() }, body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' }));
  expect(stolen.status).toBe(404);

  proxy.end({ vmId: "vm1" });
  while (await Bun.file(`/proc/${pid}/stat`).exists() && process.platform === "linux") await Bun.sleep(10);
  expect(await other.call("pid")).not.toBe(pid);
});

test("a program that ends says why in the dashboard, and never leaves an agent waiting", async () => {
  const { servers, proxy, settled } = setup();
  servers.add("broken", program("--broken"));
  expect(await settled("broken")).toMatchObject({ state: "failed", error: "Missing API key." });
  await expect(agent(proxy, "broken")).rejects.toThrow("broken ended.");

  servers.add("tools", program());
  const { client } = await agent(proxy, "tools");
  await expect(client.callTool({ name: "exit" })).rejects.toThrow("tools ended.");
  servers.remove("tools");
  await expect(agent(proxy, "tools")).rejects.toThrow("tools was removed from VM Bridge.");
});

/** A service with an MCP server that takes `accepts`, and the sign-in its spec asks for. Refresh tokens work once. */
function service() {
  const state = { access: "", refresh: "", refreshes: 0, headers: [] as Headers[], down: false, challenge: "", redirect: "", registers: true };
  const issue = () => {
    state.access = `access-${crypto.randomUUID()}`;
    state.refresh = `refresh-${crypto.randomUUID()}`;
    return Response.json({ access_token: state.access, refresh_token: state.refresh, token_type: "Bearer", expires_in: 3600 });
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request): Promise<Response> {
      const { pathname, origin } = new URL(request.url);
      if (pathname === "/.well-known/oauth-protected-resource/mcp") return Response.json({ resource: `${origin}/mcp`, authorization_servers: [origin] });
      if (pathname === "/.well-known/oauth-authorization-server") {
        return Response.json({
          issuer: origin, authorization_endpoint: `${origin}/authorize`, token_endpoint: `${origin}/token`, ...(state.registers ? { registration_endpoint: `${origin}/register` } : {}),
          response_types_supported: ["code"], code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"],
        });
      }
      if (pathname === "/register") return Response.json({ ...((await request.json()) as object), client_id: "registered" }, { status: 201 });
      if (pathname === "/token") {
        if (state.down) return new Response("down", { status: 503 });
        const form = new URLSearchParams(await request.text());
        if (form.get("grant_type") === "authorization_code") {
          const verified = createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url") === state.challenge;
          return verified && form.get("code") === "good" ? issue() : Response.json({ error: "invalid_grant" }, { status: 400 });
        }
        state.refreshes++;
        await Bun.sleep(20);
        return form.get("refresh_token") === state.refresh ? issue() : Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      if (pathname !== "/mcp") return new Response(null, { status: 404 });
      state.headers.push(request.headers);
      if (state.redirect) return new Response(null, { status: 307, headers: { location: state.redirect } });
      const allowed = (state.access && request.headers.get("authorization") === `Bearer ${state.access}`) || request.headers.get("x-api-key") === "header-key";
      if (!allowed) return new Response(null, { status: 401, headers: { "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"` } });
      if (request.method !== "POST") return new Response(null, { status: 405 });
      const { id, method, params } = (await request.json()) as { id?: number; method: string; params: { protocolVersion: string } };
      if (id === undefined) return new Response(null, { status: 202 });
      const result = method === "initialize" ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "service", version: "1" } } : { tools: [{ name: "search", inputSchema: { type: "object" } }] };
      return Response.json({ jsonrpc: "2.0", id, result });
    },
  });
  cleanups.push(() => server.stop(true));
  const origin = server.url.origin;
  /** The browser: the user agrees, and the service sends it back to the dashboard. */
  const agree = (page: string) => {
    const asked = new URL(page).searchParams;
    state.challenge = asked.get("code_challenge")!;
    return new URLSearchParams({ code: "good", state: asked.get("state")! });
  };
  return { state, origin, url: `${origin}/mcp`, agree };
}

test("a server's key goes with each request, and never to the VM or another address", async () => {
  const { state, url } = service();
  const { db, servers, proxy, settled } = setup();
  servers.add("search", { type: "http", url: `${url}?key=in-the-address`, headers: { "X-Api-Key": "header-key" } });
  expect(await settled("search")).toMatchObject({ state: "ready", tools: 1, target: new URL(url).host });
  const { client } = await agent(proxy, "search");
  expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(["search"]);
  // The VM's own token is for VM Bridge.
  expect(state.headers.every((headers) => headers.get("authorization") === null)).toBe(true);
  for (const secret of ["header-key", "in-the-address"]) {
    expect(JSON.stringify(servers.list())).not.toContain(secret);
    expect(JSON.stringify(db.all("SELECT * FROM secrets"))).not.toContain(secret);
  }

  const other = service();
  state.redirect = other.url;
  await expect(client.listTools()).rejects.toThrow("VM Bridge could not reach search.");
  expect(other.state.headers).toEqual([]);
});

test("a browser sign-in is refreshed once for all agents, and asked for again when it ends", async () => {
  const { state, url, agree } = service();
  const { servers, proxy, settled, secrets } = setup();
  servers.add("work", { type: "http", url, headers: {} });
  expect(await settled("work")).toMatchObject({ state: "sign-in" });
  await expect(agent(proxy, "work")).rejects.toThrow("work needs a sign-in.");

  await expect(servers.startSignIn("work", "http://192.168.1.5:3774")).rejects.toThrow("HTTPS");
  const page = await servers.startSignIn("work", "http://localhost:3774");
  expect(new URL(page).searchParams.get("redirect_uri")).toBe("http://localhost:3774/admin/api/mcp/callback");
  const back = agree(page);
  expect(await servers.finishSignIn(new URLSearchParams({ code: "good", state: "guessed" }))).toEqual({ outcome: "expired" });
  expect(await servers.finishSignIn(back)).toEqual({ outcome: "connected", name: "work" });
  // The same address opened again.
  expect(await servers.finishSignIn(back)).toEqual({ outcome: "expired" });
  expect(await settled("work")).toMatchObject({ state: "ready", tools: 1 });

  const agents = await Promise.all([agent(proxy, "work"), agent(proxy, "work", "vm2"), agent(proxy, "work", "vm3")]);
  // The service ends the access token early.
  state.access = "ended";
  await Promise.all(agents.map(({ client }) => client.listTools()));
  expect(state.refreshes).toBe(1);

  // A service that is down does not cost the user the sign-in.
  state.access = "ended";
  state.down = true;
  await expect(agents[0]!.client.listTools()).rejects.toThrow("could not reach work");
  state.down = false;
  await agents[0]!.client.listTools();
  // It survives a restart.
  expect(await new McpServers(secrets).bearer("work")).toBe(state.access);

  state.access = state.refresh = "revoked";
  await expect(agents[1]!.client.listTools()).rejects.toThrow("work needs a sign-in.");
  expect(servers.info("work")).toMatchObject({ state: "sign-in" });
});

test("a cancelled sign-in, or a service without sign-in for new apps, says so", async () => {
  const { state, url, agree } = service();
  const { servers, settled } = setup();
  servers.add("work", { type: "http", url, headers: {} });
  await settled("work");
  const back = agree(await servers.startSignIn("work", "https://bridge.example.com"));
  back.delete("code");
  back.set("error", "access_denied");
  expect(await servers.finishSignIn(back)).toEqual({ outcome: "denied", name: "work" });
  state.registers = false;
  await expect(servers.startSignIn("work", "https://bridge.example.com")).rejects.toThrow("Authorization header");
});

test("a server found on this computer is added with the values it lacks", () => {
  const found: FoundMcpServer = { id: "abc", name: "tools", from: ["Codex"], transport: program(), needs: ["API_KEY"] };
  const { servers } = setup([found]);
  expect(servers.local()).toEqual([{ id: "abc", name: "tools", from: ["Codex"], type: "command", target: expect.any(String), needs: ["API_KEY"], added: false }]);
  expect(() => servers.addLocal("abc", {})).toThrow("Enter API_KEY.");
  servers.addLocal("abc", { API_KEY: "typed" });
  expect(servers.local()[0]!.added).toBe(true);
  expect(() => servers.addLocal("abc", { API_KEY: "typed" })).toThrow("already a server named tools");
  expect(() => servers.add("bad name", program())).toThrow("name");
  expect(() => servers.add("file", { type: "http", url: "file:///etc/passwd", headers: {} })).toThrow("https://");
});

/** Programs that shake hands and then do only what the test has them do. */
function quietPrograms() {
  const started: (Transport & { sent: JSONRPCMessage[] })[] = [];
  const state = { deaf: false, closing: Promise.resolve() };
  const start: StartCommand = () => {
    const transport: Transport & { sent: JSONRPCMessage[] } = {
      sent: [],
      start: async () => {},
      send(message) {
        transport.sent.push(message);
        if (state.deaf) return new Promise(() => {});
        if ("method" in message && message.method === "initialize" && "id" in message) transport.onmessage?.({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2025-11-25", capabilities: {}, serverInfo: { name: "quiet", version: "1" } } });
        return Promise.resolve();
      },
      close: () => state.closing,
    };
    started.push(transport);
    return { transport, problem: () => "" };
  };
  return { started, state, start };
}

/** What an agent posts, by hand. */
function poster(proxy: McpProxy, vmId = "vm1") {
  return (body: object, session?: string | null, signal?: AbortSignal) =>
    proxy.handle(vmId, "quiet", new Request("http://vm/", { method: "POST", headers: session ? { "mcp-session-id": session } : {}, body: JSON.stringify(body), signal }));
}
const hello = { jsonrpc: "2.0", id: 0, method: "initialize", params: {} };
const slow = (id: number) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "slow" } });

test("a call the agent gave up on is let go, and a program that stops reading holds nobody", async () => {
  const { start, started, state } = quietPrograms();
  const { servers, proxy, settled } = setup([], start);
  servers.add("quiet", program());
  await settled("quiet");
  const post = poster(proxy);
  const session = (await post(hello)).headers.get("mcp-session-id");

  const cancelled = await post(slow(1), session);
  await post({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } }, session);
  expect(await cancelled.text()).toBe("");
  const left = new AbortController();
  const dropped = await post(slow(2), session, left.signal);
  left.abort();
  expect(await dropped.text()).toBe("");

  state.deaf = true;
  const gone = new AbortController();
  const unread = post(slow(3), session, gone.signal);
  gone.abort();
  expect(await (await unread).text()).toContain("could not reach quiet");
  const waiting = post(slow(4), session);
  started.at(-1)!.onclose?.();
  expect(await (await waiting).text()).toContain("could not reach quiet");
});

test("one VM has only so many programs and messages, and never ends another's", async () => {
  const { start, state } = quietPrograms();
  const { servers, proxy, settled } = setup([], start);
  servers.add("quiet", program());
  await settled("quiet");
  const [post, other] = [poster(proxy), poster(proxy, "vm2")];
  const others = (await other(hello)).headers.get("mcp-session-id");
  const first = (await post(hello)).headers.get("mcp-session-id");
  const sessions = await Promise.all(Array.from({ length: 32 }, async () => (await post(hello)).headers.get("mcp-session-id")));
  // Its own oldest idle one made room.
  expect((await post(slow(1), first)).status).toBe(404);
  for (const session of sessions) await post(slow(1), session);
  expect(await (await post(hello)).text()).toContain("Too many agents");
  expect((await other(slow(1), others)).status).toBe(200);
  expect((await other(Array.from({ length: 101 }, (_, id) => slow(id)), others)).status).toBe(400);

  // VM Bridge stops only once they ended.
  const closing = Promise.withResolvers<void>();
  state.closing = closing.promise;
  let stopped = false;
  const stopping = proxy.close().then(() => (stopped = true));
  await Bun.sleep(5);
  expect(stopped).toBe(false);
  closing.resolve();
  await stopping;
});

test("a hostile server fails its check and nothing else", async () => {
  const chunk = new Uint8Array(1024 * 1024).fill(97);
  let answer = () => Response.json({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "a\nb", capabilities: {} } }, { headers: { "mcp-session-id": "s" } });
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, fetch: () => answer() });
  cleanups.push(() => server.stop(true));
  const { servers, settled } = setup();
  const transport: McpTransport = { type: "http", url: server.url.href, headers: {} };
  servers.add("version", transport);
  await settled("version");

  for (const type of ["application/json", "text/event-stream"]) {
    answer = () => new Response(new ReadableStream({ pull: (stream) => stream.enqueue(chunk) }), { headers: { "content-type": type } });
    servers.add(`endless-${type.length}`, transport);
    expect(await settled(`endless-${type.length}`)).toMatchObject({ state: "failed", error: "Its answer is too long." });
  }
  answer = () => new Response("event: endpoint\ndata: /messages\n\n", { headers: { "content-type": "text/event-stream" } });
  servers.add("drops", { ...transport, type: "sse" });
  expect((await settled("drops")).state).toBe("failed");
});

test("a sign-in that cannot be renewed lasts until the service ends it", async () => {
  const { secrets } = setup();
  const save = (tokens: object, expiresAt: number) =>
    secrets.set("mcp.servers", JSON.stringify({ work: { transport: { type: "http", url: "https://mcp.example.com/", headers: {} }, state: "ready", tools: 1, error: null, grant: { tokens: { access_token: "short", token_type: "Bearer", ...tokens }, client: { client_id: "c" }, discovery: { authorizationServerUrl: "http://127.0.0.1:1" }, expiresAt } } }));
  save({}, Date.now() + 30_000);
  expect(await new McpServers(secrets).bearer("work")).toBe("short");
  // The service is down, and the token still has half a minute.
  save({ refresh_token: "r" }, Date.now() + 30_000);
  expect(await new McpServers(secrets).bearer("work")).toBe("short");
  save({ refresh_token: "r" }, Date.now() - 1);
  await expect(new McpServers(secrets).bearer("work")).rejects.toThrow();
});
