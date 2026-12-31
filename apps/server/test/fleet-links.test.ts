import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import type { FleetAccess } from "@vmbridge/contracts";
import { Clients } from "../src/auth/clients.ts";
import { BudgetReached } from "../src/budget.ts";
import { PrivatePeers } from "../src/bun/peer-routes.ts";
import { openDatabase } from "../src/bun/sqlite.ts";
import type { Fleet } from "../src/fleet.ts";
import { FleetLinks } from "../src/gateway/fleet-links.ts";
import { readSaved } from "../src/gateway/fleet-reads.ts";
import { T3Gateway } from "../src/gateway/http.ts";
import { Hub } from "../src/gateway/hub.ts";
import { PeerLinks } from "../src/gateway/peer-links.ts";
import type { Projection, Row, Wire } from "../src/gateway/types.ts";
import { Settings } from "../src/settings.ts";
import { Store } from "../src/store.ts";
import type { Traffic } from "../src/traffic.ts";
import type { Backend, Frame } from "../src/vm/backend.ts";
import { testEncryption } from "./key.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

const redirect = "http://127.0.0.1/t3code-peer-link";
const at = "2026-12-24T10:00:00.000Z";
const separate = { github: false, agent: null };
const message = (n: number, text: string, createdBy = "user") => ({
  visibility: "local", sourceItemId: `i${n}`, sourceThreadId: "t",
  item: { id: `i${n}`, type: createdBy === "assistant" ? "assistant_message" : "user_message", messageId: `m${n}`, text, status: "completed", updatedAt: at, runId: "r1" },
});

/** VMs `a`, `b` and `c`, each with a repository (`repo-a`...) and a thread (`t-a`...), and what their T3 servers were asked. */
function setup(access: FleetAccess = "full-access") {
  const db = openDatabase(":memory:");
  const store = new Store(db, testEncryption);
  const settings = new Settings(db);
  const calls: { vm: string; tool: string; args: Wire; limit: string | null }[] = [];
  const rpcs: string[] = [];
  const wakes: string[] = [];
  const placed: string[] = [];
  const logged: string[] = [];
  const awake = new Set(["a", "b", "c"]);
  const backends = new Map<string, Backend>();
  /** The port on this computer behind each port of a VM, and what each VM's T3 holds of its link. */
  const ports = new Map<number, number>();
  const held = new Map<string, { url: string; token: string }>();
  let hold: Promise<void> | undefined;
  let budget = false;

  const send = (url: string, path: string, body: Wire | URLSearchParams, headers: Record<string, string> = {}) => {
    const port = Number(new URL(url).port);
    return fetch(`http://127.0.0.1:${ports.get(port)}${path}`, {
      method: "POST", body: body instanceof URLSearchParams ? body : JSON.stringify(body), headers: { host: `127.0.0.1:${port}`, ...headers },
    });
  };
  /** Links as T3 does: register, spend the code, exchange it. */
  async function link(vm: string, { url, pairingCode, access }: Wire) {
    const verifier = "v".repeat(43);
    const { client_id } = (await (await send(String(url), "/oauth/mcp/register", { client_name: vm })).json()) as Wire;
    const authorization = { client_id, redirect_uri: redirect, state: "s", code_challenge_method: "S256", code_challenge: createHash("sha256").update(verifier).digest("base64url") };
    const decision = await send(String(url), "/oauth/mcp/decision", { authorization, decision: { _tag: "pairing-code", access, code: pairingCode } });
    const { redirectTo } = (await decision.json()) as { redirectTo: string };
    const form = new URLSearchParams({ grant_type: "authorization_code", code: new URL(redirectTo).searchParams.get("code")!, code_verifier: verifier });
    const issued = await send(String(url), "/oauth/mcp/token", form);
    if (!issued.ok) throw new Error("refused");
    held.set(vm, { url: String(url), token: String(((await issued.json()) as Wire).access_token) });
  }

  for (const vm of awake) {
    const environment = {
      environmentId: "env-" + vm,
      capabilities: { peerLinks: true, mcpModeLimitHeader: true, linkFence: true, linkThreadStream: true, peerLinkPairingCodes: true },
    };
    store.insertVm({ id: vm, name: "VM " + vm, provider: "aws", size: "instance", state: "ready", createdAt: store.vms().length });
    store.updateVm(vm, { sandboxId: "machine-" + vm });
    store.insertProject({ id: "repo-" + vm, url: `https://github.com/acme/${vm}`, title: "Repo " + vm, branch: "main", createdAt: 1 });
    store.addProjectVm("repo-" + vm, vm);
    store.setCheckout("repo-" + vm, vm, "/workspace/" + vm);
    const thread = { id: "t-" + vm, projectId: "repo-" + vm, title: "Fix the cart " + vm, status: "completed", latestRunId: "r1", modelSelection: { instanceId: "codex", model: "m" }, lineage: {}, updatedAt: at, createdAt: at, visibleItemCount: 2 };
    store.saveSnapshot(vm, "config", { environment });
    store.saveSnapshot(vm, "shell", { threads: [thread] });
    store.setThreadVm("t-" + vm, vm);
    store.saveProjection("t-" + vm, vm, at, "1", {
      thread, visibleTurnItems: [message(0, `Please count the zebras of ${vm}`), message(1, "There are nine", "assistant")],
      messages: [{ id: "m0", createdBy: "user", createdAt: at }], runs: [{ id: "r1", ordinal: 1, status: "completed", modelSelection: { instanceId: "codex", model: "m" }, requestedAt: at }],
    });
    const server = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      async fetch(request) {
        const path = new URL(request.url).pathname;
        const body = await request.text();
        if (path === "/.well-known/t3/environment") return Response.json(environment);
        if (path === "/oauth/mcp/register") return Response.json({ client_id: vm }, { status: 201 });
        if (path === "/oauth/mcp/decision") return Response.json({ redirectTo: `${redirect}?code=x&state=${JSON.parse(body).authorization.state}` });
        if (path === "/oauth/mcp/token") return Response.json({ access_token: "native-" + vm, token_type: "Bearer", expires_in: 600 });
        if (path !== "/mcp" || request.headers.get("authorization") !== "Bearer native-" + vm) return new Response(null, { status: path === "/mcp" ? 401 : 200 });
        const { method, params } = JSON.parse(body);
        if (method === "initialize") return Response.json({}, { headers: { "mcp-session-id": "s-" + vm } });
        if (method !== "tools/call") return new Response(null, { status: 202 });
        calls.push({ vm, tool: params.name, args: params.arguments, limit: request.headers.get("t3-mode-limit") });
        await hold;
        const threadId = params.arguments.threadId ?? "new-" + vm;
        if (params.arguments.title === "refused") return Response.json({ jsonrpc: "2.0", id: 1, result: { isError: true, content: [{ type: "text", text: "{}" }] } });
        const value = params.name === "t3_thread_search"
          ? { matches: [{ threadId: "t-" + vm, projectId: "repo-" + vm, title: "x", source: "user", snippet: "live " + vm, messageCreatedAt: at }, { threadId: "t-c", source: "title" }] }
          : { threadId, runId: "run", link: `<t3-thread://v2/env-${vm}/${threadId}>` };
        return Response.json({ jsonrpc: "2.0", id: 1, result: { structuredContent: value, content: [] } });
      },
    });
    cleanups.push(() => void server.stop(true));
    backends.set(vm, {
      vmId: vm,
      open: true,
      peerPreview: () => ({ url: server.url.href }),
      json: async (_path: string, init: { body: string }) => ({ ...JSON.parse(init.body), credential: "code", expiresAt: new Date(Date.now() + 60_000).toISOString() }),
      request: (_tag: string, _payload: Wire, _send: (frame: Frame) => void) => () => {},
      async call(tag: string, payload: Wire) {
        rpcs.push(`${vm} ${tag}`);
        const own = held.get(vm);
        if (tag === "peerLinks.list" || tag === "peerLinks.names") return { links: own ? [{ environmentId: settings.get("bridgeId"), label: "VM Bridge", urls: [own.url] }] : [] };
        if (tag === "peerLinks.unlink") held.delete(vm);
        if (tag === "peerLinks.link") await link(vm, payload);
      },
    } as unknown as Backend);
  }
  const place = async (projectId: string) => {
    placed.push(projectId);
    if (budget) throw new BudgetReached("The monthly budget is spent.");
    return store.project(projectId)!.vms[0]!.vmId;
  };
  const fleet = Object.assign(new EventEmitter(), {
    connected: () => [...awake],
    backend: (id: string) => (awake.has(id) ? backends.get(id) : undefined),
    ensure: async (id: string) => {
      if (!awake.has(id)) {
        if (budget) throw new BudgetReached("The monthly budget is spent.");
        wakes.push(id);
        awake.add(id);
        store.updateVm(id, { state: "ready" });
      }
      return backends.get(id);
    },
    lease: () => () => {}, leased: () => false, touch: () => {}, fetchRef: async () => {}, place,
    placeThread: async (projectId: string) => ({ vmId: await place(projectId), notice: null }),
    projectRules: { vm: () => null },
    driver: () => ({ reverse: async (_id: string, remote: number, local: number) => (ports.set(remote, local), () => ports.delete(remote)) }),
  }) as unknown as Fleet;
  const hub = new Hub(store, settings, fleet, { record: ({ operation }: { operation: string }) => logged.push(operation), refused() {} } as unknown as Traffic, { get: () => null, lastDisk: () => null });
  const routes = new PrivatePeers(hub, async () => undefined);
  const links = new FleetLinks(hub, routes);
  hub.fleetLinks = links;
  cleanups.push(() => {
    hub.close();
    db.close();
  });
  const sleep = (vm: string) => {
    awake.delete(vm);
    store.updateVm(vm, { state: "sleeping" });
    fleet.emit("offline", vm);
  };
  /** A tool call as the T3 on `vm` sends it for an agent there, over `through`'s link when another. */
  async function call(vm: string, tool: string, args: Wire = {}, { url, token } = held.get(vm)!) {
    const headers = { authorization: "Bearer " + token, "t3-mode-limit": "auto/default", "mcp-protocol-version": "2025-06-18" };
    const opened = await send(url, "/mcp", { jsonrpc: "2.0", id: 0, method: "initialize", params: {} }, headers).catch(() => undefined);
    if (!opened?.ok) return { status: opened?.status ?? 0, value: {} as Wire };
    const response = await send(url, "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: args } }, { ...headers, "mcp-session-id": opened.headers.get("mcp-session-id")! }).catch(() => undefined);
    if (!response?.ok) return { status: response?.status ?? 0, value: {} as Wire };
    const { result } = (await response.json()) as { result: { content: { text: string }[]; structuredContent?: Wire; isError?: boolean } };
    return { status: 200, refused: result.isError === true, value: result.structuredContent ?? (JSON.parse(result.content[0]!.text) as Wire) };
  }
  const titles = async (vm: string) => (((await call(vm, "t3_thread_list", { allProjects: true })).value.threads ?? []) as Wire[]).map((row) => row.threadId).toSorted();
  const projects = async (vm: string) => (((await call(vm, "t3_project_list")).value.projects ?? []) as Wire[]).map((row) => row.id).toSorted();
  const start = async () => {
    links.set(access);
    await links.refresh();
  };
  return {
    store, settings, hub, fleet, links, routes, logged, calls, rpcs, wakes, placed, held, ports, sleep, call, titles, projects, start, db, awake,
    own: (vm: string, own: Wire | null) => db.run("UPDATE vms SET own = ? WHERE id = ?", own && JSON.stringify(own), vm),
    holding: (until?: Promise<void>) => void (hold = until),
    spent: () => void (budget = true),
  };
}

test("off by default, nothing is linked or asked of any VM", async () => {
  const t = setup();
  await t.links.refresh();
  expect(t.settings.get("fleetAccess")).toBe("off");
  expect([t.rpcs, [...t.held], t.settings.get("peerRoutes"), t.links.reach("a")]).toEqual([[], [], [], undefined]);
});

test("on, an agent sees the threads and projects of the other VMs, awake or not, and wakes none", async () => {
  const t = setup();
  await t.start();
  t.sleep("c");
  expect(await t.titles("a")).toEqual(["t-b", "t-c"]);
  expect(await t.projects("a")).toEqual(["repo-b", "repo-c"]);
  const read = await t.call("a", "t3_thread_read", { threadId: "t-c" });
  expect(read.value).toMatchObject({ thread: { threadId: "t-c", archived: false }, items: [{ position: 0, text: "Please count the zebras of c" }, { position: 1, text: "There are nine" }] });
  const { matches } = (await t.call("a", "t3_thread_search", { query: "zebras" })).value as { matches: Wire[] };
  // The awake VM's hit for a thread that is not its own does not count.
  expect(matches.map((match) => [match.threadId, match.snippet])).toEqual([["t-b", "live b"], ["t-c", "Please count the zebras of c"]]);
  expect((await t.call("a", "t3_thread_wait", { threadId: "t-c" })).value).toMatchObject({ status: "completed", timedOut: false, resultRun: { runId: "r1" } });
  expect(t.wakes).toEqual([]);
  // Only the search went to a VM's T3, held to the calling agent's own mode.
  expect(t.calls.map(({ vm, tool, limit }) => [vm, tool, limit])).toEqual([["b", "t3_thread_search", "auto/default"]]);
  expect(t.links.reach("a")).toBe(t.settings.get("bridgeId"));
});

test("a read of a VM that falls asleep as it is asked fails rather than wakes it", async () => {
  const t = setup();
  await t.start();
  const live = t.fleet.backend("b");
  t.sleep("b");
  let looks = 0;
  t.fleet.backend = (id) => (id === "b" && !looks++ ? live : undefined);
  expect((await t.call("a", "t3_thread_read", { threadId: "t-b" })).refused).toBeTrue();
  expect([looks > 1, t.wakes]).toEqual([true, []]);
});

test("a launch goes to the repository's VM once, and a message wakes a sleeping one", async () => {
  const t = setup();
  await t.start();
  t.sleep("b");
  const launch = { projectId: "repo-b", title: "Add tests", message: "Go", clientRequestId: "once" };
  const { value } = await t.call("a", "t3_thread_launch", launch);
  expect(value).toMatchObject({ threadId: "new-b", link: `<t3-thread://v2/${t.settings.get("bridgeId")}/new-b>` });
  expect(t.store.threadVm("new-b")).toBe("b");
  await t.call("a", "t3_thread_launch", launch);
  expect([t.wakes, t.placed]).toEqual([["b"], ["repo-b"]]);
  // One the VM's T3 refuses is not noted as started, nor does it keep room on the VM.
  expect((await t.call("a", "t3_thread_launch", { projectId: "repo-c", title: "refused" })).refused).toBeTrue();
  expect(t.logged).toEqual(["Thread started by an agent on VM a"]);
  const turns = (vm: string) => t.hub.fleet.load(t.store.vm(vm)!).turns;
  expect([turns("b"), turns("c")]).toEqual([1, 0]);
  // Once its VM lists the thread, it counts there alone.
  t.store.saveSnapshot("b", "shell", { threads: [] });
  t.hub.settleLaunch("new-b");
  expect(turns("b")).toBe(0);
  // It can be followed before its VM lists it.
  expect((await t.call("a", "t3_thread_wait", { threadId: "new-b" })).status).toBe(200);
  t.sleep("c");
  expect((await t.call("a", "t3_thread_send", { threadId: "t-c", message: "Hi" })).value.threadId).toBe("t-c");
  expect(t.wakes).toEqual(["b", "c"]);
});

test("an agent's message does not overtake one that waits for the user to sign in", async () => {
  const t = setup();
  await t.start();
  t.hub.mergeVmProviders("b", [{ instanceId: "antigravity", driver: "antigravity", enabled: true, installed: true, status: "warning", auth: { status: "unauthenticated" }, models: [], checkedAt: at }]);
  t.hub.holdCommand({ type: "message.dispatch", commandId: "held", threadId: "t-b", modelSelection: { instanceId: "antigravity", model: "m" } }, "antigravity", true);
  expect((await t.call("a", "t3_thread_send", { threadId: "t-b", message: "x" })).value).toMatchObject({ code: "orchestration_error", message: expect.stringContaining("Nothing was sent.") });
  expect(t.calls.filter((call) => call.tool === "t3_thread_send")).toEqual([]);
});

test("no call goes on to a machine the other VM is linked to", async () => {
  const t = setup();
  await t.start();
  for (const [tool, args] of [["t3_thread_launch", { projectId: "repo-b", title: "x", message: "x" }], ["t3_thread_send", { threadId: "t-b", message: "x" }], ["t3_thread_list", {}]] as const) {
    expect((await t.call("a", tool, { ...args, environmentId: "env-elsewhere" })).status).toBe(400);
  }
  expect(t.calls).toEqual([]);
});

test("a level picked while the last one is still being set links every VM at the new one", async () => {
  const t = setup();
  t.links.set("read-only");
  while (!t.rpcs.includes("a peerLinks.link")) await Bun.sleep(0);
  t.links.set("full-access");
  await t.links.refresh();
  expect([...t.held.keys()].toSorted()).toEqual(["a", "b", "c"]);
  expect(await t.titles("a")).toEqual(["t-b", "t-c"]);
});

test("a spent budget refuses a launch and a wake, and says so", async () => {
  const t = setup();
  await t.start();
  t.sleep("b");
  t.spent();
  for (const [tool, args] of [["t3_thread_launch", { projectId: "repo-b", title: "x" }], ["t3_thread_send", { threadId: "t-b", message: "x" }]] as const) {
    const { refused, value } = await t.call("a", tool, args);
    expect(refused).toBeTrue();
    expect(value.message).toContain("The monthly budget is spent. Nothing was");
  }
  expect(t.calls).toEqual([]);
});

test("a link never leads back to the calling VM", async () => {
  const t = setup();
  await t.start();
  for (const [tool, args] of [["t3_thread_read", { threadId: "t-a" }], ["t3_thread_send", { threadId: "t-a", message: "x" }], ["t3_thread_launch", { projectId: "repo-a", title: "x" }]] as const) {
    expect((await t.call("a", tool, args)).value.message).toBe("That is on your own VM. Call again without environmentId.");
  }
  // A repository on no VM yet can be placed on the caller's.
  t.store.insertProject({ id: "fresh", url: "https://github.com/acme/fresh", title: "Fresh", branch: "main", createdAt: 2 });
  t.fleet.place = async () => "a";
  expect((await t.call("a", "t3_thread_launch", { projectId: "fresh", title: "x" })).value.message).toContain("your own VM");
  expect(t.calls).toEqual([]);
});

const isolated: [string, (t: ReturnType<typeof setup>) => void][] = [
  ["not trusted", (t) => { t.store.setDistrusted("b", Date.now()); t.fleet.emit("distrusted", "b"); }],
  ["kept separate", (t) => t.own("b", { repo: "acme/b", separate })],
  ["made for one thread", (t) => t.own("b", { repo: "acme/b", thread: true })],
  ["with limited internet access", (t) => t.own("b", { repo: "acme/b", internet: { hosts: [], added: [] } })],
  ["made for one command", (t) => t.settings.set("temporaryVms", { b: 1 })],
  ["left behind by a move", (t) => t.store.leaveVm("b", "c")],
];
for (const [kind, isolate] of isolated) {
  test(`a VM ${kind} is left out both ways, also once it was linked`, async () => {
    const t = setup();
    await t.start();
    expect(await t.titles("b")).toEqual(["t-a", "t-c"]);
    const before = t.held.get("b")!;
    isolate(t);
    expect(await t.titles("a")).toEqual(["t-c"]);
    for (const [tool, args] of [["t3_thread_read", { threadId: "t-b" }], ["t3_thread_send", { threadId: "t-b", message: "x" }]] as const) {
      expect((await t.call("a", tool, args)).value.message).toBe("The thread was not found on the other VMs.");
    }
    expect(await t.projects("a")).toEqual(["repo-c"]);
    // One kept separate still has a link, which shows only the VMs kept for the same repository: here none.
    expect((await t.call("b", "t3_thread_list", { allProjects: true }, before)).value.threads ?? []).toEqual([]);
    expect((await t.call("b", "t3_thread_launch", { projectId: "repo-a", title: "x" }, before)).value.threadId).toBeUndefined();
    expect(t.calls).toEqual([]);
  });
}

test("a repository made separate later hides its threads on VMs from before, and gets no launch from others", async () => {
  const t = setup();
  await t.start();
  t.settings.set("repoRules", [{ repo: "acme/b", provider: null, size: null, separate }]);
  expect(await t.titles("a")).toEqual(["t-c"]);
  expect((await t.call("a", "t3_thread_read", { threadId: "t-b" })).refused).toBeTrue();
  expect((await t.call("a", "t3_thread_launch", { projectId: "repo-b", title: "x" })).refused).toBeTrue();
  t.settings.set("repoRules", [{ repo: "acme/c", provider: null, size: null, vmPerThread: true }]);
  expect((await t.call("a", "t3_thread_launch", { projectId: "repo-c", title: "x" })).value.message).toContain("a VM of its own");
  expect([t.calls, t.placed]).toEqual([[], []]);
});

test("switching off cuts access at once, also for a call under way, and each T3 drops its link", async () => {
  const t = setup();
  await t.start();
  const before = t.held.get("a")!;
  const answer = Promise.withResolvers<void>();
  t.holding(answer.promise);
  const waiting = t.call("a", "t3_thread_wait", { threadId: "t-b" });
  while (!t.calls.length) await Bun.sleep(5);
  t.sleep("c");
  t.links.set("off");
  expect((await waiting).status).not.toBe(200);
  answer.resolve();
  expect((await t.call("a", "t3_thread_list", { allProjects: true }, before)).status).not.toBe(200);
  expect(t.settings.get("peerRoutes")).toEqual([]);
  // VM Bridge's own sign-ins to the VMs are gone with it.
  expect(JSON.stringify(t.settings.get("fleetLinks"))).not.toContain("sealed\":\"");
  await t.links.refresh();
  expect([...t.held.keys()]).toEqual(["c"]);
  t.awake.add("c");
  await t.links.sync("c");
  expect([[...t.held], t.settings.get("fleetLinks")]).toEqual([[], []]);
});

test("a VM's credential works over its own route only, and never at VM Bridge's address", async () => {
  const t = setup();
  await t.start();
  const [a, b] = [t.held.get("a")!, t.held.get("b")!];
  expect((await t.call("a", "t3_thread_list", { allProjects: true }, { url: b.url, token: a.token })).status).toBe(403);
  const gateway = new T3Gateway(t.hub, {} as never, new Clients(t.db));
  cleanups.push(() => gateway.close());
  const request = new Request("http://bridge.test/mcp", { method: "POST", body: "{}", headers: { authorization: "Bearer " + a.token } });
  expect((await gateway.fetch(request, () => null, () => null))!.status).toBe(401);
  expect(JSON.stringify(t.settings.get("fleetLinks"))).not.toContain(a.token);
});

test("a moved or rebuilt VM gets another credential, and a deleted one's ends", async () => {
  const t = setup();
  await t.start();
  for (const change of [() => t.store.updateVm("a", { sandboxId: "elsewhere" }), () => (t.hub.nativeConfig("a")!.environment!.environmentId = "rebuilt")]) {
    const before = t.held.get("a")!;
    change();
    expect((await t.call("a", "t3_thread_list", {}, before)).status).toBe(401);
    await t.links.refresh();
    expect(t.held.get("a")!.token).not.toBe(before.token);
    expect(await t.titles("a")).toEqual(["t-b", "t-c"]);
  }
  await t.call("a", "t3_thread_read", { threadId: "t-b" });
  t.awake.delete("b");
  t.store.updateVm("b", { state: "gone" });
  t.fleet.emit("offline", "b");
  expect(t.settings.get("fleetLinks").map((link) => [link.source, link.targets.length]).toSorted()).toEqual([["a", 0], ["c", 0]]);
});

test("read only wakes and starts nothing, and below full access a stranger's thread is not woken for", async () => {
  const t = setup("read-only");
  await t.start();
  t.sleep("b");
  for (const [tool, args] of [["t3_thread_launch", { projectId: "repo-b", title: "x" }], ["t3_thread_send", { threadId: "t-b", message: "x" }]] as const) {
    expect((await t.call("a", tool, args)).value.code).toBe("capability_denied");
  }
  t.links.set("approval-required");
  await t.links.refresh();
  expect((await t.call("a", "t3_thread_send", { threadId: "t-b", message: "x" })).value.code).toBe("capability_denied");
  expect((await t.call("a", "t3_environment_preferences_update", { threadId: "t-c" })).refused).toBeTrue();
  expect([t.wakes, t.placed, t.calls]).toEqual([[], [], []]);
});

test("the user's own links show without this one, and one they made to VM Bridge stays theirs", async () => {
  const t = setup();
  const peers = new PeerLinks(t.hub, t.routes);
  const listed = async () => {
    let value: unknown;
    const clients = new Clients(t.db);
    const clientId = clients.authenticate(clients.exchange(clients.createLink("desk").token)!)!.id;
    const client = { clientId, cancels: new Map(), open: () => true, send: (frame: Wire) => (value = (frame.exit as Wire).value) };
    await peers.handlers()["peerLinks.list"]!({ client, id: 1, tag: "peerLinks.list", payload: {} } as never);
    return (value as { links: Wire[] }).links.length;
  };
  t.held.set("c", { url: "https://bridge.example", token: "theirs" });
  await t.start();
  expect([t.held.get("c")!.token, await listed()]).toEqual(["theirs", 1]);
});

test("a sleeping VM's task on another VM counts as ended once that thread is", async () => {
  const t = setup();
  await t.start();
  const environmentId = t.settings.get("bridgeId");
  expect(t.routes.relays("a", environmentId)).toBeTrue();
  expect(await t.routes.settled("a", { environmentId, threadId: "t-b" })).toBeTrue();
  t.hub.vmThreads("b")[0]!.activeRunId = "r2";
  expect(await t.routes.settled("a", { environmentId, threadId: "t-b" })).toBeFalse();
});

test("a link to a thread on another VM keeps VM Bridge's ID on its way in, and a delegated thread names a parent clients can open", () => {
  const t = setup();
  const id = t.settings.get("bridgeId");
  const text = `See t3-thread://v2/${id}/t-a and [b](t3-thread://v2/${id}/t-b).`;
  expect(t.hub.into({ text }, "a").text).toBe(`See t3-thread://v2/env-a/t-a and [b](t3-thread://v2/${id}/t-b).`);
  expect(t.hub.out({ delegatedFrom: { environmentId: "env-a", threadId: "t-a" } }, "b")).toEqual({ delegatedFrom: { environmentId: id, threadId: "t-a" } });
});

test("a mentioned thread names the T3 it is on, so the agent can read it, and VM Bridge again on its way out", () => {
  const t = setup();
  const id = t.settings.get("bridgeId");
  const mention = (environmentId: string, threadId: string) => ({
    message: { context: { version: 1, records: [{ version: 1, contextId: "thread_" + threadId, label: "Cart", kind: "thread", environmentId, threadId, title: "Cart" }] } },
  });
  expect(t.hub.into(mention(id, "t-a"), "a")).toEqual(mention("env-a", "t-a"));
  expect(t.hub.into(mention(id, "t-b"), "a")).toEqual(mention(id, "t-b"));
  expect(t.hub.into(mention("env-laptop", "t-a"), "a")).toEqual(mention("env-laptop", "t-a"));
  expect(t.hub.out(mention("env-a", "t-a"), "a")).toEqual(mention(id, "t-a"));
});

test("a saved thread pages both ways and never past T3's limit on an answer", () => {
  const items = Array.from({ length: 30 }, (_, n) => message(n, `${n} ` + "é".repeat(9_000)));
  const projection = { visibleTurnItems: items } as unknown as Projection;
  const read = (args: Wire) => readSaved(projection, { id: "t", lineage: {} } as Row, args, "bridge");
  const newest = read({});
  expect([newest.items.map((item) => item.position), newest.hasMore, newest.earlierPosition]).toEqual([[20, 21, 22, 23, 24, 25, 26, 27, 28, 29], false, 20]);
  expect(read({ beforePosition: 20, limit: 2 })).toMatchObject({ items: [{ position: 18 }, { position: 19 }], hasMore: true, earlierPosition: 18 });
  expect(read({ afterPosition: 27 })).toMatchObject({ items: [{ position: 28 }, { position: 29 }], hasMore: false, nextPosition: 29 });
  const whole = read({ maxCharsPerItem: 20_000 });
  expect(whole.items.map((item) => item.position)).toEqual([29]);
  expect(Buffer.byteLength(JSON.stringify(whole.items))).toBeLessThan(30_100);
  const [rest] = read({ itemId: "i3", textOffset: 9_000 }).items;
  expect([rest!.text, rest!.textTruncated]).toEqual(["éé", false]);
});
