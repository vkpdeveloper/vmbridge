import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Server, Subprocess } from "bun";
import type { CapyInfo } from "@vmbridge/contracts";
import { type CapyControl, type CapySandboxes, dockTokenSecret } from "../capy.ts";
import type { Fleet } from "../fleet.ts";
import type { Secrets } from "../settings.ts";
import type { Traffic } from "../traffic.ts";
import { childEnv } from "./env.ts";
import { readLines, redact } from "./tunnel.ts";

const installerUrl = "https://downloads.capy.ai/stable/dock/install.sh";
const installTimeoutMs = 10 * 60_000;
const maxBackoffMs = 60_000;
// A connector that ran this long before stopping starts again right away, not after the last crash's delay.
const stableMs = 60_000;

/** The connector's last words when Capy no longer takes the token. Another try gets the same answer. */
const refusals = ["This dock was revoked", "refused this dock token", "Docks are not enabled", "Another connector took over this dock"];
/** Off macOS the connector does not update itself, and Capy turns away one that is too old. */
const outdated = "requires a newer dock connector";

/**
 * What Capy's connector runs for each step in a sandbox's life. It hands the CAPY_ variables to VM Bridge and answers
 * with its reply, whose first line is the exit code. Any failure of its own is a 1: a 2 would tell Capy the files are
 * gone. The body goes through a pipe, since other users on this machine can read arguments.
 */
export const dispatchScript = `#!/bin/sh
reply=$(env | grep -E '^(CAPY_|VMBRIDGE_CAPY_KEY=)' | curl -sS --fail --noproxy '*' --data-binary @- "$VMBRIDGE_CAPY_URL") || {
  echo "VM Bridge did not answer." >&2
  exit 1
}
code=$(printf '%s\\n' "$reply" | head -n 1)
text=$(printf '%s\\n' "$reply" | tail -n +2)
case "$code" in
  0|2|3) printf '%s\\n' "$text"; exit "$code" ;;
  *) printf '%s\\n' "$text" >&2; exit 1 ;;
esac
`;

/** `env` output as variables. None of Capy's hold a line break, so a line without a name is left out. */
export function parseEnv(text: string): Record<string, string> {
  return Object.fromEntries(
    text.split("\n").flatMap((line) => {
      const [, name, value] = /^([A-Z0-9_]+)=(.*)$/.exec(line) ?? [];
      return name === undefined || value === undefined ? [] : [[name, value]];
    }),
  );
}

interface ConnectorDeps {
  secrets: Secrets;
  traffic: Pick<Traffic, "record">;
  fleet: Pick<Fleet, "emit">;
  sandboxes: Pick<CapySandboxes, "dispatch" | "list" | "sleepAll" | "removeAll">;
  /** Holds the connector's program, its config and the script it runs. */
  dir: string;
  /** Tests replace the download. Installs the program in `home`, or rejects. */
  install?: (home: string, signal: AbortSignal) => Promise<void>;
}

/** The connector stopped for good until the user does something. */
class ConnectorRefused extends Error {}

/**
 * Runs Capy's dock connector (https://docs.capy.ai/docks) as a child process while Capy is connected, so the user
 * only pastes a token. It keeps a connection to Capy and calls `dispatchScript` when a thread needs a sandbox, which
 * asks VM Bridge over a loopback listener of its own. VM Bridge downloads the program itself, into its data folder.
 */
export class CapyConnector implements CapyControl {
  private child: Subprocess<"ignore", "pipe", "pipe"> | null = null;
  private listener: Server<undefined> | null = null;
  private state: CapyInfo["state"] = "off";
  private error: string | null = null;
  private failures = 0;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private installing: AbortController | null = null;
  /** Bumped by every apply and stop, so a child or step from before one changes nothing after it. */
  private generation = 0;
  /** Proves a request to the listener comes from the script, not from another program on this machine. */
  private readonly key = crypto.randomUUID();

  constructor(private readonly deps: ConnectorDeps) {}

  private get home() {
    return join(this.deps.dir, "capy");
  }

  private get binary() {
    return join(this.home, ".capy", "dock-install", "current", "bin", "capy");
  }

  status() {
    return { state: this.state, error: this.error, sandboxes: this.deps.sandboxes.list() };
  }

  connect(token: string) {
    const { secrets, sandboxes } = this.deps;
    const saved = secrets.get(dockTokenSecret);
    if (token !== saved) {
      secrets.set(dockTokenSecret, token);
      // A new token ends every sandbox of the old one. Capy deletes them itself 14 days later.
      if (saved) void sandboxes.sleepAll();
    } else if (this.state !== "failed") return;
    void this.apply();
  }

  async disconnect() {
    this.deps.secrets.set(dockTokenSecret, null);
    await this.apply();
    rmSync(this.home, { recursive: true, force: true });
    // They show as being deleted until the provider has done so.
    void this.deps.sandboxes.removeAll();
  }

  /** Starts, restarts or stops the connector to match the settings. */
  async apply() {
    const generation = ++this.generation;
    clearTimeout(this.retry);
    this.failures = 0;
    const token = this.deps.secrets.get(dockTokenSecret);
    this.update(token ? "starting" : "off");
    await this.halt();
    if (generation !== this.generation) return;
    if (token) await this.launch(generation, token);
    else this.closeListener();
  }

  async stop() {
    this.generation++;
    clearTimeout(this.retry);
    await this.halt();
    this.closeListener();
    this.update("off");
  }

  private update(state: CapyInfo["state"], error: string | null = null) {
    this.state = state;
    this.error = error;
    this.deps.fleet.emit("changed");
  }

  private async launch(generation: number, token: string, reinstall = false): Promise<void> {
    const started = Date.now();
    const current = () => generation === this.generation;
    try {
      mkdirSync(this.home, { recursive: true, mode: 0o700 });
      if (reinstall || !existsSync(this.binary)) {
        this.update("installing");
        this.installing = new AbortController();
        await (this.deps.install ?? installConnector)(this.home, this.installing.signal);
        if (!current()) return;
        this.update("starting");
      }
      const script = join(this.home, "dispatch.sh");
      writeFileSync(script, dispatchScript);
      chmodSync(script, 0o700);
      // Passed on to the script by the connector.
      const env = childEnv({ HOME: this.home, VMBRIDGE_CAPY_URL: this.listen(), VMBRIDGE_CAPY_KEY: this.key });
      await run([this.binary, "dock", "init", "--dispatch", script], { ...env, CAPY_DOCK_TOKEN: token }, 60_000);
      if (!current()) return;
      const child = Bun.spawn([this.binary, "dock", "serve"], { stdin: "ignore", stdout: "pipe", stderr: "pipe", env });
      this.child = child;
      let last: string | null = null;
      const onLine = (line: string) => {
        const safe = redact(line, [token]);
        console.log(`[capy] ${safe}`);
        if (!current()) return;
        last = safe.replace(/^\[[^\]]*\]\s*/, "");
        if (last.startsWith("connected to ") && this.state !== "running") {
          this.update("running");
          this.deps.traffic.record({ kind: "system", operation: "Capy connected", status: "ok" });
        }
        if (last.startsWith("gateway closed the connection") || last.startsWith("no traffic from the gateway")) this.update("starting");
      };
      // The reason it stopped is in its last lines, so read them all before handling the exit.
      const [code] = await Promise.all([child.exited, readLines(child.stdout, onLine), readLines(child.stderr, onLine)]);
      if (!current()) return;
      this.child = null;
      const reason = last ?? `Capy's connector stopped (exit code ${code}).`;
      if (reason.includes(outdated) && !reinstall) return await this.launch(generation, token, true);
      if (refusals.some((refusal) => reason.includes(refusal))) throw new ConnectorRefused(reason);
      this.failed(generation, token, reason, Date.now() - started >= stableMs);
    } catch (error) {
      if (!current()) return;
      const reason = redact(error instanceof Error ? error.message : String(error), [token]);
      if (!(error instanceof ConnectorRefused)) return this.failed(generation, token, reason, false);
      this.deps.traffic.record({ kind: "system", operation: "Capy connector", status: "error", reason });
      this.update("failed", reason);
    }
  }

  /** Records the failure and tries again later, waiting longer after each failure in a row. */
  private failed(generation: number, token: string, reason: string, stable: boolean) {
    if (stable) this.failures = 0;
    if (this.failures === 0) this.deps.traffic.record({ kind: "system", operation: "Capy connector", status: "error", reason });
    const delay = Math.min(1000 * 2 ** this.failures, maxBackoffMs);
    this.failures++;
    this.update("failed", reason);
    this.retry = setTimeout(() => {
      if (generation !== this.generation) return;
      this.update("starting");
      void this.launch(generation, token);
    }, delay);
  }

  /** The address the script posts to. */
  private listen() {
    this.listener ??= Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      maxRequestBodySize: 256 * 1024,
      fetch: async (request, server) => {
        // Starting a sandbox takes minutes when Capy's image has to be pulled first.
        server.timeout(request, 0);
        const { VMBRIDGE_CAPY_KEY: key, ...variables } = parseEnv(await request.text());
        if (key !== this.key) return new Response(null, { status: 403 });
        const { code, text } = await this.deps.sandboxes.dispatch(variables);
        return new Response(`${code}\n${text}`);
      },
    });
    return this.listener.url.href;
  }

  private closeListener() {
    void this.listener?.stop(true);
    this.listener = null;
  }

  private async halt() {
    this.installing?.abort();
    this.installing = null;
    const child = this.child;
    this.child = null;
    if (!child) return;
    child.kill("SIGTERM");
    const exited = await Promise.race([child.exited.then(() => true), Bun.sleep(5_000).then(() => false)]);
    if (!exited) child.kill("SIGKILL");
  }
}

/** Runs Capy's own installer, which checks what it downloads against Capy's signature. */
export async function installConnector(home: string, signal: AbortSignal) {
  const response = await fetch(installerUrl, { signal });
  if (!response.ok) throw new Error(`Capy's installer did not download (HTTP ${response.status}).`);
  const installer = join(home, "install.sh");
  writeFileSync(installer, await response.text(), { mode: 0o600 });
  // It keeps to `home`, so the user's own shell files and `capy` command stay as they are.
  await run(["sh", installer], childEnv({ HOME: home, CAPY_NO_MODIFY_PATH: "1", CAPY_DOCK_ALLOW_ROOT: "1" }), installTimeoutMs, signal);
}

/** Runs a command to its end, or throws with its last line. */
async function run(command: string[], env: Record<string, string>, timeout: number, signal?: AbortSignal) {
  const child = Bun.spawn(command, { stdin: "ignore", stdout: "pipe", stderr: "pipe", env, timeout, signal });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (code !== 0) throw new Error((stderr.trim() || stdout.trim()).split("\n").at(-1) || `Capy's connector could not be set up (exit code ${code}).`);
}
