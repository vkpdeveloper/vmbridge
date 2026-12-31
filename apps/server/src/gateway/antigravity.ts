import { hashToken } from "../auth/tokens.ts";
import type { Backend, Frame } from "../vm/backend.ts";
import { deviceScopes } from "./device-access.ts";
import { bridgeScopes, type Hub } from "./hub.ts";
import type { RpcClient } from "./rpc.ts";
import { isWorking, str, type Projection, type ProviderEntry, type Wire } from "./types.ts";

export const ANTIGRAVITY_DRIVER = "antigravity";
export const ANTIGRAVITY_SERVER = "antigravity.google";
export const ANTIGRAVITY_PLACEHOLDER_SLUG = "vmbridge-antigravity-start";
export const ANTIGRAVITY_NATIVE_DEFAULT = "antigravity-default";
export const ANTIGRAVITY_PLACEHOLDER_MODEL: Wire = {
  slug: ANTIGRAVITY_PLACEHOLDER_SLUG,
  name: "Default (sign in to continue)",
  isCustom: false,
  isDefault: true,
  aliases: [ANTIGRAVITY_NATIVE_DEFAULT],
};

/** Ends the command ID of a launch's first message when it is held apart from the launch. */
export const firstMessageSuffix = ":initial-message";
const PROVIDER_THREAD_PREFIX = "vmbridge-antigravity-auth:";
const PENDING_SNAPSHOT_KEY = "antigravity_pending";
const AUTH_TTL_MS = 10 * 60_000;
const REFRESH_TIMEOUT_MS = 100_000;
const COMPLETE_WAIT_MS = 2 * 60_000;
const BARE_CODE_RE = /^[\w./~-]{1,2048}$/;

/** `unverified`: the VM did not answer the check, so nothing is known yet and it is worth asking again. */
export type AntigravityAuthStatus = "signed-in" | "signed-out" | "unavailable" | "error" | "unverified";

/** Whether a message stays held and its thread shows the sign-in card, which asks again when the VM did not answer. */
export const holdsForSignIn = (auth: AntigravityAuthStatus) => auth === "signed-out" || auth === "unverified";

export interface PendingThreadSignIn {
  readonly requestId: string;
  readonly noticeId: string;
  readonly providerThreadId: string;
  readonly threadId: string;
  readonly vmId: string;
  readonly instanceId: string;
  readonly createdAt: string;
}

interface AuthWaiter {
  onState: (state: Wire) => void;
  onError: (detail: string) => void;
}

interface AuthOperation {
  readonly vmId: string;
  readonly instanceId: string;
  readonly backend: Backend;
  readonly clientId: string;
  readonly startedAt: number;
  expiresAt: number;
  starting: boolean;
  flowId: string | null;
  interactionId: string | null;
  authorizationUrl: string | null;
  stateHash: string | null;
  phase: string;
  message: string | null;
  buffered: Wire[];
  releaseLease: () => void;
  stopSub: () => void;
  timer: ReturnType<typeof setTimeout>;
  readonly waiters: Set<AuthWaiter>;
  done: boolean;
}

interface RpcCall {
  id: string | number;
  tag: string;
  payload: Wire;
  client: RpcClient;
  forwarded?: boolean;
}

/**
 * Normalizes ONLY the bridge-only cold-start placeholder slug (`vmbridge-antigravity-start`) to
 * T3's native `antigravity-default` so it never reaches `agy` or persists as a saved thread model.
 * Explicit real model IDs and all other options are preserved intact.
 */
export function normalizeAntigravityModelSelection(selection: unknown): unknown {
  if (!selection || typeof selection !== "object" || Array.isArray(selection)) return selection;
  const record = selection as Wire;
  if (record.model !== ANTIGRAVITY_PLACEHOLDER_SLUG) return selection;
  return { ...record, model: ANTIGRAVITY_NATIVE_DEFAULT };
}

/**
 * Recursively normalizes any bridge-only Antigravity placeholder model selection (`modelSelection`,
 * `defaultModelSelection`, `projectSettingsOverrides`, scheduled task definitions, etc.) before
 * creating threads, persisting/queuing commands, saving settings, or forwarding to a VM.
 */
export function normalizeAntigravityPayload<T>(value: T): T {
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) {
      let changed = false;
      const mapped = node.map((item) => {
        const next = walk(item);
        if (next !== item) changed = true;
        return next;
      });
      return changed ? mapped : node;
    }
    if (!node || typeof node !== "object") return node;
    const record = node as Wire;
    let changed = false;
    const out: Wire = {};
    for (const [key, item] of Object.entries(record)) {
      let next: unknown;
      if (key === "model" && item === ANTIGRAVITY_PLACEHOLDER_SLUG) {
        next = ANTIGRAVITY_NATIVE_DEFAULT;
      } else if (key === "modelSelection" || key === "defaultModelSelection") {
        next = normalizeAntigravityModelSelection(item);
      } else {
        next = walk(item);
      }
      if (next !== item) changed = true;
      out[key] = next;
    }
    return changed ? out : node;
  };
  return walk(value) as T;
}

function stateHashFromUrl(address: string): string | null {
  const trimmed = address.trim();
  if (!trimmed) return null;
  const url = URL.parse(trimmed) ?? URL.parse(`http://${trimmed}`);
  const state = url?.searchParams.get("state");
  return state ? hashToken(state) : null;
}

function isUrlLike(value: string): boolean {
  return /^https?:\/\//i.test(value) || value.includes("://") || value.includes("?") || value.includes("state=");
}

export function isAntigravityProvider(entry: ProviderEntry | undefined): boolean {
  return entry?.driver === ANTIGRAVITY_DRIVER;
}

export function isAntigravitySignedIn(entry: ProviderEntry | undefined): boolean {
  if (!entry || entry.driver !== ANTIGRAVITY_DRIVER) return false;
  if (entry.enabled !== true || entry.installed !== true || entry.status === "error") return false;
  const auth = entry.auth as Wire | undefined;
  return auth?.status === "authenticated" && Array.isArray(entry.models) && entry.models.length > 0;
}

/**
 * What a VM's report on Antigravity says about its sign-in. `unknown`, and no report at all, are inconclusive after a
 * boot, but not once the VM `refreshed` it on request.
 */
function reportedAuth(entry: ProviderEntry | undefined, refreshed: boolean): AntigravityAuthStatus | undefined {
  if (isAntigravitySignedIn(entry)) return "signed-in";
  if (!entry) return refreshed ? "unavailable" : undefined;
  if (entry.status === "error") return "error";
  if (entry.enabled !== true || entry.installed !== true) return "unavailable";
  return refreshed || str((entry.auth as Wire | undefined)?.status) === "unauthenticated" ? "signed-out" : undefined;
}

function antigravityProviderOnVm(hub: Hub, vmId: string, instanceId: string): ProviderEntry | undefined {
  return hub.nativeConfig(vmId)?.providers?.find((entry) => entry.instanceId === instanceId && entry.driver === ANTIGRAVITY_DRIVER);
}

const reply = (call: RpcCall, value: unknown) =>
  call.client.send({ _tag: "Exit", requestId: call.id, exit: { _tag: "Success", value } });

const failTagged = (call: RpcCall, error: Wire) =>
  call.client.send({ _tag: "Exit", requestId: call.id, exit: { _tag: "Failure", cause: [{ _tag: "Fail", error }] } });

const authzError = (call: RpcCall) =>
  failTagged(call, {
    _tag: "EnvironmentAuthorizationError",
    message: "The authenticated token is missing required scope: providers:manage.",
    requiredScope: "providers:manage",
    requiredPermission: "providers:manage",
  });

const mcpSignInError = (server: string, detail: string): Wire => ({
  _tag: "ProviderMcpSignInError",
  server,
  detail,
});

function hasProvidersManage(client: RpcClient): boolean {
  if (!bridgeScopes.includes("providers:manage")) return false;
  if (!client.access) return true;
  return deviceScopes(client.access, false).includes("providers:manage");
}

function chunks(frame: Frame): Wire[] {
  return frame._tag === "Chunk" && Array.isArray(frame.values) ? (frame.values as Wire[]) : [];
}

function safeErrorDetail(frame: Frame, fallback: string): string {
  const exit = frame.exit as Wire | undefined;
  const cause = Array.isArray(exit?.cause) ? (exit.cause[0] as Wire | undefined) : undefined;
  const err = cause?.error as Wire | undefined;
  const raw = str(err?.detail) ?? str(err?.message) ?? str(cause?.defect);
  if (!raw || /https?:\/\/|code=|state=/i.test(raw)) return fallback;
  return raw;
}

function raceSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error("Aborted"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error("Aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener("abort", onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

/**
 * Coordinates per-VM Google Antigravity sign-in across the fleet:
 * - Holding Antigravity prompts on unsigned-in VMs and overlaying a synthetic `system_notice`
 *   with `mcpSignIn: { server: "antigravity.google", requested: true }`
 * - Intercepting `provider.mcpSignIn.start` / `.complete` only for matching bridge-owned requests
 *   and mapping them to that VM's native `provider.auth.start` / `.subscribe` / `.respond` flow.
 */
export class AntigravityAuthManager {
  /** Active per-thread synthetic sign-in cards, by threadId (persisted per VM in store snapshots). */
  private readonly pendingThreads = new Map<string, PendingThreadSignIn>();
  /** VMs that have already connected under an Antigravity-aware VM Bridge release. */
  private readonly checkedVms = new Set<string>();
  /** Shared per-(vmId, instanceId) auth operations. */
  private readonly operations = new Map<string, AuthOperation>();
  /** In-flight live model-refresh checks for inconclusive `unknown` auth after boot. */
  private readonly verifying = new Map<string, Promise<AntigravityAuthStatus>>();
  /** The instances each connection's VM left out of its answer to a live check, so asking again would not help. */
  private readonly missing = new WeakMap<Backend, Set<string>>();
  /** In-flight post-sign-in finalization promises per `(vmId, instanceId)`. */
  private readonly finalizing = new Map<string, Promise<boolean>>();
  /** Subscribers notified when a thread's synthetic sign-in overlay is added or removed. */
  private readonly overlayListeners = new Set<(threadId: string) => void>();

  constructor(private readonly hub: Hub) {
    for (const [vmId, saved] of hub.store.snapshots<PendingThreadSignIn[]>(PENDING_SNAPSHOT_KEY)) {
      if (hub.store.vmState(vmId) === "gone") continue;
      this.checkedVms.add(vmId);
      if (!Array.isArray(saved)) continue;
      for (const entry of saved) {
        if (entry && typeof entry.threadId === "string" && entry.vmId === vmId) {
          this.pendingThreads.set(entry.threadId, entry);
        }
      }
    }
    hub.on("offline", (vmId) => this.handleVmOffline(vmId));
  }

  /** Marks `vmId` as having connected under this Antigravity-aware release (persisted across restarts). */
  markVmChecked(vmId: string) {
    if (this.checkedVms.has(vmId)) return;
    this.checkedVms.add(vmId);
    this.persistPending(vmId);
  }

  /**
   * True when at least one eligible sleeping VM has not yet connected under this release to install
   * `agy` and enable Antigravity, so the picker can offer the cold-start option without waking it.
   */
  hasPreUpgradeSleepingVm(): boolean {
    for (const vm of this.hub.store.vms()) {
      if (vm.state !== "sleeping" || vm.distrustedAt !== null || vm.own?.separate) continue;
      if (vm.arch !== "x86_64" && vm.arch !== "arm64") continue;
      if (this.checkedVms.has(vm.id)) continue;
      const entry = this.hub.nativeConfig(vm.id)?.providers?.find((p) => p.driver === ANTIGRAVITY_DRIVER);
      if (entry?.status === "error") continue;
      return true;
    }
    return false;
  }

  /** Drops in-memory tracking for a removed VM. */
  forgetVm(vmId: string) {
    this.checkedVms.delete(vmId);
    for (const [threadId, pending] of [...this.pendingThreads]) {
      if (pending.vmId === vmId) this.pendingThreads.delete(threadId);
    }
  }

  onOverlay(listener: (threadId: string) => void): () => void {
    this.overlayListeners.add(listener);
    return () => this.overlayListeners.delete(listener);
  }

  private emitOverlay(threadId: string) {
    this.hub.invalidateLiveThread(threadId);
    for (const listener of this.overlayListeners) listener(threadId);
  }

  private persistPending(vmId: string) {
    const entries = [...this.pendingThreads.values()].filter((entry) => entry.vmId === vmId);
    this.hub.store.saveSnapshot(vmId, PENDING_SNAPSHOT_KEY, entries);
  }

  /** VMs that currently report a verified signed-in Antigravity entry for `instanceId`. */
  signedInVms(instanceId: string): Set<string> {
    const result = new Set<string>();
    for (const vm of this.hub.store.vms()) {
      if (vm.state === "gone" || vm.distrustedAt !== null) continue;
      if (isAntigravitySignedIn(antigravityProviderOnVm(this.hub, vm.id, instanceId))) result.add(vm.id);
    }
    return result;
  }

  /** Whether `instanceId` is a known Antigravity provider instance on `vmId` or across the fleet. */
  isAntigravityInstance(instanceId: string, vmId?: string): boolean {
    if (vmId && antigravityProviderOnVm(this.hub, vmId, instanceId)) return true;
    if (instanceId === ANTIGRAVITY_DRIVER) return true;
    return this.hub.agents().some((agent) => agent.instanceId === instanceId && agent.driver === ANTIGRAVITY_DRIVER);
  }

  /**
   * Resolves the Antigravity `instanceId` targeted by a launch or `message.dispatch` payload, or null
   * if the request targets another provider (or no Antigravity provider).
   */
  targetInstance(payload: Wire, vmId?: string): string | null {
    const selection = payload.modelSelection as Wire | undefined;
    const explicit = str(selection?.instanceId) ?? str(selection?.provider) ?? str(payload.providerInstanceId);
    if (explicit) return this.isAntigravityInstance(explicit, vmId) ? explicit : null;
    const threadId = str(payload.threadId);
    const owner = vmId ?? (threadId ? this.hub.store.threadVm(threadId) : null);
    if (!threadId || !owner) return null;
    const row = this.hub.vmThreads(owner).find((entry) => entry.id === threadId);
    if (!row) return null;
    const rowSelection = row.modelSelection as Wire | undefined;
    const fromRow = str(row.providerInstanceId) ?? str(rowSelection?.instanceId) ?? str(rowSelection?.provider);
    return fromRow && this.isAntigravityInstance(fromRow, owner) ? fromRow : null;
  }

  /**
   * Captures the effective Antigravity `modelSelection` for a `message.dispatch` that omitted it,
   * so a later `thread.model-selection.set` to another provider cannot hijack a held Antigravity prompt.
   */
  withEffectiveSelection(payload: Wire, vmId: string, instanceId: string): Wire {
    if (payload.modelSelection !== undefined) return normalizeAntigravityPayload(payload);
    const threadId = str(payload.threadId);
    const row = threadId ? this.hub.vmThreads(vmId).find((entry) => entry.id === threadId) : undefined;
    const existing = row?.modelSelection as Wire | undefined;
    const selection: Wire = existing
      ? (normalizeAntigravityModelSelection(existing) as Wire)
      : { instanceId, provider: ANTIGRAVITY_DRIVER, model: ANTIGRAVITY_NATIVE_DEFAULT };
    return { ...payload, modelSelection: selection };
  }

  /** What the VM's last report says, without asking it. Undefined when only a live check can tell. */
  knownAuth(vmId: string, backend: Backend, instanceId: string): AntigravityAuthStatus | undefined {
    const entry = antigravityProviderOnVm(this.hub, vmId, instanceId);
    return !entry && this.missing.get(backend)?.has(instanceId) ? "unavailable" : reportedAuth(entry, false);
  }

  /** Whether a message has to be held, as its VM is signed out, or must first be asked whether it is. */
  mustHold(payload: Wire, vmId: string, backend: Backend) {
    const instanceId = this.targetInstance(payload, vmId);
    if (!instanceId) return false;
    const auth = this.knownAuth(vmId, backend, instanceId);
    return auth === undefined || auth === "signed-out";
  }

  /**
   * Checks whether `vmId` is signed in for Antigravity `instanceId`.
   * A passive `unknown` status (or missing initial provider snapshot) after boot is inconclusive,
   * so this runs a live `refreshModels: true` check first.
   */
  async verifyVmAuth(
    vmId: string,
    backend: Backend,
    instanceId: string,
    signal?: AbortSignal,
  ): Promise<AntigravityAuthStatus> {
    const current = reportedAuth(antigravityProviderOnVm(this.hub, vmId, instanceId), false);
    if (current) return current;

    const key = `${vmId}\n${instanceId}`;
    let check = this.verifying.get(key);
    if (!check) {
      // Do not bind the shared in-flight check to the first caller's abort signal; individual callers race their own signal.
      check = this.refreshVmAntigravity(vmId, backend, instanceId)
        .then((result): AntigravityAuthStatus => {
          if (!result.ok) return "unverified";
          if (!result.entry) this.missing.set(backend, (this.missing.get(backend) ?? new Set<string>()).add(instanceId));
          return reportedAuth(result.entry, true) ?? "unverified";
        })
        .finally(() => {
          if (this.verifying.get(key) === check) this.verifying.delete(key);
        });
      this.verifying.set(key, check);
    }
    return raceSignal(check, signal);
  }

  /**
   * Runs a live instance model refresh (`refreshModels: true`) on `vmId` for `instanceId`
   * and merges the refreshed provider snapshot into Hub's config.
   */
  async refreshVmAntigravity(
    vmId: string,
    backend: Backend,
    instanceId: string,
  ): Promise<{ ok: boolean; entry: ProviderEntry | undefined }> {
    try {
      const result = await backend.call<{ providers?: ProviderEntry[] }>(
        "server.refreshProviders",
        { instanceId, refreshModels: true, omitProviders: false, providerCatalogsOnDemand: false },
        REFRESH_TIMEOUT_MS,
      );
      if (this.hub.fleet.backend(vmId) !== backend) return { ok: false, entry: undefined };
      if (result?.providers?.length) {
        this.hub.mergeVmProviders(vmId, result.providers, { notifyAntigravity: false });
      }
      return { ok: true, entry: antigravityProviderOnVm(this.hub, vmId, instanceId) };
    } catch {
      return { ok: false, entry: antigravityProviderOnVm(this.hub, vmId, instanceId) };
    }
  }

  /** Called when a VM's config stream or refresh reports updated provider snapshots. */
  onVmProvidersUpdated(vmId: string, providers: ProviderEntry[]) {
    for (const entry of providers) {
      if (!isAntigravitySignedIn(entry)) continue;
      if (this.hasPendingForVm(vmId, entry.instanceId)) {
        this.clearPendingForVm(vmId, entry.instanceId);
        void this.hub.replayHeld(vmId);
      }
    }
  }

  hasPendingForVm(vmId: string, instanceId: string): boolean {
    for (const pending of this.pendingThreads.values()) {
      if (pending.vmId === vmId && pending.instanceId === instanceId) return true;
    }
    return false;
  }

  /** Whether `vmId` currently has any active running turn using this Antigravity instance. */
  hasActiveTurn(vmId: string, instanceId: string): boolean {
    return this.hub.vmThreads(vmId).some((row) => {
      if (!isWorking(row)) return false;
      const sel = row.modelSelection as Wire | undefined;
      const id = str(row.providerInstanceId) ?? str(sel?.instanceId) ?? str(sel?.provider);
      return id === instanceId;
    });
  }

  /** Ensures a persisted pending synthetic sign-in card exists for `(threadId, vmId, instanceId)`. */
  ensurePendingThread(threadId: string, vmId: string, instanceId: string, stableSeed?: string): PendingThreadSignIn {
    const existing = this.pendingThreads.get(threadId);
    if (existing && existing.vmId === vmId && existing.instanceId === instanceId) return existing;
    const requestId = stableSeed ? hashToken(`ag:${vmId}:${threadId}:${stableSeed}`).slice(0, 24) : crypto.randomUUID();
    const pending: PendingThreadSignIn = {
      requestId,
      noticeId: `vmbridge-antigravity-notice:${requestId}`,
      providerThreadId: `${PROVIDER_THREAD_PREFIX}${requestId}`,
      threadId,
      vmId,
      instanceId,
      createdAt: new Date().toISOString(),
    };
    this.pendingThreads.set(threadId, pending);
    this.persistPending(vmId);
    this.emitOverlay(threadId);
    return pending;
  }

  /** Returns the pending sign-in card for `threadId` on `vmId`, clearing it if that VM is now signed in. */
  pendingForThread(threadId: string, vmId: string): PendingThreadSignIn | undefined {
    const existing = this.pendingThreads.get(threadId);
    if (!existing) return undefined;
    if (existing.vmId !== vmId) {
      this.pendingThreads.delete(threadId);
      this.persistPending(existing.vmId);
      return undefined;
    }
    if (isAntigravitySignedIn(antigravityProviderOnVm(this.hub, vmId, existing.instanceId))) {
      this.pendingThreads.delete(threadId);
      this.persistPending(vmId);
      this.emitOverlay(threadId);
      return undefined;
    }
    return existing;
  }

  /** Clears a single thread's pending sign-in card (e.g. on thread delete). */
  clearPendingForThread(threadId: string) {
    const existing = this.pendingThreads.get(threadId);
    if (!existing) return;
    this.pendingThreads.delete(threadId);
    this.persistPending(existing.vmId);
    this.emitOverlay(threadId);
  }

  /** Clears all pending sign-in cards for `(vmId, instanceId)` and notifies live thread streams. */
  clearPendingForVm(vmId: string, instanceId: string) {
    const cleared: string[] = [];
    for (const [threadId, pending] of this.pendingThreads) {
      if (pending.vmId === vmId && pending.instanceId === instanceId) {
        this.pendingThreads.delete(threadId);
        cleared.push(threadId);
      }
    }
    if (cleared.length) {
      this.persistPending(vmId);
      for (const threadId of cleared) this.emitOverlay(threadId);
    }
  }

  /**
   * Overlays the synthetic `system_notice` sign-in card onto `projection` ONLY if `threadId`
   * has an active pending Antigravity sign-in request on `vmId`.
   */
  overlayProjection(threadId: string, vmId: string, projection: Projection): Projection {
    const pending = this.pendingForThread(threadId, vmId);
    if (!pending) return projection;
    const turnItems = [...(projection.turnItems ?? [])];
    if (turnItems.some((item) => item.id === pending.noticeId)) return projection;
    const visible = [...(projection.visibleTurnItems ?? [])];
    const item = {
      id: pending.noticeId,
      threadId,
      type: "system_notice",
      runId: null,
      nodeId: null,
      providerThreadId: pending.providerThreadId,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: Math.max(0, ...turnItems.map((entry) => entry.ordinal ?? 0)) + 1,
      title: null,
      level: "info",
      status: "completed",
      message: "Sign in to Antigravity to continue on this VM.",
      mcpSignIn: { server: ANTIGRAVITY_SERVER, requested: true },
      startedAt: pending.createdAt,
      completedAt: pending.createdAt,
      updatedAt: pending.createdAt,
    };
    turnItems.push(item);
    visible.push({
      position: (visible.at(-1)?.position ?? -1) + 1,
      visibility: "synthetic",
      sourceThreadId: threadId,
      sourceItemId: item.id,
      item,
    });
    return { ...projection, turnItems, visibleTurnItems: visible };
  }

  /**
   * Checks if a `provider.mcpSignIn.start` or `.complete` payload targets a pending bridge-owned
   * Antigravity sign-in card. Returns `undefined` for ordinary MCP servers.
   */
  matchPendingCard(payload: Wire): PendingThreadSignIn | undefined {
    if (str(payload.server) !== ANTIGRAVITY_SERVER) return undefined;
    const threadId = str(payload.threadId);
    const providerThreadId = str(payload.providerThreadId);
    if (!threadId || !providerThreadId || !providerThreadId.startsWith(PROVIDER_THREAD_PREFIX)) return undefined;
    const vmId = this.hub.store.threadVm(threadId);
    if (!vmId) return undefined;
    const pending = this.pendingForThread(threadId, vmId);
    if (!pending || pending.providerThreadId !== providerThreadId) return undefined;
    return pending;
  }

  /** Handles `provider.mcpSignIn.start` / `.complete` for a matching pending Antigravity card. */
  async handleCardSignIn(call: RpcCall, pending: PendingThreadSignIn): Promise<void> {
    if (!hasProvidersManage(call.client)) return authzError(call);
    const { tag } = call;
    const { vmId, threadId } = pending;
    const vm = this.hub.store.vm(vmId);
    if (!vm || vm.state === "gone" || vm.distrustedAt !== null || this.hub.store.threadVm(threadId) !== vmId) {
      return failTagged(call, mcpSignInError(ANTIGRAVITY_SERVER, "The VM for this thread is no longer available."));
    }
    if (tag === "provider.mcpSignIn.start") return this.handleCardStart(call, pending);
    if (tag === "provider.mcpSignIn.complete") return this.handleCardComplete(call, pending);
    return failTagged(call, mcpSignInError(ANTIGRAVITY_SERVER, "Unsupported sign-in action."));
  }

  private async handleCardStart(call: RpcCall, pending: PendingThreadSignIn): Promise<void> {
    const { client } = call;
    const { vmId, instanceId } = pending;
    const id = String(call.id);
    const controller = new AbortController();
    const cancel = () => controller.abort();
    client.cancels.set(id, cancel);

    const release = this.hub.fleet.lease(vmId);
    try {
      const backend = await this.hub.fleet.ensure(vmId, controller.signal);
      if (controller.signal.aborted || !client.open()) return;
      if (!backend || this.hub.fleet.backend(vmId) !== backend) {
        return failTagged(call, mcpSignInError(ANTIGRAVITY_SERVER, "Could not reach the VM for Antigravity sign-in."));
      }

      // Check live auth first: another thread or native setup may have already signed in this VM.
      const verified = await this.verifyVmAuth(vmId, backend, instanceId, controller.signal);
      if (controller.signal.aborted || !client.open()) return;
      if (verified === "signed-in") {
        this.clearPendingForVm(vmId, instanceId);
        void this.hub.replayHeld(vmId);
        return reply(call, { authorizationUrl: null, signedInAt: new Date().toISOString() });
      }
      if (verified === "unverified") {
        return failTagged(call, mcpSignInError(ANTIGRAVITY_SERVER, "The VM did not answer the Antigravity sign-in check. Try again."));
      }
      if (verified === "unavailable" || verified === "error") {
        return failTagged(call, mcpSignInError(ANTIGRAVITY_SERVER, "Antigravity is not available on this VM."));
      }
      if (this.hasActiveTurn(vmId, instanceId)) {
        return failTagged(
          call,
          mcpSignInError(ANTIGRAVITY_SERVER, "Wait for active Antigravity turns on this VM to finish before signing in."),
        );
      }

      const op = await this.startOrShareOperation(vmId, backend, instanceId, client.clientId, controller.signal);
      if (controller.signal.aborted || !client.open()) return;
      if (op.phase === "succeeded") {
        const confirmed = await this.finishVerifiedSignIn(vmId, backend, instanceId);
        if (!confirmed) {
          return failTagged(call, mcpSignInError(ANTIGRAVITY_SERVER, "Antigravity sign-in finished, but models could not be verified. Try again."));
        }
        return reply(call, { authorizationUrl: null, signedInAt: new Date().toISOString() });
      }
      const outcome = await this.waitForAuthorizationUrl(op, controller.signal);
      if (controller.signal.aborted || !client.open()) return;
      if (outcome.kind === "url") return reply(call, { authorizationUrl: outcome.url, signedInAt: null });
      if (outcome.kind === "succeeded") {
        const confirmed = await this.finishVerifiedSignIn(vmId, backend, instanceId);
        if (!confirmed) {
          return failTagged(call, mcpSignInError(ANTIGRAVITY_SERVER, "Antigravity sign-in finished, but models could not be verified. Try again."));
        }
        return reply(call, { authorizationUrl: null, signedInAt: new Date().toISOString() });
      }
      return failTagged(call, mcpSignInError(ANTIGRAVITY_SERVER, outcome.detail));
    } catch (error) {
      if (controller.signal.aborted || !client.open()) return;
      const detail = error instanceof Error && !/https?:\/\/|code=|state=/i.test(error.message)
        ? error.message
        : "Could not start Antigravity sign-in on this VM.";
      return failTagged(call, mcpSignInError(ANTIGRAVITY_SERVER, detail));
    } finally {
      if (client.cancels.get(id) === cancel) client.cancels.delete(id);
      release();
    }
  }

  private async handleCardComplete(call: RpcCall, pending: PendingThreadSignIn): Promise<void> {
    const { client, payload } = call;
    const { vmId, instanceId } = pending;
    const callbackInput = str(payload.callbackUrl)?.trim();
    if (!callbackInput) {
      return failTagged(call, mcpSignInError(ANTIGRAVITY_SERVER, "Paste the full callback URL or code from your browser."));
    }
    const key = `${vmId}\n${instanceId}`;
    const op = this.operations.get(key);
    const liveBackend = this.hub.fleet.backend(vmId);
    if (!op || op.done || op.expiresAt <= Date.now()) {
      if (op) this.endOperation(op, "Antigravity sign-in expired. Start sign-in again.", true);
      return failTagged(call, mcpSignInError(ANTIGRAVITY_SERVER, "Antigravity sign-in expired. Start sign-in again."));
    }
    if (op.clientId !== client.clientId) {
      return failTagged(call, mcpSignInError(ANTIGRAVITY_SERVER, "Only the device that started sign-in can complete it."));
    }
    if (!liveBackend || liveBackend !== op.backend) {
      this.endOperation(op, "The VM reconnected. Start sign-in again.", false);
      return failTagged(call, mcpSignInError(ANTIGRAVITY_SERVER, "The VM reconnected. Start sign-in again."));
    }
    if (!op.flowId || !op.interactionId) {
      return failTagged(call, mcpSignInError(ANTIGRAVITY_SERVER, "Start sign-in again before submitting the callback."));
    }
    if (isUrlLike(callbackInput)) {
      if (op.stateHash && stateHashFromUrl(callbackInput) !== op.stateHash) {
        return failTagged(call, mcpSignInError(ANTIGRAVITY_SERVER, "That callback URL does not match this sign-in attempt. Start sign-in again."));
      }
    } else if (!BARE_CODE_RE.test(callbackInput)) {
      return failTagged(call, mcpSignInError(ANTIGRAVITY_SERVER, "Paste the code from the Antigravity page, or that page's full URL."));
    }

    const id = String(call.id);
    const controller = new AbortController();
    const cancel = () => controller.abort();
    client.cancels.set(id, cancel);

    try {
      const respondResult = await new Promise<{ ok: true; value: Wire } | { ok: false; detail: string }>((resolve) => {
        const stop = op.backend.request(
          "provider.auth.respond",
          {
            instanceId,
            flowId: op.flowId,
            interactionId: op.interactionId,
            response: { type: "credentials", values: { code: callbackInput } },
          },
          (frame) => {
            if (frame._tag !== "Exit") return;
            const exit = frame.exit as Wire | undefined;
            if (exit?._tag === "Success") resolve({ ok: true, value: (exit.value ?? {}) as Wire });
            else resolve({ ok: false, detail: safeErrorDetail(frame, "Antigravity rejected that callback URL or code.") });
          },
        );
        // A VM that never answers on an open socket would otherwise keep the client waiting for good.
        AbortSignal.any([controller.signal, AbortSignal.timeout(COMPLETE_WAIT_MS)]).addEventListener(
          "abort",
          () => {
            stop();
            resolve({ ok: false, detail: "The VM did not answer in time. Try again." });
          },
          { once: true },
        );
      });
      if (controller.signal.aborted || !client.open()) return;
      if (!respondResult.ok) {
        return failTagged(call, mcpSignInError(ANTIGRAVITY_SERVER, respondResult.detail));
      }

      // Apply immediate phase from respond; a successful respond is typically still `verifying`.
      this.applyAuthState(op, respondResult.value);
      if (op.phase !== "succeeded") {
        const terminal = await this.waitForTerminalPhase(op, AbortSignal.any([controller.signal, AbortSignal.timeout(COMPLETE_WAIT_MS)]));
        if (controller.signal.aborted || !client.open()) return;
        if (terminal.kind !== "succeeded") {
          return failTagged(call, mcpSignInError(ANTIGRAVITY_SERVER, terminal.detail));
        }
      }

      const confirmed = await this.finishVerifiedSignIn(vmId, op.backend, instanceId);
      if (!client.open()) return;
      if (!confirmed) {
        return failTagged(call, mcpSignInError(ANTIGRAVITY_SERVER, "Antigravity sign-in succeeded, but models could not be refreshed on this VM. Try again."));
      }
      return reply(call, { signedInAt: new Date().toISOString() });
    } catch (error) {
      if (controller.signal.aborted || !client.open()) return;
      const detail = error instanceof Error && !/https?:\/\/|code=|state=/i.test(error.message)
        ? error.message
        : "Antigravity sign-in could not be verified.";
      return failTagged(call, mcpSignInError(ANTIGRAVITY_SERVER, detail));
    } finally {
      if (client.cancels.get(id) === cancel) client.cancels.delete(id);
    }
  }

  private async startOrShareOperation(
    vmId: string,
    backend: Backend,
    instanceId: string,
    clientId: string,
    signal: AbortSignal,
  ): Promise<AuthOperation> {
    const key = `${vmId}\n${instanceId}`;
    const existing = this.operations.get(key);
    if (existing && !existing.done && existing.expiresAt > Date.now() && existing.backend === backend) {
      if (existing.clientId !== clientId) {
        throw new Error("Another device is already signing in to Antigravity on this VM.");
      }
      if (existing.phase === "verifying") {
        throw new Error("Antigravity sign-in is already verifying on this VM.");
      }
      if (existing.starting || existing.authorizationUrl || existing.phase === "starting" || existing.phase === "waiting" || (existing.flowId && existing.phase === "idle")) {
        return existing;
      }
      this.endOperation(existing, "Restarting sign-in.", true);
    } else if (existing) {
      this.endOperation(existing, "Restarting sign-in.", true);
    }

    const releaseLease = this.hub.fleet.lease(vmId);
    const op: AuthOperation = {
      vmId,
      instanceId,
      backend,
      clientId,
      startedAt: Date.now(),
      expiresAt: Date.now() + AUTH_TTL_MS,
      starting: true,
      flowId: null,
      interactionId: null,
      authorizationUrl: null,
      stateHash: null,
      phase: "starting",
      message: null,
      buffered: [],
      releaseLease,
      stopSub: () => {},
      timer: setTimeout(() => this.endOperation(op, "Antigravity sign-in expired. Start sign-in again.", true), AUTH_TTL_MS),
      waiters: new Set(),
      done: false,
    };
    this.operations.set(key, op);

    try {
      op.stopSub = backend.request("provider.auth.subscribe", { instanceId }, (frame) => {
        if (op.done) return;
        if (frame._tag === "Exit") {
          this.endOperation(op, "The VM disconnected during sign-in. Start sign-in again.", false);
          return;
        }
        for (const state of chunks(frame)) {
          if (op.starting) {
            // Buffer frames until `provider.auth.start` binds `op.flowId`, so stale terminal snapshots
            // from an earlier flow can never kill or prematurely succeed this new attempt.
            op.buffered.push(state);
          } else {
            this.applyAuthState(op, state);
          }
        }
      });
      const started = await backend.call<Wire>("provider.auth.start", { instanceId }, 30_000, signal);
      if (op.done) return op;
      const startedFlowId = str(started.flowId);
      if (!startedFlowId) {
        this.endOperation(op, "Antigravity did not return a sign-in flow ID.", false);
        throw new Error("Antigravity did not return a sign-in flow ID.");
      }
      op.flowId = startedFlowId;
      op.interactionId = str((started.interaction as Wire | null | undefined)?.id) ?? startedFlowId;
      op.starting = false;
      this.applyAuthState(op, started);
      const buffered = op.buffered.splice(0);
      for (const state of buffered) {
        if (op.done) break;
        this.applyAuthState(op, state);
      }
      return op;
    } catch (error) {
      this.endOperation(op, "Could not start Antigravity sign-in.", false);
      throw error;
    }
  }

  private applyAuthState(op: AuthOperation, state: Wire) {
    if (op.done) return;
    const stateFlowId = str(state.flowId);
    // Ignore stale snapshots from any earlier or unrelated flow.
    if (op.flowId && stateFlowId !== op.flowId) return;
    const interaction = state.interaction as Wire | null | undefined;
    const interactionId = str(interaction?.id) ?? op.flowId;
    if (interactionId) op.interactionId = interactionId;
    const url = str(state.authorizationUrl) ?? str(interaction?.url);
    if (url) {
      op.authorizationUrl = url;
      op.stateHash = stateHashFromUrl(url);
    }
    const expiresAt = str(state.expiresAt);
    if (expiresAt) {
      const parsed = Date.parse(expiresAt);
      if (!Number.isNaN(parsed) && parsed > Date.now()) op.expiresAt = Math.min(parsed, op.startedAt + AUTH_TTL_MS);
    }
    const phase = str(state.phase);
    if (phase) op.phase = phase;
    const msg = str(state.message);
    if (msg !== undefined) op.message = msg;

    for (const waiter of [...op.waiters]) waiter.onState(state);

    if (op.phase === "succeeded") {
      void this.finishVerifiedSignIn(op.vmId, op.backend, op.instanceId);
      this.cleanupOperation(op);
    } else if (op.phase === "failed" || op.phase === "cancelled") {
      this.cleanupOperation(op);
    }
  }

  private waitForAuthorizationUrl(
    op: AuthOperation,
    signal: AbortSignal,
  ): Promise<{ kind: "url"; url: string } | { kind: "succeeded" } | { kind: "failed"; detail: string }> {
    if (op.phase === "succeeded") return Promise.resolve({ kind: "succeeded" });
    // Before the link: a sign-in that already ended still has the one it started with, which no longer works.
    if (op.done || op.phase === "failed" || op.phase === "cancelled") {
      return Promise.resolve({ kind: "failed", detail: op.message ?? "Antigravity sign-in did not produce a sign-in link." });
    }
    if (op.authorizationUrl) return Promise.resolve({ kind: "url", url: op.authorizationUrl });
    return new Promise((resolve) => {
      const waiter: AuthWaiter = {
        onState: () => {
          if (op.phase === "succeeded") {
            done({ kind: "succeeded" });
          } else if (op.phase === "failed" || op.phase === "cancelled") {
            done({ kind: "failed", detail: op.message ?? "Antigravity sign-in failed." });
          } else if (op.authorizationUrl) {
            done({ kind: "url", url: op.authorizationUrl });
          }
        },
        onError: (detail) => done({ kind: "failed", detail }),
      };
      const onAbort = () => done({ kind: "failed", detail: "Sign-in cancelled." });
      const done = (result: { kind: "url"; url: string } | { kind: "succeeded" } | { kind: "failed"; detail: string }) => {
        op.waiters.delete(waiter);
        signal.removeEventListener("abort", onAbort);
        resolve(result);
      };
      op.waiters.add(waiter);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  private waitForTerminalPhase(
    op: AuthOperation,
    signal: AbortSignal,
  ): Promise<{ kind: "succeeded" } | { kind: "failed"; detail: string }> {
    if (op.phase === "succeeded") return Promise.resolve({ kind: "succeeded" });
    if (op.done || op.phase === "failed" || op.phase === "cancelled") {
      return Promise.resolve({ kind: "failed", detail: op.message ?? "Antigravity sign-in failed." });
    }
    return new Promise((resolve) => {
      const waiter: AuthWaiter = {
        onState: () => {
          if (op.phase === "succeeded") done({ kind: "succeeded" });
          else if (op.phase === "failed" || op.phase === "cancelled") {
            done({ kind: "failed", detail: op.message ?? "Antigravity sign-in failed." });
          }
        },
        onError: (detail) => done({ kind: "failed", detail }),
      };
      const onAbort = () => done({ kind: "failed", detail: "Timed out waiting for Antigravity sign-in verification." });
      const done = (result: { kind: "succeeded" } | { kind: "failed"; detail: string }) => {
        op.waiters.delete(waiter);
        signal.removeEventListener("abort", onAbort);
        resolve(result);
      };
      op.waiters.add(waiter);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  /**
   * Shared per-(vmId, instanceId) finalization after `succeeded`: verifies the live refreshed
   * provider catalog before clearing cards and triggering a guaranteed fresh replay pass.
   */
  private finishVerifiedSignIn(vmId: string, backend: Backend, instanceId: string): Promise<boolean> {
    const key = `${vmId}\n${instanceId}`;
    const existing = this.finalizing.get(key);
    if (existing) return existing;
    const task = (async () => {
      if (this.hub.fleet.backend(vmId) !== backend) return false;
      const refreshed = await this.refreshVmAntigravity(vmId, backend, instanceId);
      if (this.hub.fleet.backend(vmId) !== backend) return false;
      if (!refreshed.ok || !isAntigravitySignedIn(refreshed.entry)) return false;
      this.clearPendingForVm(vmId, instanceId);
      void this.hub.replayHeld(vmId);
      return true;
    })().finally(() => {
      if (this.finalizing.get(key) === task) this.finalizing.delete(key);
    });
    this.finalizing.set(key, task);
    return task;
  }

  private endOperation(op: AuthOperation, detail: string, cancelRemote: boolean) {
    if (op.done) return;
    const flowId = op.flowId;
    const shouldCancel = cancelRemote && flowId && !["succeeded", "failed", "cancelled"].includes(op.phase) && this.hub.fleet.backend(op.vmId) === op.backend;
    for (const waiter of [...op.waiters]) waiter.onError(detail);
    this.cleanupOperation(op);
    if (shouldCancel) {
      void op.backend.call("provider.auth.cancel", { instanceId: op.instanceId, flowId }, 5_000).catch(() => {});
    }
  }

  private cleanupOperation(op: AuthOperation) {
    if (op.done) return;
    op.done = true;
    clearTimeout(op.timer);
    op.stopSub();
    op.waiters.clear();
    op.releaseLease();
    const key = `${op.vmId}\n${op.instanceId}`;
    if (this.operations.get(key) === op) this.operations.delete(key);
  }

  private handleVmOffline(vmId: string) {
    for (const op of [...this.operations.values()]) {
      if (op.vmId === vmId) this.endOperation(op, "The VM disconnected during sign-in. Start sign-in again.", false);
    }
  }

  close() {
    for (const op of [...this.operations.values()]) this.endOperation(op, "VM Bridge stopped.", false);
  }
}
