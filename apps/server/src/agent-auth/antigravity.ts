import type { Fleet } from "../fleet.ts";
import type { ServerConfig } from "../gateway/types.ts";
import type { Box } from "../providers/index.ts";
import { sleep } from "../runtime.ts";
import type { Settings } from "../settings.ts";
import type { Backend } from "../vm/backend.ts";
import { antigravityInstance, antigravityTokenPath, antigravityUsageTokenPath } from "../vm/runtime.ts";
import { InvalidSignIn } from "./profiles.ts";

const loginPrefix = "vmbridge-agy-login-";
export const loginInstance = (id: string) => id.startsWith(loginPrefix) && /^[0-9a-f-]{36}$/.test(id.slice(loginPrefix.length));

interface State {
  phase: string;
  installedVersion?: string | null;
  flowId?: string;
  authorizationUrl?: string;
  interaction?: { type: string; id: string };
}

// T3 replays the current state on subscribe, including when an operation has already finished.
function waitFor(backend: Backend, instanceId: string, operation: "install" | "auth", ready: (state: State) => boolean) {
  return new Promise<State>((resolve, reject) => {
    const fail = () => reject(new InvalidSignIn(operation === "install"
      ? "Could not install Antigravity. Check the VM's disk space and T3 version."
      : "Google sign-in failed or expired. Start again."));
    let stop = () => {};
    const timer = setTimeout(() => { stop(); fail(); }, operation === "install" ? 150_000 : 90_000);
    try {
      stop = backend.request(`provider.${operation}.subscribe`, { instanceId }, (frame) => {
        if (frame._tag === "Exit") {
          clearTimeout(timer);
          fail();
        }
        if (frame._tag !== "Chunk" || !Array.isArray(frame.values)) return;
        for (const state of frame.values as State[]) {
          if (ready(state)) resolve(state);
          else if (state.phase === "failed" || state.phase === "cancelled") fail();
          else continue;
          clearTimeout(timer);
          stop();
          break;
        }
      });
    } catch {
      clearTimeout(timer);
      fail();
    }
  });
}

async function instance(backend: Backend, instanceId: string, enabled: boolean, cancelled?: () => boolean) {
  const mutation = enabled
    ? { operation: "upsert", instanceId, instance: { driver: "antigravity", enabled: true, displayName: "Antigravity" } }
    : { operation: "remove", instanceId };
  await backend.call("server.updateSettings", { patch: {}, providerInstanceMutation: mutation });
  if (!enabled) return;
  // The setting is persisted before the new driver is registered and accepts setup requests.
  for (let attempt = 0; attempt < 20; attempt++) {
    await sleep(100 + 40 * attempt);
    if (cancelled?.()) throw new InvalidSignIn("Sign-in cancelled.");
    const config = await backend.call<ServerConfig>("server.getConfig", {}, 5000);
    if (config.providers?.some((p) => p.instanceId === instanceId && p.driver === "antigravity" && p.enabled)) return;
  }
  throw new InvalidSignIn("T3 did not enable Antigravity. Check the VM's T3 version.");
}

async function install(backend: Backend, instanceId: string) {
  const current = await waitFor(backend, instanceId, "install", () => true);
  if (current.installedVersion) return false;
  if (["idle", "failed", "cancelled"].includes(current.phase)) await backend.call("provider.install.start", { instanceId });
  await waitFor(backend, instanceId, "install", (state) => state.phase === "succeeded");
  return true;
}

/** Use T3's own installer and a dedicated instance, leaving any manually configured Google account alone. */
export async function configureAntigravity(backend: Backend, enabled: boolean, instances: string[]) {
  if (enabled !== instances.includes(antigravityInstance)) await instance(backend, antigravityInstance, enabled);
  // A new installation probes models itself. On a restart T3's cheap health check only probes the binary.
  if (enabled && !(await install(backend, antigravityInstance))) {
    return backend.call("server.refreshProviders", { instanceId: antigravityInstance, refreshModels: true, omitProviders: true }, 100_000);
  }
}

function googleUrl(state: State) {
  const url = URL.parse(state.authorizationUrl ?? "");
  if (!url || url.origin !== "https://accounts.google.com" || url.pathname !== "/o/oauth2/auth" ||
      url.username || url.password || url.hash || url.searchParams.getAll("redirect_uri").length !== 1 ||
      url.searchParams.get("redirect_uri") !== "https://antigravity.google/oauth-callback" ||
      url.searchParams.get("response_type") !== "code" || !url.searchParams.get("state") ||
      !state.flowId || state.interaction?.type !== "credentials" || state.interaction.id !== state.flowId) {
    throw new InvalidSignIn("Expected an Antigravity Google code sign-in. Check the VM's T3 version.");
  }
  return { url: url.href, flowId: state.flowId };
}

interface Cleanup {
  fleet: Fleet;
  vmId: string;
  removed: boolean;
}

/** Each login uses a fresh T3 profile so adding a second account cannot replace the one running on the VM. */
export class AntigravityLogins {
  private pending = new Map<string, { backend: Backend; flowId?: string; close: () => Promise<void> }>();
  private closing = new Map<string, Promise<void>>();
  private finishing = new Set<string>();
  private leases = new Set<() => void>();
  private failed = new Map<string, Cleanup>();

  constructor(private readonly settings: Settings) {}

  /** Release leases before the last idle sweep, even if removing a temporary instance hangs. */
  async closeAll(timeoutMs: number) {
    // Cancel or finish may already have consumed a login but still be waiting on the VM.
    const closing = [...this.closing.values()];
    for (const id of this.failed.keys()) closing.push(this.cancel(id));
    for (const login of this.pending.values()) closing.push(login.close());
    for (const release of this.leases) release();
    this.leases.clear();
    if (closing.length) await Promise.race([Promise.allSettled(closing), sleep(timeoutMs)]);
  }

  retryCleanup(vmId: string, fleet: Fleet, instances: string[]) {
    const logins = this.settings.get("temporaryLogins");
    // Also adopt temporary instances left by versions that did not record the login ID.
    const previous = logins.length;
    for (const instanceId of instances) {
      if (!loginInstance(instanceId)) continue;
      const id = instanceId.slice(loginPrefix.length);
      if (!logins.some((item) => item.vmId === vmId && item.id === id)) logins.push({ vmId, id });
    }
    if (logins.length !== previous) this.settings.set("temporaryLogins", logins);
    for (const { id, vmId: owner } of logins) {
      if (owner !== vmId || this.closing.has(id)) continue;
      const login = this.pending.get(id);
      if (login) {
        if (login.backend !== fleet.backend(vmId)) void login.close().catch(() => {});
        continue;
      }
      void this.cleanup(id, { vmId, fleet, removed: !instances.includes(loginPrefix + id) }).catch(() => {});
    }
  }

  private cleanup(id: string, job: Cleanup, backend?: Backend, box?: Box) {
    this.failed.delete(id);
    const task = this.remove(id, job, job.fleet.backend(job.vmId) ?? backend, job.fleet.box(job.vmId) ?? box);
    this.closing.set(id, task);
    return task.finally(() => this.closing.delete(id));
  }

  private async remove(id: string, job: Cleanup, backend?: Backend, box?: Box) {
    const instanceId = loginPrefix + id;
    if (!job.removed && backend) job.removed = await instance(backend, instanceId, false).then(() => true, () => false);
    // Even when T3 is unreachable, try deleting the token through the VM provider.
    const deleted = await box?.run(`rm -f ${antigravityTokenPath(instanceId)} ${antigravityUsageTokenPath(instanceId)}`, { timeoutMs: 10_000 })
      .then((result) => result.ok, () => false);
    if (job.removed && deleted) {
      const logins = this.settings.get("temporaryLogins");
      this.settings.set("temporaryLogins", logins.filter((item) => item.id !== id || item.vmId !== job.vmId));
      return;
    }
    this.failed.set(id, job);
    console.warn(`[antigravity] Could not clean up a temporary sign-in on VM ${job.vmId}.`);
    throw new InvalidSignIn("Could not clean up the temporary Google sign-in on the VM. Check the VM connection.");
  }

  async start(fleet: Fleet) {
    const vmId = fleet.connected()[0];
    const backend = vmId && fleet.backend(vmId);
    const box = vmId && fleet.box(vmId);
    if (!vmId || !backend || !box) throw new InvalidSignIn("Wake a trusted VM in the dashboard first, then sign in again.");
    const id = crypto.randomUUID();
    this.settings.set("temporaryLogins", [...this.settings.get("temporaryLogins"), { vmId, id }]);
    const release = fleet.lease(vmId);
    this.leases.add(release);
    const instanceId = loginPrefix + id;
    let timer: ReturnType<typeof setTimeout>;
    const close = async () => {
      if (!this.pending.delete(id)) return;
      clearTimeout(timer);
      try {
        await this.cleanup(id, { vmId, fleet, removed: false }, backend, box);
      } finally {
        if (this.leases.delete(release)) release();
      }
    };
    this.pending.set(id, { backend, close });
    try {
      await instance(backend, instanceId, true, () => !this.pending.has(id));
      if (!this.pending.has(id)) throw new InvalidSignIn("Sign-in cancelled.");
      await install(backend, instanceId);
      if (!this.pending.has(id)) throw new InvalidSignIn("Sign-in cancelled.");
      await backend.call("provider.auth.start", { instanceId });
      const state = await waitFor(backend, instanceId, "auth", (event) => event.phase === "waiting");
      const { url, flowId } = googleUrl(state);
      const login = this.pending.get(id);
      if (!login) throw new InvalidSignIn("Sign-in cancelled.");
      login.flowId = flowId;
      timer = setTimeout(() => void this.cancel(id).catch(() => {}), 300_000);
      timer.unref?.();
      return { id, url };
    } catch (error) {
      await close();
      if (error instanceof InvalidSignIn) throw error;
      throw new InvalidSignIn("Could not start Antigravity on the VM. Check that T3 supports Google sign-in.");
    }
  }

  async cancel(id: string) {
    if (this.finishing.has(id)) throw new InvalidSignIn("This sign-in is already being completed. Check Accounts for the result.");
    const login = this.pending.get(id);
    if (login?.flowId) return login.close();
    const job = this.failed.get(id);
    if (job) return this.cleanup(id, job);
    return this.closing.get(id);
  }

  async finish(fleet: Fleet, id: string, code: string) {
    const login = this.pending.get(id);
    if (!login?.flowId) throw new InvalidSignIn("That sign-in expired. Start again.");
    const { backend, flowId } = login;
    this.finishing.add(id);
    delete login.flowId;
    const instanceId = loginPrefix + id;
    try {
      const box = fleet.box(backend.vmId);
      if (!box || !code || code.length > 16384) throw new Error();
      await backend.call("provider.auth.respond", { instanceId, flowId, interactionId: flowId, response: { type: "credentials", values: { code } } });
      await waitFor(backend, instanceId, "auth", (state) => state.phase === "succeeded" && (!state.flowId || state.flowId === flowId));
      const text = await box.files.read(antigravityTokenPath(instanceId));
      if (!this.pending.has(id) || text.length > 65536) throw new Error();
      const { token } = JSON.parse(text);
      if (typeof token?.access_token !== "string" || !token.access_token || typeof token.refresh_token !== "string" || !token.refresh_token) throw new Error();
      return text;
    } catch {
      throw new InvalidSignIn("Could not verify the Antigravity sign-in. Start again with a fresh code.");
    } finally {
      await login.close().finally(() => this.finishing.delete(id));
    }
  }
}
