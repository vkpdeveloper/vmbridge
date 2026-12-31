import { EventEmitter } from "node:events";
import { describe, expect, spyOn, test } from "bun:test";
import { Clients } from "../src/auth/clients.ts";
import { openDatabase } from "../src/bun/sqlite.ts";
import type { Fleet } from "../src/fleet.ts";
import {
  ANTIGRAVITY_NATIVE_DEFAULT,
  ANTIGRAVITY_PLACEHOLDER_SLUG,
  ANTIGRAVITY_SERVER,
} from "../src/gateway/antigravity.ts";
import { T3Gateway } from "../src/gateway/http.ts";
import { Hub } from "../src/gateway/hub.ts";
import { Rpc, type RpcClient } from "../src/gateway/rpc.ts";
import type { Projection, ProviderEntry, Wire } from "../src/gateway/types.ts";
import { Settings } from "../src/settings.ts";
import { Store } from "../src/store.ts";
import type { Traffic } from "../src/traffic.ts";
import { T3Rejected, type Backend, type Frame } from "../src/vm/backend.ts";
import { testEncryption } from "./key.ts";

const unmeasured = { get: () => null, lastDisk: () => null };

function agProvider(
  status: "authenticated" | "unauthenticated" | "unknown",
  checkedAt: string,
  models: Wire[] = [],
  overrides: Partial<ProviderEntry> = {},
): ProviderEntry {
  return {
    instanceId: "antigravity",
    driver: "antigravity",
    enabled: true,
    installed: true,
    version: "1.2.3",
    status: status === "authenticated" ? "ready" : "warning",
    auth: status === "authenticated" ? { status, type: "oauth-personal", email: "user@example.com", label: "Google" } : { status },
    checkedAt,
    availability: "available",
    models,
    setup: { canAuthenticate: true, canInstall: true },
    ...overrides,
  };
}

const realModels: Wire[] = [
  { slug: "gemini-4-neon", name: "Gemini 4 Neon", isDefault: true },
  { slug: "gemini-4-carbon", name: "Gemini 4 Carbon" },
];

function baseProjection(threadId: string, providerInstanceId = "antigravity"): Projection {
  return {
    thread: { id: threadId, title: `Thread ${threadId}`, providerInstanceId },
    turnItems: [],
    visibleTurnItems: [],
    updatedAt: "2026-12-31T00:00:00.000Z",
  };
}

/** Strict upstream T3 `message.dispatch` schema check (`packages/contracts/src/orchestrationV2.ts:4047-4094`). */
function assertValidT3MessageDispatch(payload: Wire) {
  if (payload.type !== "message.dispatch") return;
  const missing: string[] = [];
  if (typeof payload.commandId !== "string" || !payload.commandId) missing.push("commandId");
  if (typeof payload.threadId !== "string" || !payload.threadId) missing.push("threadId");
  if (typeof payload.messageId !== "string" || !payload.messageId) missing.push("messageId");
  if (typeof payload.text !== "string") missing.push("text");
  if (!Array.isArray(payload.attachments)) missing.push("attachments");
  if (!["user", "agent", "system"].includes(String(payload.createdBy))) missing.push("createdBy");
  if (!["web", "mobile", "mcp", "provider", "server"].includes(String(payload.creationSource))) missing.push("creationSource");
  const mode = payload.dispatchMode as Wire | undefined;
  if (!mode || !["defer_start", "steer_active", "restart_active", "queue_after_active", "start_immediately"].includes(String(mode.type))) {
    missing.push("dispatchMode");
  }
  if (missing.length) throw new T3Rejected(`Invalid message.dispatch payload: missing ${missing.join(", ")}`, "fake-vm");
}

interface FakeVmControls {
  backend: Backend;
  requests: { tag: string; payload: Wire }[];
  emitAuth: (state: Wire) => void;
  /** Sends an item on every open thread stream. */
  emitThread: (item: Wire) => void;
  /** Reports the setup of the launched thread's worktree. Before the first, T3 says it follows none. */
  emitSetup: (setup: Wire) => void;
  /** Drops the socket: open requests end with a failure that is not T3's answer. */
  disconnect: () => void;
  setLastAuthSnapshot: (state: Wire | null) => void;
  setProviders: (providers: ProviderEntry[]) => void;
}

/**
 * Upstream-accurate fake T3 VM:
 * - Validates `message.dispatch` against T3's required fields
 * - Returns `{ providers: [] }` for `server.refreshProviders` when `modelCatalogOnly: true` (matching upstream `ws.ts:2561`)
 * - Returns refreshed providers only when `refreshModels: true` (or standard full refresh)
 * - Immediately emits `lastAuthSnapshot` upon `provider.auth.subscribe` (matching upstream `SubscriptionRef.changes`)
 */
function fakeVm(options: {
  providers: ProviderEntry[];
  initialAuthSnapshot?: Wire | null;
  onRequest?: (tag: string, payload: Wire, controls: FakeVmControls) => unknown;
  projection?: (threadId: string) => Projection;
  /** Whether it reports worktree setups, for `emitSetup`. */
  reportsSetup?: boolean;
}): FakeVmControls {
  const requests: { tag: string; payload: Wire }[] = [];
  const authListeners = new Set<(frame: Frame) => void>();
  const threadListeners = new Set<(frame: Frame) => void>();
  const setupListeners = new Set<(frame: Frame) => void>();
  const openRequests = new Set<(frame: Frame) => void>();
  let open = true;
  const failure = (defect: string): Frame => ({ _tag: "Exit", requestId: "req", exit: { _tag: "Failure", cause: [{ _tag: "Die", defect }] } });
  let currentProviders = options.providers;
  let lastAuthSnapshot: Wire | null = options.initialAuthSnapshot ?? null;

  const controls: FakeVmControls = {
    requests,
    emitAuth: (state) => {
      lastAuthSnapshot = state;
      for (const listener of [...authListeners]) {
        listener({ _tag: "Chunk", requestId: "sub", values: [state] });
      }
    },
    emitThread: (item) => {
      for (const listener of [...threadListeners]) listener({ _tag: "Chunk", requestId: "sub", values: [item] });
    },
    emitSetup: (setup) => {
      for (const listener of [...setupListeners]) listener({ _tag: "Chunk", requestId: "sub", values: [setup] });
    },
    disconnect: () => {
      open = false;
      for (const handler of [...openRequests]) handler(failure("The VM disconnected."));
      openRequests.clear();
    },
    setLastAuthSnapshot: (state) => {
      lastAuthSnapshot = state;
    },
    setProviders: (next) => {
      currentProviders = next;
    },
    backend: null as unknown as Backend,
  };

  const handleAnswer = (tag: string, payload: Wire) => {
    if (tag === "orchestration.dispatchCommand") assertValidT3MessageDispatch(payload);
    if (options.onRequest) {
      const custom = options.onRequest(tag, payload, controls);
      if (custom !== undefined) return custom;
    }
    if (tag === "server.refreshProviders") {
      // Upstream T3 `ws.ts:2561-2564`: `modelCatalogOnly: true` returns `{ providers: [] }`.
      if (payload.modelCatalogOnly === true) return { providers: [] };
      return { providers: currentProviders };
    }
    if (tag === "orchestration.getThreadProjection") {
      return options.projection?.(String(payload.threadId)) ?? baseProjection(String(payload.threadId));
    }
    if (tag === "orchestration.launchThread") {
      const threadId = String(payload.threadId ?? "launched-thread");
      return {
        threadId,
        projection: options.projection?.(threadId) ?? baseProjection(threadId),
        resumed: false,
        sequence: 1,
      };
    }
    if (tag === "orchestration.dispatchCommand") return { sequence: 2 };
    if (tag === "provider.auth.cancel") return { instanceId: payload.instanceId, phase: "cancelled", flowId: payload.flowId, authorizationUrl: null, expiresAt: null, message: "Cancelled" };
    return {};
  };

  controls.backend = {
    get open() {
      return open;
    },
    request: (tag: string, payload: Wire, handler: (frame: Frame) => void) => {
      requests.push({ tag, payload });
      if (tag === "provider.auth.subscribe") {
        authListeners.add(handler);
        const snap = lastAuthSnapshot;
        if (snap) {
          queueMicrotask(() => {
            if (authListeners.has(handler)) handler({ _tag: "Chunk", requestId: "sub", values: [snap] });
          });
        }
        return () => authListeners.delete(handler);
      }
      if (tag === "subscribeWorktreeSetup" && options.reportsSetup) {
        setupListeners.add(handler);
        queueMicrotask(() => handler({ _tag: "Chunk", requestId: "sub", values: [null] }));
        return () => setupListeners.delete(handler);
      }
      if (tag === "orchestration.subscribeThread") {
        const threadId = String(payload.threadId);
        threadListeners.add(handler);
        queueMicrotask(() =>
          handler({
            _tag: "Chunk",
            requestId: "sub",
            values: [{ kind: "snapshot", snapshotSequence: 5, projection: options.projection?.(threadId) ?? baseProjection(threadId) }],
          }),
        );
        return () => threadListeners.delete(handler);
      }
      openRequests.add(handler);
      const answer = (frame: Frame) => openRequests.delete(handler) && handler(frame);
      void Promise.resolve()
        .then(() => handleAnswer(tag, payload))
        .then(
          (value) => answer({ _tag: "Exit", requestId: "req", exit: { _tag: "Success", value } }),
          (error: unknown) => answer(failure(error instanceof Error ? error.message : String(error))),
        );
      return () => openRequests.delete(handler);
    },
    call: async (tag: string, payload: Wire) => {
      requests.push({ tag, payload });
      return handleAnswer(tag, payload);
    },
    json: async (path: string) => {
      const match = /^\/api\/orchestration\/threads\/([^/?]+)/.exec(path);
      if (match) {
        const threadId = decodeURIComponent(match[1]!);
        return { projection: options.projection?.(threadId) ?? baseProjection(threadId), snapshotSequence: 5 };
      }
      return {};
    },
    http: async (path: string) => {
      const match = /^\/api\/orchestration\/threads\/([^/?]+)/.exec(path);
      if (match) {
        const threadId = decodeURIComponent(match[1]!);
        return Response.json({
          projection: options.projection?.(threadId) ?? baseProjection(threadId),
          snapshotSequence: 5,
          historyCursor: null,
          hasMoreHistory: false,
        });
      }
      return new Response("Not Found", { status: 404 });
    },
  } as unknown as Backend;

  return controls;
}

function setupHarness(vmDefs: Record<string, { backend?: Backend; providers: ProviderEntry[]; state?: "ready" | "sleeping"; shell?: Wire }>) {
  const store = new Store(openDatabase(":memory:"), testEncryption);
  const backends: Record<string, Backend | undefined> = {};
  let index = 0;
  for (const [id, def] of Object.entries(vmDefs)) {
    store.insertVm({ id, provider: "instabox", name: id, size: "4x8", state: def.state ?? "ready", createdAt: ++index * 1000 });
    store.saveSnapshot(id, "config", {
      environment: { environmentId: `env-${id}`, orchestrationProtocolVersion: 2, capabilities: {} },
      providers: def.providers,
      settings: { defaultModelSelection: null },
    });
    if (def.shell) store.saveSnapshot(id, "shell", def.shell);
    backends[id] = def.backend;
  }

  let leases = 0;
  const woken: string[] = [];
  const fleet = Object.assign(new EventEmitter(), {
    backend: (id: string) => backends[id],
    connected: () => Object.keys(backends).filter((id) => backends[id]),
    any: async () => Object.keys(vmDefs)[0]!,
    join: () => undefined,
    ensure: async (id: string) => {
      woken.push(id);
      return backends[id];
    },
    lease: () => {
      leases++;
      let done = false;
      return () => {
        if (!done) leases--;
        done = true;
      };
    },
    machineAway: () => false,
    refusal: () => null,
    touch: () => {},
    fetchRef: async () => {},
  }) as unknown as Fleet;

  const recorded: Wire[] = [];
  const traffic = { record: (entry: Wire) => recorded.push(entry), refused: () => {} } as unknown as Traffic;
  const hub = new Hub(store, new Settings(store.db), fleet, traffic, unmeasured);
  const clones = { requireReady: () => {} } as never;
  const rpc = new Rpc(hub, clones, {} as never, traffic, () => false);
  const clients = new Clients(store.db);
  const gateway = new T3Gateway(hub, rpc, clients);

  let reqId = 0;
  const makeClient = (clientId: string, access?: RpcClient["access"]) => {
    const frames: Wire[] = [];
    const client: RpcClient = {
      clientId,
      access,
      cancels: new Map(),
      send: (frame) => frames.push(frame),
      open: () => true,
    };
    const send = (tag: string, payload: Wire) => {
      const id = ++reqId;
      return { id, promise: rpc.handle(client, { _tag: "Request", id, tag, payload }) };
    };
    const call = async (tag: string, payload: Wire) => {
      const { id, promise } = send(tag, payload);
      await promise;
      for (let i = 0; i < 40 && !frames.some((f) => f._tag === "Exit" && f.requestId === id); i++) await Bun.sleep(5);
      return frames.find((f) => f._tag === "Exit" && f.requestId === id)!.exit as Wire;
    };
    const chunksOf = (id: number) => frames.filter((f) => f._tag === "Chunk" && f.requestId === id).flatMap((f) => (f.values ?? []) as Wire[]);
    return { client, frames, send, call, chunksOf };
  };

  const close = () => {
    gateway.close();
    hub.close();
  };

  return { store, hub, rpc, clients, gateway, fleet, backends, recorded, woken, leases: () => leases, makeClient, close };
}

const okValue = (exit: Wire) => (exit as { value: Wire }).value;
const errOf = (exit: Wire) => (exit as { cause: { error: Wire }[] }).cause[0]!.error;

function validMessage(overrides: Wire): Wire {
  return {
    type: "message.dispatch",
    commandId: `cmd-${crypto.randomUUID()}`,
    threadId: "t1",
    messageId: `msg-${crypto.randomUUID()}`,
    text: "hello",
    attachments: [],
    createdBy: "user",
    creationSource: "web",
    dispatchMode: { type: "start_immediately" },
    ...overrides,
  };
}

describe("Per-VM Google Antigravity sign-in (hybrid design)", () => {
  test("cold start exposes temporary picker option, normalizes placeholder to antigravity-default, signs in via card with valid T3 message.dispatch schema, publishes real catalog, and handles second send & stale draft", async () => {
    const authUrl = "https://accounts.google.com/o/oauth2/auth?response_type=code&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=cold-state-1";
    const callbackUrl = "https://antigravity.google/oauth-callback?state=cold-state-1&code=cold-secret-code";
    const dispatched: Wire[] = [];
    const vm1 = fakeVm({
      providers: [agProvider("unauthenticated", "2026-12-31T00:00:00.000Z")],
      onRequest: (tag, payload, ctrl) => {
        if (tag === "orchestration.dispatchCommand") {
          dispatched.push(payload);
          return { sequence: 10 + dispatched.length };
        }
        if (tag === "provider.auth.start") {
          const state = {
            instanceId: "antigravity",
            phase: "waiting",
            flowId: "flow-cold-1",
            authorizationUrl: authUrl,
            expiresAt: new Date(Date.now() + 300_000).toISOString(),
            message: "Open link",
          };
          queueMicrotask(() => ctrl.emitAuth(state));
          return state;
        }
        if (tag === "provider.auth.respond") {
          expect(payload).toEqual({
            instanceId: "antigravity",
            flowId: "flow-cold-1",
            interactionId: "flow-cold-1",
            response: { type: "credentials", values: { code: callbackUrl } },
          });
          setTimeout(() => {
            ctrl.setProviders([agProvider("authenticated", "2026-12-31T00:02:00.000Z", realModels)]);
            ctrl.emitAuth({ instanceId: "antigravity", phase: "succeeded", flowId: "flow-cold-1", authorizationUrl: null, expiresAt: null, message: "Signed in" });
          }, 20);
          return { instanceId: "antigravity", phase: "verifying", flowId: "flow-cold-1", authorizationUrl: null, expiresAt: null, message: "Verifying" };
        }
      },
    });
    const h = setupHarness({ vm1: { backend: vm1.backend, providers: [agProvider("unauthenticated", "2026-12-31T00:00:00.000Z")] } });
    h.store.insertProject({ id: "p1", url: "https://github.com/acme/repo.git", title: "Repo", branch: "main", createdAt: 1 });
    h.store.addProjectVm("p1", "vm1");
    h.store.setCheckout("p1", "vm1", "/workspace/repo");
    (h.fleet as unknown as Wire).placeThread = async (_projectId: string, opts: { placed: (id: string) => void }) => {
      opts.placed("vm1");
      return { vmId: "vm1", notice: null };
    };
    const c1 = h.makeClient("device-1");

    // 1. Cold start: zero signed-in VMs -> single temporary option with status ready, auth.status unknown, available.
    const coldCfg = okValue(await c1.call("server.getConfig", {}));
    const coldAg = (coldCfg.providers as Wire[]).find((p) => p.instanceId === "antigravity")!;
    expect(coldAg).toMatchObject({
      instanceId: "antigravity",
      driver: "antigravity",
      status: "ready",
      availability: "available",
      auth: { status: "unknown" },
      setup: { canAuthenticate: false, canInstall: false },
    });
    expect(coldAg.models).toEqual([
      {
        slug: ANTIGRAVITY_PLACEHOLDER_SLUG,
        name: "Default (sign in to continue)",
        isCustom: false,
        isDefault: true,
        aliases: [ANTIGRAVITY_NATIVE_DEFAULT],
      },
    ]);

    // 2. First message sent directly using temporary slug (omitting optional messageId) -> normalized BEFORE launch/hold.
    const launchExit = await c1.call("orchestration.launchThread", {
      commandId: "cold-launch-1",
      projectId: "p1",
      threadId: "t-cold",
      title: "First thread",
      runtimeMode: "full-access",
      interactionMode: "default",
      modelSelection: { instanceId: "antigravity", provider: "antigravity", model: ANTIGRAVITY_PLACEHOLDER_SLUG, options: { effort: "medium" } },
      initialMessage: {
        text: "First ever Antigravity prompt",
        attachments: [{ id: "att-1", type: "file", name: "spec.md", mimeType: "text/markdown", sizeBytes: 42 }],
        context: { files: ["README.md"] },
      },
    });
    const launchVal = okValue(launchExit);
    const launchReq = vm1.requests.find((r) => r.tag === "orchestration.launchThread")!;
    expect(launchReq.payload.initialMessage).toBeUndefined();
    expect(launchReq.payload.modelSelection).toEqual({
      instanceId: "antigravity",
      provider: "antigravity",
      model: ANTIGRAVITY_NATIVE_DEFAULT,
      options: { effort: "medium" },
    });
    expect(dispatched).toHaveLength(0);

    // Held command in SQLite has valid T3 schema + normalized model + T3's `${launchCommandId}:initial-message` ID.
    const heldRows = h.store.heldCommands("vm1");
    expect(heldRows).toHaveLength(1);
    expect(JSON.stringify(heldRows)).not.toContain(ANTIGRAVITY_PLACEHOLDER_SLUG);
    assertValidT3MessageDispatch(heldRows[0]!.payload);
    expect(heldRows[0]!.id).toBe("cold-launch-1:initial-message");

    // Subscribe live and verify sawLive resume tracking is preserved even when overlay is attached.
    const sub = c1.send("orchestration.subscribeThread", { threadId: "t-cold" });
    await sub.promise;
    await Bun.sleep(15);
    expect(h.hub.resumable("device-1", "vm1", "t-cold", 5)).toBe(5);

    // 3. Complete login via the thread-scoped MCP sign-in card.
    const notice = ((launchVal.projection as Projection).turnItems ?? [])[0]!;
    const providerThreadId = String(notice.providerThreadId);
    const startRes = okValue(await c1.call("provider.mcpSignIn.start", { threadId: "t-cold", providerThreadId, server: ANTIGRAVITY_SERVER }));
    expect(startRes).toEqual({ authorizationUrl: authUrl, signedInAt: null });

    const completeRes = okValue(
      await c1.call("provider.mcpSignIn.complete", { threadId: "t-cold", providerThreadId, server: ANTIGRAVITY_SERVER, callbackUrl }),
    );
    expect(typeof completeRes.signedInAt).toBe("string");
    await Bun.sleep(25);

    // Verify refresh used `refreshModels: true`, NOT `modelCatalogOnly: true`.
    expect(vm1.requests.some((r) => r.tag === "server.refreshProviders" && r.payload.refreshModels === true)).toBe(true);
    expect(vm1.requests.some((r) => r.tag === "server.refreshProviders" && r.payload.modelCatalogOnly === true)).toBe(false);

    // Resume cursor was invalidated on overlay removal so reconnecting clients won't miss card removal.
    expect(h.hub.resumable("device-1", "vm1", "t-cold", 5)).toBeUndefined();

    // 4. Real catalog replaces temporary entry (without leaking personal email); original message delivered ONCE.
    const warmCfg = okValue(await c1.call("server.getConfig", {}));
    const warmAg = (warmCfg.providers as Wire[]).find((p) => p.instanceId === "antigravity")!;
    expect(warmAg.auth).toEqual({ status: "authenticated", type: "oauth-personal", label: "Google" });
    expect(warmAg.models).toEqual(realModels);
    expect(JSON.stringify(warmAg.models)).not.toContain(ANTIGRAVITY_PLACEHOLDER_SLUG);

    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]).toMatchObject({
      type: "message.dispatch",
      commandId: "cold-launch-1:initial-message",
      threadId: "t-cold",
      text: "First ever Antigravity prompt",
      createdBy: "user",
      creationSource: "web",
      dispatchMode: { type: "start_immediately" },
      attachments: [{ id: "att-1", type: "file", name: "spec.md", mimeType: "text/markdown", sizeBytes: 42 }],
      context: { files: ["README.md"] },
      modelSelection: { instanceId: "antigravity", provider: "antigravity", model: ANTIGRAVITY_NATIVE_DEFAULT, options: { effort: "medium" } },
    });

    // 5. Second send (even from a stale draft still holding the placeholder) normalizes to antigravity-default and succeeds.
    await c1.call("orchestration.dispatchCommand", {
      type: "thread.model-selection.set",
      commandId: "set-model-stale",
      threadId: "t-cold",
      modelSelection: { instanceId: "antigravity", provider: "antigravity", model: ANTIGRAVITY_PLACEHOLDER_SLUG },
    });
    await c1.call(
      "orchestration.dispatchCommand",
      validMessage({
        commandId: "msg-second-1",
        threadId: "t-cold",
        modelSelection: { instanceId: "antigravity", provider: "antigravity", model: ANTIGRAVITY_PLACEHOLDER_SLUG },
        text: "Second message from stale draft",
      }),
    );
    await Bun.sleep(15);
    expect(JSON.stringify(vm1.requests)).not.toContain(ANTIGRAVITY_PLACEHOLDER_SLUG);
    expect(dispatched.some((cmd) => cmd.commandId === "msg-second-1" && (cmd.modelSelection as Wire).model === ANTIGRAVITY_NATIVE_DEFAULT)).toBe(true);
    expect(h.leases()).toBe(0);
    h.close();
  });

  test("stale failed/succeeded auth snapshots on retry do not terminate a new sign-in, and bare login codes are accepted", async () => {
    const authUrl = "https://accounts.google.com/o/oauth2/auth?response_type=code&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=retry-state-2";
    const vm1 = fakeVm({
      providers: [agProvider("unauthenticated", "2026-12-31T00:00:00.000Z")],
      // Upstream `SubscriptionRef.changes` immediately replays the previous failed flow's snapshot!
      initialAuthSnapshot: {
        instanceId: "antigravity",
        phase: "failed",
        flowId: "old-failed-flow",
        authorizationUrl: null,
        expiresAt: null,
        message: "Previous sign-in failed.",
      },
      onRequest: (tag, payload, ctrl) => {
        if (tag === "provider.auth.start") {
          const state = {
            instanceId: "antigravity",
            phase: "waiting",
            flowId: "new-retry-flow",
            authorizationUrl: authUrl,
            expiresAt: new Date(Date.now() + 300_000).toISOString(),
            message: "Open link",
          };
          setTimeout(() => ctrl.emitAuth(state), 10);
          return { instanceId: "antigravity", phase: "starting", flowId: "new-retry-flow", authorizationUrl: null, expiresAt: null, message: "Starting" };
        }
        if (tag === "provider.auth.respond") {
          expect(payload).toEqual({
            instanceId: "antigravity",
            flowId: "new-retry-flow",
            interactionId: "new-retry-flow",
            response: { type: "credentials", values: { code: "4/0AbCdEf_bare-login-code" } },
          });
          setTimeout(() => {
            ctrl.setProviders([agProvider("authenticated", "2026-12-31T00:02:00.000Z", realModels)]);
            ctrl.emitAuth({ instanceId: "antigravity", phase: "succeeded", flowId: "new-retry-flow", authorizationUrl: null, expiresAt: null, message: "Done" });
          }, 15);
          return { instanceId: "antigravity", phase: "verifying", flowId: "new-retry-flow", authorizationUrl: null, expiresAt: null, message: "Verifying" };
        }
      },
    });
    const h = setupHarness({ vm1: { backend: vm1.backend, providers: [agProvider("unauthenticated", "2026-12-31T00:00:00.000Z")] } });
    h.store.setThreadVm("t-retry", "vm1");
    const pending = h.hub.antigravity.ensurePendingThread("t-retry", "vm1", "antigravity");
    const c1 = h.makeClient("device-1");

    const started = okValue(
      await c1.call("provider.mcpSignIn.start", { threadId: "t-retry", providerThreadId: pending.providerThreadId, server: ANTIGRAVITY_SERVER }),
    );
    expect(started).toEqual({ authorizationUrl: authUrl, signedInAt: null });

    // Bare code from Antigravity page is accepted and verified cleanly.
    const completed = okValue(
      await c1.call("provider.mcpSignIn.complete", {
        threadId: "t-retry",
        providerThreadId: pending.providerThreadId,
        server: ANTIGRAVITY_SERVER,
        callbackUrl: "4/0AbCdEf_bare-login-code",
      }),
    );
    expect(typeof completed.signedInAt).toBe("string");
    expect(h.hub.antigravity.pendingForThread("t-retry", "vm1")).toBeUndefined();
    expect(h.leases()).toBe(0);
    h.close();
  });

  test("retrying a launch whose first turn T3 already accepted before auth expired does not replay the prompt", async () => {
    const dispatched: Wire[] = [];
    const vm1 = fakeVm({
      providers: [agProvider("unauthenticated", "2026-12-31T00:00:00.000Z")],
      onRequest: (tag, payload) => {
        if (tag === "orchestration.launchThread") {
          // Simulate T3 returning an already-resumed thread whose initial turn was already created earlier.
          return {
            threadId: String(payload.threadId),
            resumed: true,
            projection: {
              ...baseProjection(String(payload.threadId)),
              runs: [{ id: "run-already-accepted" }],
              messages: [{ id: "m-already-accepted", text: "Original prompt" }],
            },
          };
        }
        if (tag === "orchestration.dispatchCommand") {
          dispatched.push(payload);
          return { sequence: 2 };
        }
      },
    });
    const h = setupHarness({ vm1: { backend: vm1.backend, providers: [agProvider("unauthenticated", "2026-12-31T00:00:00.000Z")] } });
    h.store.insertProject({ id: "p1", url: "https://github.com/acme/repo.git", title: "Repo", branch: "main", createdAt: 1 });
    h.store.addProjectVm("p1", "vm1");
    h.store.setCheckout("p1", "vm1", "/workspace/repo");
    (h.fleet as unknown as Wire).placeThread = async (_projectId: string, opts: { placed: (id: string) => void }) => {
      opts.placed("vm1");
      return { vmId: "vm1", notice: null };
    };
    const c1 = h.makeClient("device-1");

    await c1.call("orchestration.launchThread", {
      commandId: "launch-already-accepted",
      projectId: "p1",
      threadId: "t-accepted",
      title: "Accepted",
      runtimeMode: "full-access",
      interactionMode: "default",
      modelSelection: { instanceId: "antigravity", model: "gemini-4-neon" },
      initialMessage: { text: "Original prompt", attachments: [] },
    });

    // Neither a held command nor a synthetic sign-in card remains.
    expect(h.store.heldCommands("vm1")).toHaveLength(0);
    expect(h.hub.antigravity.pendingForThread("t-accepted", "vm1")).toBeUndefined();
    expect(dispatched).toHaveLength(0);
    h.close();
  });

  test("switching a thread's model while an Antigravity prompt is held preserves ordering and prevents running the held prompt on Codex", async () => {
    const dispatched: Wire[] = [];
    const vm1 = fakeVm({
      providers: [agProvider("unauthenticated", "2026-12-31T00:00:00.000Z")],
      onRequest: (tag, payload) => {
        if (tag === "orchestration.dispatchCommand") {
          dispatched.push(payload);
          return { sequence: 10 + dispatched.length };
        }
      },
    });
    const h = setupHarness({
      vm1: {
        backend: vm1.backend,
        providers: [agProvider("unauthenticated", "2026-12-31T00:00:00.000Z")],
        shell: {
          threads: [{ id: "t-order", providerInstanceId: "antigravity", modelSelection: { instanceId: "antigravity", model: "gemini-4-neon" } }],
          archivedThreads: [],
        },
      },
    });
    h.store.setThreadVm("t-order", "vm1");
    const c1 = h.makeClient("device-1");

    // 1. Send Antigravity message without explicit modelSelection -> captured from thread row and held.
    await c1.call("orchestration.dispatchCommand", validMessage({ commandId: "m-ag-1", threadId: "t-order", text: "first on ag" }));
    expect(dispatched).toHaveLength(0);
    expect((h.store.heldCommands("vm1")[0]!.payload.modelSelection as Wire).model).toBe("gemini-4-neon");

    // 2. Switch thread to Codex and send a follow-up message -> stays queued behind held Antigravity message, never bypasses it!
    await c1.call("orchestration.dispatchCommand", {
      type: "thread.model-selection.set",
      commandId: "switch-codex",
      threadId: "t-order",
      modelSelection: { instanceId: "codex", provider: "codex", model: "gpt-6.3-astra" },
    });
    await c1.call(
      "orchestration.dispatchCommand",
      validMessage({ commandId: "m-codex-2", threadId: "t-order", modelSelection: { instanceId: "codex", model: "gpt-6.3-astra" }, text: "second on codex" }),
    );
    await h.hub.replayHeld("vm1");
    expect(dispatched).toHaveLength(0);

    // 3. When VM1 later reports Antigravity signed in via provider update, all three replay in exact FIFO order!
    vm1.setProviders([agProvider("authenticated", "2026-12-31T00:05:00.000Z", realModels)]);
    h.hub.mergeVmProviders("vm1", [agProvider("authenticated", "2026-12-31T00:05:00.000Z", realModels)]);
    await Bun.sleep(25);
    expect(dispatched.map((cmd) => cmd.commandId)).toEqual(["m-ag-1", "switch-codex", "m-codex-2"]);
    expect((dispatched[0]!.modelSelection as Wire).instanceId).toBe("antigravity");
    h.close();
  });

  test("a message that waited for a sign-in does not clear one refused after it was sent", async () => {
    const refusal = Promise.withResolvers<never>();
    const vm1 = fakeVm({
      providers: [agProvider("unauthenticated", "2026-12-31T00:00:00.000Z")],
      onRequest: (tag, payload) => (tag === "orchestration.dispatchCommand" && payload.commandId === "refused" ? refusal.promise : undefined),
    });
    const h = setupHarness({ vm1: { backend: vm1.backend, providers: [agProvider("unauthenticated", "2026-12-31T00:00:00.000Z")] } });
    h.store.setThreadVm("t-wait", "vm1");
    h.hub.holdCommand(validMessage({ commandId: "refused", threadId: "t-wait", modelSelection: { instanceId: "codex", model: "gpt-6.3-astra" } }));
    // Sent while the first is on its way, then held for the sign-in once that one is refused.
    const sending = h.makeClient("device-1").call("orchestration.dispatchCommand", validMessage({ commandId: "waits", threadId: "t-wait", modelSelection: { instanceId: "antigravity", model: "gemini-4-neon" } }));
    await Bun.sleep(5);
    refusal.reject(new T3Rejected("orchestration.dispatchCommand", "vm1", "The model is not available."));
    await sending;
    expect(h.store.heldCommands("vm1").map((held) => held.id)).toEqual(["waits"]);

    await Bun.sleep(5);
    h.hub.mergeVmProviders("vm1", [agProvider("authenticated", "2026-12-31T00:05:00.000Z", realModels)]);
    await Bun.sleep(25);
    expect(vm1.requests.some(({ tag, payload }) => tag === "orchestration.dispatchCommand" && payload.commandId === "waits")).toBe(true);
    expect(h.store.refusedMessages("t-wait").map((message) => message.id)).toEqual(["refused"]);
    h.close();
  });

  test("cold start does not mask genuine installation or error failures, and server.updateSettings normalizes the placeholder", async () => {
    const broken = agProvider("unauthenticated", "2026-12-31T00:00:00.000Z", [], {
      installed: false,
      status: "error",
      message: "Antigravity CLI is not installed.",
    });
    const vm1 = fakeVm({ providers: [broken] });
    const h = setupHarness({ vm1: { backend: vm1.backend, providers: [broken] } });
    const c1 = h.makeClient("device-1");

    const cfg = okValue(await c1.call("server.getConfig", {}));
    const ag = (cfg.providers as Wire[]).find((p) => p.instanceId === "antigravity")!;
    expect(ag.installed).toBe(false);
    expect(ag.status).toBe("error");
    expect(ag.models).toEqual([]);
    expect(ag.message).toBe("Antigravity CLI is not installed.");

    // Updating fleet settings with placeholder slug normalizes to antigravity-default.
    await c1.call("server.updateSettings", {
      patch: { defaultModelSelection: { instanceId: "antigravity", provider: "antigravity", model: ANTIGRAVITY_PLACEHOLDER_SLUG } },
    });
    expect(JSON.stringify(h.hub.settings.get("t3Settings"))).not.toContain(ANTIGRAVITY_PLACEHOLDER_SLUG);
    h.close();
  });

  test("passive unknown auth after boot runs live refreshModels check before requesting login, and sleeping unknown VM shows no false sign-in card", async () => {
    const vm1 = fakeVm({
      providers: [agProvider("authenticated", "2026-12-31T00:05:00.000Z", realModels)],
    });
    const h = setupHarness({ vm1: { backend: undefined, state: "sleeping", providers: [agProvider("unknown", "2026-12-31T00:00:00.000Z")] } });
    h.store.setThreadVm("t-unknown", "vm1");
    h.store.saveProjection("t-unknown", "vm1", "2026-12-31T00:00:00.000Z", null, baseProjection("t-unknown"));
    const c1 = h.makeClient("device-1");

    // Send message while sleeping with passive `unknown` status -> held for wake, NO false sign-in card yet!
    await c1.call(
      "orchestration.dispatchCommand",
      validMessage({ commandId: "cmd-live-check", threadId: "t-unknown", modelSelection: { instanceId: "antigravity", model: "gemini-4-neon" } }),
    );
    const sleeping = h.hub.sleepingProjection("t-unknown", "vm1")!;
    expect(sleeping.turnItems!.some((item) => (item as Wire).mcpSignIn !== undefined)).toBe(false);

    // Wake VM1 -> replayHeld runs live `refreshModels: true`, confirms signed-in, dispatches directly, no card ever created.
    h.backends.vm1 = vm1.backend;
    h.store.updateVm("vm1", { state: "ready" });
    await h.hub.replayHeld("vm1");
    await Bun.sleep(10);
    expect(vm1.requests.some((r) => r.tag === "server.refreshProviders" && r.payload.refreshModels === true)).toBe(true);
    expect(vm1.requests.some((r) => r.tag === "orchestration.dispatchCommand")).toBe(true);
    expect(h.hub.antigravity.pendingForThread("t-unknown", "vm1")).toBeUndefined();
    h.close();
  });

  test("two simultaneous VMs keep ready real catalog over temporary entry, isolate split-view overlays, and preserve explicit real model + options on a later signed-out VM", async () => {
    const authUrl = "https://accounts.google.com/o/oauth2/auth?response_type=code&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=vm2-state-7";
    const callbackUrl = "https://antigravity.google/oauth-callback?state=vm2-state-7&code=vm2-secret-code";
    const vm2Dispatched: Wire[] = [];
    const vm1 = fakeVm({ providers: [agProvider("authenticated", "2026-12-31T00:00:00.000Z", realModels)] });
    const vm2 = fakeVm({
      providers: [agProvider("unauthenticated", "2026-12-31T01:00:00.000Z")],
      onRequest: (tag, payload, ctrl) => {
        if (tag === "orchestration.dispatchCommand") {
          vm2Dispatched.push(payload);
          return { sequence: 12 };
        }
        if (tag === "provider.auth.start") {
          const state = { instanceId: "antigravity", phase: "waiting", flowId: "flow-vm2", authorizationUrl: authUrl, expiresAt: null, message: null };
          queueMicrotask(() => ctrl.emitAuth(state));
          return state;
        }
        if (tag === "provider.auth.respond") {
          setTimeout(() => {
            ctrl.setProviders([agProvider("authenticated", "2026-12-31T01:05:00.000Z", realModels)]);
            ctrl.emitAuth({ instanceId: "antigravity", phase: "succeeded", flowId: "flow-vm2", authorizationUrl: null, expiresAt: null, message: "Signed in" });
          }, 15);
          return { instanceId: "antigravity", phase: "verifying", flowId: "flow-vm2", authorizationUrl: null, expiresAt: null, message: "Verifying" };
        }
      },
    });
    const h = setupHarness({
      vm1: { backend: vm1.backend, providers: [agProvider("authenticated", "2026-12-31T00:00:00.000Z", realModels)] },
      vm2: { backend: vm2.backend, providers: [agProvider("unauthenticated", "2026-12-31T01:00:00.000Z")] },
    });
    h.store.setThreadVm("t-vm1", "vm1");
    h.store.setThreadVm("t-vm2", "vm2");
    const c1 = h.makeClient("device-1");

    const cfg = okValue(await c1.call("server.getConfig", {}));
    const ag = (cfg.providers as Wire[]).find((p) => p.instanceId === "antigravity")!;
    expect(ag.auth).toMatchObject({ status: "authenticated" });
    expect(ag.models).toEqual(realModels);
    expect(JSON.stringify(ag.models)).not.toContain(ANTIGRAVITY_PLACEHOLDER_SLUG);

    await c1.call(
      "orchestration.dispatchCommand",
      validMessage({
        commandId: "cmd-vm2-explicit",
        threadId: "t-vm2",
        modelSelection: { instanceId: "antigravity", provider: "antigravity", model: "gemini-4-carbon", options: { reasoningEffort: "high" } },
        text: "run explicit model on vm2",
        attachments: [{ id: "att-2", type: "file", name: "data.json", mimeType: "application/json", sizeBytes: 12 }],
      }),
    );
    expect(vm2Dispatched).toHaveLength(0);

    const proj1 = okValue(await c1.call("orchestration.getThreadProjection", { threadId: "t-vm1" })) as unknown as Projection;
    const proj2 = okValue(await c1.call("orchestration.getThreadProjection", { threadId: "t-vm2" })) as unknown as Projection;
    expect(proj1.turnItems).toEqual([]);
    expect(proj2.turnItems).toHaveLength(1);
    const providerThreadId = String(proj2.turnItems![0]!.providerThreadId);

    const token = h.clients.exchange(h.clients.createLink("device", false).token)!;
    const httpRes = await h.gateway.fetch(
      new Request("http://bridge/api/orchestration/threads/t-vm2", { headers: { authorization: `Bearer ${token}` } }),
      () => null,
      () => null,
    );
    const httpBody = (await httpRes!.json()) as { projection: Projection };
    expect(httpBody.projection.turnItems).toHaveLength(1);

    await c1.call(
      "orchestration.dispatchCommand",
      validMessage({ commandId: "cmd-vm1-1", threadId: "t-vm1", modelSelection: { instanceId: "antigravity", model: "gemini-4-neon" }, text: "run on vm1" }),
    );
    expect(vm1.requests.some((r) => r.tag === "orchestration.dispatchCommand")).toBe(true);

    const startRes = okValue(await c1.call("provider.mcpSignIn.start", { threadId: "t-vm2", providerThreadId, server: ANTIGRAVITY_SERVER }));
    expect(startRes.authorizationUrl).toBe(authUrl);
    await c1.call("provider.mcpSignIn.complete", { threadId: "t-vm2", providerThreadId, server: ANTIGRAVITY_SERVER, callbackUrl });
    await Bun.sleep(25);

    expect(vm2Dispatched).toHaveLength(1);
    expect(vm2Dispatched[0]).toMatchObject({
      type: "message.dispatch",
      commandId: "cmd-vm2-explicit",
      threadId: "t-vm2",
      modelSelection: { instanceId: "antigravity", provider: "antigravity", model: "gemini-4-carbon", options: { reasoningEffort: "high" } },
      attachments: [{ id: "att-2", type: "file", name: "data.json", mimeType: "application/json", sizeBytes: 12 }],
    });
    expect(JSON.stringify(h.recorded)).not.toContain("vm2-secret-code");
    expect(h.leases()).toBe(0);
    h.close();
  });

  test("wake replay normalizes placeholder, does not dispatch held Antigravity prompt early, and rejects stale, unauthorized, or reconnected callbacks", async () => {
    const authUrl = "https://accounts.google.com/o/oauth2/auth?response_type=code&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=good-state";
    const dispatched: Wire[] = [];
    const vm1 = fakeVm({
      providers: [agProvider("unauthenticated", "2026-12-31T00:00:00.000Z")],
      onRequest: (tag, payload, ctrl) => {
        if (tag === "orchestration.dispatchCommand") {
          dispatched.push(payload);
          return { sequence: 3 };
        }
        if (tag === "provider.auth.start") {
          const state = { instanceId: "antigravity", phase: "waiting", flowId: "flow-sec-1", authorizationUrl: authUrl, expiresAt: null, message: null };
          queueMicrotask(() => ctrl.emitAuth(state));
          return state;
        }
      },
    });
    const h = setupHarness({ vm1: { backend: undefined, state: "sleeping", providers: [agProvider("unauthenticated", "2026-12-31T00:00:00.000Z")] } });
    h.store.setThreadVm("t-sleep", "vm1");
    const c1 = h.makeClient("device-1");
    const limited = h.makeClient("device-limited", { level: "view", projects: null });
    const c2 = h.makeClient("device-2");

    await c1.call(
      "orchestration.dispatchCommand",
      validMessage({ commandId: "cmd-sleep-1", threadId: "t-sleep", modelSelection: { instanceId: "antigravity", model: ANTIGRAVITY_PLACEHOLDER_SLUG }, text: "wake up" }),
    );
    expect((h.store.heldCommands("vm1")[0]!.payload.modelSelection as Wire).model).toBe(ANTIGRAVITY_NATIVE_DEFAULT);

    h.backends.vm1 = vm1.backend;
    h.store.updateVm("vm1", { state: "ready" });
    await h.hub.replayHeld("vm1");
    expect(dispatched).toHaveLength(0);

    const pending = h.hub.antigravity.pendingForThread("t-sleep", "vm1")!;
    expect(pending).toBeDefined();

    const denied = await limited.call("provider.mcpSignIn.start", {
      threadId: "t-sleep",
      providerThreadId: pending.providerThreadId,
      server: ANTIGRAVITY_SERVER,
    });
    expect(errOf(denied)).toMatchObject({ _tag: "EnvironmentAuthorizationError" });

    const started = okValue(
      await c1.call("provider.mcpSignIn.start", { threadId: "t-sleep", providerThreadId: pending.providerThreadId, server: ANTIGRAVITY_SERVER }),
    );
    expect(started.authorizationUrl).toBe(authUrl);

    const stale = await c1.call("provider.mcpSignIn.complete", {
      threadId: "t-sleep",
      providerThreadId: pending.providerThreadId,
      server: ANTIGRAVITY_SERVER,
      callbackUrl: "https://antigravity.google/oauth-callback?state=wrong-state&code=xyz",
    });
    expect(errOf(stale)).toMatchObject({ _tag: "ProviderMcpSignInError", server: ANTIGRAVITY_SERVER });

    const wrongDev = await c2.call("provider.mcpSignIn.complete", {
      threadId: "t-sleep",
      providerThreadId: pending.providerThreadId,
      server: ANTIGRAVITY_SERVER,
      callbackUrl: "https://antigravity.google/oauth-callback?state=good-state&code=xyz",
    });
    expect(errOf(wrongDev)).toMatchObject({ _tag: "ProviderMcpSignInError", server: ANTIGRAVITY_SERVER });

    const vm1Reconnected = fakeVm({ providers: [agProvider("unauthenticated", "2026-12-31T00:00:00.000Z")] });
    h.backends.vm1 = vm1Reconnected.backend;
    const afterReconnect = await c1.call("provider.mcpSignIn.complete", {
      threadId: "t-sleep",
      providerThreadId: pending.providerThreadId,
      server: ANTIGRAVITY_SERVER,
      callbackUrl: "https://antigravity.google/oauth-callback?state=good-state&code=xyz",
    });
    expect(errOf(afterReconnect)).toMatchObject({ _tag: "ProviderMcpSignInError", server: ANTIGRAVITY_SERVER });
    expect(h.leases()).toBe(0);
    h.close();
  });

  test("concurrent sign-in attempts share one auth operation, active Antigravity turns block sign-in, and ordinary MCP sign-ins pass through untouched", async () => {
    const authUrl = "https://accounts.google.com/o/oauth2/auth?response_type=code&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=shared-state";
    let authStarts = 0;
    const vm1 = fakeVm({
      providers: [agProvider("unauthenticated", "2026-12-31T00:00:00.000Z")],
      onRequest: (tag, payload, ctrl) => {
        if (tag === "provider.auth.start") {
          authStarts++;
          const state = { instanceId: "antigravity", phase: "waiting", flowId: "flow-shared", authorizationUrl: authUrl, expiresAt: null, message: null };
          setTimeout(() => ctrl.emitAuth(state), 10);
          return { instanceId: "antigravity", phase: "starting", flowId: "flow-shared", authorizationUrl: null, expiresAt: null, message: null };
        }
        if (tag === "provider.mcpSignIn.start") {
          return { authorizationUrl: "https://linear.app/oauth?state=linear-state", signedInAt: null };
        }
      },
    });
    const h = setupHarness({ vm1: { backend: vm1.backend, providers: [agProvider("unauthenticated", "2026-12-31T00:00:00.000Z")] } });
    h.store.setThreadVm("t1", "vm1");
    h.store.setThreadVm("t2", "vm1");
    const c1 = h.makeClient("device-1");

    const p1 = h.hub.antigravity.ensurePendingThread("t1", "vm1", "antigravity");
    const p2 = h.hub.antigravity.ensurePendingThread("t2", "vm1", "antigravity");

    const [r1, r2] = await Promise.all([
      c1.call("provider.mcpSignIn.start", { threadId: "t1", providerThreadId: p1.providerThreadId, server: ANTIGRAVITY_SERVER }),
      c1.call("provider.mcpSignIn.start", { threadId: "t2", providerThreadId: p2.providerThreadId, server: ANTIGRAVITY_SERVER }),
    ]);
    expect(okValue(r1)).toEqual({ authorizationUrl: authUrl, signedInAt: null });
    expect(okValue(r2)).toEqual({ authorizationUrl: authUrl, signedInAt: null });
    expect(authStarts).toBe(1);

    const mcpStart = okValue(
      await c1.call("provider.mcpSignIn.start", { threadId: "t1", providerThreadId: "native-provider-thread-1", server: "linear" }),
    );
    expect(mcpStart.authorizationUrl).toBe("https://linear.app/oauth?state=linear-state");
    expect(vm1.requests.some((r) => r.tag === "provider.mcpSignIn.start" && r.payload.server === "linear")).toBe(true);

    const h2 = setupHarness({ vm1: { backend: vm1.backend, providers: [agProvider("unauthenticated", "2026-12-31T00:00:00.000Z")] } });
    h2.store.setThreadVm("t-wait", "vm1");
    h2.store.saveSnapshot("vm1", "shell", {
      threads: [{ id: "t-busy", providerInstanceId: "antigravity", activeRunId: "run-1" }],
      archivedThreads: [],
    });
    const hubBusy = new Hub(h2.store, new Settings(h2.store.db), h2.fleet, { record: () => {}, refused: () => {} } as unknown as Traffic, unmeasured);
    const rpcBusy = new Rpc(hubBusy, { requireReady: () => {} } as never, {} as never, { record: () => {}, refused: () => {} } as unknown as Traffic, () => false);
    const busyPending = hubBusy.antigravity.ensurePendingThread("t-wait", "vm1", "antigravity");
    const frames: Wire[] = [];
    const client: RpcClient = { clientId: "d1", cancels: new Map(), send: (f) => frames.push(f), open: () => true };
    await rpcBusy.handle(client, {
      _tag: "Request",
      id: 1,
      tag: "provider.mcpSignIn.start",
      payload: { threadId: "t-wait", providerThreadId: busyPending.providerThreadId, server: ANTIGRAVITY_SERVER },
    });
    const busyExit = frames.find((f) => f._tag === "Exit")!.exit as Wire;
    expect(errOf(busyExit)).toMatchObject({ _tag: "ProviderMcpSignInError", server: ANTIGRAVITY_SERVER });
    hubBusy.close();
    h2.close();
    h.close();
  });

  test("old pre-upgrade sleeping VMs expose the cold-start option without waking, and stop masking once checked in", async () => {
    // Old sleeping VM whose cached config predates Antigravity (`antigravity` absent or disabled) and has never checked in.
    const oldDisabledAg = agProvider("unauthenticated", "2026-12-30T00:00:00.000Z", [], {
      enabled: false,
      installed: false,
      status: "disabled",
    });
    const h = setupHarness({
      vm1: { backend: undefined, state: "sleeping", providers: [oldDisabledAg] },
    });
    const c1 = h.makeClient("device-1");

    // 1. Pre-upgrade sleeper exposes cold-start placeholder WITHOUT waking the VM.
    const coldCfg = okValue(await c1.call("server.getConfig", {}));
    const ag = (coldCfg.providers as Wire[]).find((p) => p.instanceId === "antigravity")!;
    expect(ag).toMatchObject({
      instanceId: "antigravity",
      status: "ready",
      availability: "available",
      auth: { status: "unknown" },
    });
    expect(ag.models).toEqual([
      {
        slug: ANTIGRAVITY_PLACEHOLDER_SLUG,
        name: "Default (sign in to continue)",
        isCustom: false,
        isDefault: true,
        aliases: [ANTIGRAVITY_NATIVE_DEFAULT],
      },
    ]);
    expect(h.woken).toEqual([]);

    // 2. Respect explicit user preference disabling Antigravity.
    h.hub.settings.set("agentPreferences", { antigravity: { enabled: false } });
    const disabledCfg = okValue(await c1.call("server.getConfig", {}));
    const agDisabled = (disabledCfg.providers as Wire[]).find((p) => p.instanceId === "antigravity")!;
    expect(agDisabled.enabled).toBe(false);
    expect(agDisabled.models).toEqual([]);
    h.hub.settings.set("agentPreferences", {});

    // 3. Once the VM connects under this release (markVmChecked) and genuinely lacks agy, the fallback stops and never masks the real state.
    h.hub.antigravity.markVmChecked("vm1");
    const afterCheckCfg = okValue(await c1.call("server.getConfig", {}));
    const agAfter = (afterCheckCfg.providers as Wire[]).find((p) => p.instanceId === "antigravity")!;
    expect(agAfter.enabled).toBe(false);
    expect(agAfter.installed).toBe(false);
    expect(agAfter.models).toEqual([]);
    h.close();
  });

  describe("messages held for a sign-in", () => {
    const signedOut = agProvider("unauthenticated", "2026-12-31T00:00:00.000Z");
    const unknown = agProvider("unknown", "2026-12-31T00:00:00.000Z");
    const signedIn = agProvider("authenticated", "2026-12-31T00:05:00.000Z", realModels);
    const onAntigravity = { instanceId: "antigravity", model: "gemini-4-neon" };
    const onCodex = { instanceId: "codex", model: "gpt-6.3-astra" };

    /** One VM that is up, with the commands T3 got. `answer` answers what the test is about. */
    function oneVm(reported: ProviderEntry, answer: (tag: string, payload: Wire) => unknown = () => undefined, reportsSetup = false) {
      const sent: string[] = [];
      const vm = fakeVm({
        providers: [reported],
        reportsSetup,
        onRequest: (tag, payload) => {
          if (tag === "orchestration.dispatchCommand") sent.push(String(payload.commandId));
          return answer(tag, payload);
        },
      });
      const h = setupHarness({ vm1: { backend: vm.backend, providers: [reported] } });
      const device = h.makeClient("device-1");
      const hold = (commandId: string, threadId: string, modelSelection: Wire) => {
        h.store.setThreadVm(threadId, "vm1");
        h.hub.holdCommand(validMessage({ commandId, threadId, modelSelection }), "antigravity", true);
      };
      return { ...h, vm, sent, device, hold };
    }

    /** `oneVm` with a repository, so threads can be launched on it. */
    function launching(answer: (tag: string, payload: Wire) => unknown, reported = signedOut, reportsSetup = false) {
      const h = oneVm(reported, answer, reportsSetup);
      h.store.insertProject({ id: "p1", url: "https://github.com/acme/repo.git", title: "Repo", branch: "main", createdAt: 1 });
      h.store.addProjectVm("p1", "vm1");
      h.store.setCheckout("p1", "vm1", "/workspace/repo");
      (h.fleet as unknown as Wire).placeThread = async (_projectId: string, options: { placed: (id: string) => void }) => {
        options.placed("vm1");
        return { vmId: "vm1", notice: null };
      };
      const launch = (overrides: Wire = {}) =>
        h.device.call("orchestration.launchThread", {
          commandId: "launch-1",
          projectId: "p1",
          threadId: "t-new",
          title: "New",
          runtimeMode: "full-access",
          interactionMode: "default",
          modelSelection: onAntigravity,
          initialMessage: { text: "First prompt", attachments: [] },
          ...overrides,
        });
      return { ...h, launch };
    }

    test("a slow sign-in check holds up only its own thread, whose later messages stay in order", async () => {
      const check = Promise.withResolvers<Wire>();
      const h = oneVm(unknown, (tag) => (tag === "server.refreshProviders" ? check.promise : undefined));
      h.hold("ag-1", "t-ag", onAntigravity);
      h.hold("codex-1", "t-codex", onCodex);
      await h.hub.replayHeld("vm1");
      expect(h.sent).toEqual(["codex-1"]);

      await h.device.call("orchestration.dispatchCommand", validMessage({ commandId: "ag-2", threadId: "t-ag", modelSelection: onAntigravity }));
      expect(h.sent).toEqual(["codex-1"]);

      check.resolve({ providers: [signedIn] });
      await Bun.sleep(10);
      expect(h.sent).toEqual(["codex-1", "ag-1", "ag-2"]);
      expect(h.hub.antigravity.pendingForThread("t-ag", "vm1")).toBeUndefined();
      h.close();
    });

    test("a message sent before another device switches the model keeps its model and its place", async () => {
      const check = Promise.withResolvers<Wire>();
      const h = oneVm(unknown, (tag) => (tag === "server.refreshProviders" ? check.promise : undefined));
      h.store.setThreadVm("t-ag", "vm1");
      const shell = h.hub as unknown as { applyShell(vmId: string, item: Wire): void };
      shell.applyShell("vm1", { kind: "snapshot", snapshot: { projects: [], threads: [{ id: "t-ag", modelSelection: onAntigravity }], archivedThreads: [] } });
      const other = h.makeClient("device-2");

      const { modelSelection: _none, ...first } = validMessage({ commandId: "first", threadId: "t-ag", modelSelection: undefined });
      expect((await h.device.call("orchestration.dispatchCommand", first))._tag).toBe("Success");
      await other.call("orchestration.dispatchCommand", { type: "thread.model-selection.set", commandId: "switch", threadId: "t-ag", modelSelection: onCodex });
      await other.call("orchestration.dispatchCommand", validMessage({ commandId: "second", threadId: "t-ag", modelSelection: onCodex }));
      expect(h.sent).toEqual([]);

      check.resolve({ providers: [signedIn] });
      await Bun.sleep(10);
      expect(h.sent).toEqual(["first", "switch", "second"]);
      expect(h.vm.requests.find((r) => r.payload.commandId === "first")!.payload.modelSelection).toEqual(onAntigravity);
      h.close();
    });

    test("a message whose thread is deleted during the check is neither sent nor given a card", async () => {
      for (const answer of [signedIn, signedOut]) {
        const check = Promise.withResolvers<Wire>();
        const h = oneVm(unknown, (tag) => (tag === "server.refreshProviders" ? check.promise : undefined));
        h.hold("ag-1", "t-ag", onAntigravity);
        await h.hub.replayHeld("vm1");
        h.hub.holdCommand({ type: "thread.delete", commandId: "delete-1", threadId: "t-ag" });
        check.resolve({ providers: [answer] });
        await Bun.sleep(10);
        expect(h.sent).toEqual(["delete-1"]);
        expect(h.hub.antigravity.pendingForThread("t-ag", "vm1")).toBeUndefined();
        h.close();
      }
    });

    test("a check the VM does not answer keeps the message, and its card asks again", async () => {
      let up = false;
      const h = oneVm(unknown, (tag) => {
        if (tag !== "server.refreshProviders") return undefined;
        if (!up) throw new Error("timed out");
        return { providers: [signedIn] };
      });
      h.hold("ag-1", "t-ag", onAntigravity);
      await h.hub.replayHeld("vm1");
      await Bun.sleep(10);
      expect(h.sent).toEqual([]);
      const card = h.hub.antigravity.pendingForThread("t-ag", "vm1")!;
      const start = () => h.device.call("provider.mcpSignIn.start", { threadId: "t-ag", providerThreadId: card.providerThreadId, server: ANTIGRAVITY_SERVER });
      expect(errOf(await start()).detail).toBe("The VM did not answer the Antigravity sign-in check. Try again.");
      expect(h.store.heldCommands("vm1")).toHaveLength(1);

      up = true;
      expect(okValue(await start()).signedInAt).toBeString();
      await Bun.sleep(10);
      expect(h.sent).toEqual(["ag-1"]);
      h.close();
    });

    test("a message or launch is held too when the VM does not answer the check, and goes out once it does", async () => {
      let up = false;
      const h = launching((tag) => {
        if (tag !== "server.refreshProviders") return undefined;
        if (!up) throw new Error("timed out");
        return { providers: [signedIn] };
      }, unknown);
      h.store.setThreadVm("t-ag", "vm1");
      await h.device.call("orchestration.dispatchCommand", validMessage({ commandId: "ag-1", threadId: "t-ag", modelSelection: onAntigravity }));
      expect((await h.launch())._tag).toBe("Success");
      await Bun.sleep(10);
      expect(h.sent).toEqual([]);
      expect(h.vm.requests.find((r) => r.tag === "orchestration.launchThread")!.payload.initialMessage).toBeUndefined();
      for (const threadId of ["t-ag", "t-new"]) expect(h.hub.antigravity.pendingForThread(threadId, "vm1")).toBeDefined();

      up = true;
      await h.hub.replayHeld("vm1");
      await Bun.sleep(10);
      expect(h.sent).toEqual(["ag-1", "launch-1:initial-message"]);
      h.close();
    });

    test("whoever waits for a replay also waits for what a sign-in during it lets go out", async () => {
      const other = Promise.withResolvers<Wire>();
      const h = oneVm(signedOut, (tag, payload) => (payload.commandId === "codex-1" ? other.promise : undefined));
      h.hold("ag-1", "t-ag", onAntigravity);
      h.hold("codex-1", "t-codex", onCodex);
      const waiting = h.hub.afterHeld("vm1", {}).then(() => [...h.sent]);
      await Bun.sleep(5);
      h.hub.mergeVmProviders("vm1", [signedIn]);
      other.resolve({ sequence: 5 });
      expect(await waiting).toEqual(["codex-1", "ag-1"]);
      h.close();
    });

    test("a sign-in that ends during a launch sends the first message once, after the thread exists", async () => {
      const launched = Promise.withResolvers<void>();
      const h = launching((tag, payload) => (tag === "orchestration.launchThread" ? launched.promise.then(() => ({ threadId: payload.threadId, resumed: false })) : undefined));
      const answer = h.launch();
      await Bun.sleep(10);
      h.hub.mergeVmProviders("vm1", [signedIn]);
      await Bun.sleep(10);
      expect(h.sent).toEqual([]);
      launched.resolve();
      await answer;
      await Bun.sleep(10);
      expect(h.sent).toEqual(["launch-1:initial-message"]);
      h.close();
    });

    test("the first message waits for the setup script, however it ends, and later ones wait behind it", async () => {
      const setup = (phase: string, agent: string) => ({ threadId: "t-new", phase, stages: [{ id: "setup-script", status: "running" }, { id: "agent", status: agent }] });
      const ways: { setups: Wire[]; waitMs: number }[] = [
        // A script that goes on in the background.
        { setups: [setup("running", "done")], waitMs: 20 },
        { setups: [setup("done", "done")], waitMs: 20 },
        { setups: [setup("failed", "failed")], waitMs: 1_100 },
        // T3 follows no setup, as for a thread in the checkout itself.
        { setups: [], waitMs: 2_100 },
      ];
      await Promise.all(ways.map(async ({ setups, waitMs }) => {
        const h = launching(() => undefined, signedOut, true);
        expect((await h.launch())._tag).toBe("Success");
        if (setups.length) h.vm.emitSetup(setup("running", "pending"));
        h.hub.mergeVmProviders("vm1", [signedIn]);
        await h.device.call("orchestration.dispatchCommand", validMessage({ commandId: "second", threadId: "t-new", modelSelection: onAntigravity }));
        await Bun.sleep(20);
        expect(h.sent).toEqual([]);
        for (const report of setups) h.vm.emitSetup(report);
        await Bun.sleep(waitMs);
        expect(h.sent).toEqual(["launch-1:initial-message", "second"]);
        h.close();
      }));
    });

    test("a launch T3 refuses drops its first message", async () => {
      const h = launching((tag) => {
        if (tag === "orchestration.launchThread") throw new Error("No such branch.");
      });
      expect((await h.launch())._tag).toBe("Failure");
      expect(h.store.heldCommands("vm1")).toEqual([]);
      expect(h.hub.antigravity.pendingForThread("t-new", "vm1")).toBeUndefined();
      h.close();
    });

    test("a connection lost during a launch keeps the first message until the VM lists the thread", async () => {
      const h = launching((tag) => (tag === "orchestration.launchThread" ? new Promise(() => {}) : undefined));
      const answer = h.launch();
      await Bun.sleep(10);
      h.vm.disconnect();
      expect((await answer)._tag).toBe("Failure");
      expect(h.store.heldCommands("vm1").map((held) => held.id)).toEqual(["launch-1:initial-message"]);

      // Back, and signed in: T3 may not have made the thread yet.
      const sent: string[] = [];
      const back = fakeVm({ providers: [signedIn], onRequest: (tag, payload) => void (tag === "orchestration.dispatchCommand" && sent.push(String(payload.commandId))) });
      h.backends.vm1 = back.backend;
      h.hub.mergeVmProviders("vm1", [signedIn]);
      await h.hub.replayHeld("vm1");
      expect(sent).toEqual([]);

      const shell = h.hub as unknown as { applyShell(vmId: string, item: Wire): void };
      shell.applyShell("vm1", { kind: "snapshot", snapshot: { projects: [], threads: [{ id: "t-new", title: "New" }], archivedThreads: [] } });
      await Bun.sleep(10);
      expect(sent).toEqual(["launch-1:initial-message"]);
      h.close();
    });

    test("launching again after a lost connection sends the first message once", async () => {
      let answers = false;
      const h = launching((tag, payload) => {
        if (tag !== "orchestration.launchThread") return undefined;
        return answers ? { threadId: payload.threadId, resumed: true } : new Promise(() => {});
      });
      const answer = h.launch();
      await Bun.sleep(10);
      h.vm.disconnect();
      await answer;
      answers = true;
      h.hub.mergeVmProviders("vm1", [signedIn]);
      expect((await h.launch())._tag).toBe("Success");
      await Bun.sleep(10);
      expect(h.sent).toEqual(["launch-1:initial-message"]);
      expect(h.vm.requests.filter((r) => r.tag === "orchestration.launchThread").every((r) => r.payload.initialMessage === undefined)).toBe(true);
      h.close();
    });

    test("the card goes away though an event overtakes the thread's fresh copy", async () => {
      const h = oneVm(signedOut);
      h.store.setThreadVm("t-ag", "vm1");
      h.hub.antigravity.ensurePendingThread("t-ag", "vm1", "antigravity");
      const { id, promise } = h.device.send("orchestration.subscribeThread", { threadId: "t-ag" });
      await promise;
      await Bun.sleep(5);
      const cards = () => h.device.chunksOf(id).filter((item) => item.kind === "snapshot").map((item) => (item.projection as Projection).turnItems!.length);
      expect(cards()).toEqual([1]);

      const copies = [5, 6];
      const json = async () => {
        const snapshotSequence = copies.shift()!;
        if (snapshotSequence === 5) h.vm.emitThread({ kind: "event", sequence: 6 });
        return { projection: baseProjection("t-ag"), snapshotSequence };
      };
      Object.assign(h.vm.backend, { json });
      h.hub.antigravity.clearPendingForThread("t-ag");
      await Bun.sleep(400);
      expect(cards()).toEqual([1, 0]);
      expect(copies).toEqual([]);

      // One the VM sent before that copy would take the thread back.
      h.vm.emitThread({ kind: "snapshot", snapshotSequence: 5, projection: baseProjection("t-ag") });
      expect(cards()).toEqual([1, 0]);
      h.vm.emitThread({ kind: "snapshot", snapshotSequence: 7, projection: baseProjection("t-ag") });
      expect(cards()).toEqual([1, 0, 0]);
      h.close();
    });

    test("a copy read before the VM went away does not replace the saved one", async () => {
      const h = oneVm(signedOut);
      h.store.setThreadVm("t-ag", "vm1");
      h.hub.antigravity.ensurePendingThread("t-ag", "vm1", "antigravity");
      const { id, promise } = h.device.send("orchestration.subscribeThread", { threadId: "t-ag" });
      await promise;
      await Bun.sleep(5);
      const titles = () => h.device.chunksOf(id).filter((item) => item.kind === "snapshot").map((item) => (item.projection as Projection).thread!.title);
      const seen = titles().length;

      const old = Promise.withResolvers<Wire>();
      Object.assign(h.vm.backend, { json: () => old.promise });
      h.hub.antigravity.clearPendingForThread("t-ag");
      h.store.saveProjection("t-ag", "vm1", "2026-12-31T00:01:00.000Z", null, { ...baseProjection("t-ag"), thread: { id: "t-ag", title: "Saved" } });
      h.backends.vm1 = undefined;
      h.hub.emit("wake", "vm1");
      old.resolve({ projection: { ...baseProjection("t-ag"), thread: { id: "t-ag", title: "Old" } }, snapshotSequence: 9 });
      await Bun.sleep(10);
      expect(titles().slice(seen)).toEqual(["Saved"]);
      h.close();
    });

    test("after a reconnect, a failed read does not bring back the old connection's copy or hide the VM's own", async () => {
      const h = oneVm(signedOut);
      h.store.setThreadVm("t-ag", "vm1");
      h.hub.antigravity.ensurePendingThread("t-ag", "vm1", "antigravity");
      const { id, promise } = h.device.send("orchestration.subscribeThread", { threadId: "t-ag" });
      await promise;
      await Bun.sleep(5);
      const titles = () => h.device.chunksOf(id).filter((item) => item.kind === "snapshot").map((item) => (item.projection as Projection).thread!.title);
      const seen = titles().length;
      const titled = (title: string) => ({ ...baseProjection("t-ag"), thread: { id: "t-ag", title } });
      h.store.saveProjection("t-ag", "vm1", "2026-12-31T00:01:00.000Z", null, titled("Saved"));
      h.backends.vm1 = undefined;
      h.hub.emit("wake", "vm1");

      let native: (frame: Frame) => void = () => {};
      const back = fakeVm({ providers: [signedOut] });
      Object.assign(back.backend, {
        json: async () => Promise.reject(new Error("timed out")),
        request: (_tag: string, _payload: Wire, handler: (frame: Frame) => void) => ((native = handler), () => {}),
      });
      h.backends.vm1 = back.backend;
      h.hub.emit("awake", "vm1");
      h.hub.antigravity.clearPendingForThread("t-ag");
      await Bun.sleep(5);
      native({ _tag: "Chunk", requestId: "sub", values: [{ kind: "snapshot", snapshotSequence: 3, projection: titled("New") }] });
      expect(titles().slice(seen)).toEqual(["Saved", "New"]);
      h.close();
    });

    test("a sign-in that fails as it starts gives no link", async () => {
      const state = { instanceId: "antigravity", phase: "waiting", flowId: "flow-1", authorizationUrl: "https://accounts.google.com/o/oauth2/auth?state=s1", expiresAt: null, message: null };
      const h = oneVm(signedOut, (tag) => {
        if (tag !== "provider.auth.start") return undefined;
        h.vm.emitAuth({ ...state, phase: "failed", message: "Antigravity stopped." });
        return state;
      });
      h.store.setThreadVm("t-ag", "vm1");
      const card = h.hub.antigravity.ensurePendingThread("t-ag", "vm1", "antigravity");
      const started = await h.device.call("provider.mcpSignIn.start", { threadId: "t-ag", providerThreadId: card.providerThreadId, server: ANTIGRAVITY_SERVER });
      expect(errOf(started).detail).toBe("Antigravity stopped.");
      expect(h.leases()).toBe(0);
      h.close();
    });

    test("a sign-in that cannot start, or whose code the VM never answers, ends with an error and leaves nothing open", async () => {
      const state = { instanceId: "antigravity", phase: "waiting", flowId: "flow-1", authorizationUrl: "https://accounts.google.com/o/oauth2/auth?state=s1", expiresAt: null, message: null };
      const h = oneVm(signedOut, (tag) => {
        if (tag === "provider.auth.start") return state;
        if (tag === "provider.auth.respond") return new Promise(() => {});
      });
      h.store.setThreadVm("t-ag", "vm1");
      const card = h.hub.antigravity.ensurePendingThread("t-ag", "vm1", "antigravity");
      const request = { threadId: "t-ag", providerThreadId: card.providerThreadId, server: ANTIGRAVITY_SERVER };

      const { request: working } = h.vm.backend;
      h.vm.backend.request = () => {
        throw new Error("VM vm1 is disconnected. Nothing was sent.");
      };
      expect(errOf(await h.device.call("provider.mcpSignIn.start", request)).detail).toBe("VM vm1 is disconnected. Nothing was sent.");
      expect(h.leases()).toBe(0);
      h.vm.backend.request = working;

      expect(okValue(await h.device.call("provider.mcpSignIn.start", request)).authorizationUrl).toBe(state.authorizationUrl);
      const deadline = new AbortController();
      const timeout = spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
      const completing = h.device.call("provider.mcpSignIn.complete", { ...request, callbackUrl: "bare-code" });
      await Bun.sleep(5);
      deadline.abort();
      expect(errOf(await completing).detail).toBe("The VM did not answer in time. Try again.");
      expect(h.device.client.cancels.size).toBe(0);
      timeout.mockRestore();
      h.close();
      expect(h.leases()).toBe(0);
    });
  });
});
