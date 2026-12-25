import { EventEmitter } from "node:events";
import { describe, expect, test } from "bun:test";
import { openDatabase } from "../src/bun/sqlite.ts";
import type { Fleet } from "../src/fleet.ts";
import { bridgeScopes, Hub } from "../src/gateway/hub.ts";
import { Rpc, type RpcClient } from "../src/gateway/rpc.ts";
import type { Wire } from "../src/gateway/types.ts";
import { Settings } from "../src/settings.ts";
import { Store } from "../src/store.ts";
import { Traffic } from "../src/traffic.ts";
import { T3Rejected, type Backend } from "../src/vm/backend.ts";
import { testEncryption } from "./key.ts";

const unmeasured = { get: () => null, lastDisk: () => null };
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

const shortcut = (key: string, modifiers: Partial<Record<"metaKey" | "ctrlKey" | "shiftKey" | "altKey" | "modKey", boolean>> = {}) => ({
  key,
  metaKey: false,
  ctrlKey: false,
  shiftKey: false,
  altKey: false,
  modKey: false,
  ...modifiers,
});

/** Two of T3's defaults, as a VM reports them: `mod+b` toggles the sidebar, and `f6` and `shift+f6` move focus. */
const defaults = [
  { command: "sidebar.toggle", shortcut: shortcut("b", { modKey: true }) },
  { command: "workspace.focusNext", shortcut: shortcut("f6") },
  { command: "workspace.focusNext", shortcut: shortcut("f6", { shiftKey: true }), whenAst: { type: "not", node: { type: "identifier", name: "terminalFocus" } } },
];

/**
 * A VM's T3 server, recording the settings patches it is sent and applying them shallowly. Like T3, it refuses a patch
 * whose `branchNamePrefix` is not a string, and ignores settings its release does not have. While `held` is set, a patch
 * waits for it before it applies.
 */
function settingsVm(settings: Wire = { sidebarAutoSettleAfterDays: 7, branchNamePrefix: "t3/" }) {
  const updates: Wire[] = [];
  const config = { environment: { orchestrationProtocolVersion: 2, capabilities: {} }, settings, keybindings: defaults, providers: [] };
  const vm = { held: undefined as Promise<void> | undefined, report: (_event: Wire) => {}, normalize: (settings: Wire) => settings, refuses: "", fails: (_patch: Wire) => undefined as Error | undefined };
  const backend = {
    call: async (tag: string, payload: Wire) => {
      if (tag === "server.getConfig") return config;
      if (tag === "server.updateSettings") {
        const patch = payload.patch as Wire;
        updates.push(patch);
        await vm.held;
        if (vm.refuses in patch) throw new T3Rejected(tag, "vm1");
        const failed = vm.fails(patch);
        if (failed) throw failed;
        if ("branchNamePrefix" in patch && typeof patch.branchNamePrefix !== "string") throw new Error("Invalid settings patch");
        const { revokeCodexMcpToolApprovals: revoked, ...rest } = patch;
        if (rest.storageCleanup) rest.storageCleanup = { ...(config.settings.storageCleanup as Wire), ...(rest.storageCleanup as Wire) };
        if (rest.projectSettingsOverrides) {
          const entries = { ...(config.settings.projectSettingsOverrides as Wire), ...(rest.projectSettingsOverrides as Wire) };
          rest.projectSettingsOverrides = Object.fromEntries(Object.entries(entries).filter(([, entry]) => entry !== null));
        }
        const known = Object.entries(rest).filter(([key]) => key in config.settings || !["mcpGatewayEnabled", "backgroundCompactionEnabled", "deleteOldToolCalls", "threadGroupsEnabled"].includes(key));
        config.settings = vm.normalize({ ...config.settings, ...Object.fromEntries(known) });
        if (Array.isArray(revoked)) {
          const kept = (config.settings.codexMcpToolApprovals as Wire[]).filter((entry) => !revoked.some((other: Wire) => other.tool === entry.tool));
          config.settings = { ...config.settings, codexMcpToolApprovals: kept };
        }
        return config.settings;
      }
      return null;
    },
    request: (tag: string, _payload: Wire, handler: (frame: Wire) => void) => {
      if (tag === "subscribeServerConfig") vm.report = (event) => handler({ _tag: "Chunk", values: [event] });
      return () => {};
    },
  } as unknown as Backend;
  return { backend, updates, config, vm };
}

/** A hub over `db` (fresh unless given, to stand for a restart), with vm1 and vm2 awake when their backends are given. */
function setup(backends: Record<string, Backend | undefined>, db = openDatabase(":memory:")) {
  const store = new Store(db, testEncryption);
  const traffic = new Traffic(db);
  for (const vmId of ["vm1", "vm2"]) {
    if (!store.vm(vmId)) store.insertVm({ id: vmId, provider: "instabox", name: vmId, size: "4x8", state: "ready", createdAt: 0 });
  }
  const fleet = Object.assign(new EventEmitter(), {
    backend: (id: string) => backends[id],
    connected: () => Object.keys(backends).filter((id) => backends[id]),
    any: async () => {},
  }) as unknown as Fleet;
  const settings = new Settings(store.db);
  settings.set("defaultProvider", "instabox");
  const hub = new Hub(store, settings, fleet, traffic, unmeasured);
  const rpc = new Rpc(hub, {} as never, {} as never, traffic, () => false);
  const sent: Wire[] = [];
  const client: RpcClient = { clientId: "c1", cancels: new Map(), send: (frame) => sent.push(frame as Wire), open: () => true };
  let id = 0;
  /** Sends a request and returns its exit. */
  const call = async (tag: string, payload: Wire = {}) => {
    const requestId = ++id;
    await rpc.handle(client, { _tag: "Request", id: requestId, tag, payload });
    return sent.find((frame) => frame.requestId === requestId && frame._tag === "Exit")?.exit as Wire;
  };
  const value = async (tag: string, payload: Wire = {}) => {
    const exit = await call(tag, payload);
    expect(exit._tag).toBe("Success");
    return exit.value as Wire;
  };
  return { db, hub, call, value };
}

const failure = (exit: Wire) => ((exit.cause as Wire[])[0]!.error as Wire);

test("paired clients may change settings", () => {
  expect(bridgeScopes).toContain("settings:write");
  // T3 shows its diagnostics page with the first, and lets it stop a process with the second.
  expect(bridgeScopes).toEqual(expect.arrayContaining(["diagnostics:read", "environment:maintain"]));
});

describe("keyboard shortcuts", () => {
  test("a saved shortcut replaces the default, is in the config, and survives a restart", async () => {
    const vm1 = settingsVm();
    const { db, hub, value } = setup({ vm1: vm1.backend });
    await hub.fleet.onConnect("vm1", vm1.backend);
    const saved = await value("server.upsertKeybinding", {
      key: "mod+shift+b",
      command: "sidebar.toggle",
      replace: { key: "mod+b", command: "sidebar.toggle" },
    });
    const expected = [...defaults.slice(1), { command: "sidebar.toggle", shortcut: shortcut("b", { modKey: true, shiftKey: true }) }];
    expect(saved).toEqual({ keybindings: expected, issues: [] });
    expect((await value("server.getConfig")).keybindings).toEqual(expected);
    // The VM's own shortcuts file is left alone.
    expect(vm1.updates).toEqual([]);
    hub.close();

    // VM Bridge restarts with the VM asleep: the shortcut is still there.
    const restarted = setup({}, db);
    expect((await restarted.value("server.getConfig")).keybindings).toEqual(expected);
    restarted.hub.close();
  });

  test("changing one of a command's defaults keeps its others, and resetting it restores it", async () => {
    const vm1 = settingsVm();
    const { hub, value } = setup({ vm1: vm1.backend });
    await hub.fleet.onConnect("vm1", vm1.backend);
    // Settings spells the default's condition its own way; it is the same rule.
    await value("server.upsertKeybinding", { key: "f7", command: "workspace.focusNext", replace: { key: "shift+f6", command: "workspace.focusNext", when: "!(terminalFocus)" } });
    const focusNext = async () =>
      ((await value("server.getConfig")).keybindings as Wire[]).filter((binding) => binding.command === "workspace.focusNext").map((binding) => binding.shortcut);
    expect(await focusNext()).toEqual([shortcut("f6"), shortcut("f7")]);

    await value("server.upsertKeybinding", { key: "shift+f6", command: "workspace.focusNext", when: "!terminalFocus", replace: { key: "f7", command: "workspace.focusNext" } });
    expect(await focusNext()).toEqual([shortcut("f6"), shortcut("f6", { shiftKey: true })]);
    hub.close();
  });

  test("a removed shortcut is gone, and an invalid one is refused the way T3 refuses it", async () => {
    const vm1 = settingsVm();
    const { hub, call, value } = setup({ vm1: vm1.backend });
    await hub.fleet.onConnect("vm1", vm1.backend);
    await value("server.upsertKeybinding", { key: "cmd+k", command: "commandPalette.toggle" });
    // The same shortcut, spelled as settings spells it.
    await value("server.removeKeybinding", { key: "meta+k", command: "commandPalette.toggle" });
    expect((await value("server.getConfig")).keybindings).toEqual(defaults);

    const refused = await call("server.upsertKeybinding", { key: "mod+k+j", command: "commandPalette.toggle" });
    expect(refused._tag).toBe("Failure");
    expect(failure(refused)._tag).toBe("KeybindingsConfigParseError");
    expect(hub.settings.get("keybindings")).toEqual([]);
    hub.close();
  });
});

describe("T3 settings", () => {
  test("a change is saved, shown, and set on every awake VM, and on a VM that connects later", async () => {
    const vm1 = settingsVm();
    const vm2 = settingsVm();
    const backends: Record<string, Backend | undefined> = { vm1: vm1.backend };
    const { hub, value } = setup(backends);
    await hub.fleet.onConnect("vm1", vm1.backend);
    const patch = { sidebarAutoSettleAfterDays: null, branchNamePrefix: "me/" };
    const settings = await value("server.updateSettings", { patch });
    expect(settings).toMatchObject(patch);
    await settle();
    expect(vm1.updates).toEqual([patch]);
    expect((await value("server.getConfig")).settings).toMatchObject(patch);

    await hub.fleet.onConnect("vm2", vm2.backend);
    expect(vm2.updates).toEqual([patch]);
    // Already set there: waking again sends nothing.
    backends.vm2 = vm2.backend;
    hub.fleet.emit("awake", "vm2");
    await settle();
    expect(vm2.updates).toHaveLength(1);
    hub.close();
  });

  test("the MCP gateway switch goes only to a T3 that has it, so the others are not sent the settings at every wake", async () => {
    const older = settingsVm({ branchNamePrefix: "t3/", mcpGatewayEnabled: true });
    const newer = settingsVm({ branchNamePrefix: "t3/" });
    const { hub, value } = setup({ vm1: older.backend, vm2: newer.backend });
    await hub.fleet.onConnect("vm1", older.backend);
    await hub.fleet.onConnect("vm2", newer.backend);
    const patch = { branchNamePrefix: "me/", mcpGatewayEnabled: false };
    await value("server.updateSettings", { patch });
    await settle();
    for (const vmId of ["vm1", "vm2"]) hub.fleet.emit("awake", vmId);
    await settle();
    expect(older.updates).toEqual([patch]);
    expect(newer.updates).toEqual([{ branchNamePrefix: "me/" }]);
    hub.close();
  });

  test("a setting VM Bridge can't save is refused by name, and nothing in the patch is saved", async () => {
    const vm1 = settingsVm();
    const { hub, call } = setup({ vm1: vm1.backend });
    await hub.fleet.onConnect("vm1", vm1.backend);
    const refused = await call("server.updateSettings", { patch: { branchNamePrefix: "me/", worktreesDirectory: "/tmp" } });
    expect(failure(refused)).toMatchObject({ _tag: "ServerSettingsError", operation: "write-managed-setting", managedSetting: "worktreesDirectory" });
    // A value of the wrong kind would leave clients a config they can't read.
    const garbled = await call("server.updateSettings", { patch: { branchNamePrefix: 42 } });
    expect(failure(garbled).managedSetting).toBe("branchNamePrefix");
    expect(hub.settings.get("t3Settings")).toEqual({});
    expect(vm1.updates).toEqual([]);
    hub.close();
  });

  test("background compaction is set on every VM whose T3 has it, and on an older one once it updates", async () => {
    const vm1 = settingsVm({ backgroundCompactionEnabled: false, branchNamePrefix: "t3/" });
    const older = settingsVm({ branchNamePrefix: "t3/" });
    const backends: Record<string, Backend | undefined> = { vm1: vm1.backend };
    const { hub, value } = setup(backends);
    await hub.fleet.onConnect("vm1", vm1.backend);
    const patch = { backgroundCompactionEnabled: true, branchNamePrefix: "me/" };
    expect(await value("server.updateSettings", { patch })).toMatchObject(patch);
    await settle();
    expect(vm1.updates).toEqual([patch]);

    // T3 before 0.1.16 would drop the setting, and VM Bridge would send it again each time the VM wakes.
    await hub.fleet.onConnect("vm2", older.backend);
    backends.vm2 = older.backend;
    hub.fleet.emit("awake", "vm2");
    await settle();
    expect(older.updates).toEqual([{ branchNamePrefix: "me/" }]);

    older.config.settings = { ...older.config.settings, backgroundCompactionEnabled: false };
    await hub.fleet.onConnect("vm2", older.backend);
    expect(older.config.settings).toMatchObject(patch);
    hub.close();
  });

  test("background compaction is on or off, also when the VM asked about it has an older T3", async () => {
    const older = settingsVm();
    const { hub, call } = setup({ vm1: older.backend });
    await hub.fleet.onConnect("vm1", older.backend);
    const garbled = await call("server.updateSettings", { patch: { backgroundCompactionEnabled: "on" } });
    expect(failure(garbled).managedSetting).toBe("backgroundCompactionEnabled");
    expect((await call("server.updateSettings", { patch: { backgroundCompactionEnabled: true } }))._tag).toBe("Success");
    hub.close();
  });

  test("a saved null does not let a later value of another kind through", async () => {
    const vm1 = settingsVm();
    const { hub, call, value } = setup({ vm1: vm1.backend });
    await hub.fleet.onConnect("vm1", vm1.backend);
    // VM Bridge can't tell a nullable setting from this one, so it saves the null. The VM's T3 refuses it.
    await value("server.updateSettings", { patch: { branchNamePrefix: null } });
    await settle();
    expect(vm1.config.settings.branchNamePrefix).toBe("t3/");
    const garbled = await call("server.updateSettings", { patch: { branchNamePrefix: 42 } });
    expect(failure(garbled).managedSetting).toBe("branchNamePrefix");
    hub.close();
  });

  test("after a send fails, the next change is sent even if the VM seems to have it", async () => {
    const vm1 = settingsVm();
    const { hub, value } = setup({ vm1: vm1.backend });
    await hub.fleet.onConnect("vm1", vm1.backend);
    // The call times out. A VM may still apply a change it did not answer, so VM Bridge can't know what it holds.
    vm1.vm.held = Promise.reject(new Error("timed out"));
    vm1.vm.held.catch(() => {});
    await value("server.updateSettings", { patch: { branchNamePrefix: "me/" } });
    await settle();
    vm1.vm.held = undefined;
    // What VM Bridge last heard from the VM matches this change, but it is sent all the same.
    await value("server.updateSettings", { patch: { branchNamePrefix: "t3/" } });
    await settle();
    expect(vm1.updates).toEqual([{ branchNamePrefix: "me/" }, { branchNamePrefix: "t3/" }]);
    // Once a send gets through, an unchanged setting is not sent again.
    await value("server.updateSettings", { patch: { branchNamePrefix: "t3/" } });
    await settle();
    expect(vm1.updates).toHaveLength(2);
    hub.close();
  });

  test("after one timeout, a value T3 refuses does not make every setting go out again for good", async () => {
    const vm1 = settingsVm({ disabledSkills: [], branchNamePrefix: "t3/", reviewGuidesEnabled: false, hideTaggedThreads: false });
    const { hub, value } = setup({ vm1: vm1.backend });
    await hub.fleet.onConnect("vm1", vm1.backend);
    vm1.vm.refuses = "disabledSkills";
    vm1.vm.held = Promise.reject(new Error("timed out"));
    vm1.vm.held.catch(() => {});
    await value("server.updateSettings", { patch: { disabledSkills: ["deploy"], branchNamePrefix: "me/" } });
    await settle();
    vm1.vm.held = undefined;
    // Sent one by one here, as T3 refuses the first. This one times out.
    vm1.vm.fails = (patch) => ("reviewGuidesEnabled" in patch ? new Error("timed out") : undefined);
    await value("server.updateSettings", { patch: { reviewGuidesEnabled: true } });
    await settle();
    vm1.vm.fails = () => undefined;
    vm1.updates.length = 0;
    // Back to what the VM reports. The one that timed out may have been taken all the same, so it goes out.
    await value("server.updateSettings", { patch: { reviewGuidesEnabled: false } });
    await settle();
    expect(vm1.updates).toEqual([{ disabledSkills: ["deploy"], reviewGuidesEnabled: false }, { disabledSkills: ["deploy"] }, { reviewGuidesEnabled: false }]);
    vm1.updates.length = 0;
    await value("server.updateSettings", { patch: { hideTaggedThreads: true } });
    await settle();
    expect(vm1.updates).toEqual([{ disabledSkills: ["deploy"], hideTaggedThreads: true }, { disabledSkills: ["deploy"] }, { hideTaggedThreads: true }]);
    hub.close();
  });

  test("a change made while an earlier one is still on its way to a VM reaches it", async () => {
    const vm1 = settingsVm();
    const { hub, value } = setup({ vm1: vm1.backend });
    await hub.fleet.onConnect("vm1", vm1.backend);
    let release = () => {};
    vm1.vm.held = new Promise((resolve) => (release = resolve));
    await value("server.updateSettings", { patch: { branchNamePrefix: "me/" } });
    // Back to what the VM had before the first change arrives there.
    await value("server.updateSettings", { patch: { branchNamePrefix: "t3/" } });
    await settle();
    expect(vm1.updates).toEqual([{ branchNamePrefix: "me/" }]);
    release();
    await Bun.sleep(10);
    expect(vm1.updates).toEqual([{ branchNamePrefix: "me/" }, { branchNamePrefix: "t3/" }]);
    expect(vm1.config.settings.branchNamePrefix).toBe("t3/");
    hub.close();
  });

  test("stars, hidden models and model order are saved from T3's edits of them, and set on every VM", async () => {
    const native = { favorites: null, providerModelPreferences: null };
    const vm1 = settingsVm(native);
    const vm2 = settingsVm(native);
    const { hub, call, value } = setup({ vm1: vm1.backend, vm2: vm2.backend });
    await hub.fleet.onConnect("vm1", vm1.backend);
    await hub.fleet.onConnect("vm2", vm2.backend);
    const save = async (patch: Wire) => value("server.updateSettings", { patch });
    // A client moves the stars it kept itself, once: an older client's must not bring back one removed since.
    await save({ migrateModelPreferences: { favorites: [{ provider: "codex", model: "gpt-a" }] } });
    await save({ setModelFavorites: [{ provider: "claudeAgent", model: "opus", favorite: true }, { provider: "codex", model: "gpt-a", favorite: false }] });
    await save({ migrateModelPreferences: { favorites: [{ provider: "codex", model: "gpt-a" }] } });
    await save({ setModelsHidden: [{ provider: "codex", model: "gpt-b", hidden: true }], setProviderModelOrder: { provider: "claudeAgent", modelOrder: ["opus", "sonnet"] } });
    const settings = await save({ setProviderModelOrder: { provider: "codex", modelOrder: ["gpt-a"] } });
    const saved = {
      favorites: [{ provider: "claudeAgent", model: "opus" }],
      providerModelPreferences: { codex: { hiddenModels: ["gpt-b"], modelOrder: ["gpt-a"] }, claudeAgent: { hiddenModels: [], modelOrder: ["opus", "sonnet"] } },
    };
    expect(settings).toMatchObject(saved);
    await settle();
    expect(vm1.config.settings).toEqual(saved);
    expect(vm2.config.settings).toEqual(saved);
    expect(failure(await call("server.updateSettings", { patch: { setModelFavorites: [{ provider: "codex" }] } })).managedSetting).toBe("setModelFavorites");
    // T3 reports them as null until they are first saved, but takes no null.
    expect(failure(await call("server.updateSettings", { patch: { favorites: null } })).managedSetting).toBe("favorites");
    hub.close();
  });

  test("a removed price is gone for clients and removed on a VM that slept through it", async () => {
    const prices = { a: { input: 1, output: 2 }, b: { input: 3, output: 4 } };
    const vm1 = settingsVm({ usagePriceOverrides: prices });
    const backends: Record<string, Backend | undefined> = {};
    const { hub, value } = setup(backends);
    await hub.fleet.onConnect("vm1", vm1.backend);
    // Replaced whole, so the old output price does not come back.
    const settings = await value("server.updateSettings", { patch: { usagePriceOverrides: { a: { input: 9 }, b: null } } });
    expect(settings.usagePriceOverrides).toEqual({ a: { input: 9 } });
    backends.vm1 = vm1.backend;
    await hub.fleet.onConnect("vm1", vm1.backend);
    expect(vm1.updates).toEqual([{ usagePriceOverrides: { a: { input: 9 }, b: null } }]);
    // T3 has removed it, which is what was asked: nothing more to send.
    vm1.config.settings = { usagePriceOverrides: { a: { input: 9 } } };
    await hub.fleet.onConnect("vm1", vm1.backend);
    expect(vm1.updates).toHaveLength(1);
    hub.close();
  });

  test("an older VM Bridge that takes over reads nothing it cannot handle, and a newer one after it still has it", async () => {
    const vm1 = settingsVm({ usagePriceOverrides: { a: { input: 1 } }, usageModelAliases: { x: "y" }, autoUpdateProviders: false, branchNamePrefix: "t3/" });
    const { db, hub, value } = setup({ vm1: vm1.backend });
    await hub.fleet.onConnect("vm1", vm1.backend);
    await value("server.updateSettings", { patch: { usagePriceOverrides: { a: null }, usageModelAliases: { x: null }, autoUpdateProviders: true, branchNamePrefix: "me/" } });
    // The one before this serves all of these to clients, which can't read a null price, and sends them to every VM.
    expect(hub.settings.get("t3Settings")).toEqual({ branchNamePrefix: "me/" });
    hub.close();
    const restarted = setup({}, db);
    expect(await restarted.value("server.getSettings")).toMatchObject({ usagePriceOverrides: {}, usageModelAliases: {}, autoUpdateProviders: true, branchNamePrefix: "me/" });
    restarted.hub.close();
  });

  test("a model chosen without options does not keep the last model's", async () => {
    const chosen = { instanceId: "codex", model: "gpt-a", options: [{ id: "reasoningEffort", value: "high" }] };
    const vm1 = settingsVm({ defaultModelSelection: chosen, textGenerationModelSelection: chosen });
    const { hub, value } = setup({ vm1: vm1.backend });
    await hub.fleet.onConnect("vm1", vm1.backend);
    const plain = { instanceId: "claudeAgent", model: "opus" };
    const settings = await value("server.updateSettings", { patch: { defaultModelSelection: plain, textGenerationModelSelection: plain } });
    expect(settings).toMatchObject({ defaultModelSelection: plain, textGenerationModelSelection: plain });
    expect(settings.defaultModelSelection).toEqual(plain);
    expect(settings.textGenerationModelSelection).toEqual(plain);
    await settle();
    expect(vm1.updates).toEqual([{ defaultModelSelection: plain, textGenerationModelSelection: plain }]);
    hub.close();
  });

  test("background activity is kept in the form T3 stores it in, and is sent once", async () => {
    const vm1 = settingsVm({ backgroundActivity: { schemaVersion: 1, profile: "balanced", overrides: {} }, automaticGitFetchInterval: 15_000 });
    const { hub, value } = setup({ vm1: vm1.backend });
    await hub.fleet.onConnect("vm1", vm1.backend);
    const stored = { schemaVersion: 1, profile: "custom", baseProfile: "balanced", overrides: { automaticGitFetchInterval: 60_000 } };
    vm1.vm.normalize = (settings) => ({ ...settings, backgroundActivity: stored });
    // T3's dialog sends every interval, also those the profile already has.
    const sent = { ...stored, overrides: { automaticGitFetchInterval: 60_000, pauseWhenHostLocked: true } };
    const settings = await value("server.updateSettings", { patch: { backgroundActivity: sent, automaticGitFetchInterval: 30_000 } });
    // T3 clients take this older setting over the new one while it differs from its default.
    expect(settings.automaticGitFetchInterval).toBeUndefined();
    await settle();
    expect((await value("server.getSettings")).backgroundActivity).toEqual(stored);
    await hub.fleet.onConnect("vm1", vm1.backend);
    expect(vm1.updates).toEqual([{ backgroundActivity: sent }]);
    hub.close();
  });

  test("a VM is not sent a setting its T3 does not have", async () => {
    const vm1 = settingsVm({ disabledSkills: [], branchNamePrefix: "t3/" });
    const older = settingsVm({ branchNamePrefix: "t3/" });
    const { hub, value } = setup({ vm1: vm1.backend, vm2: older.backend });
    await hub.fleet.onConnect("vm1", vm1.backend);
    await hub.fleet.onConnect("vm2", older.backend);
    await value("server.updateSettings", { patch: { disabledSkills: ["deploy"] } });
    await value("server.updateSettings", { patch: { branchNamePrefix: "me/" } });
    await settle();
    expect(older.updates).toEqual([{ branchNamePrefix: "me/" }]);
    expect(vm1.config.settings).toEqual({ disabledSkills: ["deploy"], branchNamePrefix: "me/" });
    hub.close();
  });

  test("automatic agent updates are saved but left to VM Bridge, as T3 would install one while its VM goes to sleep", async () => {
    const vm1 = settingsVm({ autoUpdateProviders: false, enableProviderUpdateChecks: true });
    const { hub, value } = setup({ vm1: vm1.backend });
    await hub.fleet.onConnect("vm1", vm1.backend);
    const settings = await value("server.updateSettings", { patch: { autoUpdateProviders: true } });
    expect(settings.autoUpdateProviders).toBe(true);
    await value("server.updateSettings", { patch: { enableProviderUpdateChecks: false } });
    await settle();
    expect(vm1.updates).toEqual([{ enableProviderUpdateChecks: false }]);
    hub.close();
  });

  test("cleanup rules are saved, but none that deletes a worktree VM Bridge would keep", async () => {
    const vm1 = settingsVm({ storageCleanup: { worktreeOnMerge: false, logsAfterDays: null }, worktreeCleanup: null });
    const { hub, call, value } = setup({ vm1: vm1.backend });
    await hub.fleet.onConnect("vm1", vm1.backend);
    await value("server.updateSettings", { patch: { storageCleanup: { logsAfterDays: 14 } } });
    const settings = await value("server.updateSettings", { patch: { storageCleanup: { worktreeOnMerge: true, worktreeUnchanged: true, worktreeKeepWhen: "any-local-files" } } });
    const saved = { logsAfterDays: 14, worktreeOnMerge: true, worktreeUnchanged: true, worktreeKeepWhen: "any-local-files" };
    expect(settings.storageCleanup).toEqual(saved);
    // T3 deletes these with commits that are on no remote, or with files never added to Git.
    for (const rule of [{ worktreeOnDelete: true }, { worktreeAfterDays: 30 }, { worktreeSettledAfterDays: 0 }, { worktreeKeepWhen: "tracked-changes" }]) {
      const [name] = Object.keys(rule);
      const everywhere = [{ storageCleanup: rule }, { worktreeCleanup: { mode: "custom", rules: rule } }, { projectSettingsOverrides: { p1: { worktreeCleanup: { mode: "custom", rules: rule } } } }];
      for (const patch of everywhere) expect(failure(await call("server.updateSettings", { patch })).managedSetting).toBe(name);
    }
    // Switching one off is always fine.
    await value("server.updateSettings", { patch: { storageCleanup: { worktreeOnDelete: false, worktreeAfterDays: null } } });
    await settle();
    expect(vm1.config.settings).toEqual({ storageCleanup: { ...saved, worktreeOnDelete: false, worktreeAfterDays: null }, worktreeCleanup: null });
    hub.close();
  });

  test("renaming the environment renames VM Bridge, and no VM", async () => {
    const vm1 = settingsVm({ environmentName: "" });
    const { hub, call, value } = setup({ vm1: vm1.backend });
    await hub.fleet.onConnect("vm1", vm1.backend);
    const environment = async () => (await value("server.getConfig")).environment as Wire & { capabilities: Wire };
    expect((await environment()).capabilities.environmentName).toBe(true);
    expect((await value("server.updateSettings", { patch: { environmentName: " Cloud " } })).environmentName).toBe("Cloud");
    expect((await environment()).label).toBe("Cloud");
    expect(failure(await call("server.updateSettings", { patch: { environmentName: "x".repeat(65) } })).managedSetting).toBe("environmentName");
    // Emptied, it goes back to the name VM Bridge gives itself.
    expect((await value("server.updateSettings", { patch: { environmentName: "" } })).environmentName).toBe("");
    expect((await environment()).label).toBe("VM Bridge");
    await settle();
    expect(vm1.updates).toEqual([]);
    hub.close();
  });

  test("agent feedback is the choice VM Bridge's own settings have", async () => {
    const vm1 = settingsVm({ agentFeedback: { mode: "off" } });
    Object.assign(vm1.config.environment.capabilities, { agentFeedback: true });
    const { hub, call, value } = setup({ vm1: vm1.backend });
    await hub.fleet.onConnect("vm1", vm1.backend);
    expect(hub.descriptor()).toMatchObject({ capabilities: { agentFeedback: true } });
    expect((await value("server.updateSettings", { patch: { agentFeedback: { mode: "auto" } } })).agentFeedback).toEqual({ mode: "auto" });
    expect(hub.settings.get("agentFeedback")).toBe("auto");
    await settle();
    expect(vm1.updates).toEqual([{ agentFeedback: { mode: "auto" } }]);
    expect(failure(await call("server.updateSettings", { patch: { agentFeedback: { mode: "loud" } } })).managedSetting).toBe("agentFeedback");
    hub.close();
  });

  test("T3 shows the settings VM Bridge refuses as managed by it, and no other", async () => {
    const native = {
      branchNamePrefix: "t3/", worktreesDirectory: "", ghqCloneLayout: false, keepAwakeWhileAgentsWork: true, guestSharingEnabled: false,
      storageCleanup: { worktreeOnDelete: false, worktreeOnMerge: false }, providerInstances: {}, mcpServers: {}, eagerMcpServers: [], environmentName: "", compactIdleThreads: false,
    };
    const vm1 = settingsVm(native);
    const { hub, call, value } = setup({ vm1: vm1.backend });
    await hub.fleet.onConnect("vm1", vm1.backend);
    const policy = async () => (await value("server.getConfig")).managedPolicy as { organization: string; lockedSettings: string[] };
    // What an administrator limits on the VM itself still holds.
    hub.nativeConfig("vm1")!.managedPolicy = { organization: "Acme", lockedSettings: [], limits: { webhookTasks: false } };
    expect(await policy()).toMatchObject({ limits: { webhookTasks: false } });
    const { organization, lockedSettings } = await policy();
    expect(organization).toBe("VM Bridge");
    const refused = ["worktreesDirectory", "ghqCloneLayout", "keepAwakeWhileAgentsWork", "guestSharingEnabled"];
    expect(lockedSettings.toSorted()).toEqual([...refused, "storageCleanup.worktreeOnDelete", "storageCleanup.worktreeAfterDays", "storageCleanup.worktreeSettledAfterDays"].toSorted());
    for (const key of refused) expect((await call("server.updateSettings", { patch: { [key]: native[key as keyof typeof native] } }))._tag).toBe("Failure");
    // T3 only offers to pick which servers start with a session where every VM can.
    await hub.fleet.onConnect("vm2", settingsVm().backend);
    expect((await policy()).lockedSettings).toContain("eagerMcpServers");
    hub.close();
  });

  test("a value sent in part is filled in as T3 does, so clients can read it before any VM answers", async () => {
    const storageCleanup = { worktreeKeepWhen: "uncommitted-changes", worktreeAfterDays: null, worktreeSettledAfterDays: null, worktreeOnMerge: true, worktreeOnDelete: false, worktreeUnchanged: false, logsAfterDays: 7 };
    const vm1 = settingsVm({ storageCleanup, worktreeCleanup: null, textGenerationModelSelection: { instanceId: "codex", model: "gpt-a", options: [{ id: "effort", value: "low" }] } });
    const { hub, value } = setup({ vm1: vm1.backend });
    await hub.fleet.onConnect("vm1", vm1.backend);
    const { logsAfterDays: _, ...rules } = storageCleanup;
    const first = await value("server.updateSettings", { patch: { worktreeCleanup: { mode: "custom", rules: { worktreeUnchanged: true } }, textGenerationModelSelection: { model: "gpt-b" } } });
    expect(first.worktreeCleanup).toEqual({ mode: "custom", rules: { ...rules, worktreeUnchanged: true } });
    expect(first.textGenerationModelSelection).toEqual({ instanceId: "codex", model: "gpt-b" });
    const second = await value("server.updateSettings", { patch: { worktreeCleanup: { mode: "custom", rules: { worktreeOnMerge: false } } } });
    expect(second.worktreeCleanup).toEqual({ mode: "custom", rules: { ...rules, worktreeUnchanged: true, worktreeOnMerge: false } });
    hub.close();
  });

  test("a setting one VM's T3 refuses does not hold back the others", async () => {
    const vm1 = settingsVm({ disabledSkills: [], branchNamePrefix: "t3/", reviewGuidesEnabled: false });
    const { hub, value } = setup({ vm1: vm1.backend });
    await hub.fleet.onConnect("vm1", vm1.backend);
    vm1.vm.refuses = "disabledSkills";
    await value("server.updateSettings", { patch: { disabledSkills: ["deploy"], branchNamePrefix: "me/" } });
    await settle();
    vm1.updates.length = 0;
    await value("server.updateSettings", { patch: { reviewGuidesEnabled: true } });
    await settle();
    expect(vm1.config.settings).toEqual({ disabledSkills: [], branchNamePrefix: "me/", reviewGuidesEnabled: true });
    // What the VM took is not sent again beside it.
    expect(vm1.updates).toEqual([{ disabledSkills: ["deploy"], reviewGuidesEnabled: true }, { disabledSkills: ["deploy"] }, { reviewGuidesEnabled: true }]);
    // The VM's T3 was updated and takes it now.
    vm1.vm.refuses = "";
    await hub.fleet.onConnect("vm1", vm1.backend);
    expect(vm1.config.settings.disabledSkills).toEqual(["deploy"]);
    hub.close();
  });

  test("clients get the sidebar layout an agent on any VM set last", async () => {
    const layout = (setAt: string, top: string) => ({ defaultSidebarRowLayout: { top: [top] }, defaultSidebarRowLayoutSetAt: setAt });
    const vm1 = settingsVm(layout("2026-12-01T00:00:00Z", "title"));
    const vm2 = settingsVm(layout("2026-12-02T00:00:00Z", "branch"));
    const { hub, value } = setup({ vm1: vm1.backend, vm2: vm2.backend });
    await hub.fleet.onConnect("vm1", vm1.backend);
    await hub.fleet.onConnect("vm2", vm2.backend);
    expect(await value("server.getSettings")).toMatchObject(layout("2026-12-02T00:00:00Z", "branch"));
    hub.close();
  });
});

describe("cleanup rules that delete unpushed work", () => {
  const rules = { worktreeKeepWhen: "uncommitted-changes", worktreeAfterDays: null, worktreeSettledAfterDays: null, worktreeOnMerge: true, worktreeOnDelete: false, worktreeUnchanged: true };
  const unsafe = { ...rules, worktreeKeepWhen: "tracked-changes", worktreeAfterDays: 30, worktreeSettledAfterDays: 0, worktreeOnDelete: true };
  const custom = (value: Wire) => ({ mode: "custom", rules: value });
  /** A VM whose own T3 has every rule on: for the machine, for one project, and for one T3 has since deleted. */
  const unsafeVm = () =>
    settingsVm({
      branchNamePrefix: "t3/", disabledSkills: [], storageCleanup: { ...unsafe, logsAfterDays: 7 }, worktreeCleanup: custom(unsafe),
      projectSettingsOverrides: { p1: { defaultAutoPull: true, worktreeCleanup: custom(unsafe) }, deleted: { worktreeCleanup: custom(unsafe), providerInstances: {} } },
    });
  const safe = {
    storageCleanup: { ...rules, logsAfterDays: 7 }, worktreeCleanup: custom(rules),
    projectSettingsOverrides: { p1: { defaultAutoPull: true, worktreeCleanup: custom(rules) }, deleted: { worktreeCleanup: custom(rules), providerInstances: {} } },
  };

  test("on in a VM's own T3 are turned off as it connects, and shown off before that", async () => {
    const vm1 = unsafeVm();
    const { hub, value } = setup({ vm1: vm1.backend });
    let shown: Wire | undefined;
    vm1.vm.fails = () => {
      shown ??= hub.config().settings as Wire;
      return undefined;
    };
    await hub.fleet.onConnect("vm1", vm1.backend);
    expect(shown).toMatchObject({ storageCleanup: safe.storageCleanup, worktreeCleanup: safe.worktreeCleanup });
    expect((shown!.projectSettingsOverrides as Wire).p1).toMatchObject(safe.projectSettingsOverrides.p1);
    expect(vm1.config.settings).toMatchObject(safe);
    const sent = vm1.updates.length;
    await hub.fleet.onConnect("vm1", vm1.backend);
    expect(vm1.updates).toHaveLength(sent);
    expect(await value("server.getSettings")).toMatchObject({ storageCleanup: safe.storageCleanup });
    hub.close();
  });

  test("turned on later inside a VM are turned off again, and a stricter rule is left alone", async () => {
    const vm1 = settingsVm({ storageCleanup: rules, worktreeCleanup: null, projectSettingsOverrides: {} });
    const { hub } = setup({ vm1: vm1.backend });
    await hub.fleet.onConnect("vm1", vm1.backend);
    const report = async (type: string, change: Wire) => {
      vm1.config.settings = { ...vm1.config.settings, ...change };
      vm1.vm.report(type === "snapshot" ? { type, config: { ...vm1.config } } : { type, payload: { settings: vm1.config.settings } });
      await settle();
    };
    await report("settingsUpdated", { storageCleanup: { ...rules, worktreeKeepWhen: "any-local-files" } });
    expect(vm1.updates).toEqual([]);
    await report("settingsUpdated", { storageCleanup: { ...rules, worktreeOnDelete: true } });
    expect(vm1.config.settings.storageCleanup).toEqual(rules);
    await report("settingsUpdated", { projectSettingsOverrides: { p1: { worktreeCleanup: custom(unsafe) } } });
    expect(vm1.config.settings.projectSettingsOverrides).toEqual({ p1: { worktreeCleanup: custom(rules) } });
    await report("snapshot", { worktreeCleanup: custom(unsafe) });
    expect(vm1.config.settings.worktreeCleanup).toEqual(custom(rules));
    hub.close();
  });

  test("a VM that did not take the off is told again until it does, whatever else its T3 refuses", async () => {
    const vm1 = unsafeVm();
    const { hub, value } = setup({ vm1: vm1.backend });
    hub.deletionRetryMs = 5;
    let mode: "away" | "refuses" | "fine" = "away";
    // First it does not answer. Then its T3 refuses the other setting, and any patch about more than one project.
    vm1.vm.fails = (patch) => {
      if (mode === "away") return new Error("timed out");
      const projects = Object.keys((patch.projectSettingsOverrides ?? {}) as Wire).length;
      return mode === "refuses" && ("disabledSkills" in patch || projects > 1) ? new T3Rejected("server.updateSettings", "vm1") : undefined;
    };
    await hub.fleet.onConnect("vm1", vm1.backend);
    await value("server.updateSettings", { patch: { disabledSkills: ["deploy"] } });
    expect(vm1.config.settings.storageCleanup).toMatchObject({ worktreeOnDelete: true });
    mode = "refuses";
    await Bun.sleep(40);
    expect(vm1.config.settings).toMatchObject({ ...safe, disabledSkills: [] });
    mode = "fine";
    const sent = vm1.updates.length;
    await Bun.sleep(30);
    expect(vm1.updates).toHaveLength(sent);
    hub.close();
  });

  test("one turned on inside a VM that has not reported it yet does not meet another rule from VM Bridge", async () => {
    const vm1 = settingsVm({ storageCleanup: { ...rules, worktreeUnchanged: false, worktreeOnMerge: false }, worktreeCleanup: null, projectSettingsOverrides: {} });
    const { hub, value } = setup({ vm1: vm1.backend });
    await hub.fleet.onConnect("vm1", vm1.backend);
    const states: Wire[] = [];
    vm1.vm.normalize = (settings) => {
      states.push(settings.storageCleanup as Wire);
      return settings;
    };
    /** Changes the VM's settings, with VM Bridge still holding its last report. */
    const inside = (change: Wire) => {
      vm1.vm.report({ type: "snapshot", config: { ...vm1.config } });
      vm1.config.settings = { ...vm1.config.settings, storageCleanup: { ...(vm1.config.settings.storageCleanup as Wire), ...change } };
    };
    // T3 cleans up at each change, so at no time may both be on.
    for (const patch of [{ storageCleanup: { worktreeUnchanged: true } }, { worktreeCleanup: custom(rules) }, { worktreeCleanup: null }]) {
      inside({ worktreeKeepWhen: "tracked-changes", worktreeOnDelete: true });
      await value("server.updateSettings", { patch });
      await settle();
    }
    expect(states).toHaveLength(3);
    for (const state of states) expect(state).toMatchObject({ worktreeKeepWhen: "uncommitted-changes", worktreeOnDelete: false });
    // A stricter one set there stays, and nothing goes out again.
    const strict = { ...(vm1.config.settings.storageCleanup as Wire), worktreeKeepWhen: "any-local-files" };
    vm1.config.settings = { ...vm1.config.settings, storageCleanup: strict };
    vm1.vm.report({ type: "settingsUpdated", payload: { settings: vm1.config.settings } });
    vm1.updates.length = 0;
    await hub.fleet.onConnect("vm1", vm1.backend);
    expect(vm1.updates).toEqual([]);
    await value("server.updateSettings", { patch: { storageCleanup: { logsAfterDays: 7 } } });
    await settle();
    expect(vm1.config.settings.storageCleanup).toEqual({ ...strict, logsAfterDays: 7 });
    hub.close();
  });

  test("a VM's own never get into what is saved for all", async () => {
    // Without an answer yet, so the VM still reports them while the user saves.
    const vm1 = unsafeVm();
    vm1.vm.fails = () => new Error("timed out");
    const { hub, value } = setup({ vm1: vm1.backend });
    await hub.fleet.onConnect("vm1", vm1.backend);
    const settings = await value("server.updateSettings", { patch: { storageCleanup: { worktreeUnchanged: true }, worktreeCleanup: custom({ worktreeUnchanged: true }) } });
    expect(settings).toMatchObject({ storageCleanup: safe.storageCleanup, worktreeCleanup: custom(rules) });
    await value("server.updateSettings", { patch: { projectAutoPullOverrides: { p1: false } } });
    const saved = JSON.stringify([hub.settings.get("t3Settings"), hub.settings.get("projectOverrides")]);
    expect(saved).toContain("worktreeUnchanged");
    expect(saved).not.toMatch(/tracked-changes|"worktreeOnDelete":true|"worktree(Settled)?AfterDays":\d/);
    hub.close();
  });
});

describe("Codex tool approvals", () => {
  const approval = (tool: string) => ({ projectId: "p1", instanceId: "codex", server: "t3-code", tool });

  test("those every VM remembers are listed once, and one revoked while its VM sleeps is revoked before the VM works again", async () => {
    const native = (...tools: string[]) => settingsVm({ codexMcpToolApprovals: tools.map(approval) });
    const vm1 = native("a", "b");
    const vm2 = native("b");
    const backends: Record<string, Backend | undefined> = { vm1: vm1.backend, vm2: vm2.backend };
    const { db, hub, value } = setup(backends);
    await hub.fleet.onConnect("vm1", vm1.backend);
    await hub.fleet.onConnect("vm2", vm2.backend);
    expect((await value("server.getSettings")).codexMcpToolApprovals).toEqual([approval("a"), approval("b")]);

    backends.vm2 = undefined;
    const patch = { revokeCodexMcpToolApprovals: [approval("b")] };
    expect((await value("server.updateSettings", { patch })).codexMcpToolApprovals).toEqual([approval("a")]);
    expect(vm1.updates).toEqual([patch]);
    expect(vm2.updates).toEqual([]);
    hub.close();

    const restarted = setup({ vm2: vm2.backend }, db);
    await restarted.hub.fleet.onConnect("vm2", vm2.backend);
    expect(vm2.updates).toEqual([patch]);
    // Approved again later, it stays.
    vm2.config.settings = { codexMcpToolApprovals: [approval("b")] };
    await restarted.hub.fleet.onConnect("vm2", vm2.backend);
    expect(vm2.updates).toHaveLength(1);
    expect((await restarted.value("server.getSettings")).codexMcpToolApprovals).toContainEqual(approval("b"));
    restarted.hub.close();
  });
});

describe("T3's Delete old tool calls", () => {
  const nightlyT3 = { environment: { orchestrationProtocolVersion: 2, capabilities: { deleteOldToolCalls: true } }, settings: { branchNamePrefix: "t3/", deleteOldToolCalls: false } };
  /** A VM on a T3 release with the setting. `settingsVm()` stands for 0.1.17, whose settings and capabilities lack it. */
  const nightlyVm = (deleteOldToolCalls = false) => {
    const vm = settingsVm();
    Object.assign(vm.config, structuredClone(nightlyT3));
    vm.config.settings.deleteOldToolCalls = deleteOldToolCalls;
    return vm;
  };
  const shown = (hub: Hub) => (hub.descriptor().capabilities as Wire).deleteOldToolCalls === true;

  test("a fleet on a release without it shows no switch, refuses to turn it on, and is sent nothing", async () => {
    const vm1 = settingsVm();
    const { hub, call, value } = setup({ vm1: vm1.backend });
    await hub.fleet.onConnect("vm1", vm1.backend);
    expect(shown(hub)).toBe(false);
    const refused = await call("server.updateSettings", { patch: { deleteOldToolCalls: true } });
    expect(failure(refused).managedSetting).toBe("deleteOldToolCalls");
    expect((await value("server.getConfig")).settings).not.toHaveProperty("deleteOldToolCalls");
    expect(vm1.updates).toEqual([]);
    hub.close();
  });

  test("it is off until turned on, then on for every VM, and off again when turned off", async () => {
    const vm1 = nightlyVm();
    // On in this VM's own file, though nobody turned it on in VM Bridge.
    const vm2 = nightlyVm(true);
    const backends: Record<string, Backend | undefined> = { vm1: vm1.backend, vm2: vm2.backend };
    const { hub, call, value } = setup(backends);
    await hub.fleet.onConnect("vm1", vm1.backend);
    await hub.fleet.onConnect("vm2", vm2.backend);
    expect(shown(hub)).toBe(true);
    expect(vm1.updates).toEqual([]);
    expect(vm2.updates).toEqual([{ deleteOldToolCalls: false }]);
    // Clients are shown the user's choice, not what a VM's own file says before VM Bridge sets it.
    vm1.config.settings.deleteOldToolCalls = true;
    expect((await value("server.getConfig")).settings).toMatchObject({ deleteOldToolCalls: false });

    expect(failure(await call("server.updateSettings", { patch: { deleteOldToolCalls: "yes" } })).managedSetting).toBe("deleteOldToolCalls");
    expect(await value("server.updateSettings", { patch: { deleteOldToolCalls: true } })).toMatchObject({ deleteOldToolCalls: true });
    await settle();
    expect([vm1, vm2].map((vm) => vm.config.settings.deleteOldToolCalls)).toEqual([true, true]);
    expect(await value("server.updateSettings", { patch: { deleteOldToolCalls: false } })).toMatchObject({ deleteOldToolCalls: false });
    await settle();
    expect([vm1, vm2].map((vm) => vm.config.settings.deleteOldToolCalls)).toEqual([false, false]);
    hub.close();
  });

  test("while one VM's T3 lacks it, the switch is hidden and nothing is deleted on the others", async () => {
    const vm1 = nightlyVm();
    const vm2 = settingsVm();
    const backends: Record<string, Backend | undefined> = { vm1: vm1.backend };
    const { hub, call, value } = setup(backends);
    await hub.fleet.onConnect("vm1", vm1.backend);
    await value("server.updateSettings", { patch: { deleteOldToolCalls: true, branchNamePrefix: "me/" } });
    await settle();
    expect(vm1.config.settings.deleteOldToolCalls).toBe(true);

    await hub.fleet.onConnect("vm2", vm2.backend);
    backends.vm2 = vm2.backend;
    await settle();
    expect(shown(hub)).toBe(false);
    expect(vm1.config.settings.deleteOldToolCalls).toBe(false);
    expect(vm2.updates).toEqual([{ branchNamePrefix: "me/" }]);
    expect((await value("server.getConfig")).settings).not.toHaveProperty("deleteOldToolCalls");
    expect((await call("server.updateSettings", { patch: { deleteOldToolCalls: true } }))._tag).toBe("Failure");

    // vm2 updates T3: every VM has the setting again, so the user's choice applies again.
    const updated = nightlyVm();
    backends.vm2 = updated.backend;
    await hub.fleet.onConnect("vm2", updated.backend);
    await settle();
    expect(shown(hub)).toBe(true);
    expect([vm1, updated].map((vm) => vm.config.settings.deleteOldToolCalls)).toEqual([true, true]);
    hub.close();
  });

  test("removing the last VM without it turns it on again where it was on", async () => {
    const vm1 = nightlyVm();
    const vm2 = settingsVm();
    const { hub, value } = setup({ vm1: vm1.backend });
    await hub.fleet.onConnect("vm1", vm1.backend);
    await value("server.updateSettings", { patch: { deleteOldToolCalls: true } });
    await hub.fleet.onConnect("vm2", vm2.backend);
    await settle();
    expect(vm1.config.settings.deleteOldToolCalls).toBe(false);
    hub.store.updateVm("vm2", { state: "gone" });
    hub.fleet.emit("offline", "vm2");
    await settle();
    expect(shown(hub)).toBe(true);
    expect(vm1.config.settings.deleteOldToolCalls).toBe(true);
    hub.close();
  });

  test("a VM that did not take the off is told again until it does", async () => {
    const vm1 = nightlyVm();
    const { hub, value } = setup({ vm1: vm1.backend });
    hub.deletionRetryMs = 5;
    await hub.fleet.onConnect("vm1", vm1.backend);
    await value("server.updateSettings", { patch: { deleteOldToolCalls: true, branchNamePrefix: "me/" } });
    await settle();
    expect(vm1.config.settings.deleteOldToolCalls).toBe(true);

    vm1.vm.held = Promise.reject(new Error("timed out"));
    vm1.vm.held.catch(() => {});
    vm1.updates.length = 0;
    expect(await value("server.updateSettings", { patch: { deleteOldToolCalls: false } })).toMatchObject({ deleteOldToolCalls: false });
    await Bun.sleep(40);
    expect(vm1.config.settings.deleteOldToolCalls).toBe(true);
    expect(vm1.updates.length).toBeGreaterThan(2);
    // Alone, so a setting T3 refuses in the same patch cannot keep it on.
    expect(vm1.updates.slice(1)).toEqual(vm1.updates.slice(1).map(() => ({ deleteOldToolCalls: false })));

    vm1.vm.held = undefined;
    await Bun.sleep(40);
    expect(vm1.config.settings.deleteOldToolCalls).toBe(false);
    const sent = vm1.updates.length;
    await Bun.sleep(30);
    expect(vm1.updates).toHaveLength(sent);
    hub.close();
  });

  test("told off one setting at a time, because T3 refuses another, it is still told again", async () => {
    const vm1 = nightlyVm();
    vm1.config.settings.disabledSkills = [];
    const { hub, value } = setup({ vm1: vm1.backend });
    hub.deletionRetryMs = 5;
    await hub.fleet.onConnect("vm1", vm1.backend);
    await value("server.updateSettings", { patch: { deleteOldToolCalls: true } });
    await settle();
    vm1.vm.refuses = "disabledSkills";
    let missed = 0;
    vm1.vm.fails = (patch) => (patch.deleteOldToolCalls === false && ++missed <= 2 ? new T3Rejected("server.updateSettings", "vm1") : undefined);
    await value("server.updateSettings", { patch: { disabledSkills: ["deploy"], deleteOldToolCalls: false } });
    await Bun.sleep(40);
    expect(vm1.config.settings.deleteOldToolCalls).toBe(false);
    hub.close();
  });

  test("turned back on while a VM is still being told off, it stays on", async () => {
    const vm1 = nightlyVm();
    const { hub, value } = setup({ vm1: vm1.backend });
    hub.deletionRetryMs = 5;
    await hub.fleet.onConnect("vm1", vm1.backend);
    vm1.vm.held = Promise.reject(new Error("timed out"));
    vm1.vm.held.catch(() => {});
    await value("server.updateSettings", { patch: { deleteOldToolCalls: false, branchNamePrefix: "me/" } });
    await settle();
    vm1.vm.held = undefined;
    await value("server.updateSettings", { patch: { deleteOldToolCalls: true } });
    await Bun.sleep(30);
    expect(vm1.config.settings.deleteOldToolCalls).toBe(true);
    hub.close();
  });

  test("turned on inside a VM, it is turned off there again", async () => {
    const vm1 = nightlyVm();
    const { hub } = setup({ vm1: vm1.backend });
    await hub.fleet.onConnect("vm1", vm1.backend);
    vm1.config.settings = { ...vm1.config.settings, deleteOldToolCalls: true };
    vm1.vm.report({ type: "settingsUpdated", payload: { settings: vm1.config.settings } });
    await settle();
    expect(vm1.updates).toEqual([{ deleteOldToolCalls: false }]);
    expect(vm1.config.settings.deleteOldToolCalls).toBe(false);
    hub.close();
  });

  test("the choice is forgotten once no VM's T3 has it, so it does not start again months later", async () => {
    const backends: Record<string, Backend | undefined> = {};
    const { hub, value } = setup(backends);
    const connect = async (vm: ReturnType<typeof settingsVm>) => {
      backends.vm1 = vm.backend;
      await hub.fleet.onConnect("vm1", vm.backend);
      await settle();
    };
    await connect(nightlyVm());
    await value("server.updateSettings", { patch: { deleteOldToolCalls: true } });
    await connect(settingsVm());
    const later = nightlyVm();
    await connect(later);
    expect(shown(hub)).toBe(true);
    expect((await value("server.getConfig")).settings).toMatchObject({ deleteOldToolCalls: false });
    expect(later.config.settings.deleteOldToolCalls).toBe(false);
    hub.close();
  });

  test("the choice outlives the last VM, for the one made next", async () => {
    const vm1 = nightlyVm();
    const vm2 = nightlyVm();
    const backends: Record<string, Backend | undefined> = { vm1: vm1.backend };
    const { hub, value } = setup(backends);
    await hub.fleet.onConnect("vm1", vm1.backend);
    await value("server.updateSettings", { patch: { deleteOldToolCalls: true } });
    await settle();
    delete backends.vm1;
    hub.store.updateVm("vm1", { state: "gone" });
    hub.fleet.emit("offline", "vm1");
    backends.vm2 = vm2.backend;
    await hub.fleet.onConnect("vm2", vm2.backend);
    await settle();
    expect(vm2.config.settings.deleteOldToolCalls).toBe(true);
    hub.close();
  });

  test("an off that fails on a connection since replaced leaves the retry on the new one alone", async () => {
    const before = nightlyVm();
    const after = nightlyVm(true);
    const backends: Record<string, Backend | undefined> = { vm1: before.backend };
    const { hub } = setup(backends);
    hub.deletionRetryMs = 20;
    const old = Promise.withResolvers<void>();
    before.config.settings.deleteOldToolCalls = true;
    before.vm.held = Promise.reject(new Error("timed out"));
    before.vm.held.catch(() => {});
    await hub.fleet.onConnect("vm1", before.backend);
    // The retry is on its way when the VM connects again, and T3 there refuses the off at first.
    before.vm.held = old.promise;
    await Bun.sleep(30);
    after.vm.held = Promise.reject(new Error("timed out"));
    after.vm.held.catch(() => {});
    backends.vm1 = after.backend;
    await hub.fleet.onConnect("vm1", after.backend);
    old.reject(new Error("closed"));
    await settle();
    after.vm.held = undefined;
    await Bun.sleep(60);
    expect(after.config.settings.deleteOldToolCalls).toBe(false);
    hub.close();
  });

  test("a VM that goes back to a release without it is not sent it, however often it connects", async () => {
    const before = nightlyVm();
    const backends: Record<string, Backend | undefined> = { vm1: before.backend };
    const { hub, value } = setup(backends);
    await hub.fleet.onConnect("vm1", before.backend);
    await value("server.updateSettings", { patch: { deleteOldToolCalls: true, branchNamePrefix: "me/" } });
    await settle();

    const after = settingsVm();
    backends.vm1 = after.backend;
    for (let connects = 0; connects < 3; connects++) {
      await hub.fleet.onConnect("vm1", after.backend);
      hub.fleet.emit("awake", "vm1");
      await settle();
    }
    expect(shown(hub)).toBe(false);
    expect(after.updates).toEqual([{ branchNamePrefix: "me/" }]);
    hub.close();
  });
});
