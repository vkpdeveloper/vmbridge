import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { localKey } from "../src/bun/key.ts";
import { openDatabase } from "../src/bun/sqlite.ts";
import { openEncryption } from "../src/encryption.ts";
import { dashboardKey, databasePath, start } from "../src/index.ts";
import { house, houseProvider } from "../src/providers/house.ts";
import { houseApp } from "../src/providers/house-sign-in.ts";
import { sizeOf } from "../src/providers/index.ts";
import { OAuthSignIn } from "../src/providers/oauth-sign-in.ts";
import { Secrets } from "../src/settings.ts";
import { Store } from "../src/store.ts";
import { GET as relay } from "../../landing/app/house/callback/route.ts";
import { testEncryption } from "./key.ts";
import { fakeProvider, restoreProviders } from "./provider-fakes.ts";

afterEach(restoreProviders);

const json = (value: unknown, status = 200) => Response.json(value, { status });
const refused = (status: number, code: string) => json({ error: { code, message: `${code}.` } }, status);
const everything = ["view", "manage", "run", "share", "delete"];
const personal = { id: "acct_1", name: "someone@example.com", org: false };
const team = { id: "org_1", name: "acme", display_name: "Acme Inc", org: true };

function memorySecrets() {
  const values = new Map<string, string>();
  return { get: (name: string) => values.get(name), set: (name: string, value: string | null) => void (value ? values.set(name, value) : values.delete(name)) };
}

/** Connects with what the person allowed on House's page. Collects the refresh tokens given up. */
async function connect(connection: { permissions: string[]; accounts: unknown[] }) {
  const revoked: string[] = [];
  const signIn = new OAuthSignIn(houseApp, memorySecrets(), async (url, init) => {
    const form = new URLSearchParams(String(init?.body));
    if (url.endsWith("/oauth/token")) return json({ access_token: "access_1", refresh_token: "refresh_1", expires_in: 3600 });
    if (url.endsWith("/oauth/revoke")) revoked.push(form.get("token")!);
    return url.endsWith("/v1/connection") ? json(connection) : json({});
  });
  const authorize = new URL(await signIn.start("https://bridge.example", "/dashboard"));
  const finished = signIn.finish(new URLSearchParams({ code: "c", state: authorize.searchParams.get("state")! }));
  return { signIn, revoked, authorize, finished };
}

describe("House sign-in", () => {
  test("asks for what VM Bridge calls and nothing else, and remembers the account it may use", async () => {
    const { signIn, authorize, finished } = await connect({ permissions: everything, accounts: [team] });
    await finished;
    expect(authorize.searchParams.get("scope")!.split(" ").toSorted()).toEqual(["delete", "manage", "run", "share"]);
    expect(signIn.status()).toEqual({ connected: true, account: "Acme Inc" });
    expect(signIn.accountId()).toBe("org_1");
  });

  test("a connect without a permission, or with several accounts, is given up again and says why", async () => {
    const short = await connect({ permissions: ["view", "manage", "run", "share"], accounts: [personal] });
    await expect(short.finished).rejects.toMatchObject({ outcome: "permissions" });
    const several = await connect({ permissions: everything, accounts: [personal, team] });
    await expect(several.finished).rejects.toMatchObject({ outcome: "one-account" });
    for (const { signIn, revoked } of [short, several]) {
      expect(signIn.status().connected).toBe(false);
      expect(revoked).toEqual(["refresh_1"]);
    }
  });
});

interface Sent {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: Headers;
  body: Record<string, any>;
}

const createdAt = "2026-12-30T10:00:00.12345Z";
const id = `7-maple-st#${Date.parse("2026-12-30T10:00:00.123Z")}450`;

/** The driver on an account of one house. `answer` answers what the test is about. Everything else works. */
function oneHouse(answer: (sent: Sent) => Response | undefined | Promise<Response | undefined> = () => undefined, accountId: string | null | (() => string) = "personal") {
  const calls: Sent[] = [];
  const provider = house({
    credentials: { token: async () => "access_1", refresh: async () => {}, accountId: () => (typeof accountId === "function" ? accountId() : accountId), secretValues: () => ["access_1"] },
    fetch: async (input, init) => {
      const url = new URL(input);
      const text = init.body instanceof Uint8Array ? "" : String(init.body ?? "");
      const sent = { method: init.method ?? "GET", path: url.pathname.replace("/v1", ""), query: url.searchParams, headers: new Headers(init.headers), body: text.startsWith("{") ? JSON.parse(text) : {} };
      calls.push(sent);
      const answered = await answer(sent);
      if (answered) return answered;
      if (sent.path.endsWith("/files")) return new Response("x 0\n");
      if (sent.path.endsWith("/commands")) return json({ id: "cmd_1", state: "running" });
      return json({ id: "7-maple-st", state: "ready", created_at: createdAt });
    },
  });
  const sent = (method: string, path: string) => calls.filter((call) => call.method === method && call.path === path);
  return { provider, calls, sent };
}

const newVm = { key: "vm-1", labels: { "sandbox-sdk": "1", vmbridge: "b1" } };

describe("House VMs", () => {
  test("a new VM stops by itself when unused, and gets nothing of the person's default environment", async () => {
    const { provider, sent } = oneHouse(undefined, "personal");
    const box = await provider.create(newVm);
    const [create] = sent("POST", "/houses");
    expect(create!.body).toEqual({ size: "small", idle_stop_seconds: 1800, request_id: "vm-1", environment: "none" });
    expect(create!.headers.get("x-house-org")).toBe("personal");
    expect(box).toMatchObject({ id, key: "vm-1", labels: { vmbridge: "b1" }, state: "running" });
  });

  test("a new VM in an organization is private, as it holds the person's sign-ins", async () => {
    const { provider, sent } = oneHouse(undefined, "org_1");
    await provider.create(newVm);
    expect(sent("POST", "/houses")[0]!.body.private).toBe(true);
    expect(sent("POST", "/houses")[0]!.headers.get("x-house-org")).toBe("org_1");
  });

  test("an organization's API key is refused before a VM starts, as every member could open it", async () => {
    const { provider, sent } = oneHouse((call) => (call.path === "/connection" ? json({ accounts: [team] }) : undefined), null);
    await expect(provider.checkKey()).rejects.toThrow("belongs to a House organization");
    await expect(provider.create(newVm)).rejects.toThrow("Connect House instead");
    expect(sent("POST", "/houses")).toEqual([]);
  });

  test("a personal API key is asked about once", async () => {
    const { provider, sent } = oneHouse((call) => (call.path === "/connection" ? json({ accounts: [personal] }) : undefined), null);
    await provider.create(newVm);
    await provider.create({ ...newVm, key: "vm-2" });
    expect(sent("GET", "/connection")).toHaveLength(1);
    expect(sent("POST", "/houses")).toHaveLength(2);
  });

  test("a create that is tried again after another account was connected is private there too", async () => {
    let account = "personal";
    const { provider, sent } = oneHouse(
      (call) => {
        if (call.path !== "/houses" || account !== "personal") return undefined;
        account = "org_1";
        return refused(409, "request_pending");
      },
      () => account,
    );
    await provider.create(newVm);
    expect(sent("POST", "/houses").map((call) => [call.headers.get("x-house-org"), call.body.private])).toEqual([["personal", undefined], ["org_1", true]]);
  });

  test("a create waits for its first try, and starts a new house when the one that try made is deleted", async () => {
    const answers = [refused(409, "request_pending"), refused(409, "request_used")];
    const { provider, sent } = oneHouse((call) => (call.method === "POST" && call.path === "/houses" ? answers.shift() : undefined));
    await provider.create(newVm);
    expect(sent("POST", "/houses").map((call) => call.body.request_id)).toEqual(["vm-1", "vm-1", "vm-1.1"]);
  });

  test("every request names the house by its address and when it was made, so a later house there is never touched", async () => {
    const { provider, calls } = oneHouse((call) => (call.query.get("created_at") === "2026-12-30T10:00:00.123450Z" ? refused(409, "house_replaced") : undefined));
    await expect(provider.connect(id)).rejects.toMatchObject({ code: "not_found" });
    await expect(provider.files.read(id, "/workspace/a")).rejects.toMatchObject({ code: "not_found" });
    // Gone already, which is what a delete wants.
    await provider.destroy(id);
    expect(calls).toHaveLength(3);
  });

  test("a wake waits for a stop still under way, and sets the idle stop again", async () => {
    const states = ["stopping", "stopped"];
    const { provider, sent } = oneHouse((call) => (call.method === "GET" ? json({ id: "7-maple-st", state: states.shift(), created_at: createdAt }) : undefined));
    await provider.resume!(id);
    expect(sent("POST", "/houses/7-maple-st/resume").map((call) => call.body)).toEqual([{ idle_stop_seconds: 1800 }]);
  });

  test("a VM whose purpose was changed in House's dashboard does not seem deleted, and is not taken for a VM Bridge one", async () => {
    const { account, open } = fakeProvider("house");
    const driver = open();
    const box = await driver.create({ key: "vm-1", size: sizeOf("house", "2x4"), labels: { vmbridge: "b1" }, ports: [3773] });
    account.vms.get(box.id)!.request.purpose = "My API work";
    expect(await driver.states({ vmbridge: "b1" })).toEqual(new Map([[box.id, "running"]]));
    expect(await driver.list({ vmbridge: "b1" })).toEqual([]);
  });

  test("a private port's token goes in a header, not in the address", async () => {
    const { provider } = oneHouse((call) => (call.path.endsWith("/ports") ? json({ url: "https://7-maple-st-3773.onhouse.dev/?house_token=tok_secret" }) : undefined));
    const preview = await provider.previewUrl!(id, 3773);
    expect(preview).toEqual({ url: "https://7-maple-st-3773.onhouse.dev/", headers: { "House-Token": "tok_secret" } });
  });

  test("a new port is asked once right away, as House's first answer there is slow", async () => {
    const { provider, sent } = oneHouse((call) => (call.path.endsWith("/ports") ? json({ url: `https://7-maple-st-${call.body.port}.onhouse.dev/?house_token=tok_secret` }) : undefined));
    for (const port of [3773, 3773, 4096]) await provider.previewUrl!(id, port);
    expect(sent("GET", "/").map((call) => call.headers.get("house-token"))).toEqual(["tok_secret", "tok_secret"]);
  });

  test("a port other than T3's is handed over once it answers, as OpenCode's first check waits only 5 seconds", async () => {
    let answered = false;
    const asked = spyOn(globalThis, "fetch").mockImplementation((async (input: string) => {
      if (new URL(input).hostname === "api.house.dev") return json({ url: "https://7-maple-st-4096.onhouse.dev/?house_token=tok_secret" });
      await Bun.sleep(50);
      answered = true;
      return new Response("ok");
    }) as unknown as typeof fetch);
    const driver = houseProvider.open({ values: { apiKey: "hk_fake" } });
    const box = { preview: (port: number) => driver.sdk!.previewUrl!(id, port) };
    expect(await driver.preview!(box as never, 4096)).toMatchObject({ url: "https://7-maple-st-4096.onhouse.dev/" });
    expect(answered).toBe(true);
    asked.mockRestore();
  });

  test("a new port that does not answer is asked again with its next link, and the link still works", async () => {
    const { provider, sent } = oneHouse((call) => {
      if (call.path.endsWith("/ports")) return json({ url: "https://7-maple-st-3773.onhouse.dev/?house_token=tok_secret" });
      if (call.path === "/") throw new TypeError("connection reset");
      return undefined;
    });
    for (let link = 0; link < 2; link++) {
      expect((await provider.previewUrl!(id, 3773)).url).toBe("https://7-maple-st-3773.onhouse.dev/");
      await Bun.sleep(0);
    }
    expect(sent("GET", "/")).toHaveLength(2);
  });
});

describe("commands in a House VM", () => {
  /** Runs what the driver sends on this computer, as House runs it in a house. */
  function realCommands() {
    let running: Bun.Subprocess | undefined;
    const { provider, calls, sent } = oneHouse(async ({ method, path, query, body }) => {
      const file = query.get("path")!;
      if (path.endsWith("/commands")) {
        running = Bun.spawn(["bash", "-c", body.command], { env: { PATH: process.env.PATH!, OPENAI_API_KEY: "key saved in House", ...body.env }, stdin: "ignore", stdout: "ignore", stderr: "inherit", detached: true });
        return json({ id: "cmd_1", state: "running" });
      }
      if (path.endsWith("/kill")) {
        process.kill(-running!.pid, "SIGKILL");
        await running!.exited;
        return json({ id: "cmd_1", state: "killed" });
      }
      if (path.endsWith("/commands/cmd_1")) return json(running!.exitCode === null ? { id: "cmd_1", state: "running" } : { id: "cmd_1", state: "exited", exit_code: running!.exitCode });
      if (method === "DELETE" && path.endsWith("/files")) {
        rmSync(file, { recursive: true, force: true });
        return json({});
      }
      if (method !== "GET" || !path.endsWith("/files")) return undefined;
      if (!existsSync(file)) return refused(404, "file_not_found");
      const from = Number(query.get("offset"));
      return new Response(await Bun.file(file).slice(from, from + Number(query.get("length"))).arrayBuffer());
    });
    const run = async (command: string, input: { stdin?: string; env?: Record<string, string>; timeoutMs?: number } = {}) => {
      const out = { stdout: "", stderr: "" };
      const result = await provider.exec(id, { command, cwd: tmpdir(), env: {}, timeoutMs: 10_000, ...input, onChunk: ({ stream, text }) => (out[stream] += text) });
      return { ...result, ...out };
    };
    return { run, calls, sent };
  }

  test("output, errors and the exit code come back apart", async () => {
    const { run } = realCommands();
    expect(await run("echo héllo; echo no >&2; exit 3")).toEqual({ exitCode: 3, timedOut: false, stdout: "héllo\n", stderr: "no\n" });
    expect(await run("kill -TERM $$")).toMatchObject({ exitCode: 143 });
    const long = await run("head -c 3000000 /dev/zero | tr '\\0' x");
    expect(long.stdout).toHaveLength(3_000_000);
  });

  test("what a command printed at its very end all comes back, however much", async () => {
    // Quiet for longer than VM Bridge waits before it asks whether the command still runs, which then has ended with more output than one read takes.
    const log = Buffer.concat([...Array.from({ length: 150 }, () => Buffer.concat([Buffer.from("o 65536\n"), Buffer.alloc(65_536, "x")])), Buffer.from("x 0\n")]);
    let ended = false;
    const { provider } = oneHouse(({ method, path, query }) => {
      if (path.endsWith("/commands/cmd_1")) {
        ended = true;
        return json({ id: "cmd_1", state: "exited", exit_code: 0 });
      }
      if (method !== "GET" || !path.endsWith("/files")) return undefined;
      const from = Number(query.get("offset"));
      return new Response(ended ? log.subarray(from, from + Number(query.get("length"))) : "");
    });
    let printed = 0;
    const result = await provider.exec(id, { command: "true", cwd: "/", env: {}, timeoutMs: 20_000, onChunk: ({ text }) => void (printed += text.length) });
    expect(result).toEqual({ exitCode: 0, timedOut: false });
    expect(printed).toBe(150 * 65_536);
  }, 15_000);

  test("a command does not wait for what it left running", async () => {
    const { run } = realCommands();
    const started = performance.now();
    expect(await run("sleep 5 & echo started")).toMatchObject({ exitCode: 0, stdout: "started\n" });
    expect(performance.now() - started).toBeLessThan(3_000);
  });

  test("an AI key the person saved in House stays out of commands, and their environment never shows in House's history", async () => {
    const { run, sent } = realCommands();
    expect(await run('echo "$API_TOKEN/$OPENAI_API_KEY"', { env: { API_TOKEN: "it's a $secret" } })).toMatchObject({ stdout: "it's a $secret/\n" });
    expect(await run('echo "$OPENAI_API_KEY"', { env: { OPENAI_API_KEY: "the VM's own" } })).toMatchObject({ stdout: "the VM's own\n" });
    for (const { body } of sent("POST", "/houses/7-maple-st/commands")) expect(body.private).toBe(true);
    expect(sent("POST", "/houses/7-maple-st/commands")[0]!.body.command).not.toContain("it's a");
  });

  test("a command over its time is stopped with all it started, and its output until then is kept", async () => {
    const { run, sent } = realCommands();
    expect(await run("echo before; sleep 30; echo after", { timeoutMs: 1_000 })).toEqual({ exitCode: null, timedOut: true, stdout: "before\n", stderr: "" });
    expect(sent("POST", "/houses/7-maple-st/commands/cmd_1/kill")).toHaveLength(1);
  });

  test("a VM that stops while a command runs fails it, rather than waiting for its end", async () => {
    const { provider } = oneHouse(({ method, path }) => (path.endsWith("/files") && method === "GET" ? refused(409, "house_not_running") : undefined));
    await expect(provider.exec(id, { command: "x", cwd: "/", env: {}, timeoutMs: 10_000, onChunk: () => {} })).rejects.toMatchObject({ code: "unavailable" });
  });
});

describe("House callback page", () => {
  test("hands the code to the install's own House address only after a click", async () => {
    const state = `${Buffer.from("https://bridge.example").toString("base64url")}.random`;
    const response = relay(new Request(`https://vmbridge.ordinity.com/house/callback?code=c&state=${state}`));
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("Finish connecting House");
    expect(html).toContain('href="https://bridge.example/admin/api/providers/house/callback?code=c&amp;state=');
  });
});

describe("leaving House", () => {
  /**
   * Runs `leave` on a VM Bridge connected to House, with a base snapshot and VMs in `states`. `stopping` settles once
   * House was asked to stop a VM, which takes it a moment. `answer` answers what the test is about. Returns the answer
   * and what changed at House.
   */
  async function connected(
    states: string[],
    leave: (send: (method: string, path: string, body?: unknown) => Promise<Response>, stopping: Promise<void>) => Promise<Response>,
    { apiKey = "", refuseStop = false, answer = async (_call: string): Promise<Response | undefined> => undefined } = {},
  ) {
    const stopping = Promise.withResolvers<void>();
    const dir = mkdtempSync(join(tmpdir(), "vmbridge-leave-house-"));
    const keys = dashboardKey(dir);
    await keys.set("leave house test password");
    keys.close();
    const realFetch = globalThis.fetch;
    const calls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.hostname !== "api.house.dev") return realFetch(input, init);
      const call = `${init?.method ?? "GET"} ${url.pathname}`;
      if (call.startsWith("DELETE /v1/snapshots/")) await Bun.sleep(100);
      if (call.endsWith("/stop")) {
        stopping.resolve();
        await Bun.sleep(200);
        if (refuseStop) return refused(403, "forbidden");
      }
      calls.push(call);
      const answered = await answer(call);
      if (answered) return answered;
      if (call === "POST /oauth/token") return json({ access_token: "access_1", refresh_token: "refresh_1", expires_in: 3600 });
      if (call === "GET /v1/connection") return json({ permissions: everything, accounts: [personal] });
      // House is then connected but not added, so no base snapshot build starts in the background.
      if (call === "GET /v1/houses") return refused(401, "unauthorized");
      return json({ id: "7-maple-st", state: calls.includes("POST /v1/houses/7-maple-st/stop") ? "stopped" : "ready", created_at: createdAt });
    }) as typeof fetch;
    const quiet = spyOn(console, "error").mockImplementation(() => {});
    const bridge = await start({ dir, host: "127.0.0.1", port: 0 });
    try {
      const base = `http://127.0.0.1:${bridge.port}`;
      let cookie = "";
      const send = (method: string, path: string, body: unknown = {}) =>
        fetch(`${base}/admin/api${path}`, { method, headers: { "content-type": "application/json", origin: base, cookie }, body: JSON.stringify(body) });
      const login = await send("POST", "/login", { key: "leave house test password" });
      cookie = login.headers.get("set-cookie")!.split(";")[0]!;
      const { url } = (await (await send("POST", "/providers/house/connect", { back: "/dashboard?view=accounts" })).json()) as { url: string };
      await fetch(`${base}/admin/api/providers/house/callback?code=c&state=${encodeURIComponent(new URL(url).searchParams.get("state")!)}`, { redirect: "manual" });
      const db = openDatabase(databasePath(dir));
      states.forEach((state, index) =>
        db.run("INSERT INTO vms (id, provider, name, size, state, created_at, sandbox_id) VALUES (?, 'house', ?, '2x4', ?, 0, ?)", state, state, state, id.replace("7-", `${7 + index}-`)),
      );
      new Secrets(db, openEncryption(db, (create) => localKey(dir, create)).encryption).set("provider.house.apiKey", apiKey);
      new Store(db, testEncryption).saveBase("house", "2x4", { snapshot: "snap_1", stamp: "s", createdAt: 0 });
      db.close();
      calls.length = 0;
      const left = await (await leave(send, stopping.promise)).json();
      return { answer: left, changes: calls.filter((call) => !call.startsWith("GET")) };
    } finally {
      await bridge.stop();
      globalThis.fetch = realFetch;
      quiet.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("a disconnect puts awake VMs to sleep first, as VM Bridge can no longer stop them afterwards", async () => {
    const { answer, changes } = await connected(["ready", "sleeping"], (send) => send("POST", "/providers/house/disconnect"));
    expect(answer).toMatchObject({ provider: { signIn: { connected: false, sleeps: 0 } }, revoked: true, stillAwake: 0 });
    expect(changes).toEqual(["POST /v1/houses/7-maple-st/stop", "POST /oauth/revoke"]);
  });

  test("a saved API key does not leave VMs awake, as it can be another account's", async () => {
    const { answer, changes } = await connected(["ready"], (send) => send("POST", "/providers/house/disconnect"), { apiKey: "house_key" });
    expect(answer).toMatchObject({ provider: { signIn: { connected: false } }, stillAwake: 0 });
    expect(changes).toEqual(["POST /v1/houses/7-maple-st/stop", "POST /oauth/revoke"]);
  });

  test("a disconnect waits for a sleep that already runs", async () => {
    const { answer, changes } = await connected(["ready"], async (send, stopping) => {
      const asleep = send("POST", "/vms/ready/sleep", { force: true });
      await stopping;
      const left = await send("POST", "/providers/house/disconnect");
      await asleep;
      return left;
    });
    expect(answer).toMatchObject({ stillAwake: 0 });
    expect(changes).toEqual(["POST /v1/houses/7-maple-st/stop", "POST /oauth/revoke"]);
  });

  test.each([["a disconnect", "POST", "/disconnect"], ["a removal", "DELETE", ""]])("%s waits for a VM still being created, and nothing wakes it again", async (_, method, action) => {
    const creating = Promise.withResolvers<void>();
    let added = false;
    let creates = 0;
    const answer = async (call: string) => {
      if (call === "GET /v1/houses" && added) return json({ houses: [], total: 0 });
      if (call.endsWith("/files")) return new Response("x 0\n");
      if (call.endsWith("/commands")) return json({ id: "cmd_1", state: "running" });
      // A removal waits for this with the VM asleep already, long enough for a wake.
      if (call.startsWith("DELETE /v1/snapshots/")) await Bun.sleep(1_000);
      if (call !== "POST /v1/houses") return;
      // The first is for the base snapshot, without which VMs start the slower way.
      if (!creates++) return refused(403, "forbidden");
      creating.resolve();
      await Bun.sleep(200);
    };
    const { answer: left, changes } = await connected(
      [],
      async (send) => {
        added = true;
        expect((await send("POST", "/providers/house/add")).status).toBe(200);
        const made = (async () => {
          // Refused until the build of the base snapshot has failed.
          while (!(await send("POST", "/vms", { provider: "house" })).ok) await Bun.sleep(20);
        })();
        await creating.promise;
        const answered = await send(method, `/providers/house${action}`);
        await made;
        return answered;
      },
      { answer },
    );
    expect(left).toMatchObject({ provider: { signIn: { connected: false } }, stillAwake: 0 });
    expect(changes.filter((call) => /\/(stop|resume|revoke)$/.test(call))).toEqual(["POST /v1/houses/7-maple-st/stop", "POST /oauth/revoke"]);
  });

  test.each([["a disconnect", "POST", "/disconnect", 1], ["a removal", "DELETE", "", 1], ["the first of two disconnects at once", "POST", "/disconnect", 2]])("%s first deletes the VM of a base snapshot still being built", async (_, method, action, times) => {
    const creating = Promise.withResolvers<void>();
    let added = false;
    const answer = async (call: string) => {
      if (call === "GET /v1/houses" && added) return json({ houses: [], total: 0 });
      if (call.endsWith("/files")) return new Response("x 0\n");
      if (call.endsWith("/commands")) return json({ id: "cmd_1", state: "running" });
      if (call !== "POST /v1/houses") return;
      creating.resolve();
      await Bun.sleep(200);
    };
    const { answer: left, changes } = await connected(
      [],
      async (send) => {
        added = true;
        expect((await send("POST", "/providers/house/add")).status).toBe(200);
        await creating.promise;
        const [first] = await Promise.all(Array.from({ length: times }, () => send(method, `/providers/house${action}`)));
        return first!;
      },
      { answer },
    );
    expect(left).toMatchObject({ provider: { signIn: { connected: false } }, stillAwake: 0 });
    expect(changes.filter((call) => /^DELETE .*-st$|revoke$/.test(call))).toEqual(["DELETE /v1/houses/7-maple-st", "POST /oauth/revoke"]);
  });

  test("removing House says how many VMs it left awake", async () => {
    const { answer } = await connected(["ready"], (send) => send("DELETE", "/providers/house"), { refuseStop: true });
    expect(answer).toMatchObject({ provider: { added: false }, stillAwake: 1 });
  });

  test("removing House also deletes its base snapshots before it signs out", async () => {
    const { answer, changes } = await connected([], (send) => send("DELETE", "/providers/house"));
    expect(answer).toMatchObject({ provider: { added: false, signIn: { connected: false } }, stillAwake: 0 });
    // The regular clean-up can ask for the same delete.
    expect(new Set(changes)).toEqual(new Set(["DELETE /v1/snapshots/snap_1", "POST /oauth/revoke"]));
    expect(changes.indexOf("DELETE /v1/snapshots/snap_1")).toBeLessThan(changes.indexOf("POST /oauth/revoke"));
  });
});
