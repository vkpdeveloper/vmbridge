import { EventEmitter } from "node:events";
import { describe, expect, test } from "bun:test";
import { openDatabase } from "../src/bun/sqlite.ts";
import type { Fleet } from "../src/fleet.ts";
import { Hub } from "../src/gateway/hub.ts";
import { Rpc, type RpcClient } from "../src/gateway/rpc.ts";
import type { Wire } from "../src/gateway/types.ts";
import { Settings } from "../src/settings.ts";
import { Store } from "../src/store.ts";
import { Traffic } from "../src/traffic.ts";
import { T3Rejected, type Backend } from "../src/vm/backend.ts";
import { testEncryption } from "./key.ts";

type Overrides = Record<string, Wire>;
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

/**
 * A VM's T3 as far as project overrides go: an entry sent replaces the one it has, null removes it, one without
 * `providerInstances` keeps those, keys it does not know are dropped, and secrets are kept but reported without their value.
 */
function projectVm(overrides: Overrides = {}, known = ["defaultModelSelection", "defaultRuntimeMode", "defaultProjectScripts", "defaultAutoPull", "enableAgentBrowserAccess", "mcpServers"]) {
  const updates: Wire[] = [];
  /** The entries as they are on the VM, with their secrets. */
  const held: Overrides = structuredClone(overrides);
  const each = (server: Wire, change: (variable: Wire) => Wire) => {
    const transport = server.transport as Wire | undefined;
    return transport?.env ? { ...server, transport: { ...transport, env: (transport.env as Wire[]).map(change) } } : server;
  };
  const vm = { refuses: "", hangs: false, storage: undefined as Wire | undefined };
  const report = () => ({
    ...Object.fromEntries(known.map((key) => [key, null])),
    ...(vm.storage ? { storageCleanup: vm.storage } : {}),
    projectSettingsOverrides: Object.fromEntries(
      Object.entries(held).map(([id, entry]) => {
        if (!entry.mcpServers) return [id, entry];
        const hide = (variable: Wire) => (variable.sensitive ? { ...variable, value: "", ...(variable.value || variable.valueRedacted ? { valueRedacted: true } : {}) } : variable);
        return [id, { ...entry, mcpServers: Object.fromEntries(Object.entries(entry.mcpServers as Overrides).map(([name, server]) => [name, each(server, hide)])) }];
      }),
    ),
  });
  const config = { environment: { orchestrationProtocolVersion: 2, capabilities: { projectSettingsOverrides: true } }, settings: report() as Wire, keybindings: [], providers: [] };
  let shell: (frame: Wire) => void = () => {};
  let settings: (frame: Wire) => void = () => {};
  const backend = {
    call: async (tag: string, payload: Wire) => {
      if (tag === "server.getConfig") return config;
      if (tag !== "server.updateSettings") return {};
      const patch = payload.patch as Wire;
      updates.push(structuredClone(patch));
      if (vm.hangs) throw new Error("timed out");
      if (vm.refuses && vm.refuses in ((patch.projectSettingsOverrides ?? {}) as Wire)) throw new T3Rejected(tag, "vm1");
      for (const [id, entry] of Object.entries((patch.projectSettingsOverrides ?? {}) as Record<string, Wire | null>)) {
        const before = held[id];
        delete held[id];
        if (!entry) continue;
        const next = Object.fromEntries(Object.entries({ ...(before?.providerInstances ? { providerInstances: before.providerInstances } : {}), ...entry }).filter(([key]) => key === "providerInstances" || known.includes(key)));
        const secret = (name: string, variable: Wire) => (((before?.mcpServers as Overrides | undefined)?.[name]?.transport as Wire | undefined)?.env as Wire[] | undefined)?.find((other) => other.name === variable.name)?.value ?? "";
        if (next.mcpServers) {
          next.mcpServers = Object.fromEntries(Object.entries(next.mcpServers as Overrides).map(([name, server]) => [name, each(server, ({ valueRedacted, ...variable }) => (valueRedacted ? { ...variable, value: secret(name, variable) } : variable))]));
        }
        if (Object.keys(next).length) held[id] = next;
      }
      config.settings = report();
      return config.settings;
    },
    json: async () => ({ projects: [] }),
    request: (tag: string, payload: Wire, handler: (frame: Wire) => void) => {
      if (tag === "orchestration.subscribeShell") shell = handler;
      if (tag === "subscribeServerConfig") settings = handler;
      if (tag === "projects.mutate") {
        delete held[String(payload.projectId)];
        config.settings = report();
        settings({ _tag: "Chunk", values: [{ type: "settingsUpdated", payload: { settings: config.settings } }] });
        shell({ _tag: "Chunk", values: [{ kind: "project.removed", projectId: payload.projectId }] });
        queueMicrotask(() => handler({ _tag: "Exit", exit: { _tag: "Success", value: {} } }));
      }
      return () => {};
    },
  } as unknown as Backend;
  /** The projects T3 lists, as its shell stream opens with. */
  const list = (...ids: string[]) => shell({ _tag: "Chunk", values: [{ kind: "snapshot", snapshot: { projects: ids.map((id) => ({ id, title: id, workspaceRoot: `/workspace/${id}` })), threads: [], archivedThreads: [] } }] });
  return { backend, updates, held, config, vm, list };
}

/** p1 is on vm1 and vm2, and p2 on vm2 alone. `backends` are the VMs awake. */
function setup(backends: Record<string, Backend | undefined>, db = openDatabase(":memory:")) {
  const store = new Store(db, testEncryption);
  if (!store.vm("vm1")) {
    for (const id of ["vm1", "vm2", "vm3"]) store.insertVm({ id, provider: "instabox", name: id, size: "4x8", state: "ready", createdAt: 0 });
    for (const [id, ...vms] of [["p1", "vm1", "vm2"], ["p2", "vm2"]] as const) {
      store.insertProject({ id, url: `https://github.com/acme/${id}.git`, branch: "main", title: id, createdAt: 0 });
      for (const vmId of vms) {
        store.addProjectVm(id, vmId);
        store.setCheckout(id, vmId, `/workspace/${id}`);
      }
    }
  }
  const fleet = Object.assign(new EventEmitter(), {
    backend: (id: string) => backends[id],
    connected: () => Object.keys(backends).filter((id) => backends[id]),
    ensure: async (id: string) => backends[id],
    lease: () => () => {},
    any: async () => {},
  }) as unknown as Fleet;
  const settings = new Settings(db);
  settings.set("defaultProvider", "instabox");
  const traffic = new Traffic(db);
  const hub = new Hub(store, settings, fleet, traffic, { get: () => null, lastDisk: () => null });
  const rpc = new Rpc(hub, {} as never, {} as never, traffic, () => false);
  let id = 0;
  const ask = async (tag: string, payload: Wire = {}, access?: RpcClient["access"]) => {
    const sent: Wire[] = [];
    await rpc.handle({ clientId: "c1", access, cancels: new Map(), send: (frame) => sent.push(frame as Wire), open: () => true }, { _tag: "Request", id: ++id, tag, payload });
    const exit = sent.find((frame) => frame._tag === "Exit")!.exit as Wire;
    expect(exit._tag).toBe("Success");
    return exit.value as Wire;
  };
  const save = async (patch: Wire) => {
    const { projectSettingsOverrides } = await ask("server.updateSettings", { patch });
    await settle();
    return projectSettingsOverrides as Overrides;
  };
  return { db, store, hub, ask, save, connect: (vmId: string, vm: { backend: Backend }) => hub.fleet.onConnect(vmId, vm.backend) };
}

const model = { instanceId: "claudeAgent", model: "opus" };
const stdio = (value: string, more: Wire = {}) => ({ enabled: true, transport: { type: "stdio", command: "docs", args: [], env: [{ name: "KEY", value, sensitive: true, ...more }] } });
const hidden = { valueRedacted: true };

describe("settings of one project", () => {
  test("reach every VM holding it, awake, asleep or later, and no other VM", async () => {
    const vm1 = projectVm();
    const vm2 = projectVm();
    const vm3 = projectVm();
    const backends: Record<string, Backend | undefined> = { vm1: vm1.backend, vm3: vm3.backend };
    const { store, save, connect } = setup(backends);
    await connect("vm1", vm1);
    await connect("vm3", vm3);
    const entry = { defaultModelSelection: model, providerInstances: { codex: { enabled: false } } };
    expect(await save({ projectSettingsOverrides: { p1: entry } })).toEqual({ p1: entry });
    expect(vm1.held).toEqual({ p1: entry });
    // T3 removes the settings of projects it does not have as it starts, so they would be sent there for good.
    expect(vm3.updates).toEqual([]);

    backends.vm2 = vm2.backend;
    await connect("vm2", vm2);
    expect(vm2.held).toEqual({ p1: entry });
    await connect("vm2", vm2);
    expect(vm2.updates).toHaveLength(1);

    // vm3 gets a checkout too. Its first thread must already start with the project's settings.
    store.addProjectVm("p1", "vm3");
    store.setCheckout("p1", "vm3", "/workspace/p1");
    await connect("vm3", vm3);
    expect(vm3.held).toEqual({ p1: entry });
  });

  test("a VM that gets the project for a new thread has its settings before the thread starts", async () => {
    const vm1 = projectVm();
    const vm3 = projectVm();
    const { hub, store, save, connect } = setup({ vm1: vm1.backend, vm3: vm3.backend });
    await connect("vm1", vm1);
    await connect("vm3", vm3);
    await save({ projectSettingsOverrides: { p1: { defaultAutoPull: true } } });
    Object.assign(hub.fleet, {
      placeThread: async () => {
        store.addProjectVm("p1", "vm3");
        store.setCheckout("p1", "vm3", "/workspace/p1");
        return { vmId: "vm3" };
      },
    });
    const { vmId } = await hub.prepare("orchestration.launchThread", { commandId: "l1", projectId: "p1" }, true);
    expect(vmId).toBe("vm3");
    expect(vm3.held).toEqual({ p1: { defaultAutoPull: true } });
  });

  test("removed ones go from every VM, one that slept through it included", async () => {
    const entry = { defaultModelSelection: model, providerInstances: { codex: { enabled: false } } };
    const vm1 = projectVm({ p1: entry });
    const vm2 = projectVm({ p1: entry, p2: { defaultAutoPull: true } });
    const backends: Record<string, Backend | undefined> = { vm1: vm1.backend };
    const { save, ask, connect } = setup(backends);
    await connect("vm1", vm1);
    await connect("vm2", vm2);
    // Left alone, each project shows what the VMs already had.
    expect((await ask("server.getSettings")).projectSettingsOverrides).toEqual({ p1: entry, p2: { defaultAutoPull: true } });
    // A client from before per-project agents leaves them out, and T3 keeps them.
    expect(await save({ projectSettingsOverrides: { p1: { defaultRuntimeMode: "auto" } } })).toMatchObject({ p1: { defaultRuntimeMode: "auto", providerInstances: entry.providerInstances } });
    expect((await save({ projectSettingsOverrides: { p1: { defaultRuntimeMode: "auto", providerInstances: {} } } })).p1).toEqual({ defaultRuntimeMode: "auto" });
    expect(await save({ projectSettingsOverrides: { p1: null } })).toEqual({ p2: { defaultAutoPull: true } });
    expect(vm1.held).toEqual({});
    backends.vm2 = vm2.backend;
    await connect("vm2", vm2);
    expect(vm2.held).toEqual({ p2: { defaultAutoPull: true } });
    const sends = vm2.updates.length;
    await connect("vm2", vm2);
    expect(vm2.updates).toHaveLength(sends);
  });

  test("older clients' maps change just their own setting, and read it back", async () => {
    const vm1 = projectVm();
    const { save, ask, connect } = setup({ vm1: vm1.backend });
    await connect("vm1", vm1);
    const scripts = [{ id: "dev", name: "Dev", command: "bun dev" }];
    await save({ projectScriptOverrides: { p1: scripts }, projectAutoPullOverrides: { p1: true } });
    await save({ projectAutoPullOverrides: { p1: null }, projectAgentBrowserAccessOverrides: { p1: false } });
    expect(vm1.held).toEqual({ p1: { defaultProjectScripts: scripts, enableAgentBrowserAccess: false } });
    expect(await ask("server.getSettings")).toMatchObject({ projectScriptOverrides: { p1: scripts }, projectAutoPullOverrides: {}, projectAgentBrowserAccessOverrides: { p1: false } });
  });

  test("a setting the VM's T3 does not know is not sent there again and again", async () => {
    const vm1 = projectVm({}, ["defaultAutoPull"]);
    const { save, connect } = setup({ vm1: vm1.backend });
    await connect("vm1", vm1);
    await save({ projectSettingsOverrides: { p1: { defaultAutoPull: true, defaultRuntimeMode: "auto" } } });
    await connect("vm1", vm1);
    expect(vm1.updates).toEqual([{ projectSettingsOverrides: { p1: { defaultAutoPull: true } } }]);
  });

  test("one VM's own cleanup rules do not reach the project's other VMs with another change", async () => {
    const known = ["worktreeCleanup", "defaultAutoPull", "mcpServers"];
    const cleanup = (rules: Wire) => ({ worktreeCleanup: { mode: "custom", rules } });
    const vm1 = projectVm({ p1: cleanup({ worktreeOnDelete: true, worktreeOnMerge: true, worktreeKeepWhen: "tracked-changes" }) }, known);
    const vm2 = projectVm({}, known);
    const { save, connect } = setup({ vm1: vm1.backend, vm2: vm2.backend });
    await connect("vm1", vm1);
    await connect("vm2", vm2);
    const off = cleanup({ worktreeOnDelete: false, worktreeOnMerge: true, worktreeKeepWhen: "uncommitted-changes" });
    expect(vm1.held).toEqual({ p1: off });
    await save({ projectAutoPullOverrides: { p1: true } });
    expect([vm1.held, vm2.held]).toEqual([{ p1: { ...off, defaultAutoPull: true } }, { p1: { ...off, defaultAutoPull: true } }]);
  });

  test("an entry T3 refuses for one project does not hold back another's", async () => {
    const vm2 = projectVm();
    const { save, connect } = setup({ vm2: vm2.backend });
    await connect("vm2", vm2);
    vm2.vm.refuses = "p1";
    await save({ projectSettingsOverrides: { p1: { defaultRuntimeMode: "from-a-newer-T3" }, p2: { defaultAutoPull: true } } });
    expect(vm2.held).toEqual({ p2: { defaultAutoPull: true } });
    vm2.updates.length = 0;
    await save({ projectSettingsOverrides: { p2: { defaultAutoPull: false } } });
    expect(vm2.held).toEqual({ p2: { defaultAutoPull: false } });
    expect(vm2.updates).toHaveLength(3);
  });

  test("those of a project without a remote go with it, with their secrets", async () => {
    const vm1 = projectVm();
    const { db, hub, ask, save, connect } = setup({ vm1: vm1.backend });
    await connect("vm1", vm1);
    vm1.list("p1", "notes", "other");
    for (const projectId of ["notes", "other"]) await save({ projectSettingsOverrides: { [projectId]: { defaultAutoPull: true } }, setProjectMcpServer: { projectId, name: "docs", server: stdio("a-secret") } });
    expect(Object.keys(vm1.held)).toEqual(["notes", "other"]);
    await ask("projects.mutate", { type: "project.delete", commandId: "d1", projectId: "notes" });
    expect(Object.keys((await ask("server.getSettings")).projectSettingsOverrides as Wire)).toEqual(["other"]);
    const again = setup({}, db);
    expect(Object.keys((await again.ask("server.getSettings")).projectSettingsOverrides as Wire)).toEqual(["other"]);
    // A repository's stay while VM Bridge has it, whatever one VM lists.
    await save({ projectSettingsOverrides: { p1: { defaultAutoPull: true } } });
    vm1.list("notes");
    expect(Object.keys(hub.settings.get("projectOverrides"))).toEqual(["p1"]);
    // Gone with its VM.
    await save({ projectSettingsOverrides: { notes: { defaultAutoPull: true } } });
    hub.store.deleteVm("vm1");
    hub.fleet.emit("offline", "vm1");
    expect(Object.keys(hub.settings.get("projectOverrides"))).toEqual(["p1"]);
    expect(db.all("SELECT name FROM secrets")).toEqual([]);
  });

  test("those of a project without a remote stay while another VM has it", async () => {
    const vm1 = projectVm();
    const vm2 = projectVm();
    const { hub, save, connect } = setup({ vm1: vm1.backend, vm2: vm2.backend });
    await connect("vm1", vm1);
    await connect("vm2", vm2);
    vm1.list("notes");
    vm2.list("notes");
    await save({ projectSettingsOverrides: { notes: { defaultAutoPull: true } } });
    vm1.list();
    expect(Object.keys(hub.settings.get("projectOverrides"))).toEqual(["notes"]);
    vm2.list();
    expect(Object.keys(hub.settings.get("projectOverrides"))).toEqual([]);
  });

  test("a save that was cut off does not stop Delete now on that VM once its project is gone", async () => {
    const vm1 = projectVm();
    vm1.vm.storage = { worktreeOnDelete: false, worktreeAfterDays: null, worktreeSettledAfterDays: null, worktreeKeepWhen: "uncommitted-changes" };
    vm1.config.settings = { ...vm1.config.settings, storageCleanup: vm1.vm.storage };
    const { hub, save, connect } = setup({ vm1: vm1.backend });
    await connect("vm1", vm1);
    vm1.list("notes");
    vm1.vm.hangs = true;
    await save({ projectSettingsOverrides: { notes: { defaultAutoPull: true } } });
    vm1.vm.hangs = false;
    vm1.list();
    expect(await hub.hasCleanupRules("vm1", vm1.backend)).toBeTrue();
  });

  test("a device for some projects sees only theirs", async () => {
    const vm1 = projectVm({ p1: { defaultAutoPull: true } });
    const vm2 = projectVm({ p2: { defaultAutoPull: true } });
    const { ask, connect } = setup({ vm1: vm1.backend, vm2: vm2.backend });
    await connect("vm1", vm1);
    await connect("vm2", vm2);
    const seen = await ask("server.getSettings", {}, { level: "view", projects: ["p2"] });
    expect(seen).toMatchObject({ projectSettingsOverrides: { p2: { defaultAutoPull: true } }, projectAutoPullOverrides: { p2: true } });
    expect(JSON.stringify(seen)).not.toContain("p1");
    // Nor the names of servers, which are not of its projects.
    vm1.config.settings = { ...vm1.config.settings, mcpServers: { payroll: { enabled: true, transport: { type: "stdio", command: "x" } } }, eagerMcpServers: ["payroll"] };
    await connect("vm1", vm1);
    expect((await ask("server.getSettings")).eagerMcpServers).toEqual(["payroll"]);
    expect(await ask("server.getSettings", {}, { level: "full", projects: ["p2"] })).toMatchObject({ mcpServers: {}, eagerMcpServers: [] });
  });
});

describe("a project's own MCP servers", () => {
  test("work on every VM of the project, and their secrets are only kept encrypted", async () => {
    const vm1 = projectVm();
    const vm2 = projectVm();
    const backends: Record<string, Backend | undefined> = { vm1: vm1.backend };
    const { db, save, connect } = setup(backends);
    await connect("vm1", vm1);
    const shown = await save({ setProjectMcpServer: { projectId: "p1", name: "docs", server: stdio("first-secret") } });
    expect(shown).toEqual({ p1: { mcpServers: { docs: stdio("", hidden) } } });
    expect(vm1.held.p1!.mcpServers).toEqual({ docs: stdio("first-secret") });
    const plain = [...db.all<{ value: string }>("SELECT value FROM settings"), ...db.all<{ value: string }>("SELECT value FROM secrets")];
    expect(JSON.stringify(plain)).not.toContain("first-secret");

    backends.vm2 = vm2.backend;
    await connect("vm2", vm2);
    expect(vm2.held.p1!.mcpServers).toEqual({ docs: stdio("first-secret") });
    await connect("vm2", vm2);
    expect(vm2.updates).toHaveLength(1);

    // A new secret looks the same from outside, and has to reach the VM that slept through it.
    backends.vm2 = undefined;
    await save({ setProjectMcpServer: { projectId: "p1", name: "docs", server: stdio("second-secret") } });
    backends.vm2 = vm2.backend;
    await connect("vm2", vm2);
    expect(vm2.held.p1!.mcpServers).toEqual({ docs: stdio("second-secret") });

    // Saved again without retyping the secret, as a client that only switches it off does.
    await save({ setProjectMcpServer: { projectId: "p1", name: "docs", server: { ...stdio("", hidden), enabled: false } } });
    expect(vm2.held.p1!.mcpServers).toEqual({ docs: { ...stdio("second-secret"), enabled: false } });
    // Renamed: T3's dialog names where the secret was.
    await save({ projectSettingsOverrides: { p1: { mcpServers: { help: stdio("", { ...hidden, storedAs: { server: "docs", variable: "KEY" } }) } } } });
    expect(vm1.held.p1!.mcpServers).toEqual({ help: stdio("second-secret") });
    expect(await save({ removeProjectMcpServer: { projectId: "p1", name: "help" } })).toEqual({});
    expect([vm1.held, vm2.held]).toEqual([{}, {}]);
  });

  test("one an agent set up on its VM stays there through other changes, with its secret", async () => {
    const vm1 = projectVm({ p1: { mcpServers: { notes: stdio("agents-own") } } });
    const { save, connect } = setup({ vm1: vm1.backend });
    await connect("vm1", vm1);
    const shown = await save({ projectSettingsOverrides: { p1: { defaultAutoPull: true, mcpServers: { notes: stdio("", hidden) } } } });
    expect(shown.p1).toEqual({ defaultAutoPull: true, mcpServers: { notes: stdio("", hidden) } });
    await save({ setProjectMcpServer: { projectId: "p1", name: "docs", server: stdio("mine") } });
    expect(vm1.held.p1).toMatchObject({ defaultAutoPull: true, mcpServers: { notes: stdio("agents-own"), docs: stdio("mine") } });
    await save({ removeProjectMcpServer: { projectId: "p1", name: "notes" } });
    expect(vm1.held.p1!.mcpServers).toEqual({ docs: stdio("mine") });
  });

  test("come back on a VM restored from a backup without them", async () => {
    const vm1 = projectVm();
    const { save, connect } = setup({ vm1: vm1.backend });
    await connect("vm1", vm1);
    await save({ setProjectMcpServer: { projectId: "p1", name: "docs", server: stdio("mine") } });
    const restored = projectVm();
    await connect("vm1", restored);
    expect(restored.held.p1!.mcpServers).toEqual({ docs: stdio("mine") });
  });

  test("one removed on every VM leaves its name free for an agent", async () => {
    const vm1 = projectVm({ p1: { mcpServers: { docs: stdio("old") } } });
    const vm2 = projectVm({ p1: { mcpServers: { docs: stdio("old") } } });
    const { ask, save, connect } = setup({ vm1: vm1.backend, vm2: vm2.backend });
    await connect("vm1", vm1);
    await connect("vm2", vm2);
    await save({ removeProjectMcpServer: { projectId: "p1", name: "docs" } });
    expect([vm1.held, vm2.held]).toEqual([{}, {}]);

    vm1.held.p1 = { mcpServers: { docs: stdio("agents-own") } };
    await vm1.backend.call("server.updateSettings", { patch: {} });
    await connect("vm1", vm1);
    const docs = { docs: stdio("", hidden) };
    expect((await ask("server.getSettings")).projectSettingsOverrides).toEqual({ p1: { mcpServers: docs } });
    await save({ projectSettingsOverrides: { p1: { defaultAutoPull: true, mcpServers: docs } } });
    expect(vm1.held.p1).toEqual({ defaultAutoPull: true, mcpServers: { docs: stdio("agents-own") } });
  });
});
