import { SandboxError, type ErrorCode } from "@opencoredev/sandbox-sdk";
import type { CreateInput, ExecInput, ExecResult, FileInfo, Preview, Provider, SandboxInfo } from "@opencoredev/sandbox-sdk/provider";
import { sleep } from "../runtime.ts";
import { openCodeDir, quote, root, setupStampPath } from "../vm/runtime.ts";
import { boxName } from "./cubicle-native.ts";
import { noCapacity } from "./types.ts";

/**
 * Quiet Robot (quietrobot.ai/sandboxes) through its HTTP API, which only needs `fetch`, so the same driver runs on Bun
 * and on Cloudflare Workers. A sandbox is a VM from the `base` template. Commands and files run as the `sandbox` user,
 * and `sudo` works in the commands VM Bridge sends and in what they leave running.
 */

const api = "https://api.quietrobot.ai/api/v1";
const dashboard = "https://quietrobot.ai/app/dashboard";
const keyLabel = "sandbox-sdk-key";

/** The SDK's folder, and the one in the home folder that is mounted there (see `mountWorkspace`). */
const workspace = "/workspace";
const kept = "/home/sandbox/.workspace";
/** A file here for each command that was held for approval and given up (see `start`). In the home folder, which a long sleep keeps. */
const withdrawnDir = "/home/sandbox/.vmbridge-withdrawn";

/**
 * What setup and T3 download, most of 2.5 GB, is linked to a folder outside the home folder: Quiet Robot saves the whole
 * home folder at every pause, which took 100 seconds with these in it.
 */
const toolsDir = "/opt/vmbridge";
const tools = { npm: `${root}/npm`, t3: `${root}/t3-home/runtime`, opencode: `${openCodeDir}/cli` };

/**
 * Mounts /workspace and links the tools' folders, where that is not done yet. Without the stamp, setup downloads the
 * tools again on a VM whose disk was not kept.
 */
const workspaceScript = `set -e
mountpoint -q ${workspace} || { mkdir -p ${kept}; sudo -n mkdir -p ${workspace}; sudo -n mount --bind ${kept} ${workspace}; }
[ ! -d ${toolsDir} ] || exit 0
sudo -n install -d -o "$(id -un)" ${toolsDir}.new
rm -f ${setupStampPath}
link() { mkdir -p "${toolsDir}.new/$1" "$(dirname "$2")"; [ -d "$2" ] || ln -sfn "${toolsDir}/$1" "$2"; }
${Object.entries(tools).map(([name, path]) => `link ${name} ${quote(path)}`).join("\n")}
sudo -n mv ${toolsDir}.new ${toolsDir}`;

/** Quiet Robot pauses a VM this long after it starts, wakes or is extended. The free plan allows no longer. */
const sessionSeconds = 60 * 60;
/**
 * How long a sleeping VM keeps its memory and whole disk, where Quiet Robot's own default is a day. After that it keeps
 * its home folder. Not longer, as until then its memory and disk count against what the plan keeps paused.
 */
const keepAsleepSeconds = 7 * 24 * 60 * 60;
/** The largest part of a file one request may write. */
const filePartBytes = 8 * 1024 * 1024;
/** stdin up to this many bytes, as JSON, goes with the command, which takes 1 MB. More goes up as a file. */
const inlineStdinBytes = 900_000;
/** How much longer than VM Bridge's own timeout Quiet Robot's is, so it only ends a command when VM Bridge is gone. */
const timeoutMarginMs = 60_000;
/** Quiet Robot's longest command. */
const maxCommandMs = 24 * 60 * 60_000;
/** Its longest command that answers with its output. */
const maxStreamedMs = 60 * 60_000;
/** One look at a VM answers what is asked about it at the same moment, as a wake does twice. */
const sameMomentMs = 250;
const requestMs = 60_000;
/** How long one try to stop or withdraw a command may take. */
const stopRequestMs = 15_000;
/** Starting, pausing and waking a VM, and moving a file. */
const slowRequestMs = 5 * 60_000;
/** How long a request that Quiet Robot asks to send again is tried. */
const retryMs = 60_000;
/** An output stream says something every few seconds. One silent for this long is opened again. */
const streamIdleMs = 45_000;
/** How long a pause waits for a command that is just ending. */
const busyMs = 30_000;

/** A sandbox as the API gives it, as far as the driver reads it. */
interface Sandbox {
  id: string;
  status: "starting" | "running" | "pausing" | "paused" | "archived" | "stopped" | "error";
  egress: { mode: "open" | "allowlist" | "deny"; allow: string[] };
  /** After a wake: false when it started again from its saved files. */
  memoryKept: boolean | null;
  metadata: Record<string, string> | null;
  createdAt: string;
  /** When it pauses. Null: never by itself. */
  expiresAt?: string | null;
}

interface Execution {
  id: string;
  cmd?: string;
  status: "pending_approval" | "running" | "completed" | "denied" | "failed";
  exitCode: number | null;
  stdout: string | null;
  stderr: string | null;
  approval: { reason?: string } | null;
}

interface Port {
  port: number;
  access: "private" | "public";
  name?: string;
  url: string;
  token?: string | null;
  expiresAt: string | null;
  expired: boolean;
}

interface Entry {
  path: string;
  type: string;
  size: number;
  modified: string;
}

interface Settings {
  region?: string;
  /** For tests: another `fetch`, and a shorter wait for a killed command to report its end. */
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  settleMs?: number;
}

/** What Quiet Robot refused, before it is turned into the SDK's error. */
class Refusal extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly retryAfterMs?: number, readonly executionId?: string) {
    super(message);
  }
}

const fail = (message: string, code: ErrorCode, sandboxId?: string, retryable = false) =>
  new SandboxError(message, { code, provider: "quietrobot", sandboxId, retryable });

/** Refusals that say nothing was done and to send the same request again shortly. */
const passing = new Set(["rate_limited", "waking", "host_busy", "resume_unavailable", "idempotency_in_progress"]);

/** Whether a refusal says for certain that nothing was done. A lost answer, or an error on the way, does not. */
const refusedOutright = (cause: unknown) =>
  cause instanceof Refusal && cause.code !== "idempotency_in_progress" && (cause.status < 500 || cause.code === "capacity" || passing.has(cause.code));

function refusalCode({ status, code }: Refusal): ErrorCode {
  if (code === "file_error" || code === "agent_error") return status === 404 ? "file_not_found" : "provider";
  if (code === "paused_storage_full" || code === "plan_limit" || code === "account_suspended") return "quota";
  if (status === 401 || status === 403) return "auth";
  if (status === 402 || status === 429) return "quota";
  if (status === 404) return "not_found";
  // Every conflict, such as a sandbox that is still pausing. `sdkDriver` tries a wake again on this code.
  if (status === 400 || status === 409 || status === 413 || status === 422) return "invalid_argument";
  if (status === 503) return "unavailable";
  if (status === 504) return "timeout";
  return "provider";
}

function refusalText({ status, code, message }: Refusal) {
  if (status === 401) return `Quiet Robot refused the API key. Check it, or create a new one at ${dashboard}/keys.`;
  if (code === "insufficient_scope") return `This Quiet Robot API key can only read. Create one with full access at ${dashboard}/keys.`;
  // Quiet Robot's own words name the limit, the plan or the file.
  return `Quiet Robot: ${message.replaceAll(kept, workspace)}`;
}

function mapError(cause: unknown, sandboxId?: string): SandboxError {
  if (cause instanceof SandboxError) return cause;
  if (cause instanceof Refusal) {
    if (cause.code === "capacity") return noCapacity("Quiet Robot has no room for this VM right now.", "quietrobot", sandboxId);
    return fail(refusalText(cause), refusalCode(cause), sandboxId, passing.has(cause.code));
  }
  if (cause instanceof Error && cause.name === "TimeoutError") return fail("Quiet Robot took too long to answer.", "timeout", sandboxId, true);
  if (cause instanceof Error && cause.name === "AbortError") return fail("The Quiet Robot request was aborted.", "aborted", sandboxId);
  return fail(`Quiet Robot could not be reached: ${cause instanceof Error ? cause.message : "unknown error"}`, "unavailable", sandboxId, true);
}

async function call<T>(sandboxId: string | undefined, action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (cause) {
    throw mapError(cause, sandboxId);
  }
}

/** Only `running` counts as running: VM Bridge connects to a VM it sees running, and one that is starting may not answer. */
const sandboxState = ({ status }: Sandbox): SandboxInfo["state"] => (status === "running" ? "running" : status === "error" ? "stopped" : "paused");

function sandboxInfo(sandbox: Sandbox): SandboxInfo {
  const { [keyLabel]: key, ...labels } = sandbox.metadata ?? {};
  return { id: sandbox.id, key, labels, state: sandboxState(sandbox), createdAt: Date.parse(sandbox.createdAt) };
}

function sandboxSize(size: CreateInput["size"]) {
  if (size === undefined) return {};
  if (typeof size === "string") {
    const cpus = { small: 1, medium: 2, large: 4 }[size];
    return { cpus, memoryMb: cpus * 2048 };
  }
  return { cpus: size.cpu, memoryMb: size.memoryMb, diskGb: size.diskGb };
}

function egress(network: CreateInput["network"]) {
  if (network === undefined || network === "all") return undefined;
  // An empty list would get Quiet Robot's usual package sites.
  if (network === "none" || network.allow.length === 0) return { mode: "deny" };
  return { mode: "allowlist", allow: network.allow, deny: [] };
}

/** The hosts a sandbox may reach. Null: any. */
const reachable = ({ egress }: Sandbox) => (egress.mode === "open" ? null : egress.mode === "deny" ? [] : egress.allow);

/** Quiet Robot's file API does not see the mount at /workspace, so it is given the folder behind it. */
const behind = (path: string) => (path === workspace || path.startsWith(`${workspace}/`) ? kept + path.slice(workspace.length) : path);
const shown = (path: string) => (path === kept || path.startsWith(`${kept}/`) ? workspace + path.slice(kept.length) : path);

/** The events of a server-sent event stream. */
async function* events(body: ReadableStream<Uint8Array>, alive: () => void): AsyncGenerator<{ event: string; data: string }> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      alive();
      text += decoder.decode(value, { stream: true });
      for (let end = text.indexOf("\n\n"); end >= 0; end = text.indexOf("\n\n")) {
        const lines = text.slice(0, end).split("\n");
        text = text.slice(end + 2);
        const field = (name: string) => lines.find((line) => line.startsWith(`${name}: `))?.slice(name.length + 2);
        const event = field("event");
        if (event) yield { event, data: field("data") ?? "{}" };
      }
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
}

type Events = AsyncGenerator<{ event: string; data: string }>;

/** The rest of a stream that is open already, until `signal`. */
async function* until(stream: Events, signal: AbortSignal, alive: () => void): Events {
  const over = new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  over.catch(() => {});
  for (;;) {
    const next = await Promise.race([stream.next(), over]);
    if (next.done) return;
    alive();
    yield next.value;
  }
}

export function quietRobotNative(apiKey: () => string, { region, fetch: send = (url, init) => fetch(url, init), settleMs = 5_000 }: Settings = {}) {
  // Each port's address and token stay the same until the user changes them, so they are asked for once per wake.
  const previews = new Map<string, Promise<Preview>>();
  /** The last change to each sandbox's ports: a change sends the whole list, so two at once would drop one's port. */
  const changing = new Map<string, Promise<unknown>>();
  let previewKey: string | undefined;
  const forget = (id: string) => {
    seen.delete(id);
    for (const name of previews.keys()) if (name.startsWith(`${id}:`)) previews.delete(name);
  };

  interface Options {
    json?: unknown;
    bytes?: Uint8Array;
    query?: Record<string, string>;
    /** Makes a POST safe to send again after a lost answer. */
    once?: string;
    /** A POST that changes nothing more when it is sent again. */
    repeatable?: boolean;
    timeoutMs?: number;
    signal?: AbortSignal;
    accept?: string;
    /** `timeoutMs` is for the start of the answer only, and its body may take as long as it does. */
    streamed?: boolean;
  }

  async function request(method: string, path: string, { json, bytes, query, once, repeatable = method !== "POST" || once !== undefined, timeoutMs = requestMs, signal, accept, streamed }: Options = {}): Promise<Response> {
    const url = `${api}${path}${query ? `?${new URLSearchParams(query)}` : ""}`;
    const headers: Record<string, string> = { authorization: `Bearer ${apiKey()}` };
    if (accept) headers.accept = accept;
    if (once) headers["idempotency-key"] = once;
    if (json !== undefined) headers["content-type"] = "application/json";
    if (bytes) headers["content-type"] = "application/octet-stream";
    const deadline = Date.now() + retryMs;
    for (let attempt = 1; ; attempt++) {
      let waitMs = 500 * attempt;
      try {
        const answered = new AbortController();
        const timer = streamed ? setTimeout(() => answered.abort(new DOMException("No answer.", "TimeoutError")), timeoutMs) : undefined;
        const limit = streamed ? answered.signal : AbortSignal.timeout(timeoutMs);
        const response = await send(url, {
          method,
          headers,
          body: bytes ? (bytes as Uint8Array<ArrayBuffer>) : json === undefined ? undefined : JSON.stringify(json),
          signal: signal ? AbortSignal.any([signal, limit]) : limit,
        }).finally(() => clearTimeout(timer));
        if (response.ok) return response;
        const { error } = ((await response.json().catch(() => null)) ?? {}) as { error?: { code?: string; message?: string; executionId?: string } };
        const after = Number(response.headers.get("retry-after") ?? Number.NaN);
        throw new Refusal(response.status, error?.code ?? "http_error", error?.message ?? `HTTP ${response.status}`, Number.isFinite(after) ? after * 1000 : undefined, error?.executionId);
      } catch (cause) {
        if (signal?.aborted) throw cause;
        if (cause instanceof Refusal) {
          if (!passing.has(cause.code)) throw cause;
          waitMs = cause.retryAfterMs ?? waitMs;
        } else if (!repeatable || attempt >= 3) throw cause;
        if (Date.now() + waitMs >= deadline) throw cause;
      }
      await sleep(waitMs);
    }
  }

  const ask = async <T>(method: string, path: string, options?: Options) => (await (await request(method, path, options)).json()) as T;
  const at = (id: string, rest = "") => `/sandboxes/${encodeURIComponent(id)}${rest}`;
  const seen = new Map<string, { sandbox: Sandbox; at: number }>();
  const saw = (sandbox: Sandbox) => {
    seen.set(sandbox.id, { sandbox, at: Date.now() });
    return sandbox;
  };
  const read = async (id: string) => saw(await ask<Sandbox>("GET", at(id)));
  const justSeen = (id: string) => {
    const last = seen.get(id);
    return last && Date.now() - last.at < sameMomentMs ? last.sandbox : undefined;
  };

  /**
   * Reads a command's output until it ends, from where it was after a stream that broke off. `finished` stops it, as
   * something the command started in a session of its own can keep the output open after a kill.
   */
  async function follow(execution: string, onChunk: ExecInput["onChunk"], finished: AbortSignal, first?: Events) {
    const offset = { stdout: 0, stderr: 0 };
    let missed = 0;
    let broken = 0;
    for (;;) {
      const idle = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const alive = () => {
        clearTimeout(timer);
        timer = setTimeout(() => idle.abort(), streamIdleMs);
      };
      const before = offset.stdout + offset.stderr;
      try {
        alive();
        const opened = first;
        first = undefined;
        const { body } = opened ? { body: null } : await request("GET", `/executions/${execution}/output`, {
          query: { stream: "1", out: String(offset.stdout), err: String(offset.stderr) },
          accept: "text/event-stream",
          timeoutMs: maxCommandMs,
          signal: AbortSignal.any([finished, idle.signal]),
        });
        for await (const { event, data } of opened ? until(opened, AbortSignal.any([finished, idle.signal]), alive) : events(body!, alive)) {
          const value = JSON.parse(data) as { data: string; offset: number; bytes: number; exitCode: number | null; timedOut: boolean; status: Execution["status"] };
          if (event === "stdout" || event === "stderr") {
            offset[event] = value.offset;
            onChunk({ stream: event, text: value.data });
          } else if (event === "missed") missed += value.bytes;
          else if (event === "done") return { exitCode: value.exitCode, timedOut: value.timedOut, status: value.status, missed };
        }
      } catch (cause) {
        if (finished.aborted || (cause instanceof Refusal && cause.status < 500)) throw cause;
        if (offset.stdout + offset.stderr > before) broken = 0;
        if (++broken > 5) throw cause;
      } finally {
        clearTimeout(timer);
      }
      // Quiet Robot ends a long stream so that it is opened again.
      await sleep(1000);
    }
  }

  /** A command that does nothing once it is withdrawn, and the file that withdraws it. */
  function withdrawable(command: string) {
    const mark = `${withdrawnDir}/${crypto.randomUUID()}`;
    return { cmd: `[ ! -e ${mark} ] || exit 125\n${command}`, mark };
  }

  /** Leaves a command's mark in the VM. False: that failed, so the command would still run. */
  const withdraw = (id: string, mark: string) =>
    write(id, mark, new Uint8Array(), AbortSignal.timeout(stopRequestMs)).then(() => true, () => false);

  /** Kills a command's whole process group. One that ended by itself a moment before is refused, and is over too. */
  async function kill(execution: string) {
    await request("POST", `/executions/${execution}/kill`, { json: { signal: "KILL" }, repeatable: true, timeoutMs: stopRequestMs }).catch((cause: unknown) => {
      if (!(cause instanceof Refusal) || cause.status !== 409) throw cause;
    });
  }

  /** The error of a command that was given up, and could not be stopped for certain. */
  function mayStillRun(id: string, cause: unknown) {
    const { message, code } = mapError(cause, id);
    return fail(`${message} The command may still run on the VM. If it waits for approval, deny it at ${dashboard}/approvals.`, code, id);
  }

  /**
   * Sends a command, and gives it up when it is not known to have started or is held for approval. Nobody would wait for
   * it then, yet it could run later: its mark in the VM keeps one that has not begun from doing anything.
   */
  async function start(id: string, command: string, body: Record<string, unknown>, options: Options): Promise<Execution> {
    const { cmd, mark } = withdrawable(command);
    let execution: Execution;
    try {
      execution = await ask<Execution>("POST", at(id, "/exec"), { json: { ...body, cmd }, ...options }).catch((cause: unknown) => {
        // The first try did start it, and only its answer was lost.
        if (cause instanceof Refusal && cause.executionId) return ask<Execution>("GET", `/executions/${cause.executionId}`);
        throw cause;
      });
    } catch (cause) {
      if (refusedOutright(cause)) throw cause;
      const withdrawn = await withdraw(id, mark);
      // It may have begun before the mark was there.
      const ended = await ask<{ executions: { id: string; cmd: string }[] }>("GET", at(id, "/executions"), { query: { status: "running" }, timeoutMs: stopRequestMs })
        .then(({ executions }) => Promise.all(executions.filter((one) => one.cmd.includes(mark)).map((one) => kill(one.id))))
        .then(() => true, () => false);
      throw withdrawn && ended ? cause : mayStillRun(id, cause);
    }
    return notHeld(id, execution, mark);
  }

  async function notHeld(id: string, execution: Execution, mark: string): Promise<Execution> {
    if (execution.status !== "pending_approval") return execution;
    // An error, as nobody may decide for hours. Only a person can deny it.
    const withdrawn = await withdraw(id, mark);
    throw fail(
      `Quiet Robot holds VM Bridge's commands until a person approves them (${execution.approval?.reason ?? "an approval rule"}). Let commands sent with an API key run, at ${dashboard}/policies, then try again. ${
        withdrawn ? "Approving this one now does nothing." : `This one still waits and would run once approved, so deny it at ${dashboard}/approvals.`
      }`,
      "auth",
      id,
    );
  }

  /**
   * Starts a command and reads its output from the same answer, until `finished`. Undefined: it did not start, and is to
   * be started the other way, which can be sent again after a lost answer. `lost`: it was found again after one, and may
   * have been withdrawn just before it began.
   */
  async function open(id: string, command: string, { background: _, ...body }: Record<string, unknown>, finished: AbortSignal): Promise<{ execution: Execution; output?: Events; lost?: true } | undefined> {
    const { cmd, mark } = withdrawable(command);
    try {
      const response = await request("POST", at(id, "/exec"), { json: { ...body, cmd, stream: true }, accept: "text/event-stream", streamed: true, signal: finished });
      if (!response.headers.get("content-type")?.startsWith("text/event-stream")) return { execution: await notHeld(id, (await response.json()) as Execution, mark) };
      const output = events(response.body!, () => {});
      const first = await until(output, AbortSignal.timeout(requestMs), () => {}).next();
      if (first.done || first.value.event !== "start") throw new TypeError("The answer ended early.");
      return { execution: JSON.parse(first.value.data) as Execution, output };
    } catch (cause) {
      if (cause instanceof SandboxError || refusedOutright(cause)) throw cause;
      // Its answer was lost. Where it did start, its output can still be read.
      const withdrawn = await withdraw(id, mark);
      const executions = await ask<{ executions: Execution[] }>("GET", at(id, "/executions"), { timeoutMs: stopRequestMs }).then(({ executions }) => executions, () => undefined);
      const execution = executions?.find((one) => one.cmd?.includes(mark));
      if (execution) return { execution: await notHeld(id, execution, mark), lost: true };
      if (withdrawn && executions) return undefined;
      throw mayStillRun(id, cause);
    }
  }

  async function execute(id: string, input: ExecInput): Promise<ExecResult> {
    const stopped = { exitCode: null, timedOut: true };
    if (input.signal?.aborted) return stopped;
    const deadline = input.timeoutMs > 0 ? Date.now() + input.timeoutMs : undefined;

    let { stdin, command } = input;
    let staged: string | undefined;
    const unstage = async () => {
      if (staged) await request("DELETE", at(id, "/files"), { query: { path: staged }, timeoutMs: stopRequestMs }).catch(() => {});
    };
    if (stdin !== undefined && new TextEncoder().encode(JSON.stringify(stdin)).length > inlineStdinBytes) {
      staged = `/tmp/.vmbridge-stdin-${crypto.randomUUID()}`;
      const limits = [input.signal, deadline === undefined ? undefined : AbortSignal.timeout(input.timeoutMs)].filter((signal) => signal !== undefined);
      const over = AbortSignal.any(limits);
      try {
        await write(id, staged, new TextEncoder().encode(stdin), over);
        over.throwIfAborted();
      } catch (cause) {
        await unstage();
        if (over.aborted) return stopped;
        throw cause;
      }
      stdin = undefined;
      command = `exec < ${staged}; rm -f ${staged}\n${command}`;
    }

    // Started in the background, and read as a stream: a plain run keeps 64 KB of output and ends after 5 minutes. The
    // start is not cut short, as a command whose ID is not known could not be stopped.
    const body = {
      cwd: input.cwd,
      env: input.env,
      stdin,
      background: true,
      // For scripts that call sudo themselves, as setup does, and for what goes on running after them: T3, its terminals and
      // the agents. Where the account holds sudo for approval, they run without it.
      sudo: "keep",
      timeoutMs: input.timeoutMs > 0 ? Math.min(maxCommandMs, Math.max(1000, input.timeoutMs + timeoutMarginMs)) : maxCommandMs,
    };
    // One that may take no longer than an hour answers with its output, which saves a trip to Quiet Robot and back.
    const finished = new AbortController();
    const begin = async () =>
      (body.timeoutMs <= maxStreamedMs ? await open(id, command, body, finished.signal) : undefined) ?? { execution: await start(id, command, body, { once: crypto.randomUUID() }) };
    const { execution, output: opened, lost }: NonNullable<Awaited<ReturnType<typeof open>>> = await begin().catch(async (cause: unknown) => {
      await unstage();
      throw cause;
    });

    const output = follow(execution.id, input.onChunk, finished.signal, opened);
    let interrupt!: () => void;
    const interrupted = new Promise<undefined>((resolve) => { interrupt = () => resolve(undefined); });
    const timer = deadline === undefined ? undefined : setTimeout(interrupt, Math.max(0, deadline - Date.now()));
    input.signal?.addEventListener("abort", interrupt, { once: true });
    if (input.signal?.aborted) interrupt();
    try {
      const ended = await Promise.race([output, interrupted]).catch(async (cause: unknown) => {
        // Its end will not be seen, so it does not go on alone.
        throw await kill(execution.id).then(() => cause, () => mayStillRun(id, cause));
      });
      if (!ended) {
        await kill(execution.id);
        await Promise.race([output.catch(() => {}), sleep(settleMs)]);
        return stopped;
      }
      if (ended.timedOut) return stopped;
      if (ended.status === "failed" || ended.exitCode === null) {
        const { stderr } = await ask<Execution>("GET", `/executions/${execution.id}`);
        throw fail(`Quiet Robot could not finish the command: ${stderr?.trim().slice(-300) || "the VM stopped answering"}`, "provider", id);
      }
      if (ended.missed > 0) {
        throw fail(`The command printed faster than its output could be read, and ${ended.missed} bytes of it are lost. Write the output to a file instead.`, "provider", id);
      }
      // The exit code of a withdrawn command. Its answer was lost, so it is not taken for the command's own.
      if (lost && ended.exitCode === 125) throw fail("Quiet Robot's answer was lost, and the command was withdrawn before it began.", "unavailable", id);
      return { exitCode: ended.exitCode, timedOut: false };
    } finally {
      finished.abort();
      void output.catch(() => {});
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", interrupt);
    }
  }

  /** One of the driver's own commands on a path in the VM. They have no effect when they run twice. */
  const own = (id: string, command: string, path: string) =>
    call(id, async () => {
      const result = await start(id, command, { env: { LC_ALL: "C", VMBRIDGE_PATH: path }, timeoutMs: requestMs / 2 }, {});
      if (result.exitCode === 0) return result.stdout ?? "";
      const reason = result.stderr?.trim().slice(0, 300) ?? "";
      throw fail(`Quiet Robot command failed (${result.exitCode}): ${reason}`, /No such file or directory|Not a directory/.test(reason) ? "file_not_found" : "provider", id);
    });

  async function write(id: string, path: string, data: Uint8Array, signal?: AbortSignal) {
    if (data.byteLength <= filePartBytes) {
      await request("PUT", at(id, "/files"), { query: { path }, bytes: data, timeoutMs: slowRequestMs, signal });
      return;
    }
    // In order: each part ends the file where it ends.
    for (let offset = 0; offset < data.byteLength; offset += filePartBytes) {
      await request("PUT", at(id, "/files"), { query: { path, offset: String(offset) }, bytes: data.subarray(offset, offset + filePartBytes), timeoutMs: slowRequestMs, signal });
    }
  }

  /**
   * The SDK works in /workspace. Quiet Robot keeps the home folder of a VM that sleeps for long, and not the rest of its
   * disk, so /workspace is a folder of the home folder, mounted again when that is gone. A link would do too, but then
   * programs see their folder under another name.
   */
  async function mountWorkspace(id: string) {
    let output = "";
    const { exitCode } = await execute(id, {
      command: workspaceScript,
      cwd: "/",
      env: {},
      timeoutMs: requestMs,
      onChunk: ({ text }) => { output += text; },
    });
    if (exitCode !== 0) throw fail(`/workspace could not be made on the Quiet Robot VM: ${output.trim().slice(-300)}`, "provider", id);
  }

  /** What a new VM needs. It changes nothing on one that has it. */
  async function prepare(id: string) {
    // The free plan keeps an hour and refuses more. A VM works without it, so no answer here fails the create.
    const keeping = request("PUT", at(id, "/keep-machine"), { json: { keepMachineSec: keepAsleepSeconds } }).catch(() => {});
    await mountWorkspace(id);
    await keeping;
  }

  /** Runs a file request, and again on the real path when a link into /workspace leads the file API nowhere. */
  const reading = <T>(id: string, path: string, action: (path: string) => Promise<T>) =>
    call(id, async () => {
      try {
        return await action(behind(path));
      } catch (cause) {
        if (!(cause instanceof Refusal) || refusalCode(cause) !== "file_not_found") throw cause;
        const real = behind((await own(id, 'realpath -e -z -- "$VMBRIDGE_PATH" | tr -d "\\0"', path)));
        if (!real || real === behind(path)) throw cause;
        return action(real);
      }
    });

  const extend = (id: string) => call(id, async () => saw(await ask<Sandbox>("POST", at(id, "/timeout"), { json: { timeoutSec: sessionSeconds } })));

  const list = (labels: Record<string, string>) =>
    call(undefined, async () => {
      const query = new URLSearchParams({ status: "starting,running,pausing,paused,archived,error", limit: "500" });
      for (const [name, value] of Object.entries(labels)) query.append("metadata", `${name}=${value}`);
      const { sandboxes, more } = await ask<{ sandboxes: Sandbox[]; more: boolean }>("GET", `/sandboxes?${query}`);
      // A VM left out would count as deleted.
      if (more) throw fail("Quiet Robot lists at most 500 VMs, and this account has more of VM Bridge's.", "provider");
      return sandboxes.map(sandboxInfo);
    });

  /** Waits out a pause whose answer was lost or not certain. */
  async function pauseSettled(id: string) {
    const deadline = Date.now() + slowRequestMs;
    for (;;) {
      const { status } = await read(id);
      if (status === "paused" || status === "archived") return true;
      if (status !== "pausing" || Date.now() >= deadline) return false;
      await sleep(1000);
    }
  }

  async function pause(id: string) {
    forget(id);
    const deadline = Date.now() + busyMs;
    for (;;) {
      try {
        await request("POST", at(id, "/pause"), { timeoutMs: slowRequestMs });
        break;
      } catch (cause) {
        // A command that just ended can still count as running.
        if (cause instanceof Refusal && cause.code === "busy" && Date.now() < deadline) {
          await sleep(1000);
          continue;
        }
        // An answer lost on the way back says nothing about the pause.
        const certain = cause instanceof Refusal && cause.status < 500 && cause.code !== "not_running";
        if (certain || !(await pauseSettled(id))) throw cause;
        break;
      }
    }
    forget(id);
  }

  /** The VMs `resume` started and `awake` has not confirmed yet. */
  const resumed = new Set<string>();

  /**
   * Runs a step of waking a VM. When it fails, a VM that this wake started goes back to sleep, as VM Bridge takes it to be
   * asleep still, and nothing else would stop it. One that was running before stays up: agents may be at work there.
   */
  async function waking<T>(id: string, started: (cause: unknown) => boolean, step: () => Promise<T>): Promise<T> {
    try {
      return await step();
    } catch (cause) {
      const awake = started(cause) && !(await pause(id).then(() => true, (left: unknown) => left instanceof Refusal && left.status === 404));
      if (!awake) throw cause;
      const { message, code, retryable } = mapError(cause, id);
      throw fail(`${message} The VM could not be put back to sleep and may still be running, until Quiet Robot pauses it within the hour.`, code, id, retryable);
    }
  }

  return {
    name: "quietrobot",
    // The sandbox's name comes from the key, and is unique in the organization.
    keyMode: "exact",
    commandShell: "bash",
    // No "snapshot": Quiet Robot's hold the home folder only, so a VM made from one would lack what a setup script
    // put anywhere else.
    capabilities: new Set(["pause", "size", "network-policy"] as const),

    /** The key is refused here when it is wrong or can only read, before any VM is made. */
    verify: () =>
      call(undefined, async () => {
        // Deleting a sandbox that does not exist changes nothing, and a key that can only read may not ask for it.
        await request("DELETE", at("sbx_vmbridge_verify")).catch((cause: unknown) => {
          if (!(cause instanceof Refusal) || cause.status !== 404) throw cause;
        });
      }),

    async create(input) {
      input.signal?.throwIfAborted();
      if (input.from !== undefined) throw fail("A Quiet Robot VM does not start from a snapshot.", "unsupported");
      if (Object.keys(input.env ?? {}).length > 0) throw fail("VM Bridge sets no environment on a new Quiet Robot VM.", "unsupported");
      const network = egress(input.network);
      const sandbox = await call(undefined, () =>
        ask<Sandbox>("POST", "/sandboxes", {
          json: {
            name: input.key ? boxName(input.key) : undefined,
            template: "base",
            ...sandboxSize(input.size),
            region: region || undefined,
            // Saved: at its time limit it pauses, where one that is not would be deleted.
            durable: true,
            timeoutSec: input.timeoutMs ? Math.ceil(input.timeoutMs / 1000) : sessionSeconds,
            autoPauseSec: input.idleTimeoutMs ? Math.max(60, Math.ceil(input.idleTimeoutMs / 1000)) : undefined,
            metadata: { ...input.labels, ...(input.key ? { [keyLabel]: input.key } : {}) },
            egress: network,
          },
          once: crypto.randomUUID(),
          timeoutMs: slowRequestMs,
        }),
      );
      try {
        if (network) {
          const hosts = reachable(sandbox);
          const wanted = network.allow ?? [];
          if (!hosts || hosts.some((host) => !wanted.includes(host))) throw fail("Quiet Robot did not confirm the VM's limited internet access.", "provider", sandbox.id);
        }
        await call(sandbox.id, () => prepare(sandbox.id));
        saw(sandbox);
        return sandboxInfo(sandbox);
      } catch (error) {
        await request("DELETE", at(sandbox.id)).catch(() => {});
        throw error;
      }
    },

    async find(key) {
      const found = (await list({ [keyLabel]: key })).find((sandbox) => sandbox.key === key);
      // The SDK also looks here for a VM whose create lost its answer, which has no /workspace yet.
      if (found?.state === "running") await call(found.id, () => prepare(found.id));
      return found;
    },

    connect: (id) =>
      call(id, async () => {
        const sandbox = justSeen(id) ?? (await read(id));
        if (sandbox.status === "stopped") throw fail("The Quiet Robot VM was deleted.", "not_found", id);
        // Woken outside VM Bridge after a long sleep, such as by a command from the dashboard.
        if (sandbox.status === "running" && sandbox.memoryKept === false) await mountWorkspace(id);
        return sandboxInfo(sandbox);
      }),

    list,

    async destroy(id) {
      forget(id);
      await call(id, () => request("DELETE", at(id), { timeoutMs: slowRequestMs }));
    },

    exec: (id, input) => call(id, () => execute(id, input)),

    files: {
      writeCreatesParents: true,
      read: (id, path) =>
        reading(id, path, async (path) => new Uint8Array(await (await request("GET", at(id, "/files"), { query: { path }, timeoutMs: slowRequestMs })).arrayBuffer())),
      write: (id, path, data) => call(id, () => write(id, behind(path), data)),
      list: (id, path) =>
        reading(id, path, async (asked) => {
          const { entries } = await ask<{ entries: Entry[] }>("GET", at(id, "/files/list"), { query: { path: asked } });
          return entries.map((entry): FileInfo => ({
            path: shown(entry.path),
            type: entry.type === "dir" ? "directory" : entry.type === "symlink" ? "symlink" : "file",
            size: entry.size,
            modifiedAt: Date.parse(entry.modified),
          }));
        }),
      async stat(id, path) {
        const [mode = 0, size = 0, modified = 0] = (await own(id, 'stat -c "0x%f %s %Y" -- "$VMBRIDGE_PATH"', path)).trim().split(" ").map(Number);
        const kind = mode & 0o170000;
        return { path, type: kind === 0o040000 ? "directory" : kind === 0o120000 ? "symlink" : "file", size, modifiedAt: modified * 1000, mode: mode & 0o7777 };
      },
      async remove(id, path, { recursive }) {
        // Quiet Robot's own delete also takes a folder with everything in it.
        if (recursive) await call(id, () => request("DELETE", at(id, "/files"), { query: { path: behind(path) } }));
        else await own(id, 'rm -d -- "$VMBRIDGE_PATH"', path);
      },
      async mkdir(id, path) {
        await own(id, 'mkdir -p -- "$VMBRIDGE_PATH"', path);
      },
    },

    previewUrl(id, port) {
      // Another key may be another organization's.
      if (previewKey !== apiKey()) previews.clear();
      previewKey = apiKey();
      const name = `${id}:${port}`;
      const made = previews.get(name);
      if (made) return made;
      const before = changing.get(id);
      const pending = call(id, async () => {
        await before?.catch(() => {});
        // One that anyone may open is made private: these are the ports of T3, OpenCode and the relay.
        const open = (ports: Port[]) => ports.find((entry) => entry.port === port && entry.access === "private" && !entry.expired);
        const { ports } = await ask<{ ports: Port[] }>("GET", at(id, "/ports"));
        const kept = ports.filter((entry) => entry.port !== port).map(({ port, access, name, expiresAt }) => ({ port, access, name, expiresAt }));
        const found =
          open(ports) ?? open((await ask<{ ports: Port[] }>("PUT", at(id, "/ports"), { json: { ports: [...kept, { port, access: "private", expiresAt: null }] } })).ports);
        if (!found) throw fail(`Quiet Robot did not open port ${port} as a private one.`, "provider", id);
        // Quiet Robot's edge removes this header before the request reaches the VM.
        return { url: found.url, ...(found.token ? { headers: { "X-QR-Preview-Token": found.token } } : {}) };
      });
      previews.set(name, pending);
      changing.set(id, pending);
      void pending
        .catch(() => {
          if (previews.get(name) === pending) previews.delete(name);
        })
        .finally(() => {
          if (changing.get(id) === pending) changing.delete(id);
        });
      return pending;
    },

    native: (id) => ({ id, api }),

    pause: (id) => call(id, () => pause(id)),

    async resume(id) {
      forget(id);
      let answered = false;
      const started = (cause: unknown) => answered || !refusedOutright(cause);
      await call(id, () =>
        waking(id, started, async () => {
          const { memoryKept } = await ask<Sandbox>("POST", at(id, "/resume"), { timeoutMs: slowRequestMs }).then(saw);
          answered = true;
          if (!memoryKept) await mountWorkspace(id);
        }),
      );
      resumed.add(id);
    },

    /** Gives a running VM its full time again before Quiet Robot pauses it. */
    extend,

    /** The end of a wake: a woken VM only has the time it had left when it was paused. */
    async awake(id: string) {
      const mine = resumed.delete(id);
      // A VM that was just made, or woken with its full time, needs no more.
      const until = Date.parse(seen.get(id)?.sandbox.expiresAt ?? "");
      if (until > Date.now() + sessionSeconds * 950) return;
      await waking(id, () => mine, () => extend(id));
    },

    /** The only hosts a VM may reach. Null: any. */
    hosts: (id: string) => call(id, async () => reachable(await read(id))),
  } satisfies Provider & { verify(): Promise<void>; extend(id: string): Promise<Sandbox>; awake(id: string): Promise<void>; hosts(id: string): Promise<string[] | null> };
}
