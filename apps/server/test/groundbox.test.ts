import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import type { ExecInput, OutputChunk } from "@opencoredev/sandbox-sdk/provider";
import { devboxName, groundboxNative } from "../src/providers/groundbox-native.ts";
import { providers } from "../src/providers/index.ts";
import { sdkDriver } from "../src/providers/sdk.ts";
import { isNoCapacity } from "../src/providers/types.ts";

interface Call {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: Headers;
  body: any;
}
/** `lost`: the request arrived, its answer did not. `hangs`: no answer until the caller gives up. */
type Answer = { status?: number; json?: unknown; lost?: true; hangs?: true };

/** A fake Groundbox API: `route` answers each call, and every call is recorded. */
function fakeGroundbox(route: (call: Call) => Answer, key = () => "gbx_secret") {
  const calls: Call[] = [];
  const provider = groundboxNative(key, async (input, init) => {
    const url = new URL(input);
    const raw = init?.body;
    const body = raw instanceof Uint8Array ? new TextDecoder().decode(raw) : raw ? JSON.parse(String(raw)) : undefined;
    const call = { method: init?.method ?? "GET", path: url.pathname.replace(/^\/v1/, ""), query: url.searchParams, headers: new Headers(init?.headers), body };
    calls.push(call);
    const answer = route(call);
    if (answer.lost) throw new TypeError("connection reset");
    if (answer.hangs) await new Promise((_, reject) => init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason), { once: true }));
    return Response.json(answer.json ?? {}, { status: answer.status ?? 200 });
  });
  return { calls, provider };
}

const sandbox = (status = "running", more: Record<string, unknown> = {}) => ({ id: "sbx_1", status, metadata: {}, allow_hosts: null, created_at: "2026-12-29T10:00:00Z", ...more });
const refused = (status: number, code: string, message = "Groundbox's own words") => ({ status, json: { error: { code, message } } });
const base64 = (text: string) => Buffer.from(text).toString("base64");
const finished = (stdout = "", exit_code = 0) => ({ json: { exit_code, stdout: base64(stdout), stderr: "", timed_out: false } });
const command = (state: string, exit_code: number | null = null) => ({ json: { state, exit_code, timed_out: false } });
const output = (stdout: string, seq = 1) => ({ json: { stdout: base64(stdout), stderr: "", seq, skipped_bytes: 0, more: false, done: true } });
const isExec = (call: Call) => call.method === "POST" && call.path.endsWith("/exec");
/** The command that uses up an ID, so that one still on its way can never run. */
const isClaim = (call: Call) => isExec(call) && call.body.args[0] === "true";
const isKill = (call: Call) => call.path.endsWith("/kill");

async function run(provider: ReturnType<typeof groundboxNative>, input: Partial<ExecInput> = {}) {
  const chunks: OutputChunk[] = [];
  const result = await provider.exec("sbx_1", { command: "echo hi", cwd: "/workspace", env: {}, timeoutMs: 60_000, onChunk: (chunk) => chunks.push(chunk), ...input });
  return { result, text: chunks.map((chunk) => chunk.text).join("") };
}

describe("Groundbox VMs", () => {
  const create = { key: "vm-1", size: providers.groundbox.sizes[1]!, labels: { vmbridge: "b1" }, ports: [3773] };

  test("a new VM gets its size, labels, a name that keeps it, and a pause instead of an end", async () => {
    const { calls, provider } = fakeGroundbox((call) => (isExec(call) ? finished() : call.method === "GET" && call.path === "/sandboxes" ? { json: { data: [], next_cursor: null } } : { json: sandbox("running", { metadata: { vmbridge: "b1" } }) }));
    const driver = sdkDriver({ id: "groundbox", provider, sleep: "pause", create: { idleTimeoutMs: 60 * 60_000 } });
    expect((await driver.create(create)).id).toBe("sbx_1");
    const made = calls.find((call) => call.method === "POST" && call.path === "/sandboxes")!;
    expect(made.headers.get("authorization")).toBe("Bearer gbx_secret");
    expect(made.headers.get("idempotency-key")).toBeTruthy();
    expect(made.body).toMatchObject({ cpus: 2, memory_gb: 8, disk_gb: 40, devbox: "vmb-vm-1", on_timeout: "pause", idle_timeout_seconds: 3600, wake_on_request: false });
    expect(made.body.metadata).toMatchObject({ vmbridge: "b1", "sandbox-sdk-key": "vm-1" });
  });

  test("a create whose answer is lost is sent again under the same key, so there is one VM", async () => {
    let creates = 0;
    const { calls, provider } = fakeGroundbox((call) => (isExec(call) ? finished() : call.path === "/sandboxes" && ++creates === 1 ? { lost: true } : { json: sandbox() }));
    await provider.create({ key: "vm-1", labels: {} });
    const keys = calls.filter((call) => call.method === "POST" && call.path === "/sandboxes").map((call) => call.headers.get("idempotency-key"));
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]!);
  });

  test("a VM that never runs is deleted, and creating fails", async () => {
    const { calls, provider } = fakeGroundbox(() => ({ json: sandbox("failed", { error: "no disk" }) }));
    await expect(provider.create({ key: "vm-1", labels: {} })).rejects.toThrow("no disk");
    expect(calls.some((call) => call.method === "DELETE" && call.path === "/sandboxes/sbx_1")).toBe(true);
  });

  test("an internet limit Groundbox does not confirm deletes the VM", async () => {
    const limited = (allow_hosts: string[] | null) => fakeGroundbox((call) => (isExec(call) ? finished() : { json: sandbox("running", { allow_hosts }) }));
    const network = { allow: ["github.com", "*.npmjs.org"] };
    const good = limited(["*.npmjs.org", "github.com"]);
    await good.provider.create({ key: "vm-1", labels: {}, network });
    expect(good.calls[0]!.body.allow_hosts).toEqual(network.allow);
    const bad = limited(null);
    await expect(bad.provider.create({ key: "vm-1", labels: {}, network })).rejects.toThrow("did not confirm");
    expect(bad.calls.some((call) => call.method === "DELETE")).toBe(true);
  });

  test("the free plan is refused with what to do about it, and no room is something VM Bridge keeps trying", async () => {
    const free = fakeGroundbox(() => refused(402, "trial_limit")).provider;
    await expect(free.create({ key: "vm-1", labels: {} })).rejects.toMatchObject({ code: "quota", message: expect.stringContaining("paid plan") });
    const full = fakeGroundbox(() => refused(503, "no_capacity")).provider;
    expect(isNoCapacity(await full.create({ key: "vm-1", labels: {} }).catch((error: unknown) => error))).toBe(true);
  });

  test("a deleted VM, whose record Groundbox keeps, is gone", async () => {
    const { provider } = fakeGroundbox(() => ({ json: sandbox("stopped") }));
    await expect(provider.connect("sbx_1")).rejects.toMatchObject({ code: "not_found" });
  });

  test("a sleep or wake is over only once Groundbox says so", async () => {
    const states = ["pausing", "paused", "resuming", "running"];
    const { provider } = fakeGroundbox((call) => ({ json: sandbox(call.method === "POST" ? states.shift() : states.shift()) }));
    await provider.pause("sbx_1");
    expect(states).toEqual(["resuming", "running"]);
    await provider.resume("sbx_1");
    expect(states).toEqual([]);
  });

  test("a pause that leaves the VM running is an error", async () => {
    const { provider } = fakeGroundbox((call) => ({ json: sandbox(call.method === "POST" ? "pausing" : "running") }));
    await expect(provider.pause("sbx_1")).rejects.toThrow("could not pause");
  });

  test("keys that are not valid names still get one each", () => {
    expect(devboxName("1a2b3c")).toBe("vmb-1a2b3c");
    expect(devboxName("User:42")).toMatch(/^vmb-user-42-[0-9a-f]{8}$/);
    expect(devboxName("x".repeat(200))).toMatch(/^[a-z0-9][a-z0-9-]{0,62}$/);
  });
});

describe("Groundbox commands", () => {
  test("Groundbox's command history shows neither the command nor its environment", async () => {
    const { calls, provider } = fakeGroundbox(() => finished("hi\n", 3));
    const { result, text } = await run(provider, { command: "echo topsecret; exit 3", env: { GH_TOKEN: "alsosecret" } });
    expect(result).toEqual({ exitCode: 3, timedOut: false });
    expect(text).toBe("hi\n");
    const { args, env, exec_id } = calls[0]!.body;
    expect(args.join(" ")).not.toContain("secret");
    expect(env).toEqual({ GH_TOKEN: "alsosecret", VMBRIDGE_COMMAND: "echo topsecret; exit 3" });
    expect(exec_id).toMatch(/^ex_[a-z0-9]{16,32}$/);
  });

  test("the command gets its own environment and no arguments, and its stdin is removed", async () => {
    const { calls, provider } = fakeGroundbox(() => finished());
    const command = 'printf "%s|" "$c" "$i" "$#" "${VMBRIDGE_COMMAND-unset}"; cat';
    await run(provider, { command, env: { c: "kept-c", i: "kept-i" }, stdin: "hello" });
    const { args, env } = calls.find(isExec)!.body;
    const stdin = `${tmpdir()}/groundbox-stdin-${crypto.randomUUID()}`;
    await Bun.write(stdin, "hello");
    const child = Bun.spawn(args, { env: { PATH: process.env.PATH!, ...env, VMBRIDGE_STDIN: stdin }, stdout: "pipe" });
    expect(await new Response(child.stdout).text()).toBe("kept-c|kept-i|0|unset|hello");
    expect(await Bun.file(stdin).exists()).toBe(false);
    expect(calls.at(-1)).toMatchObject({ method: "DELETE" });
  });

  test("a command whose answer is lost is waited for, and runs once", async () => {
    const { calls, provider } = fakeGroundbox((call) => {
      if (isClaim(call)) return refused(409, "conflict");
      if (isExec(call)) return { lost: true };
      return call.path.endsWith("/output") ? output(call.query.get("seq") === "0" ? "hi\n" : "") : command("exited", 4);
    });
    const { result, text } = await run(provider);
    expect(result).toEqual({ exitCode: 4, timedOut: false });
    expect(text).toBe("hi\n");
    expect(calls.filter((call) => isExec(call) && !isClaim(call))).toHaveLength(1);
  });

  test("a command that never arrived is withdrawn: its ID is used up, so it cannot run later", async () => {
    const { calls, provider } = fakeGroundbox((call) => (isClaim(call) ? finished() : isExec(call) ? { lost: true } : refused(404, "not_found")));
    await expect(run(provider)).rejects.toMatchObject({ code: "unavailable" });
    const [sent, claim] = calls.filter(isExec);
    expect(claim!.body.exec_id).toBe(sent!.body.exec_id);
  });

  test("a command past its time is killed, and over before the call returns", async () => {
    let killed = false;
    let reads = 0;
    const { provider } = fakeGroundbox((call) => {
      if (isExec(call)) return { hangs: true };
      if (isKill(call)) return (killed = true), command("running");
      if (call.path.endsWith("/output")) return output("");
      return command(killed && ++reads > 1 ? "exited" : "running", 137);
    });
    const { result } = await run(provider, { command: "sleep 600", timeoutMs: 30 });
    expect(result).toEqual({ exitCode: null, timedOut: true });
    expect(reads).toBe(2);
  });

  test("a command that may still run is not called stopped", async () => {
    const { provider } = fakeGroundbox((call) => (isClaim(call) ? refused(409, "conflict") : isExec(call) ? { hangs: true } : isKill(call) ? refused(403, "forbidden") : command("running")));
    await expect(run(provider, { timeoutMs: 30 })).rejects.toMatchObject({ provider: "groundbox" });
  });

  test("output that cannot be read ends the command", async () => {
    let killed = false;
    const { provider } = fakeGroundbox((call) => {
      if (isClaim(call)) return refused(409, "conflict");
      if (isExec(call)) return { lost: true };
      if (isKill(call)) return (killed = true), command("exited", 137);
      return call.path.endsWith("/output") ? refused(403, "forbidden") : command(killed ? "exited" : "running", 137);
    });
    await expect(run(provider)).rejects.toMatchObject({ code: "auth" });
    expect(killed).toBe(true);
  });

  test("a command stopped while its stdin goes up is never started, and the stdin is removed", async () => {
    const stop = new AbortController();
    const { calls, provider } = fakeGroundbox((call) => {
      if (call.method === "PUT") stop.abort();
      return { json: { size_bytes: 5 } };
    });
    const { result } = await run(provider, { stdin: "hello", signal: stop.signal });
    expect(result).toEqual({ exitCode: null, timedOut: true });
    expect(calls.some(isExec)).toBe(false);
    expect(calls.some((call) => call.method === "DELETE" && call.path.endsWith("/files"))).toBe(true);
  });

  test("a command Groundbox refuses is reported as that", async () => {
    const { calls, provider } = fakeGroundbox(() => refused(409, "conflict", "The sandbox is paused"));
    await expect(run(provider)).rejects.toThrow("The sandbox is paused");
    expect(calls).toHaveLength(1);
  });
});

describe("Groundbox previews", () => {
  const preview = (more: Record<string, unknown> = {}) => ({ json: { url: "https://a-3773.groundbox.page", public: false, share_token: "gbp_1", expires_at: "2026-12-30T10:00:00Z", ...more } });

  test("a port is asked for as private, and its token is renewed before Groundbox replaces it", async () => {
    const { calls, provider } = fakeGroundbox(() => preview());
    expect(await provider.previewUrl("sbx_1", 3773)).toEqual({ url: "https://a-3773.groundbox.page", headers: { "X-Groundbox-Preview-Token": "gbp_1" }, expiresAt: Date.parse("2026-12-30T09:00:00Z") });
    expect(calls[0]!.body).toEqual({ port: 3773, public: false });
  });

  test("a port that stays public is refused", async () => {
    const { provider } = fakeGroundbox(() => preview({ public: true, share_token: null }));
    await expect(provider.previewUrl("sbx_1", 3773)).rejects.toThrow("private");
  });
});

describe("Groundbox snapshots", () => {
  test("one still being made is waited for, and one that failed says why", async () => {
    const states = ["creating", "ready"];
    const good = fakeGroundbox(() => ({ json: { id: "snap_1", status: states.shift(), error: null } }));
    expect(await good.provider.snapshot("sbx_1", {})).toEqual({ id: "snap_1" });
    const bad = fakeGroundbox(() => ({ json: { id: "snap_1", status: "failed", error: "disk full" } }));
    await expect(bad.provider.snapshot("sbx_1", {})).rejects.toThrow("disk full");
    expect(bad.calls.at(-1)).toMatchObject({ method: "DELETE", path: "/snapshots/snap_1" });
  });

  test("one whose progress cannot be read is deleted, as nobody else knows its ID", async () => {
    let deletes = 0;
    const { calls, provider } = fakeGroundbox((call) => {
      if (call.method === "GET") return refused(403, "forbidden");
      // Refused as long as it is being made.
      if (call.method === "DELETE" && ++deletes === 1) return refused(409, "conflict");
      return { json: { id: "snap_1", status: "creating", error: null } };
    });
    await expect(provider.snapshot("sbx_1", {})).rejects.toMatchObject({ code: "auth" });
    expect(calls.at(-1)).toMatchObject({ method: "DELETE", path: "/snapshots/snap_1" });
    expect(deletes).toBe(2);
  });

  test("one that is gone is fine to delete", async () => {
    expect(await fakeGroundbox(() => refused(404, "not_found")).provider.deleteSnapshot("snap_1")).toBe(false);
  });
});
