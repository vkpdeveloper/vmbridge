import { SandboxError, type ErrorCode } from "@opencoredev/sandbox-sdk";
import type { CreateInput, ExecInput, ExecResult, FileInfo, Provider, SandboxInfo } from "@opencoredev/sandbox-sdk/provider";
import { noCapacity } from "./types.ts";

/**
 * Groundbox (groundbox.dev) through its HTTP API, with `fetch` alone, so the same driver runs on Bun and on Cloudflare
 * Workers. A VM is a sandbox: a Firecracker VM with its own kernel, from Groundbox's Ubuntu 24.04 image. Commands and
 * files run as the `runner` user, who has passwordless sudo.
 */

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/** The parts of Groundbox's answers the driver reads. */
interface Sandbox {
  id: string;
  status: "queued" | "starting" | "running" | "pausing" | "paused" | "resuming" | "shutting_down" | "shut_down" | "stopping" | "stopped" | "failed";
  metadata: Record<string, string>;
  allow_hosts: string[] | null;
  created_at: string;
  error?: string | null;
  stop_reason?: string | null;
}
interface Command {
  state: "running" | "exited" | "lost";
  exit_code: number | null;
  timed_out: boolean;
}
interface Output {
  stdout: string;
  stderr: string;
  seq: number;
  skipped_bytes: number;
  more: boolean;
  done: boolean;
}
interface Snapshot {
  id: string;
  status: "creating" | "ready" | "failed" | "deleted";
  error: string | null;
}
interface Entry {
  path: string;
  type: "file" | "dir" | "symlink" | "other";
  size_bytes: number;
  modified_at: string;
}

const baseUrl = "https://api.groundbox.dev/v1";
const keyLabel = "sandbox-sdk-key";
/** Where stdin waits until its command starts. */
const stdinDir = "/tmp/.sandbox-sdk/stdin";
/** The longest a sandbox may run before Groundbox acts on it: 30 days, counted again from every wake. */
const maxAwakeMinutes = 30 * 24 * 60;
/** The longest command Groundbox waits for. Commands without a timeout get this one. */
const maxCommandSeconds = 3600;
/** How much longer than VM Bridge's own timeout Groundbox's is, so VM Bridge's fires first and Groundbox's only if it is gone. */
const timeoutMarginSeconds = 60;
/** How long one request may go unanswered. Groundbox answers a create, pause or wake within 30 seconds, done or not. */
const requestMs = 90_000;
const transferMs = 5 * 60_000;
/** How long a new sandbox, a pause and a wake may take. */
const changeMs = 10 * 60_000;
const snapshotMs = 10 * 60_000;
/** How long a killed command may take to be over. */
const settleMs = 60_000;
const cleanupMs = 5000;
/** One upload request carries at most this much. */
const partBytes = 16 * 1024 * 1024;
const tries = 4;
/** How long before its end Groundbox replaces a preview's token when asked for it. */
const tokenRenewalMs = 60 * 60_000;

class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details: Record<string, unknown>,
    readonly retryAfterMs: number | undefined,
  ) {
    super(message);
  }
}

/** No answer arrived, so Groundbox may or may not have done it. */
class NoAnswer extends Error {}

const fail = (message: string, code: ErrorCode, sandboxId?: string, retryable = false) =>
  new SandboxError(message, { code, provider: "groundbox", sandboxId, retryable });

const pause = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve();
    const over = () => (clearTimeout(timer), signal?.removeEventListener("abort", over), resolve());
    const timer = setTimeout(over, ms);
    signal?.addEventListener("abort", over, { once: true });
  });

const quotaCodes = new Set([
  "insufficient_balance", "spend_cap_reached", "payment_failed", "paid_plan_required", "trial_limit",
  "trial_credit_exhausted", "concurrency_limit", "rate_limited",
]);

function errorCode({ status, code, message }: ApiError): ErrorCode {
  if (quotaCodes.has(code) || status === 402 || status === 429) return "quota";
  if (status === 401 || status === 403) return "auth";
  if (status === 404) return message.startsWith("No such file or folder") ? "file_not_found" : "not_found";
  // Every conflict, such as a sandbox that is still pausing. `sdkDriver` tries a wake again on this code.
  if (status === 400 || status === 409 || status === 413 || status === 422) return "invalid_argument";
  if (status === 503) return "unavailable";
  if (status === 504) return "timeout";
  return "provider";
}

/** What to tell the user when the plan or the account, not VM Bridge, is why Groundbox said no. */
function errorText({ status, code, message }: ApiError) {
  if (status === 401) return "Groundbox refused the API key. Check it, or create a new one at https://groundbox.dev.";
  if (code === "trial_limit" || code === "paid_plan_required") {
    return `Your Groundbox plan does not allow this: ${message}. VM Bridge needs a paid plan: https://groundbox.dev/pricing.`;
  }
  if (code === "concurrency_limit") return `Your Groundbox team is at its limit: ${message}.`;
  return `Groundbox refused the request (HTTP ${status} ${code}): ${message}`;
}

function mapError(cause: unknown, sandboxId?: string): SandboxError {
  if (cause instanceof SandboxError) return cause;
  if (cause instanceof ApiError) {
    if (cause.code === "no_capacity") return noCapacity("Groundbox has no room for this VM right now.", "groundbox", sandboxId);
    return fail(errorText(cause), errorCode(cause), sandboxId, cause.status === 429 || cause.status >= 500);
  }
  if (cause instanceof NoAnswer) return fail(`Groundbox could not be reached: ${cause.message}`, "unavailable", sandboxId, true);
  if (cause instanceof Error && cause.name === "AbortError") return fail("The Groundbox request was aborted.", "aborted", sandboxId);
  return fail(`Groundbox request failed: ${cause instanceof Error ? cause.message : "unknown error"}`, "provider", sandboxId);
}

async function call<T>(sandboxId: string | undefined, action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (cause) {
    throw mapError(cause, sandboxId);
  }
}

interface RequestOptions {
  body?: unknown;
  bytes?: Uint8Array;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Doing it twice is the same as once, so it is sent again when no answer arrives. */
  repeat?: boolean;
}

/** Requests to Groundbox. The limit on time covers reading the answer too. */
function http(apiKey: () => string, fetcher: Fetch) {
  async function once<T>(method: string, path: string, read: (response: Response) => Promise<T>, options: RequestOptions): Promise<T> {
    options.signal?.throwIfAborted();
    const late = AbortSignal.timeout(options.timeoutMs ?? requestMs);
    const signal = options.signal ? AbortSignal.any([options.signal, late]) : late;
    const headers: Record<string, string> = { authorization: `Bearer ${apiKey()}`, "user-agent": "vmbridge", ...options.headers };
    if (options.body !== undefined) headers["content-type"] = "application/json";
    let response: Response;
    let text: string;
    try {
      response = await fetcher(`${baseUrl}${path}`, { method, headers, body: options.bytes ?? (options.body === undefined ? undefined : JSON.stringify(options.body)), signal });
      if (response.ok) return await read(response);
      text = await response.text();
    } catch (cause) {
      if (options.signal?.aborted) throw options.signal.reason;
      throw new NoAnswer(late.aborted ? "it took too long to answer" : cause instanceof Error ? cause.message : "the connection failed");
    }
    let error: { code?: string; message?: string; details?: Record<string, unknown> } = {};
    try {
      error = (JSON.parse(text) as { error?: typeof error }).error ?? {};
    } catch {
      // Not Groundbox's own answer, such as a gateway's error page.
    }
    const seconds = Number(response.headers.get("retry-after") ?? undefined);
    throw new ApiError(response.status, error.code ?? "unknown", error.message ?? "no reason given", error.details ?? {}, Number.isFinite(seconds) ? seconds * 1000 : undefined);
  }

  async function send<T>(method: string, path: string, read: (response: Response) => Promise<T>, options: RequestOptions = {}): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await once(method, path, read, options);
      } catch (cause) {
        // `busy` and `rate_limited` changed nothing, whatever the request.
        const refused = cause instanceof ApiError && (cause.code === "busy" || cause.code === "rate_limited");
        const unknown = cause instanceof NoAnswer || (cause instanceof ApiError && cause.status >= 500 && cause.code !== "no_capacity");
        const wait = (cause instanceof ApiError && cause.retryAfterMs) || 500 * 2 ** (attempt - 1);
        if (attempt >= tries || wait > 30_000 || !(refused || (unknown && (options.repeat ?? method === "GET")))) throw cause;
        await pause(wait, options.signal);
      }
    }
  }

  return {
    json: <T>(method: string, path: string, options?: RequestOptions) => send(method, path, (response) => response.json() as Promise<T>, options),
    bytes: (path: string, options?: RequestOptions) => send("GET", path, async (response) => new Uint8Array(await response.arrayBuffer()), options),
  };
}

type Http = ReturnType<typeof http>;

const query = (values: Record<string, string>) => `?${new URLSearchParams(values)}`;

/** Only `running` is reported as running: VM Bridge connects to a sleeping VM it sees running. */
const sandboxState = ({ status }: Sandbox): SandboxInfo["state"] => (status === "running" ? "running" : status === "shut_down" ? "stopped" : "paused");

const isOver = ({ status }: Sandbox) => status === "stopping" || status === "stopped" || status === "failed";

function sandboxInfo(sandbox: Sandbox): SandboxInfo {
  const { [keyLabel]: key, ...labels } = sandbox.metadata;
  return { id: sandbox.id, key, labels, state: sandboxState(sandbox), createdAt: Date.parse(sandbox.created_at) };
}

/** A devbox name for a key: unique among the team's live sandboxes, so two creates under one key cannot both succeed. */
export function devboxName(key: string) {
  const plain = key.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
  if (plain === key && plain.length <= 59) return `vmb-${plain}`;
  // A key that loses characters or length gets a hash, so two such keys never share a name.
  let hash = 0x811c9dc5;
  for (let index = 0; index < key.length; index++) hash = Math.imul(hash ^ key.charCodeAt(index), 0x01000193) >>> 0;
  return ["vmb", plain.slice(0, 48).replace(/-+$/, ""), hash.toString(16).padStart(8, "0")].filter(Boolean).join("-");
}

function sandboxSize(size: CreateInput["size"]) {
  if (size === undefined) return {};
  if (typeof size === "string") {
    const cpus = { small: 1, medium: 2, large: 4 }[size];
    return { cpus, memory_gb: cpus * 4 };
  }
  const memory = size.memoryMb / 1024;
  if (!Number.isInteger(size.cpu) || size.cpu < 1 || size.cpu > 16 || !Number.isInteger(memory) || memory < 1 || memory > size.cpu * 4) {
    throw fail("Groundbox has no VM of this size. It has 1 to 16 vCPU with up to 4 GB of memory for each.", "unsupported");
  }
  return { cpus: size.cpu, memory_gb: memory, disk_gb: size.diskGb };
}

/** An ID for one command. Groundbox refuses one it has seen, so a command never runs twice. */
const execId = () => `ex_${crypto.randomUUID().replaceAll("-", "")}`;

/**
 * Groundbox lists each command's arguments for as long as the VM lives, to everyone in the team, and never its environment.
 * So the command goes in the environment, which it takes back out before it runs, and the arguments are the same for all.
 * It keeps them in the shell's own arguments meanwhile, so no variable of the command's environment is replaced.
 */
const runner = `set -- "$VMBRIDGE_COMMAND" "$VMBRIDGE_STDIN"; unset VMBRIDGE_COMMAND VMBRIDGE_STDIN
if [ -n "$2" ]; then exec < "$2"; rm -f -- "$2"; fi
eval "set --
$1"`;

async function execute(api: Http, id: string, input: ExecInput): Promise<ExecResult> {
  const stopped = { exitCode: null, timedOut: true };
  if (input.signal?.aborted) return stopped;
  // The time a command may take counts from here, so sending its stdin is part of it.
  const deadline = input.timeoutMs > 0 ? Date.now() + input.timeoutMs : undefined;
  const limits = [input.signal, deadline === undefined ? undefined : AbortSignal.timeout(Math.max(1, deadline - Date.now()))].filter((signal) => signal !== undefined);
  const limit = limits.length > 0 ? AbortSignal.any(limits) : new AbortController().signal;
  for (const name of Object.keys(input.env)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw fail(`"${name}" is not a valid environment variable name.`, "invalid_argument");
  }
  const root = `/sandboxes/${id}`;
  const exec = execId();
  const command = `${root}/commands/${exec}`;
  const stdinPath = input.stdin === undefined ? undefined : `${stdinDir}/${exec}`;
  const discard = async () => {
    if (stdinPath) await api.json("DELETE", `${root}/files${query({ path: stdinPath })}`, { timeoutMs: cleanupMs }).catch(() => {});
  };

  if (stdinPath) {
    try {
      await upload(api, id, stdinPath, new TextEncoder().encode(input.stdin), limit);
    } catch (cause) {
      await discard();
      if (limit.aborted) return stopped;
      throw cause;
    }
    // Stopped or out of time while its stdin went up: the command is never started.
    if (limit.aborted) {
      await discard();
      return stopped;
    }
  }

  const state = () => api.json<Command>("GET", command, { timeoutMs: cleanupMs * 2 });
  const ended = async (untilMs: number) => {
    for (const until = Date.now() + untilMs; ; ) {
      const now = await state();
      if (now.state !== "running") return now;
      if (Date.now() >= until) return undefined;
      await pause(250);
    }
  };

  /**
   * After a start whose answer never arrived: whether the command got there. Asking by its ID is not enough, as it may still
   * be on its way. So the ID is used up with a command that does nothing. Groundbox takes an ID once: when it takes this one,
   * the real command can never run.
   */
  const arrived = async () => {
    try {
      await api.json("POST", `${root}/exec`, { body: { args: ["true"], exec_id: exec, timeout_s: 10 }, timeoutMs: settleMs });
      return false;
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 409 && (await state().catch(() => undefined))) return true;
      throw cause;
    }
  };

  /** Kills the command with everything it started, and returns once it is over. */
  const stop = async () => {
    const kill = () => api.json("POST", `${command}/kill`, { body: { signal: "SIGKILL" }, timeoutMs: settleMs, repeat: true });
    const refused = await kill().then(() => undefined, (cause: unknown) => cause);
    // Not there yet, or it ended by itself a moment before. Only one that may still run is an error.
    if (refused && !(await arrived())) return;
    if (refused && (await state()).state === "running") await kill();
    if (!(await ended(settleMs))) throw fail("Groundbox did not confirm that the command stopped.", "timeout", id);
  };

  // Output is read from a position in it, so nothing is lost or repeated when a request fails.
  let seq = 0;
  const decoders = { stdout: new TextDecoder(), stderr: new TextDecoder() };
  const emit = (stream: "stdout" | "stderr", data: Uint8Array, last = false) => {
    const text = decoders[stream].decode(data, { stream: !last });
    if (text) input.onChunk({ stream, text });
  };
  const readOutput = async (signal?: AbortSignal) => {
    for (;;) {
      const page = await api.json<Output>("GET", `${command}/output${query({ seq: String(seq), encoding: "base64" })}`, { signal });
      // A stop while the page was on its way: `drain` reads it again, or nobody wants it.
      if (signal?.aborted) return;
      if (page.skipped_bytes > 0) input.onChunk({ stream: "stderr", text: `[groundbox] ${page.skipped_bytes} bytes of output were lost\n` });
      emit("stdout", Buffer.from(page.stdout, "base64"));
      emit("stderr", Buffer.from(page.stderr, "base64"));
      const moved = page.seq > seq;
      seq = page.seq;
      if (!page.more || !moved) return;
    }
  };

  const reading = new AbortController();
  /** Hands on output while the command runs. One that is over sooner has all of it in its answer. */
  const follow = async () => {
    for (let wait = 1000; !reading.signal.aborted; wait = 500) {
      await pause(wait, reading.signal);
      if (reading.signal.aborted) return;
      await readOutput(reading.signal).catch(() => {});
    }
  };

  const timeoutSeconds = input.timeoutMs > 0 ? Math.min(maxCommandSeconds, Math.ceil(input.timeoutMs / 1000) + timeoutMarginSeconds) : maxCommandSeconds;
  const running = api
    .json<{ exit_code: number; stdout: string; stderr: string; timed_out?: boolean; stdout_truncated?: boolean; stderr_truncated?: boolean }>("POST", `${root}/exec`, {
      body: {
        args: ["bash", "-c", runner],
        cwd: input.cwd,
        env: { ...input.env, VMBRIDGE_COMMAND: input.command, ...(stdinPath && { VMBRIDGE_STDIN: stdinPath }) },
        encoding: "base64",
        exec_id: exec,
        timeout_s: timeoutSeconds,
      },
      signal: limit,
      timeoutMs: (timeoutSeconds + timeoutMarginSeconds) * 1000,
    })
    .then((answer) => ({ answer }), (cause: unknown) => ({ cause }));
  const following = input.streaming === false ? undefined : follow();
  const result = await running;
  reading.abort();
  await following;

  try {
    if ("answer" in result) {
      const { answer } = result;
      if (seq === 0 && !answer.stdout_truncated && !answer.stderr_truncated) {
        emit("stdout", Buffer.from(answer.stdout, "base64"));
        emit("stderr", Buffer.from(answer.stderr, "base64"));
      } else {
        await readOutput();
      }
      return answer.timed_out ? stopped : { exitCode: answer.exit_code, timedOut: false };
    }
    if (limit.aborted) {
      await stop();
      await readOutput().catch(() => {});
      return stopped;
    }
    const { cause } = result;
    // Refused outright, so nothing runs. Anything else may have reached the VM.
    if (cause instanceof ApiError && cause.status < 500) throw cause;
    if (!(await arrived())) throw cause;
    // It runs, or ran: only the answer was lost.
    for (;;) {
      if (limit.aborted) {
        await stop();
        return stopped;
      }
      await readOutput(limit).catch((failure: unknown) => {
        if (!limit.aborted) throw failure;
      });
      const now = await state();
      if (now.state === "running") {
        await pause(500, limit);
        continue;
      }
      await readOutput();
      if (now.state === "lost" || now.exit_code === null) throw fail("The command ended with the VM it ran on.", "provider", id);
      return now.timed_out ? stopped : { exitCode: now.exit_code, timedOut: false };
    }
  } catch (cause) {
    // Nobody waits for the command any more, so it must not run on.
    if (!("answer" in result) && !(result.cause instanceof ApiError && result.cause.status < 500) && !limit.aborted) await stop().catch(() => {});
    throw cause;
  } finally {
    emit("stdout", new Uint8Array(), true);
    emit("stderr", new Uint8Array(), true);
    // Also after an answer: a command's BASH_ENV can end bash before it takes the file away.
    await discard();
  }
}

/** Sends a file, a big one in parts: Groundbox puts it in place, whole, with the last one. Missing parent folders are made. */
async function upload(api: Http, id: string, path: string, data: Uint8Array, signal?: AbortSignal) {
  const put = (more: Record<string, string>, bytes: Uint8Array) =>
    api.json<{ size_bytes: number }>("PUT", `/sandboxes/${id}/files${query({ path, ...more })}`, { bytes, headers: { "content-type": "application/octet-stream" }, signal, timeoutMs: transferMs, repeat: true });
  if (data.length <= partBytes) return void (await put({}, data));
  for (let offset = 0; offset < data.length; ) {
    const part = data.subarray(offset, offset + partBytes);
    try {
      offset = (await put({ offset: String(offset), total_bytes: String(data.length) }, part)).size_bytes;
    } catch (cause) {
      // A part that arrived while its answer did not: go on from what Groundbox has.
      const received = cause instanceof ApiError && cause.status === 409 ? cause.details.received_bytes : undefined;
      if (typeof received !== "number" || received <= offset) throw cause;
      offset = received;
    }
  }
}

function fileInfo(entry: Entry): FileInfo {
  return {
    path: entry.path,
    type: entry.type === "dir" ? "directory" : entry.type === "symlink" ? "symlink" : "file",
    size: entry.size_bytes,
    modifiedAt: Date.parse(entry.modified_at),
  };
}

export function groundboxNative(apiKey: () => string, fetcher: Fetch = (input, init) => fetch(input, init)) {
  const api = http(apiKey, fetcher);
  const get = (id: string, signal?: AbortSignal) => api.json<Sandbox>("GET", `/sandboxes/${id}`, { signal });
  const remove = (id: string) => api.json<Sandbox>("DELETE", `/sandboxes/${id}`, { repeat: true });

  /** Waits while the sandbox is in one of `during`, then returns it as it is. */
  const settled = async (sandbox: Sandbox, during: Sandbox["status"][], signal?: AbortSignal) => {
    for (const deadline = Date.now() + changeMs; during.includes(sandbox.status); ) {
      if (Date.now() >= deadline) throw fail(`The Groundbox VM was still ${sandbox.status} after ${changeMs / 60_000} minutes.`, "timeout", sandbox.id, true);
      await pause(500, signal);
      signal?.throwIfAborted();
      sandbox = await get(sandbox.id, signal);
    }
    return sandbox;
  };

  /** One of the driver's own commands in the VM. Its arguments hold paths only, never file contents or secrets. */
  const own = (id: string, script: string, args: string[] = [], timeoutMs = requestMs) =>
    call(id, async () => {
      const result = await api.json<{ exit_code: number; stdout: string; stderr: string }>("POST", `/sandboxes/${id}/exec`, { body: { args: ["sh", "-c", script, "sh", ...args], timeout_s: 60 }, timeoutMs });
      if (result.exit_code !== 0) throw fail(`Groundbox command failed (${result.exit_code}): ${result.stderr.trim().slice(0, 300)}`, "provider", id);
      return result.stdout;
    });

  const list = (labels: Record<string, string>) =>
    call(undefined, async () => {
      const found: SandboxInfo[] = [];
      let cursor: string | null = null;
      do {
        const values: Record<string, string> = { live: "true", limit: "200", ...(cursor !== null && { cursor }) };
        for (const [name, value] of Object.entries(labels)) values[`metadata[${name}]`] = value;
        const page: { data: Sandbox[]; next_cursor: string | null } = await api.json("GET", `/sandboxes${query(values)}`);
        for (const sandbox of page.data) if (!isOver(sandbox)) found.push(sandboxInfo(sandbox));
        cursor = page.next_cursor;
      } while (cursor !== null);
      return found;
    });

  /** Refused while the snapshot is still being made, and while a new VM still starts from it. */
  async function dropSnapshot(snapshotId: string): Promise<boolean> {
    for (const deadline = Date.now() + settleMs; ; ) {
      try {
        return (await api.json<Snapshot | undefined>("DELETE", `/snapshots/${snapshotId}`, { repeat: true })) !== undefined;
      } catch (cause) {
        if (cause instanceof ApiError && cause.status === 404) return false;
        if (!(cause instanceof ApiError && cause.status === 409) || Date.now() >= deadline) throw mapError(cause);
      }
      await pause(2000);
    }
  }

  return {
    name: "groundbox",
    // The devbox name comes from the key and is unique among the team's live sandboxes.
    keyMode: "exact",
    commandShell: "bash",
    capabilities: new Set(["pause", "snapshot", "snapshot-delete", "size", "network-policy"] as const),

    async create(input) {
      input.signal?.throwIfAborted();
      // Refused, never dropped.
      if (input.timeoutMs) throw fail("VM Bridge sets no maximum lifetime on Groundbox.", "unsupported");
      if (input.network === "none") throw fail("Groundbox cannot cut a VM off from the internet entirely.", "unsupported");
      if (Object.keys(input.env ?? {}).length > 0) throw fail("The Groundbox driver sets no environment at create.", "unsupported");
      const size = input.from === undefined ? sandboxSize(input.size) : {};
      const hosts = typeof input.network === "object" ? input.network.allow : undefined;
      const body = {
        ...size,
        ...(input.from !== undefined && { snapshot_id: input.from }),
        // A devbox is kept until it is deleted. Groundbox deletes any other sandbox after 30 days asleep.
        ...(input.key && { devbox: devboxName(input.key) }),
        metadata: { ...input.labels, ...(input.key && { [keyLabel]: input.key }) },
        timeout_minutes: maxAwakeMinutes,
        on_timeout: "pause",
        ...(input.idleTimeoutMs && { idle_timeout_seconds: Math.max(60, Math.ceil(input.idleTimeoutMs / 1000)) }),
        // Asleep means asleep: only VM Bridge wakes it, not a request to one of its previews.
        wake_on_request: false,
        ...(hosts && { allow_hosts: hosts }),
      };
      // The key makes sending it again after a lost answer safe: Groundbox then answers with the same sandbox.
      const idempotency = { "idempotency-key": crypto.randomUUID() };
      // Not aborted once sent: the sandbox may exist by then, and only its answer says which one to delete.
      const made = await call(undefined, () => api.json<Sandbox>("POST", "/sandboxes", { body, headers: idempotency, repeat: true }));
      try {
        const ready = await call(made.id, () => settled(made, ["queued", "starting"], input.signal));
        input.signal?.throwIfAborted();
        if (ready.status !== "running") throw fail(`The Groundbox VM did not start: ${ready.error ?? ready.stop_reason ?? ready.status}`, "provider", made.id);
        if (hosts && !sameHosts(ready.allow_hosts, hosts)) throw fail("Groundbox did not confirm the internet limit.", "provider", made.id);
        // The SDK runs commands in /workspace, which the `runner` user cannot create alone.
        await own(made.id, 'sudo -n install -d -o "$(id -u)" -g "$(id -g)" /workspace');
        return sandboxInfo(ready);
      } catch (error) {
        await remove(made.id).catch(() => {});
        throw error;
      }
    },

    async find(key) {
      return (await list({ [keyLabel]: key })).find((sandbox) => sandbox.key === key);
    },

    connect: (id) =>
      call(id, async () => {
        const sandbox = await get(id);
        // Groundbox keeps a deleted sandbox's record.
        if (isOver(sandbox)) throw fail("The Groundbox VM was deleted.", "not_found", id);
        return sandboxInfo(sandbox);
      }),

    list,

    destroy: (id) =>
      call(id, async () => {
        const over = await settled(await remove(id), ["pausing", "resuming", "stopping", "shutting_down"]);
        if (!isOver(over)) await remove(id);
      }),

    exec: (id, input) => call(id, () => execute(api, id, input)),

    files: {
      writeCreatesParents: true,
      read: (id, path) => call(id, () => api.bytes(`/sandboxes/${id}/files${query({ path })}`, { timeoutMs: transferMs })),
      write: (id, path, data) => call(id, () => upload(api, id, path, data)),
      list: (id, path) => call(id, async () => (await api.json<{ entries: Entry[] }>("GET", `/sandboxes/${id}/files${query({ dir: path })}`)).entries.map(fileInfo)),
      stat: (id, path) => call(id, async () => fileInfo(await api.json<Entry>("GET", `/sandboxes/${id}/files/stat${query({ path })}`))),
      async remove(id, path, { recursive }) {
        await call(id, async () => {
          // The SDK removes its own folder for a command that was stopped before it reports it, and does not mind a failure.
          const timeoutMs = path.startsWith("/tmp/.sandbox-sdk/runs/") ? cleanupMs : undefined;
          const { deleted } = await api.json<{ deleted: boolean }>("DELETE", `/sandboxes/${id}/files${query({ path, recursive: String(recursive) })}`, { timeoutMs });
          if (!deleted && !recursive) throw fail(`There is no ${path}.`, "file_not_found", id);
        });
      },
      async mkdir(id, path) {
        await call(id, () => api.json("POST", `/sandboxes/${id}/files/mkdir${query({ path })}`, { repeat: true }));
      },
    },

    /**
     * Asked for each time: Groundbox gives a port the same URL and token for 23 hours. In the token's last hour asking again
     * replaces it, so it is said to end before that, and no connection still opens with the one replaced.
     */
    previewUrl: (id, port) =>
      call(id, async () => {
        // `public: false` also takes back a port someone made public.
        const preview = await api.json<{ url: string; public: boolean; share_token: string | null; expires_at: string | null }>("POST", `/sandboxes/${id}/previews`, { body: { port, public: false }, repeat: true });
        if (preview.public || !preview.share_token) throw fail(`Groundbox did not keep port ${port} private.`, "provider", id);
        return {
          url: preview.url,
          // Groundbox's proxy removes this header before the request reaches the VM.
          headers: { "X-Groundbox-Preview-Token": preview.share_token },
          expiresAt: preview.expires_at ? Date.parse(preview.expires_at) - tokenRenewalMs : undefined,
        };
      }),

    native: (id) => ({ id }),

    pause: (id) =>
      call(id, async () => {
        const asked = await api.json<Sandbox>("POST", `/sandboxes/${id}/pause`, { body: { wake_on_request: false } }).catch(async (cause: unknown) => {
          // A lost answer, or one Groundbox paused by itself a moment before.
          const now = await get(id);
          if (now.status === "pausing" || now.status === "paused") return now;
          throw cause;
        });
        const now = await settled(asked, ["pausing"]);
        if (now.status !== "paused") throw fail(`Groundbox could not pause the VM, which is ${now.status}.`, "provider", id, true);
      }),

    resume: (id) =>
      call(id, async () => {
        const asked = await api.json<Sandbox>("POST", `/sandboxes/${id}/resume`).catch(async (cause: unknown) => {
          const now = await get(id);
          if (now.status === "resuming" || now.status === "running") return now;
          throw cause;
        });
        const now = await settled(asked, ["resuming", "starting"]);
        if (isOver(now)) throw fail("The Groundbox VM was deleted.", "not_found", id);
        if (now.status !== "running") throw fail(`Groundbox could not wake the VM, which is ${now.status}.`, "unavailable", id, true);
      }),

    snapshot: (id, options) =>
      call(id, async () => {
        if (options?.expiresInMs) throw fail("Groundbox keeps a snapshot until it is deleted, or 30 days without use.", "unsupported", id);
        const headers = { "idempotency-key": crypto.randomUUID() };
        let snapshot = await api.json<Snapshot>("POST", "/snapshots", { body: { sandbox_id: id, label: "vmbridge" }, headers, repeat: true });
        try {
          for (const deadline = Date.now() + snapshotMs; snapshot.status === "creating"; ) {
            if (Date.now() >= deadline) throw fail(`The Groundbox snapshot was not done after ${snapshotMs / 60_000} minutes.`, "timeout", id, true);
            await pause(500);
            snapshot = await api.json<Snapshot>("GET", `/snapshots/${snapshot.id}`);
          }
          if (snapshot.status !== "ready") throw fail(`Groundbox could not save the VM: ${snapshot.error ?? snapshot.status}`, "provider", id);
        } catch (cause) {
          // Nobody else knows its ID, so it goes now, or once it is made.
          await dropSnapshot(snapshot.id).catch(() => {});
          throw cause;
        }
        return { id: snapshot.id };
      }),

    deleteSnapshot: dropSnapshot,

    /** The hosts Groundbox lets the VM reach. Null: any. */
    reachableHosts: (id: string) => call(id, async () => (await get(id)).allow_hosts),

    /** A key that cannot read sandboxes is refused before any VM is made. */
    verify: () => call(undefined, async () => void (await api.json("GET", "/sandboxes?limit=1"))),
  } satisfies Provider & { reachableHosts(id: string): Promise<string[] | null>; verify(): Promise<void> };
}

const sameHosts = (confirmed: string[] | null, asked: string[]) => {
  const names = (hosts: string[]) => hosts.map((host) => host.toLowerCase()).toSorted().join("\n");
  return confirmed !== null && names(confirmed) === names(asked);
};
