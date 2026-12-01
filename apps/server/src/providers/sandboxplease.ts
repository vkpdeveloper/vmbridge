import { SandboxError, type ErrorCode } from "@opencoredev/sandbox-sdk";
import {
  createHttpClient,
  type ExecInput,
  type ExecResult,
  type Fetch,
  type FileInfo,
  type HttpClient,
  type HttpFailure,
  type Provider,
  type SandboxInfo,
} from "@opencoredev/sandbox-sdk/provider";
import type { VmSize } from "@vmbridge/contracts";
import { execLine } from "./boxd-web.ts";
import { sdkDriver } from "./sdk.ts";
import { required, type ProviderDefinition } from "./types.ts";

/**
 * SandboxPlease (sandboxplease.com) over its HTTP API, as a sandbox-sdk provider. SandboxPlease is a router: one key
 * starts a sandbox on whichever provider it picks (Instabox, Tensorlake, Freestyle, E2B...) at that provider's list
 * price, and every call after that goes through the same API whatever the provider underneath.
 *
 * What the API has and the SDK expects, and how this fills the gaps:
 * - No labels. Create sends VM Bridge's key as the `Idempotency-Key`, so a retried create returns the same sandbox.
 *   `find` and `list` return nothing, which only turns off VM Bridge's cleanup of sandboxes it lost track of.
 * - No stdin on exec. Stdin, and a command line too long for one request, go up as files the command removes as it
 *   starts, as with Kubi.
 * - No stat, mkdir or remove. They run as short commands.
 * - Ports are public URLs on their own hostname, which T3's own session token protects.
 * - A sandbox lives 24 hours at most, paused or not (1 hour on accounts younger than 7 days), then SandboxPlease kills
 *   it. VM Bridge then sees it gone.
 * - No idle timeout is set: SandboxPlease's kills rather than pauses, and VM Bridge's keepAlive only runs while agents
 *   work, so a VM kept awake for an open but quiet T3 Code would be lost. The lifetime is the safety net, as Railway's
 *   and Kubi's lack of one is there.
 */

export type SandboxPleaseProvider = Provider<{ client: HttpClient<"api"> }, "pause" | "size"> & {
  /** Throws a readable error when the key is refused. */
  verify(): Promise<void>;
};

/** What SandboxPlease said about a failed call, kept as the error's cause: its error code and message. */
export class SandboxPleaseProblem extends Error {
  constructor(
    readonly status: number,
    readonly apiCode: string | undefined,
    message: string,
  ) {
    super(message);
  }
}

interface Sandbox {
  id: string;
  provider: string;
  status: "running" | "paused" | "killed";
  started_at: string;
  end_reason?: string | null;
}

export interface SandboxPleaseOptions {
  apiKey: string;
  /** Default: https://api.sandboxplease.com. Staging: https://api.staging.sandboxplease.com. */
  baseUrl?: string;
  /** Providers to try first, in order, such as `["instabox", "tensorlake"]`. Others still take it when they fail. */
  order?: string[];
  /** For tests. Default: the global `fetch`. */
  fetch?: Fetch;
}

export const defaultBaseUrl = "https://api.sandboxplease.com";

/**
 * Providers with a memory-keeping pause, public ports, a full day of life and live exec output, best first. E2B lives an
 * hour at most on SandboxPlease credits, so a day-long create skips it.
 */
export const defaultOrder = ["instabox", "tensorlake"];

/**
 * Never routed to: Blaxel refuses a pause on credits, and Freestyle ends a command after 5 minutes and streams no output,
 * while VM Bridge gives its setup and clones 10.
 */
const excluded = ["blaxel", "freestyle"];

/** Asked as exact machines, so every provider serves the same one. */
const machines: Record<VmSize, { cpu: number; memory_gb: number }> = {
  small: { cpu: 2, memory_gb: 4 },
  medium: { cpu: 4, memory_gb: 8 },
  large: { cpu: 8, memory_gb: 16 },
};

/** How many ended sandboxes one key may walk past before create gives up. */
const maxReplacements = 20;
/** SandboxPlease's longest lifetime. Nothing extends it, and pausing does not stop the clock. */
const lifetimeS = 24 * 60 * 60;

const inputDir = "/tmp/.sandbox-sdk/input";
/** Exec bodies are capped at 1 MiB. Longer command lines go up as a script. */
const commandLimit = 64 * 1024;
const notFoundMarker = "SDK_FILE_NOT_FOUND";
const callTimeoutMs = 60_000;
/** A create waits for the sandbox and for SandboxPlease's base image, about 20 s, and longer after a fallback. */
const createTimeoutMs = 5 * 60_000;

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
const fail = (message: string, code: ErrorCode, sandboxId?: string) => new SandboxError(message, { code, provider: "sandboxplease", sandboxId });

/** SandboxPlease's error codes the SDK and VM Bridge act on. Anything else keeps the SDK's mapping by HTTP status. */
const errorCodes: Record<string, ErrorCode> = {
  not_found: "not_found",
  sandbox_ended: "not_found",
  // A pause or resume still settling. The SDK's wake loop waits and tries again.
  sandbox_paused: "invalid_argument",
  insufficient_credits: "quota",
  key_limit_reached: "quota",
  policy_limit_reached: "quota",
  too_many_sandboxes: "quota",
  new_account_limit: "quota",
  no_eligible_provider: "unavailable",
  provider_unavailable: "unavailable",
  invalid_key: "auth",
  unauthorized: "auth",
  key_disabled: "auth",
};

const stateOf = (status: Sandbox["status"]): SandboxInfo["state"] => (status === "killed" ? "stopped" : status);

const info = (sandbox: Sandbox, key?: string): SandboxInfo => ({
  id: sandbox.id,
  key,
  labels: {},
  state: stateOf(sandbox.status),
  createdAt: Date.parse(sandbox.started_at),
});

function apiCode(failure: HttpFailure) {
  if (failure.kind !== "status") return undefined;
  const json = failure.body.json as { error?: { code?: unknown } } | undefined;
  const code = typeof json?.error?.code === "string" ? json.error.code : failure.body.code;
  return code && /^[a-z_]{1,63}$/.test(code) ? code : undefined;
}

/** The lifetime SandboxPlease allows when it refused the one asked for, or null for any other refusal. */
function allowedLifetime(error: unknown) {
  if (!(error instanceof SandboxError) || !(error.cause instanceof SandboxPleaseProblem)) return null;
  if (error.cause.apiCode !== "new_account_limit") return null;
  const seconds = /keep a sandbox at most (\d+) seconds/.exec(error.cause.message)?.[1];
  return seconds ? Number(seconds) : null;
}

export function sandboxplease(options: SandboxPleaseOptions): SandboxPleaseProvider {
  const { apiKey } = options;
  const order = options.order?.length ? options.order : defaultOrder;
  const fetcher = options.fetch ?? fetch.bind(globalThis);
  const baseUrl = (options.baseUrl || defaultBaseUrl).replace(/\/+$/, "");

  const client = createHttpClient({
    provider: "sandboxplease",
    label: "SandboxPlease",
    planes: { api: { baseUrl, auth: () => ({ authorization: `Bearer ${apiKey}` }) } },
    defaultPlane: "api",
    fetch: fetcher,
    timeoutMs: callTimeoutMs,
    secrets: () => [apiKey],
    authHint: "Create a key at sandboxplease.com/settings/keys.",
    mapError: (failure) => {
      const code = apiCode(failure);
      return code ? errorCodes[code] : undefined;
    },
    cause: (failure) => {
      if (failure.kind !== "status") return undefined;
      const json = failure.body.json as { error?: { message?: unknown } } | undefined;
      const message = typeof json?.error?.message === "string" ? json.error.message.slice(0, 300) : "";
      return new SandboxPleaseProblem(failure.status, apiCode(failure), message);
    },
  });

  const path = (id: string, rest = "") => `/v1/sandboxes/${encodeURIComponent(id)}${rest}`;
  const json = async <T>(method: "GET" | "POST" | "PUT" | "DELETE", url: string, sandboxId?: string, body?: unknown) =>
    (await client.request({ method, path: url, sandboxId, body })).json() as T;
  const get = (id: string) => json<Sandbox>("GET", path(id), id);

  /** Runs one command and waits for it, sending its output to `onChunk` as it arrives. */
  async function run(id: string, command: string, timeoutS: number, onChunk?: ExecInput["onChunk"], signal?: AbortSignal) {
    // Streamed so output reaches T3 live. The API answers once the command ends, plus 30 s of grace.
    const response = await client.stream({
      method: "POST",
      path: path(id, "/exec"),
      sandboxId: id,
      body: { cmd: command, timeout: timeoutS, stream: true },
      signal,
      timeoutMs: (timeoutS + 60) * 1000,
      idleTimeoutMs: (timeoutS + 60) * 1000,
    });
    let exitCode: number | null = null;
    let buffered = "";
    const decoder = new TextDecoder();
    const handle = (line: string) => {
      if (!line.trim()) return;
      const event = JSON.parse(line) as { type: string; data?: string; exit_code?: number; message?: string };
      if (event.type === "stdout" || event.type === "stderr") onChunk?.({ stream: event.type, text: event.data ?? "" });
      else if (event.type === "exit") exitCode = event.exit_code ?? null;
      else if (event.type === "error") throw fail(`SandboxPlease could not run the command: ${event.message ?? "no reason given"}`, "provider", id);
    };
    for await (const chunk of response.body!) {
      buffered += decoder.decode(chunk, { stream: true });
      let newline = buffered.indexOf("\n");
      while (newline >= 0) {
        handle(buffered.slice(0, newline));
        buffered = buffered.slice(newline + 1);
        newline = buffered.indexOf("\n");
      }
    }
    handle(buffered + decoder.decode());
    return exitCode as number | null;
  }

  /** Runs a short guest command and returns its stdout. Any failure is the operation's failure. */
  async function raw(id: string, command: string) {
    let stdout = "";
    const exitCode = await run(id, command, 60, (chunk) => {
      if (chunk.stream === "stdout") stdout += chunk.text;
    });
    if (exitCode !== 0) throw fail("Guest operation failed", "provider", id);
    return stdout;
  }

  const writeFile = async (id: string, file: string, data: Uint8Array) => {
    await client.request({
      method: "PUT",
      path: path(id, "/files"),
      sandboxId: id,
      query: { path: file },
      body: data,
      headers: { "content-type": "application/octet-stream" },
    });
  };

  async function exec(id: string, input: ExecInput): Promise<ExecResult> {
    if (input.signal?.aborted) return { exitCode: null, timedOut: true };
    const tag = `vmbridge-exec-${crypto.randomUUID()}`;
    // Stdin, and a command line over the cap, go up as files the command removes as it starts. Until then they can hold
    // sign-ins, so only the VM's user can read them, and they are removed below if the command never ran.
    const uploads: string[] = [];
    const upload = async (text: (file: string) => string) => {
      const file = `${inputDir}/${crypto.randomUUID()}`;
      uploads.push(file);
      await writeFile(id, file, new TextEncoder().encode(text(file)));
      await raw(id, `chmod 600 ${quote(file)}`);
      return file;
    };
    let ran = false;
    try {
      const stdin = input.stdin;
      const stdinPath = stdin ? await upload(() => stdin) : undefined;
      let line = execLine(input, stdinPath, tag);
      if (line.length > commandLimit) {
        // `sh` keeps reading the script it opened after the script removes itself.
        const long = line;
        const script = await upload((file) => `rm -f -- ${quote(file)}\n${long}\n`);
        line = `exec sh ${quote(script)}`;
      }
      const started = Date.now();
      let exitCode: number | null;
      try {
        // SandboxPlease's own limit only backs up `timeout` in the guest, which ends the command and its children first.
        exitCode = await run(id, line, Math.ceil(input.timeoutMs / 1000) + 15, input.onChunk, input.signal);
      } catch (error) {
        if (!input.signal?.aborted) throw error;
        // As in boxd-web.ts: `[v]` keeps the pattern from matching the kill itself, and `timeout` leads the group.
        const pattern = quote(`[v]${tag.slice(1)}`);
        await raw(id, `for p in $(pgrep -f ${pattern}); do kill -9 -"$p" 2>/dev/null; kill -9 "$p" 2>/dev/null; done; true`).catch(() => {});
        return { exitCode: null, timedOut: true };
      }
      ran = true;
      // 124 is `timeout`'s own exit code, 137 its kill after the grace period.
      const timedOut = (exitCode === 124 || exitCode === 137) && Date.now() - started >= input.timeoutMs;
      return { exitCode: timedOut ? null : exitCode, timedOut };
    } finally {
      if (uploads.length > 0 && !ran) await raw(id, `rm -f -- ${uploads.map(quote).join(" ")}`).catch(() => {});
    }
  }

  const portUrl = async (id: string, port: number) => (await json<{ url: string }>("GET", path(id, `/ports/${port}`), id)).url;

  /**
   * The SDK waits for a port by fetching its URL with 1 s per attempt, and an attempt it aborts takes its connection with
   * it. A new TLS connection to a provider's edge far from VM Bridge (Paris to Instabox's US West: 0.8 to 1.4 s) can take
   * longer than that every time, so T3 never counted as ready. One full request first leaves a kept-alive connection the
   * attempts reuse, at about 0.3 s. Any answer will do, even before anything listens on the port.
   */
  const warm = (url: string) =>
    fetcher(url, { redirect: "manual", signal: AbortSignal.timeout(5000) })
      .then((response) => response.arrayBuffer())
      .catch(() => undefined);

  async function stat(id: string, file: string): Promise<FileInfo> {
    const out = await raw(id, `if [ ! -e ${quote(file)} ] && [ ! -L ${quote(file)} ]; then echo ${notFoundMarker}; else stat -c '%F|%s|%Y' -- ${quote(file)}; fi`);
    if (out.trim() === notFoundMarker) throw fail("File does not exist", "file_not_found", id);
    const [type = "", size = "0", modified = "0"] = out.trim().split("|");
    return {
      path: file,
      type: type === "directory" ? "directory" : type === "symbolic link" ? "symlink" : "file",
      size: Number(size),
      modifiedAt: Number(modified) * 1000,
    };
  }

  async function list(id: string, dir: string): Promise<FileInfo[]> {
    const out = await raw(
      id,
      `if [ ! -d ${quote(dir)} ]; then echo ${notFoundMarker}; else find ${quote(dir)} -mindepth 1 -maxdepth 1 -printf '%y|%s|%T@|%f\\0'; fi`,
    );
    if (out.trim() === notFoundMarker) throw fail("Directory does not exist", "file_not_found", id);
    return out
      .split("\0")
      .filter((entry) => entry.trim())
      .map((entry) => {
        const [type = "f", size = "0", modified = "0", ...name] = entry.split("|");
        return {
          path: `${dir.replace(/\/+$/, "")}/${name.join("|")}`,
          type: type === "d" ? "directory" : type === "l" ? "symlink" : "file",
          size: Number(size),
          modifiedAt: Math.round(Number(modified) * 1000),
        } satisfies FileInfo;
      })
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  }

  return {
    name: "sandboxplease",
    keyMode: "best-effort",
    capabilities: new Set(["pause", "size"] as const),

    verify: async () => {
      await json("GET", "/v1/key");
    },

    create: async (input) => {
      if (input.from !== undefined) throw fail("SandboxPlease snapshots are not supported here", "unsupported");
      const size = typeof input.size === "object" ? { cpu: input.size.cpu, memory_gb: Math.ceil(input.size.memoryMb / 1024) } : machines[input.size ?? "medium"];
      const body = (timeout: number) => ({
        sandbox: "auto",
        size,
        timeout,
        ...(input.idleTimeoutMs ? { idle_timeout: Math.ceil(input.idleTimeoutMs / 1000) } : {}),
        ...(input.env && Object.keys(input.env).length ? { env: input.env } : {}),
        provider: { require: ["pause", "ports"], ignore: excluded, order, allow_fallbacks: true },
      });
      // The same key returns the same sandbox, so sending it again never starts a second one.
      const send = async (key: string, timeout: number) => {
        const request = () =>
          client.request({
            method: "POST",
            path: "/v1/sandboxes",
            body: body(timeout),
            timeoutMs: createTimeoutMs,
            headers: { "idempotency-key": `vmbridge-${key}` },
          });
        try {
          return (await request()).json() as unknown as Sandbox;
        } catch (error) {
          // SandboxPlease keeps creating after this side gave up, and records the sandbox under the key once it runs.
          const unknown = error instanceof SandboxError && (error.code === "timeout" || error.code === "outcome_unknown");
          if (!unknown) throw error;
          return (await request()).json() as unknown as Sandbox;
        }
      };
      const create = async (key: string) => {
        try {
          return await send(key, lifetimeS);
        } catch (error) {
          // Accounts younger than 7 days keep a sandbox an hour at most. The refused create started nothing.
          const allowed = allowedLifetime(error);
          if (allowed === null) throw error;
          return send(key, allowed);
        }
      };
      const key = input.key ?? crypto.randomUUID();
      let sandbox = await create(key);
      // A key reused after its sandbox ended returns that ended sandbox. Its replacements take the next keys, `-r1`,
      // `-r2`..., which are just as stable: a repeated create walks to the same live replacement instead of starting
      // another one.
      for (let generation = 1; sandbox.status === "killed"; generation++) {
        if (generation > maxReplacements) throw fail(`Every SandboxPlease sandbox under key ${key} has ended`, "provider");
        sandbox = await create(`${key}-r${generation}`);
      }
      try {
        // The SDK runs commands in /workspace, which the sandbox's user cannot always create alone.
        await raw(
          sandbox.id,
          `if [ "$(id -u)" = 0 ]; then mkdir -p /workspace; else sudo -n install -d -o "$(id -u)" -g "$(id -g)" /workspace; fi && mkdir -p ${inputDir} && chmod 700 ${inputDir}`,
        );
        return info(sandbox, input.key);
      } catch (error) {
        await client.cleanup({ method: "DELETE", path: path(sandbox.id), sandboxId: sandbox.id }).catch(() => {});
        throw error;
      }
    },

    find: async () => undefined,

    connect: async (id) => {
      const sandbox = await get(id);
      if (sandbox.status === "killed") throw fail(`The SandboxPlease sandbox ended: ${sandbox.end_reason ?? "killed"}`, "not_found", id);
      return info(sandbox);
    },

    list: async () => [],

    destroy: async (id) => {
      await json("DELETE", path(id), id);
    },

    exec: (id, input) => exec(id, input),

    files: {
      writeCreatesParents: false,
      writeSupportsMode: false,
      read: async (id, file) => {
        try {
          return (await client.request({ method: "GET", path: path(id, "/files"), sandboxId: id, query: { path: file } })).body;
        } catch (error) {
          // A missing file reaches the API as the provider's failure, a 502. `stat` throws file_not_found when that is why.
          if (error instanceof SandboxError && (error.code === "unavailable" || error.code === "provider")) await stat(id, file);
          throw error;
        }
      },
      write: (id, file, data) => writeFile(id, file, data),
      stat,
      list,
      mkdir: async (id, dir) => void (await raw(id, `mkdir -p -- ${quote(dir)}`)),
      remove: async (id, file, { recursive }) => {
        const out = await raw(
          id,
          `if [ ! -e ${quote(file)} ] && [ ! -L ${quote(file)} ]; then echo ${notFoundMarker}; else rm -f${recursive ? "r" : ""} -- ${quote(file)}; fi`,
        );
        if (out.trim() === notFoundMarker) throw fail("File does not exist", "file_not_found", id);
      },
    },

    // A public URL on its own hostname. It stays the same across pause and resume.
    previewUrl: async (id, port) => {
      const url = await portUrl(id, port);
      await warm(url);
      return { url };
    },

    native: () => ({ client }),

    pause: async (id) => {
      const sandbox = await get(id);
      if (sandbox.status === "paused") return;
      await json("POST", path(id, "/pause"), id);
    },

    resume: async (id) => {
      const sandbox = await get(id);
      if (sandbox.status === "running") return;
      await json("POST", path(id, "/resume"), id);
    },
  };
}

export const sandboxpleaseProvider: ProviderDefinition = {
  id: "sandboxplease",
  label: "SandboxPlease",
  website: "https://sandboxplease.com",
  fields: [
    {
      key: "apiKey",
      label: "API key",
      kind: "secret",
      required: true,
      placeholder: "sp-v1-...",
      help: "One key for every sandbox provider, at each provider's list price. Create one at sandboxplease.com/settings/keys.",
    },
    {
      key: "order",
      label: "Providers to try first",
      kind: "text",
      required: false,
      placeholder: defaultOrder.join(","),
      help: "Comma-separated, best first. Only providers that can pause and open ports take VM Bridge's VMs, and the others still take one when these fail.",
    },
    {
      key: "baseUrl",
      label: "API address",
      kind: "text",
      required: false,
      placeholder: defaultBaseUrl,
      help: "Leave empty, unless you use SandboxPlease staging or your own deployment.",
    },
  ],
  features: {
    // Every provider SandboxPlease routes these VMs to pauses with memory kept. The routed provider is not known before
    // create, so VM Bridge plays safe and restarts OpenCode on wake. T3 is checked on every wake anyway.
    sleep: "pause",
    keepsDisk: true,
    keepsMemory: false,
  },
  sizes: { small: "2 vCPU, 4 GB", medium: "4 vCPU, 8 GB", large: "8 vCPU, 16 GB" },
  defaultSize: "medium",

  open(config) {
    const provider = sandboxplease({
      apiKey: required(config, "apiKey", "SandboxPlease API key"),
      baseUrl: config.values.baseUrl?.trim() || undefined,
      order: (config.values.order ?? "")
        .split(",")
        .map((entry) => entry.trim().toLowerCase())
        .filter(Boolean),
    });
    return { ...sdkDriver({ id: "sandboxplease", provider, sleep: "pause" }), verify: provider.verify };
  },
};
