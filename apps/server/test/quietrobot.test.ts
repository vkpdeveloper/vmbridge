import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExecInput, OutputChunk } from "@opencoredev/sandbox-sdk/provider";
import { providers } from "../src/providers/index.ts";
import { quietRobotNative } from "../src/providers/quietrobot-native.ts";
import { sdkDriver } from "../src/providers/sdk.ts";
import { isNoCapacity } from "../src/providers/types.ts";

interface Call {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: Headers;
  body: string;
}

/** `events` is a finished output stream. `open` is one that never ends, as a running command's does not. */
type Answer = { status?: number; headers?: Record<string, string>; json?: unknown; events?: [string, unknown][]; open?: true; lost?: true };

/** A fake Quiet Robot API: `route` answers each call, and every call is recorded. */
function fakeQuietRobot(route: (call: Call) => Answer, { key = () => "qr_live_secret", region }: { key?: () => string; region?: string } = {}) {
  const calls: Call[] = [];
  const fetch = async (input: string, init: RequestInit) => {
    const url = new URL(input);
    const body = init.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : String(init.body ?? "");
    const call = { method: init.method ?? "GET", path: url.pathname.replace("/api/v1", ""), query: url.searchParams, headers: new Headers(init.headers), body };
    calls.push(call);
    const answer = route(call);
    if (answer.lost) throw new TypeError("connection reset");
    if (answer.open && init.method === "PUT") {
      return new Promise<Response>((_, reject) => {
        const stop = () => reject(init.signal!.reason);
        if (init.signal!.aborted) stop();
        else init.signal!.addEventListener("abort", stop);
      });
    }
    if (answer.open) {
      return new Response(new ReadableStream<Uint8Array>({ start: (controller) => init.signal?.addEventListener("abort", () => controller.error(init.signal!.reason)) }));
    }
    if (answer.events) return new Response(answer.events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
    return Response.json(answer.json ?? {}, { status: answer.status ?? 200, headers: answer.headers });
  };
  return { calls, provider: quietRobotNative(key, { region, fetch, settleMs: 20 }) };
}

const sandbox = (status: string, more: Record<string, unknown> = {}) => ({
  id: "sbx_1",
  status,
  egress: { mode: "open", allow: [] },
  memoryKept: null,
  metadata: {},
  createdAt: "2026-12-26T10:00:00Z",
  ...more,
});
const refused = (status: number, code: string, more: Record<string, unknown> = {}): Answer => ({ status, json: { error: { code, message: "Quiet Robot's own words.", ...more } } });
const execution = (status: string, more: Record<string, unknown> = {}) => ({ id: "exe_1", status, exitCode: null, stdout: null, stderr: null, approval: null, ...more });
const done = (exitCode: number | null, more: Record<string, unknown> = {}): [string, unknown] => ["done", { status: "completed", exitCode, timedOut: false, ...more }];

/** Answers for a command that ends at once, and nothing for the rest. */
const commands = (call: Call): Answer | undefined => {
  if (call.path === "/sandboxes/sbx_1/exec") return { json: execution("running") };
  if (call.path === "/executions/exe_1/output") return { events: [done(0)] };
};

/** Runs a command through the driver and collects what it prints. */
async function run(provider: ReturnType<typeof quietRobotNative>, input: Partial<ExecInput> = {}) {
  const chunks: OutputChunk[] = [];
  const result = await provider.exec("sbx_1", { command: "echo hi", cwd: "/workspace", env: {}, timeoutMs: 60_000, onChunk: (chunk) => chunks.push(chunk), ...input });
  return { result, chunks };
}

describe("Quiet Robot VMs", () => {
  test("a new VM gets the size, labels, a name from its key, an hour until it pauses, and /workspace in the home folder", async () => {
    const metadata = { vmbridge: "b1", "sandbox-sdk": "1", "sandbox-sdk-key": "vm-1" };
    const { calls, provider } = fakeQuietRobot((call) => {
      if (call.method === "GET" && call.path === "/sandboxes") return { json: { sandboxes: [], more: false } };
      return commands(call) ?? { json: sandbox("running", { metadata }) };
    }, { region: "eu-frankfurt" });
    const driver = sdkDriver({ id: "quietrobot", provider, sleep: "pause" });
    const created = await driver.create({ key: "vm-1", size: providers.quietrobot.sizes[1]!, labels: { vmbridge: "b1" }, ports: [3773] });
    expect(created.id).toBe("sbx_1");
    const create = calls.find((call) => call.method === "POST" && call.path === "/sandboxes")!;
    expect(JSON.parse(create.body)).toEqual({
      name: "vmb-vm-1",
      template: "base",
      cpus: 2,
      memoryMb: 4096,
      diskGb: 8,
      region: "eu-frankfurt",
      durable: true,
      timeoutSec: 3600,
      metadata,
    });
    expect(create.headers.get("authorization")).toBe("Bearer qr_live_secret");
    expect(create.headers.get("idempotency-key")).toBeTruthy();
    const { cmd } = JSON.parse(calls.find((call) => call.path.endsWith("/exec"))!.body) as { cmd: string };
    expect(cmd).toContain("mount --bind /home/sandbox/.workspace /workspace");
    expect(cmd).toContain("/workspace/.vmbridge/npm");
    expect(calls.find((call) => call.path.endsWith("/keep-machine"))).toMatchObject({ method: "PUT", body: '{"keepMachineSec":604800}' });
  });

  test("a plan that keeps no VM asleep for longer still gets its VM", async () => {
    const { calls, provider } = fakeQuietRobot((call) => commands(call) ?? (call.path.endsWith("/keep-machine") ? refused(403, "plan_limit") : { json: sandbox("running") }));
    expect((await provider.create({ key: "vm-1", labels: {} } as never)).id).toBe("sbx_1");
    expect(calls.some((call) => call.method === "DELETE")).toBe(false);
  });

  test("a VM whose /workspace could not be made is deleted", async () => {
    const { calls, provider } = fakeQuietRobot((call) => {
      if (call.path === "/executions/exe_1/output") return { events: [["stderr", { data: "mount: denied", offset: 13 }], done(32)] };
      return commands(call) ?? { json: sandbox("running") };
    });
    await expect(provider.create({ key: "vm-1", labels: {} } as never)).rejects.toThrow("mount: denied");
    expect(calls.at(-1)).toMatchObject({ method: "DELETE", path: "/sandboxes/sbx_1" });
  });

  test("the hosts a VM may reach go with its create, and one that does not confirm them is deleted", async () => {
    const answer = (egress: unknown) => fakeQuietRobot((call) => commands(call) ?? { json: sandbox("running", { egress }) });
    const create = { key: "vm-1", labels: {}, network: { allow: ["github.com"] } } as never;
    const good = answer({ mode: "allowlist", allow: ["github.com"] });
    await good.provider.create(create);
    expect(JSON.parse(good.calls[0]!.body).egress).toEqual({ mode: "allowlist", allow: ["github.com"], deny: [] });
    for (const egress of [{ mode: "open", allow: [] }, { mode: "allowlist", allow: ["github.com", "pypi.org"] }]) {
      const bad = answer(egress);
      await expect(bad.provider.create(create)).rejects.toThrow("did not confirm");
      expect(bad.calls.at(-1)!.method).toBe("DELETE");
    }
    expect(await answer({ mode: "open", allow: [] }).provider.hosts("sbx_1")).toBeNull();
    expect(await answer({ mode: "deny", allow: ["left.over"] }).provider.hosts("sbx_1")).toEqual([]);
  });

  test("states: only a running VM counts as running, and a stopped one is gone", async () => {
    const at = (status: string) => fakeQuietRobot(() => ({ json: sandbox(status) })).provider.connect("sbx_1");
    for (const status of ["starting", "pausing", "paused", "archived"]) expect((await at(status)).state).toBe("paused");
    expect((await at("running")).state).toBe("running");
    expect((await at("error")).state).toBe("stopped");
    await expect(at("stopped")).rejects.toMatchObject({ code: "not_found" });
  });

  test("a list that is cut short is refused rather than read as VMs being gone", async () => {
    const { calls, provider } = fakeQuietRobot(() => ({ json: { sandboxes: [sandbox("paused")], more: true } }));
    await expect(provider.list({ vmbridge: "b1" })).rejects.toThrow("at most 500");
    expect(calls[0]!.query.getAll("metadata")).toEqual(["vmbridge=b1"]);
  });

  test("a wake gives the VM its full hour again, and makes /workspace again only when its memory was not kept", async () => {
    for (const memoryKept of [true, false]) {
      const { calls, provider } = fakeQuietRobot((call) => commands(call) ?? { json: sandbox("running", { memoryKept }) });
      await provider.resume("sbx_1");
      expect(calls.some((call) => call.path.endsWith("/exec"))).toBe(!memoryKept);
      await provider.extend("sbx_1");
      expect(calls.at(-1)).toMatchObject({ method: "POST", path: "/sandboxes/sbx_1/timeout", body: '{"timeoutSec":3600}' });
    }
  });

  test("a wake looks at the VM once, and asks for no more time when it has its full hour", async () => {
    for (const minutes of [60, 5]) {
      const expiresAt = new Date(Date.now() + minutes * 60_000).toISOString();
      const { calls, provider } = fakeQuietRobot((call) => ({ json: sandbox(call.method === "GET" ? "paused" : "running", { memoryKept: true, expiresAt }) }));
      const box = await sdkDriver({ id: "quietrobot", provider, sleep: "pause" }).wake({ sandboxId: "sbx_1", checkpoint: null } as never);
      await provider.awake(box.id);
      expect(calls.map((call) => `${call.method} ${call.path.slice(16)}`)).toEqual(["GET ", "POST /resume", ...(minutes === 60 ? [] : ["POST /timeout"])]);
    }
  });

  test("a VM whose create lost its answer is prepared when it is found again, and one that sleeps is not woken for it", async () => {
    for (const status of ["running", "paused"]) {
      const { calls, provider } = fakeQuietRobot((call) => commands(call) ?? { json: { sandboxes: [sandbox(status, { metadata: { "sandbox-sdk-key": "vm1" } })] } });
      await provider.find("vm1");
      expect(calls.some((call) => call.path.endsWith("/exec") && call.body.includes("mount --bind"))).toBe(status === "running");
    }
  });

  test("a VM that a failed wake started goes back to sleep, and one that was already running stays up", async () => {
    const paused = (calls: Call[]) => calls.filter((call) => call.path.endsWith("/pause")).length;
    const failing = (broken: string, answer: Answer, { status = "paused", memoryKept = true } = {}) =>
      fakeQuietRobot((call) => (call.path.endsWith(broken) ? answer : commands(call) ?? { json: sandbox(call.method === "GET" ? status : "running", { memoryKept }) }));
    const wake = async ({ provider }: ReturnType<typeof fakeQuietRobot>) => {
      const box = await sdkDriver({ id: "quietrobot", provider, sleep: "pause" }).wake({ sandboxId: "sbx_1", checkpoint: null } as never);
      await provider.awake(box.id);
    };
    const error = refused(500, "internal");
    for (const fake of [failing("/exec", error, { memoryKept: false }), failing("/timeout", error), failing("/resume", { lost: true })]) {
      await expect(wake(fake)).rejects.toBeInstanceOf(Error);
      expect(paused(fake.calls)).toBe(1);
    }
    // The pause fails too, and the error says so.
    let status = "paused";
    const stuck = fakeQuietRobot((call) => {
      if (call.path.endsWith("/resume")) status = "running";
      return /pause$|timeout$/.test(call.path) ? error : { json: sandbox(status, { memoryKept: true }) };
    });
    await expect(wake(stuck)).rejects.toThrow(/could not be put back to sleep/);
    // Refused, so it never started.
    const refusedWake = failing("/resume", refused(503, "capacity"));
    await expect(wake(refusedWake)).rejects.toBeInstanceOf(Error);
    expect(paused(refusedWake.calls)).toBe(0);
    // Agents may be at work there.
    const running = failing("/timeout", error, { status: "running" });
    await expect(wake(running)).rejects.toBeInstanceOf(Error);
    expect(paused(running.calls)).toBe(0);
  });

  test("a pause waits for a command that is just ending, and one whose answer was lost is looked up", async () => {
    let busy = 1;
    const waits = fakeQuietRobot((call) => (call.path.endsWith("/pause") && busy-- > 0 ? refused(409, "busy") : { json: sandbox("paused") }));
    await waits.provider.pause("sbx_1");
    expect(waits.calls.map((call) => call.path)).toEqual(["/sandboxes/sbx_1/pause", "/sandboxes/sbx_1/pause"]);

    const after = (pause: Answer, status: string) => fakeQuietRobot((call) => (call.path.endsWith("/pause") ? pause : { json: sandbox(status) })).provider.pause("sbx_1");
    await after({ lost: true }, "paused");
    await after(refused(524, "http_error"), "archived");
    await expect(after({ lost: true }, "running")).rejects.toMatchObject({ code: "unavailable" });
    await expect(after(refused(409, "files_unreadable"), "paused")).rejects.toThrow("own words");
  });
});

describe("Quiet Robot commands", () => {
  test("a command runs in the background, and its output is read as it comes", async () => {
    const { calls, provider } = fakeQuietRobot((call) =>
      call.path.endsWith("/output")
        ? { events: [["start", {}], ["stdout", { data: "hi\n", offset: 3 }], ["stderr", { data: "oh\n", offset: 3 }], done(3)] }
        : { json: execution("running") },
    );
    const { result, chunks } = await run(provider, { stdin: "in", env: { A: "1" } });
    expect(result).toEqual({ exitCode: 3, timedOut: false });
    expect(chunks).toEqual([{ stream: "stdout", text: "hi\n" }, { stream: "stderr", text: "oh\n" }]);
    expect(JSON.parse(calls[0]!.body)).toEqual({ cmd: expect.stringMatching(/^\[ ! -e \S+ \] \|\| exit 125\necho hi$/), cwd: "/workspace", env: { A: "1" }, stdin: "in", stream: true, sudo: "keep", timeoutMs: 120_000 });
    // One that may take longer than Quiet Robot streams for.
    await run(provider, { timeoutMs: 0 });
    expect(JSON.parse(calls.at(-2)!.body)).toMatchObject({ background: true, timeoutMs: 86_400_000 });
  });

  test("a start that answers with the output needs one request, and one that breaks off is read on", async () => {
    const start: [string, unknown] = ["start", execution("running")];
    const whole = fakeQuietRobot(() => ({ events: [start, ["stdout", { data: "hi", offset: 2 }], done(0)] }));
    const { result, chunks } = await run(whole.provider);
    expect(result).toEqual({ exitCode: 0, timedOut: false });
    expect(chunks).toEqual([{ stream: "stdout", text: "hi" }]);
    expect(whole.calls).toHaveLength(1);

    const broken = fakeQuietRobot((call) => ({ events: call.path.endsWith("/exec") ? [start, ["stdout", { data: "hi", offset: 2 }]] : [done(0)] }));
    expect((await run(broken.provider)).chunks).toHaveLength(1);
    expect(broken.calls[1]).toMatchObject({ path: "/executions/exe_1/output" });
    expect(broken.calls[1]!.query.get("out")).toBe("2");
  });

  test("a stream that breaks off goes on where it was", async () => {
    let streams = 0;
    const { calls, provider } = fakeQuietRobot((call) => {
      if (!call.path.endsWith("/output")) return { json: execution("running") };
      return streams++ === 0 ? { events: [["stdout", { data: "one", offset: 3 }]] } : { events: [["stdout", { data: "two", offset: 6 }], done(0)] };
    });
    const { chunks } = await run(provider);
    expect(chunks.map((chunk) => chunk.text).join("")).toBe("onetwo");
    expect(calls.at(-1)!.query.get("out")).toBe("3");
  });

  test("a start whose answer was lost is not run twice", async () => {
    let starts = 0;
    const { calls, provider } = fakeQuietRobot((call) => {
      if (call.path.endsWith("/output")) return { events: [done(0)] };
      if (call.path.endsWith("/exec")) return starts++ === 0 ? { lost: true } : refused(409, "idempotency_replay_not_stored", { executionId: "exe_1" });
      return { json: execution("running") };
    });
    expect((await run(provider, { timeoutMs: 0 })).result.exitCode).toBe(0);
    const sent = calls.filter((call) => call.path.endsWith("/exec")).map((call) => call.headers.get("idempotency-key"));
    expect(sent).toHaveLength(2);
    expect(sent[0]).toBe(sent[1]!);

    // One that began only after it was withdrawn did nothing, and its exit code is not the command's.
    let cmd = "";
    const late = fakeQuietRobot((call) => {
      if (call.path.endsWith("/output")) return { events: [done(125)] };
      if (call.path.endsWith("/executions")) return { json: { executions: [{ ...execution("running"), cmd }] } };
      if (!call.path.endsWith("/exec")) return {};
      cmd = (JSON.parse(call.body) as { cmd: string }).cmd;
      return { lost: true };
    });
    expect(await run(late.provider).then(() => null, (cause: unknown) => cause)).toMatchObject({ code: "unavailable" });

    // One that was to answer with its output is looked up, and only started again when it is not there.
    for (const began of [true, false]) {
      const cmds: string[] = [];
      const lost = fakeQuietRobot((call) => {
        if (call.path.endsWith("/output")) return { events: [done(0)] };
        if (call.path.endsWith("/executions")) return { json: { executions: began ? [{ ...execution("running"), cmd: cmds[0] }] : [] } };
        if (!call.path.endsWith("/exec")) return {};
        cmds.push((JSON.parse(call.body) as { cmd: string }).cmd);
        return cmds.length === 1 ? { lost: true } : { json: execution("running") };
      });
      expect((await run(lost.provider)).result.exitCode).toBe(0);
      expect(cmds).toHaveLength(began ? 1 : 2);
      const mark = lost.calls.find((call) => call.method === "PUT")!.query.get("path")!;
      expect(cmds[0]).toContain(mark);
      if (!began) expect(cmds[1]).not.toContain(mark);
    }
  });

  test("a timeout and a cancel kill the command", async () => {
    const stopped = async (input: Partial<ExecInput>) => {
      // The output never ends, as with something the command left running.
      const { calls, provider } = fakeQuietRobot((call) => (call.path.endsWith("/output") ? { open: true } : { json: execution("running") }));
      const { result } = await run(provider, input);
      expect(result).toEqual({ exitCode: null, timedOut: true });
      expect(calls.find((call) => call.path.endsWith("/kill"))!.body).toBe('{"signal":"KILL"}');
    };
    await Promise.all([stopped({ timeoutMs: 30 }), stopped({ signal: AbortSignal.timeout(30) })]);
  });

  test("lost output, a held command and one the VM dropped are errors, never a result", async () => {
    const ends = (events: [string, unknown][]) =>
      run(fakeQuietRobot((call) => (call.path.endsWith("/output") ? { events } : { json: execution("running", { stderr: "the VM went away" }) })).provider);
    await expect(ends([["missed", { bytes: 9 }], done(0)])).rejects.toThrow("9 bytes of it are lost");
    await expect(ends([done(null, { status: "failed" })])).rejects.toThrow("the VM went away");
  });

  test("a command held for approval is given up for good: approved later, it does nothing", async () => {
    const waits = { status: 202, json: execution("pending_approval", { approval: { reason: "Privilege escalation" } }) };
    for (const [writes, advice] of [[{}, "Approving this one now does nothing"], [refused(500, "internal"), "deny it at https://quietrobot.ai/app/dashboard/approvals"]] as const) {
      const held = fakeQuietRobot((call) => (call.method === "PUT" ? writes : waits));
      await expect(run(held.provider)).rejects.toThrow("Privilege escalation");
      const { cmd } = JSON.parse(held.calls[0]!.body) as { cmd: string };
      const mark = held.calls.find((call) => call.method === "PUT")!.query.get("path")!;
      expect(cmd).toBe(`[ ! -e ${mark} ] || exit 125\necho hi`);
      await expect(held.provider.files.mkdir("sbx_1", "/workspace/a")).rejects.toThrow(advice);
    }
  });

  test("a start whose answer never comes is withdrawn before the error, and killed where it did begin", async () => {
    const lost = (rest: (call: Call) => Answer) => fakeQuietRobot((call) => (call.path.endsWith("/exec") ? { lost: true } : rest(call)));
    let cmd = "";
    const { calls, provider } = lost((call) => {
      if (!call.path.endsWith("/executions")) return {};
      cmd = (JSON.parse(calls[0]!.body) as { cmd: string }).cmd;
      return { json: { executions: [{ ...execution("running"), cmd }, { ...execution("running"), id: "exe_other", cmd: "sleep 9" }] } };
    });
    const error = await run(provider, { timeoutMs: 0 }).then(() => null, (cause: unknown) => cause as Error);
    expect(error).toMatchObject({ code: "unavailable" });
    expect(error!.message).not.toContain("may still run");
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      ...Array<string>(3).fill("POST /sandboxes/sbx_1/exec"),
      "PUT /sandboxes/sbx_1/files",
      "GET /sandboxes/sbx_1/executions",
      "POST /executions/exe_1/kill",
    ]);
    const mark = calls[3]!.query.get("path")!;
    expect(cmd).toContain(mark);

    // The guard itself, in a real shell: it runs without its mark, and not with it.
    const file = join(mkdtempSync(join(tmpdir(), "vmbridge-mark-")), "mark");
    const inShell = () => Bun.spawnSync(["bash", "-c", cmd.replaceAll(mark, file)]);
    expect(inShell().stdout.toString()).toBe("hi\n");
    writeFileSync(file, "");
    expect(inShell()).toMatchObject({ exitCode: 125 });
    expect(inShell().stdout.toString()).toBe("");

    for (const broken of ["/files", "/executions"]) {
      const unsure = lost((call) => (call.path.endsWith(broken) ? refused(500, "internal") : { json: { executions: [] } }));
      await expect(run(unsure.provider)).rejects.toThrow("may still run");
    }
    // Refused, so there is nothing to withdraw.
    const never = fakeQuietRobot(() => refused(403, "plan_limit"));
    await expect(run(never.provider)).rejects.toThrow("own words");
    expect(never.calls).toHaveLength(1);
  }, 30_000);

  test("a command whose output can not be read is killed before the error", async () => {
    const unreadable = (kill: Answer) =>
      fakeQuietRobot((call) => (call.path.endsWith("/output") ? refused(404, "not_found") : call.path.endsWith("/kill") ? kill : { json: execution("running") }));
    for (const kill of [{}, refused(409, "not_running")]) {
      const { calls, provider } = unreadable(kill);
      const error = await run(provider).then(() => null, (cause: unknown) => cause as Error);
      expect(error!.message).toBe("Quiet Robot: Quiet Robot's own words.");
      expect(calls.at(-1)).toMatchObject({ method: "POST", path: "/executions/exe_1/kill", body: '{"signal":"KILL"}' });
    }
    await expect(run(unreadable(refused(500, "internal")).provider)).rejects.toThrow("may still run");
  });

  test("a cancel or a timeout while a long stdin goes up starts nothing and leaves no file", async () => {
    for (const how of ["cancel", "timeout", "cancel as it ends"]) {
      const cancel = new AbortController();
      const { calls, provider } = fakeQuietRobot((call) => {
        if (call.method !== "PUT") return commands(call) ?? {};
        if (how.startsWith("cancel")) queueMicrotask(() => cancel.abort());
        return how === "cancel as it ends" ? {} : { open: true };
      });
      const { result } = await run(provider, { stdin: "x".repeat(1_000_000), signal: cancel.signal, timeoutMs: how === "timeout" ? 30 : 60_000 });
      expect(result).toEqual({ exitCode: null, timedOut: true });
      expect(calls.map((call) => call.method)).toEqual(["PUT", "DELETE"]);
      expect(calls[1]!.query.get("path")).toBe(calls[0]!.query.get("path"));
    }
  });

  test("a long stdin goes up as a file", async () => {
    const { calls, provider } = fakeQuietRobot((call) => commands(call) ?? {});
    await run(provider, { stdin: "x".repeat(1_000_000) });
    expect(calls[0]).toMatchObject({ method: "PUT", path: "/sandboxes/sbx_1/files" });
    const body = JSON.parse(calls[1]!.body) as { cmd: string; stdin?: string };
    expect(body.cmd).toContain(`\nexec < ${calls[0]!.query.get("path")}`);
    expect(body.stdin).toBeUndefined();
    // Half as long, and as long as that once it is JSON.
    await run(provider, { stdin: "\\".repeat(500_000) });
    expect(calls.filter((call) => call.method === "PUT")).toHaveLength(2);
  });
});

describe("Quiet Robot files and previews", () => {
  test("files in /workspace are asked for by the folder behind it, and a long one goes up in parts", async () => {
    const { calls, provider } = fakeQuietRobot((call) =>
      call.path.endsWith("/list") ? { json: { entries: [{ path: "/home/sandbox/.workspace/a/b", type: "dir", size: 0, modified: "2026-12-26T10:00:00Z" }] } } : {},
    );
    await provider.files.write("sbx_1", "/workspace/a/big", new Uint8Array(9 * 1024 * 1024));
    expect(calls.map((call) => [call.query.get("path"), call.query.get("offset")])).toEqual([
      ["/home/sandbox/.workspace/a/big", "0"],
      ["/home/sandbox/.workspace/a/big", String(8 * 1024 * 1024)],
    ]);
    expect(await provider.files.list!("sbx_1", "/workspace/a")).toMatchObject([{ path: "/workspace/a/b", type: "directory" }]);
    await provider.files.write("sbx_1", "/workspaces/x", new Uint8Array(1));
    expect(calls.at(-1)!.query.get("path")).toBe("/workspaces/x");
  });

  test("a link into /workspace is read at its real path, and a missing file is a missing file", async () => {
    const { calls, provider } = fakeQuietRobot((call) => {
      if (call.path.endsWith("/exec")) {
        const { env } = JSON.parse(call.body) as { env: Record<string, string> };
        return { json: execution("completed", env.VMBRIDGE_PATH === "/workspace/link" ? { exitCode: 0, stdout: "/workspace/real" } : { exitCode: 0, stdout: "" }) };
      }
      return call.query.get("path")!.endsWith("/real") ? { json: "ok" } : refused(404, "file_error");
    });
    expect(new TextDecoder().decode(await provider.files.read("sbx_1", "/workspace/link"))).toBe('"ok"');
    expect(calls.at(-1)!.query.get("path")).toBe("/home/sandbox/.workspace/real");
    await expect(provider.files.read("sbx_1", "/workspace/none")).rejects.toMatchObject({ code: "file_not_found" });
  });

  test("ports opened at once keep each other, stay private and are asked for once", async () => {
    let ports: { port: number; access: string }[] = [{ port: 8000, access: "public" }];
    const shown = () => ports.map((entry) => ({ ...entry, url: `https://${entry.port}.example`, token: entry.access === "private" ? `t${entry.port}` : null, expiresAt: null, expired: false }));
    const { calls, provider } = fakeQuietRobot((call) => {
      if (call.method === "PUT") ports = (JSON.parse(call.body) as { ports: typeof ports }).ports.map(({ port, access }) => ({ port, access }));
      return { json: { ports: shown() } };
    });
    const [first, second] = await Promise.all([provider.previewUrl("sbx_1", 3773), provider.previewUrl("sbx_1", 4096)]);
    expect(first).toEqual({ url: "https://3773.example", headers: { "X-QR-Preview-Token": "t3773" } });
    expect(second.headers).toEqual({ "X-QR-Preview-Token": "t4096" });
    expect(ports).toEqual([{ port: 8000, access: "public" }, { port: 3773, access: "private" }, { port: 4096, access: "private" }]);
    const before = calls.length;
    await provider.previewUrl("sbx_1", 3773);
    expect(calls).toHaveLength(before);

    // One that is already public would let anyone reach T3.
    expect((await provider.previewUrl("sbx_1", 8000)).headers).toEqual({ "X-QR-Preview-Token": "t8000" });
    expect(ports.find((entry) => entry.port === 8000)!.access).toBe("private");
    const stays = fakeQuietRobot(() => ({ json: { ports: [{ port: 3773, access: "public", url: "https://3773.example", token: null, expiresAt: null, expired: false }] } }));
    await expect(stays.provider.previewUrl("sbx_1", 3773)).rejects.toThrow("as a private one");
  });
});

describe("Quiet Robot refusals", () => {
  test("each says what to do, and capacity and limits are told apart", async () => {
    const error = async (answer: Answer) => fakeQuietRobot(() => answer).provider.connect("sbx_1").then(() => null, (cause: unknown) => cause as Error & { code: string });
    expect(await error(refused(401, "unauthorized"))).toMatchObject({ code: "auth", message: expect.stringContaining("app/dashboard/keys") });
    expect(await error(refused(403, "insufficient_scope"))).toMatchObject({ code: "auth", message: expect.stringContaining("can only read") });
    expect(await error(refused(403, "plan_limit"))).toMatchObject({ code: "quota", message: expect.stringContaining("own words") });
    expect(await error(refused(404, "not_found"))).toMatchObject({ code: "not_found" });
    expect(isNoCapacity(await error(refused(503, "capacity")))).toBe(true);
  });

  test("a rate limit waits as long as it is told", async () => {
    let limited = true;
    const { calls, provider } = fakeQuietRobot(() => {
      if (!limited) return { json: sandbox("running") };
      limited = false;
      return { ...refused(429, "rate_limited"), headers: { "retry-after": "0" } };
    });
    expect((await provider.connect("sbx_1")).state).toBe("running");
    expect(calls).toHaveLength(2);
  });

  test("the key check passes on a sandbox that does not exist, and refuses a key that can only read", async () => {
    await fakeQuietRobot(() => refused(404, "not_found")).provider.verify();
    await expect(fakeQuietRobot(() => refused(403, "insufficient_scope")).provider.verify()).rejects.toThrow("full access");
  });
});
