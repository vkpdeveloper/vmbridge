import { createSandbox, SandboxError, type ErrorCode } from "@opencoredev/sandbox-sdk";
import type { ExecInput, ExecResult, FileInfo, Provider, SandboxInfo } from "@opencoredev/sandbox-sdk/provider";
import { sleep } from "../runtime.ts";
import { relayedAuthorization } from "../vm/backend.ts";
import { devRelayPort, opencodePort } from "../vm/opencode.ts";
import { root, t3Port } from "../vm/runtime.ts";
import { sdkDriver } from "./sdk.ts";
import { machines, sizeFields } from "./sizes.ts";
import { required, type ProviderDefinition, type ProviderState } from "./types.ts";

/**
 * Daytona (daytona.com, "Daytona 2") over its REST API, as a sandbox-sdk provider. Sandboxes are persistent Linux VMs:
 * pause keeps memory and disk, and each one is created at the machine its size asks for, up to the plan's limit (64
 * cores and 128 GiB on Starter). Commands and files go through the sandbox's toolbox at `toolbox_proxy_url`.
 *
 * The older daytona.io API (Daytona v0) is a separate platform with separate accounts and keys. Its sandboxes can be
 * imported in Daytona's dashboard.
 */

const apiUrl = "https://api.daytona.com";

/** Daytona counts CPU in cores of 2 vCPUs, in steps of half a core. */
const coresFor = (vcpus: number) => Math.max(0.5, Math.ceil(vcpus) / 2);

/** How long a sandbox runs before Daytona pauses it, in case VM Bridge is down. `keepAlive` restarts the count. */
const timeoutSeconds = 60 * 60;

/** The VM port of the relay every preview goes through (see `relayScript`). */
const relayPort = 4798;
/** The request header that names the VM port a relayed request is for. */
const relayTarget = "x-vmbridge-target";
/** VM Bridge's own ports, the only ones the relay reaches: T3, OpenCode and the dev server relay. */
const relayPorts = [t3Port, opencodePort, devRelayPort];

/**
 * Daytona's preview proxy removes every credential header, `Authorization` included, before the VM, and T3 and
 * OpenCode take theirs only there. Previews go through this relay instead: it puts `x-vmbridge-authorization` (which VM
 * Bridge sends beside `Authorization`, see vm/backend.ts) back as `Authorization` and passes the request to the port
 * `x-vmbridge-target` names. Daytona still needs its preview token first. WebSockets pass too. Node comes from setup,
 * so the launcher waits for it.
 */
const relayScript = `const http = require("http");
const net = require("net");
const fs = require("fs");
const [listen, file] = [Number(process.argv[2]), process.argv[3]];
const allowed = new Set(${JSON.stringify(relayPorts)});
const target = (request) => {
  const port = Number(request.headers["${relayTarget}"]);
  return allowed.has(port) ? port : 0;
};
const headers = (raw, port) => {
  const kept = [];
  let auth;
  for (let i = 0; i < raw.length; i += 2) {
    const name = raw[i].toLowerCase();
    if (name === "${relayedAuthorization}") auth = raw[i + 1];
    if (name === "authorization" || name === "${relayedAuthorization}" || name === "${relayTarget}") continue;
    kept.push(raw[i], name === "host" ? "localhost:" + port : raw[i + 1]);
  }
  if (auth) kept.push("authorization", auth);
  return kept;
};
const server = http.createServer((request, response) => {
  const port = target(request);
  if (!port) return response.writeHead(403).end();
  const upstream = http.request({ host: "127.0.0.1", port, method: request.method, path: request.url, headers: headers(request.rawHeaders, port) }, (answer) => {
    response.writeHead(answer.statusCode, answer.rawHeaders);
    answer.pipe(response);
  });
  upstream.on("error", () => {
    if (!response.headersSent) response.writeHead(502);
    response.end();
  });
  request.pipe(upstream);
});
server.on("upgrade", (request, socket, head) => {
  const port = target(request);
  if (!port) return socket.end("HTTP/1.1 403 Forbidden\\r\\n\\r\\n");
  const upstream = net.connect({ port, host: "127.0.0.1" }, () => {
    const lines = [request.method + " " + request.url + " HTTP/1.1"];
    const kept = headers(request.rawHeaders, port);
    for (let i = 0; i < kept.length; i += 2) lines.push(kept[i] + ": " + kept[i + 1]);
    upstream.write(lines.join("\\r\\n") + "\\r\\n\\r\\n");
    upstream.write(head);
    socket.pipe(upstream).pipe(socket);
  });
  upstream.on("error", () => socket.destroy());
  socket.on("error", () => upstream.destroy());
});
server.listen(listen, "0.0.0.0", () => fs.writeFileSync(file, String(process.pid)));`;

const relayFile = "/tmp/vmbridge-daytona-relay";
/** Starts the relay unless it runs, waiting up to 15 minutes in the background for setup to install Node. */
const relayProgram = `if [ -s ${relayFile} ] && kill -0 "$(cat ${relayFile})" 2>/dev/null; then exit 0; fi
nohup sh -c 'for _ in $(seq 900); do . ${root}/env 2>/dev/null; if command -v node >/dev/null; then exec node ${relayFile}.js ${relayPort} ${relayFile}; fi; sleep 1; done' >/dev/null 2>&1 &`;

const defaultSizes = { small: "2 vCPU, 4 GB", medium: "4 vCPU, 8 GB", large: "8 vCPU, 16 GB" };

/** Labels the SDK's own adapters put on its sandboxes, so `find` and `list` can tell them apart. */
const sdkLabel = "sandbox-sdk";
const keyLabel = "sandbox-sdk-key";

interface DaytonaSandbox {
  id: string;
  status: string;
  labels?: Record<string, string> | null;
  created_at?: string | null;
  toolbox_proxy_url?: string | null;
  error?: string | null;
}

interface ProcessRecord {
  id: string;
  state: "starting" | "provisioning" | "running" | "terminal";
  exitCode?: number | null;
  reason?: "exited" | "signaled" | "timed_out" | "lost" | "failed" | null;
  logs?: LogPage | null;
}

interface LogPage {
  eof: boolean;
  frames: { channel: string; data: string }[];
  nextCursor: string;
}

interface ToolboxFile {
  path: string;
  size: number;
  mode: string;
  isDir: boolean;
  modifiedAt: string;
}

const paused = new Set(["pausing", "paused"]);
const gone = new Set(["deleting", "deleted"]);
const broken = new Set(["failed", "lost"]);

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

const stateOf = (status: string): ProviderState => (status === "running" ? "running" : paused.has(status) ? "paused" : "stopped");

const fail = (message: string, code: ErrorCode, sandboxId?: string) => new SandboxError(message, { code, provider: "daytona", sandboxId });

function codeFor(status: number, body: { code?: string }): ErrorCode {
  if (body.code === "FILE_NOT_FOUND") return "file_not_found";
  if (status === 401 || status === 403) return "auth";
  if (status === 404 || status === 410) return "not_found";
  if (status === 402 || status === 429) return "quota";
  if (status === 408 || status === 504) return "timeout";
  if (status >= 500) return "unavailable";
  return "invalid_argument";
}

export interface DaytonaOptions {
  apiKey: string;
  /** Control calls and short guest operations. Default: 30 s. */
  requestTimeoutMs?: number;
}

export type DaytonaProvider = Provider<Record<string, never>, "pause" | "size" | "snapshot" | "snapshot-delete"> & {
  /** Restarts the sandbox's run timer, which pauses it when it runs out. */
  keepAlive(id: string): Promise<void>;
};

export function daytona2(options: DaytonaOptions): DaytonaProvider {
  const { apiKey } = options;
  const requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
  const toolboxes = new Map<string, string>();

  async function request<T>(
    url: string,
    init: { method?: string; json?: unknown; body?: FormData; timeoutMs?: number; raw?: boolean } = {},
    sandboxId?: string,
  ): Promise<T> {
    let response: Response;
    try {
      response = await fetch(url, {
        method: init.method ?? "GET",
        headers: { authorization: `Bearer ${apiKey}`, ...(init.json === undefined ? {} : { "content-type": "application/json" }) },
        body: init.json === undefined ? init.body : JSON.stringify(init.json),
        signal: AbortSignal.timeout(init.timeoutMs ?? requestTimeoutMs),
      });
    } catch (error) {
      const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
      throw fail(`Daytona request failed: ${error instanceof Error ? error.message : String(error)}`, timedOut ? "timeout" : "unavailable", sandboxId);
    }
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      let body: { code?: string; message?: string } = {};
      try {
        body = JSON.parse(text) as typeof body;
      } catch {}
      const detail = (body.message ?? text.slice(0, 300)).replaceAll(apiKey, "<redacted>");
      throw fail(`Daytona ${body.code ?? response.status}: ${detail}`, codeFor(response.status, body), sandboxId);
    }
    if (init.raw) return new Uint8Array(await response.arrayBuffer()) as T;
    if (response.status === 204) return undefined as T;
    const text = await response.text();
    return (text ? JSON.parse(text) : undefined) as T;
  }

  const api = <T>(path: string, init?: Parameters<typeof request>[1], sandboxId?: string) => request<T>(`${apiUrl}${path}`, init, sandboxId);

  const getSandbox = (id: string) => api<DaytonaSandbox>(`/sandboxes/${encodeURIComponent(id)}`, {}, id);

  async function toolboxUrl(id: string) {
    let base = toolboxes.get(id);
    if (!base) {
      const sandbox = await getSandbox(id);
      if (!sandbox.toolbox_proxy_url) throw fail("Daytona gave no toolbox address for this sandbox", "unavailable", id);
      base = `${sandbox.toolbox_proxy_url.replace(/\/+$/, "")}/${encodeURIComponent(id)}`;
      toolboxes.set(id, base);
    }
    return base;
  }

  const toolbox = async <T>(id: string, path: string, init?: Parameters<typeof request>[1]) =>
    request<T>(`${await toolboxUrl(id)}${path}`, init, id);

  const query = (params: Record<string, string | number | boolean>) =>
    new URLSearchParams(Object.entries(params).map(([key, value]): [string, string] => [key, String(value)])).toString();

  function describe(sandbox: DaytonaSandbox): SandboxInfo {
    const labels = { ...sandbox.labels };
    const key = labels[keyLabel];
    // The SDK's listing keeps only sandboxes labelled `sandbox-sdk: 1`, so that label stays.
    delete labels[keyLabel];
    const createdAt = sandbox.created_at ? Date.parse(sandbox.created_at) : Date.now();
    return { id: sandbox.id, ...(key ? { key } : {}), labels, createdAt, state: stateOf(sandbox.status) };
  }

  /** Every sandbox carrying `labels` that is not being deleted. */
  async function search(labels: Record<string, string>) {
    const found: DaytonaSandbox[] = [];
    let cursor: string | null = null;
    do {
      const params: Record<string, string> = { labels: JSON.stringify(labels), limit: "100" };
      if (cursor) params.cursor = cursor;
      const page: { sandboxes: DaytonaSandbox[]; next_cursor?: string | null } = await api(`/sandboxes/search?${query(params)}`);
      found.push(...page.sandboxes.filter((sandbox) => !gone.has(sandbox.status)));
      cursor = page.next_cursor ?? null;
    } while (cursor);
    return found;
  }

  async function waitFor(id: string, done: (status: string) => boolean, timeoutMs: number) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const sandbox = await getSandbox(id);
      if (done(sandbox.status)) return sandbox;
      if (gone.has(sandbox.status)) throw fail(`Daytona sandbox ${id} was deleted`, "not_found", id);
      if (broken.has(sandbox.status)) throw fail(`Daytona sandbox ${id} is ${sandbox.status}: ${sandbox.error ?? "no reason given"}`, "provider", id);
      if (Date.now() > deadline) throw fail(`Daytona sandbox ${id} is still ${sandbox.status}`, "timeout", id);
      await sleep(1_000);
    }
  }

  /** Runs a short guest command, failing when it does not exit 0. Returns its stdout. */
  async function raw(id: string, command: string) {
    let stdout = "";
    const result = await exec(id, {
      command,
      cwd: "/",
      env: {},
      timeoutMs: requestTimeoutMs,
      onChunk: (chunk) => {
        if (chunk.stream === "stdout") stdout += chunk.text;
      },
    });
    if (result.exitCode !== 0) throw fail("Guest operation failed", "provider", id);
    return stdout;
  }

  async function exec(id: string, input: ExecInput): Promise<ExecResult> {
    if (input.signal?.aborted) return { exitCode: null, timedOut: true };
    const tag = `vmbridge-${crypto.randomUUID()}`;
    for (const name of Object.keys(input.env)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw fail(`Invalid environment variable name: ${name}`, "invalid_argument", id);
    }
    const kill = () => toolbox(id, "/processes:kill", { method: "POST", json: { tag } }).catch(() => {});
    const emit = (page: LogPage | null | undefined) => {
      for (const frame of page?.frames ?? []) {
        if (frame.data && (frame.channel === "stdout" || frame.channel === "stderr")) input.onChunk({ stream: frame.channel, text: frame.data });
      }
      return page?.nextCursor;
    };

    // Without input, the create waits up to 10 s and brings the first log page. With input it must return at once,
    // and only leaving out `waitMs` does that (`0` waits for the end).
    const started: ProcessRecord = await toolbox(id, input.stdin === undefined ? `/processes?${query({ waitMs: 10_000, logs: "text" })}` : "/processes", {
      method: "POST",
      json: {
        kind: "exec",
        // A missing cwd fails the command (exit 2), not the call, as on the SDK's other providers.
        shellCommand: `cd -- ${quote(input.cwd)} || exit 2\n${input.command}`,
        cwd: "/",
        env: input.env,
        stdin: input.stdin === undefined ? "closed" : "open",
        tag,
        timeoutMs: input.timeoutMs,
        keepLogs: "on_exit_ttl",
      },
      timeoutMs: requestTimeoutMs + 10_000,
    });
    if (input.stdin !== undefined) {
      // A command that ends without reading its input (a missing cwd) has exited by now, which is not an error here.
      await toolbox(id, `/processes/${started.id}/stdin`, { method: "POST", json: { data: input.stdin, eof: true } }).catch((error: unknown) => {
        if (!(error instanceof SandboxError && error.message.includes("PROCESS_TERMINAL"))) throw error;
      });
    }

    let cursor = emit(started.logs);
    let record: ProcessRecord = started;
    const deadline = Date.now() + input.timeoutMs + 15_000;
    let aborted = false;
    const onAbort = () => {
      aborted = true;
    };
    input.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      while (record.state !== "terminal") {
        if (aborted || Date.now() > deadline) {
          await kill();
          return { exitCode: null, timedOut: true };
        }
        // Returns as soon as the process ends, or after 2 s either way; the record says which.
        await toolbox(id, `/processes/${started.id}/wait?${query({ timeoutMs: 2_000 })}`);
        record = await toolbox<ProcessRecord>(id, `/processes/${started.id}`);
        if (record.state !== "terminal" && input.streaming) {
          cursor = emit(await toolbox<LogPage>(id, `/processes/${started.id}/logs?${query({ cursor: cursor ?? "" })}`)) ?? cursor;
        }
      }
      // The rest of the output. Daytona may still be flushing it as the process ends; `eof` says it has all of it.
      for (let empty = 0; empty < 50; ) {
        const page = await toolbox<LogPage>(id, `/processes/${started.id}/logs?${query({ cursor: cursor ?? "" })}`);
        cursor = emit(page) ?? cursor;
        if (page.eof) break;
        if (page.frames.length === 0) {
          empty++;
          await sleep(100);
        }
      }
    } finally {
      input.signal?.removeEventListener("abort", onAbort);
    }
    if (record.reason === "timed_out") {
      // Daytona's timeout ends the command; the kill also ends anything it left running.
      await kill();
      return { exitCode: null, timedOut: true };
    }
    return { exitCode: record.exitCode ?? null, timedOut: false };
  }

  const fileInfo = (file: ToolboxFile): FileInfo => ({
    path: file.path,
    type: file.mode.startsWith("l") ? "symlink" : file.isDir ? "directory" : "file",
    size: file.size,
    modifiedAt: Date.parse(file.modifiedAt),
  });

  async function waitForImage(name: string, id: string) {
    const deadline = Date.now() + 30 * 60_000;
    for (;;) {
      const image: { id: string; status: string; error?: string | null } = await api(`/images/${encodeURIComponent(name)}`, {}, id);
      if (image.status === "ready") return image.id;
      if (image.status === "failed") throw fail(`Daytona could not save the image: ${image.error ?? "no reason given"}`, "provider", id);
      if (Date.now() > deadline) throw fail("Daytona did not finish the image within 30 minutes", "timeout", id);
      await sleep(3_000);
    }
  }

  const relayUpload = () => {
    const form = new FormData();
    form.append("file", new Blob([relayScript]), "relay.js");
    return form;
  };

  const keepAlive = async (id: string) => {
    await api(`/sandboxes/${encodeURIComponent(id)}/lifecycle-policy`, { method: "PATCH", json: { timeout_seconds: timeoutSeconds } }, id);
  };

  return {
    name: "daytona",
    keyMode: "best-effort",
    capabilities: new Set(["pause", "size", "snapshot", "snapshot-delete"] as const),

    async create(input) {
      if (input.size !== undefined && typeof input.size !== "object") throw fail("Daytona needs a machine size, not a preset", "unsupported");
      const machine = input.size;
      const created: DaytonaSandbox = await api("/sandboxes", {
        method: "POST",
        json: {
          // A base image VM Bridge saved with `snapshot`, which any machine can start from.
          ...(input.from ? { image: input.from } : {}),
          persistent: true,
          labels: { ...input.labels, [sdkLabel]: "1", ...(input.key ? { [keyLabel]: input.key } : {}) },
          ...(machine
            ? {
                // Maximums only: Daytona bills CPU and memory at the larger of the guarantee and use, so leaving the
                // guarantees at its defaults bills what agents use, not the whole machine while it idles.
                cores_max: coresFor(machine.cpu),
                memory_max_mib: machine.memoryMb,
                ...(machine.diskGb ? { disk_max_mib: machine.diskGb * 1024 } : {}),
              }
            : {}),
          env: input.env ?? {},
          ports: (input.ports ?? []).map((port) => ({ port })),
          lifecycle_policy: { timeout_seconds: timeoutSeconds, on_timeout: "pause" },
          wait_seconds: 30,
        },
        timeoutMs: 60_000,
      });
      try {
        const sandbox = created.status === "running" ? created : await waitFor(created.id, (status) => status === "running", 10 * 60_000);
        if (created.toolbox_proxy_url) toolboxes.set(created.id, `${created.toolbox_proxy_url.replace(/\/+$/, "")}/${encodeURIComponent(created.id)}`);
        // The SDK runs commands in /workspace, which Daytona's image does not have. An image VM Bridge saved has it.
        if (!input.from) await raw(created.id, "mkdir -p /workspace");
        return { ...describe({ ...sandbox, labels: { ...input.labels, [sdkLabel]: "1", ...(input.key ? { [keyLabel]: input.key } : {}) } }), state: "running" };
      } catch (error) {
        await api(`/sandboxes/${encodeURIComponent(created.id)}`, { method: "DELETE" }).catch(() => {});
        throw error;
      }
    },

    async find(key) {
      const [sandbox] = await search({ [keyLabel]: key });
      return sandbox ? describe(sandbox) : undefined;
    },

    async connect(id) {
      const sandbox = await getSandbox(id);
      if (gone.has(sandbox.status)) throw fail(`Daytona sandbox ${id} was deleted`, "not_found", id);
      return describe(sandbox);
    },

    list: async (labels) => (await search({ ...labels })).map(describe),

    async destroy(id) {
      toolboxes.delete(id);
      try {
        await api(`/sandboxes/${encodeURIComponent(id)}`, { method: "DELETE" }, id);
      } catch (error) {
        if (!(error instanceof SandboxError && error.code === "not_found")) throw error;
      }
    },

    exec,

    files: {
      writeCreatesParents: true,
      writeSupportsMode: true,
      read: (id, path) => toolbox<Uint8Array>(id, `/files/download?${query({ path })}`, { raw: true, timeoutMs: 120_000 }),
      async write(id, path, data, writeOptions) {
        const form = new FormData();
        form.append("file", new Blob([data as Uint8Array<ArrayBuffer>]), "file");
        await toolbox(id, `/files/upload?${query({ path })}`, { method: "POST", body: form, timeoutMs: 120_000 });
        if (writeOptions?.mode !== undefined) {
          await toolbox(id, `/files/permissions?${query({ path, mode: writeOptions.mode.toString(8).padStart(4, "0") })}`, { method: "POST" });
        }
      },
      list: async (id, path) => (await toolbox<ToolboxFile[]>(id, `/files?${query({ path })}`)).map(fileInfo),
      stat: async (id, path) => fileInfo(await toolbox<ToolboxFile>(id, `/files/info?${query({ path })}`)),
      async remove(id, path, { recursive }) {
        await toolbox(id, `/files?${query({ path, recursive })}`, { method: "DELETE" });
      },
      async mkdir(id, path) {
        await raw(id, `mkdir -p -- ${quote(path)}`);
      },
    },

    async previewUrl(id, port) {
      if (!relayPorts.includes(port)) throw fail(`VM Bridge previews only its own ports here, not ${port}`, "unsupported", id);
      await toolbox(id, `/files/upload?${query({ path: `${relayFile}.js` })}`, { method: "POST", body: relayUpload() });
      await raw(id, relayProgram);
      await api(`/sandboxes/${encodeURIComponent(id)}/ports/${relayPort}`, { method: "PUT", json: { public: false } }, id);
      const preview: { url: string; token: string } = await api(`/sandboxes/${encodeURIComponent(id)}/ports/${relayPort}/preview-url`, { method: "POST" }, id);
      return { url: preview.url, headers: { "x-daytona-preview-token": preview.token, [relayTarget]: String(port) } };
    },

    native: () => ({}),

    async pause(id) {
      await api(`/sandboxes/${encodeURIComponent(id)}/pause`, { method: "POST" }, id);
      await waitFor(id, (status) => status === "paused", 5 * 60_000);
    },

    async resume(id) {
      const { status } = await getSandbox(id);
      if (status !== "running") {
        if (status === "pausing") await waitFor(id, (next) => next === "paused", 5 * 60_000);
        if (status === "stopped" || status === "stopping") {
          await waitFor(id, (next) => next === "stopped", 5 * 60_000);
          await api(`/sandboxes/${encodeURIComponent(id)}/start`, { method: "POST" }, id);
        } else {
          await api(`/sandboxes/${encodeURIComponent(id)}/resume`, { method: "POST" }, id);
        }
        await waitFor(id, (next) => next === "running", 10 * 60_000);
      }
      await keepAlive(id);
    },

    keepAlive,

    // A filesystem image, not a Daytona snapshot: an image keeps the disk only, and any machine size can start from it.
    async snapshot(id) {
      const name = `vmbridge-base-${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
      try {
        await api(`/sandboxes/${encodeURIComponent(id)}/images`, { method: "POST", json: { name } }, id);
        return { id: await waitForImage(name, id) };
      } catch (error) {
        await api(`/images/${encodeURIComponent(name)}`, { method: "DELETE" }).catch(() => {});
        throw error;
      }
    },

    async deleteSnapshot(imageId) {
      try {
        await api(`/images/${encodeURIComponent(imageId)}`, { method: "DELETE" });
        return true;
      } catch (error) {
        if (error instanceof SandboxError && error.code === "not_found") return false;
        throw error;
      }
    },
  };
}

export const daytonaProvider: ProviderDefinition = {
  id: "daytona",
  label: "Daytona",
  website: "https://daytona.com",
  fields: [
    { key: "apiKey", label: "API key", kind: "secret", required: true, help: "Create a key at app.daytona.com. Keys from the older app.daytona.io do not work here." },
    ...sizeFields(defaultSizes, true),
  ],
  features: {
    sleep: "pause",
    keepsDisk: true,
    keepsMemory: true,
  },
  sizes: defaultSizes,
  customSizes: { disk: true },
  defaultSize: "medium",

  open(config) {
    const provider = daytona2({ apiKey: required(config, "apiKey", "Daytona API key") });
    const base = sdkDriver({ id: "daytona", provider, sleep: "pause" });

    return {
      ...base,

      // The SDK driver leaves size out when starting from a base, since most providers' snapshots fix it. A Daytona base
      // is an image, so the machine is always the size's, read now so a size changed in the dashboard applies.
      async create(input, from) {
        const machine = machines(defaultSizes, config.latest?.() ?? config.values)[input.size];
        return createSandbox(provider, {
          key: from ? `${input.key}-${Date.now().toString(36)}` : input.key,
          size: machine,
          labels: input.labels,
          ports: input.ports,
          from,
        });
      },

      async wake(vm) {
        const box = await base.wake(vm);
        // Resuming keeps the old run timer, which may be nearly spent.
        await provider.keepAlive(box.id);
        return box;
      },

      async keepAlive(box) {
        await provider.keepAlive(box.id);
      },
    };
  },
};
