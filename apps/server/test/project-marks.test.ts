import { EventEmitter } from "node:events";
import { describe, expect, test } from "bun:test";
import { openDatabase } from "../src/bun/sqlite.ts";
import type { Fleet } from "../src/fleet.ts";
import { Clones } from "../src/gateway/clones.ts";
import { Hub } from "../src/gateway/hub.ts";
import { Rpc } from "../src/gateway/rpc.ts";
import type { Row, Wire } from "../src/gateway/types.ts";
import { Settings } from "../src/settings.ts";
import { Store } from "../src/store.ts";
import { Traffic } from "../src/traffic.ts";
import type { Backend } from "../src/vm/backend.ts";
import { testEncryption } from "./key.ts";

const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

/**
 * A VM's T3 as far as its projects go. It reports a change twice, after it answers, as T3 0.1.18 does. One that does not
 * `organize` drops `pinned` and `archived`, as T3 did before it had them.
 */
function projectVm(organizes: boolean, ...ids: string[]) {
  const projects = new Map<string, Row>(ids.map((id) => [id, { id, title: id, workspaceRoot: `/workspace/${id}`, ...(organizes && { pinnedAt: null, archivedAt: null }) }]));
  const updates: Wire[] = [];
  const at = "2026-12-31T00:00:00.000Z";
  let changes = 0;
  let shell: (frame: Wire) => void = () => {};
  /** How a change VM Bridge passes on is answered, once made. Tests hold the answer back, or lose it. */
  const answers = { with: async (project: Wire) => project };
  const tell = (...values: Wire[]) => shell({ _tag: "Chunk", values });
  const report = (item: Wire) => {
    for (const delay of [1, 2]) setTimeout(() => tell(item), delay);
  };
  /** A change made by T3's `projects.mutate`, from VM Bridge or, called by a test, from an agent on the VM. */
  const mutate = ({ type, commandId: _, projectId, pinned, archived, ...rest }: Wire) => {
    const id = String(projectId);
    if (type === "project.delete") {
      projects.delete(id);
      tell({ kind: "project.removed", projectId });
      return { id, deletedAt: at };
    }
    const before = projects.get(id)!;
    const marks = { ...(pinned !== undefined && { pinnedAt: pinned ? (before.pinnedAt ?? at) : null }), ...(archived !== undefined && { archivedAt: archived ? (before.archivedAt ?? at) : null }) };
    const project = { ...before, ...rest, ...(organizes && marks), updatedAt: new Date(Date.parse(at) + ++changes).toISOString() };
    projects.set(id, project);
    report({ kind: "project.updated", project });
    return { ...project, deletedAt: null };
  };
  const backend = {
    call: async (tag: string, payload: Wire) => {
      if (tag === "server.getConfig") return { environment: { orchestrationProtocolVersion: 2, capabilities: organizes ? { projectOrganization: true } : {} }, settings: {}, keybindings: [], providers: [] };
      if (tag !== "projects.mutate") return {};
      updates.push(payload);
      return answers.with(mutate(payload));
    },
    request: (tag: string, payload: Wire, handler: (frame: Wire) => void) => {
      if (tag === "orchestration.subscribeShell") {
        shell = handler;
        tell({ kind: "snapshot", snapshot: { projects: [...projects.values()], threads: [], archivedThreads: [] } });
      }
      if (tag === "projects.mutate") {
        updates.push(payload);
        const value = mutate(payload);
        queueMicrotask(() => handler({ _tag: "Exit", exit: { _tag: "Success", value } }));
      }
      return () => {};
    },
  } as unknown as Backend;
  const marks = (id: string) => ({ pinned: projects.get(id)?.pinnedAt != null, archived: projects.get(id)?.archivedAt != null });
  return { backend, updates, answers, mutate, marks };
}
type Vm = ReturnType<typeof projectVm>;

/** The repository p1 is on vm1, its primary VM, and vm2. The repository p2 is on neither. */
function setup(vms: Record<string, Vm>, db = openDatabase(":memory:")) {
  const store = new Store(db, testEncryption);
  if (!store.vm("vm1")) {
    for (const [index, id] of ["vm1", "vm2"].entries()) store.insertVm({ id, provider: "instabox", name: id, size: "4x8", state: "ready", createdAt: index });
    for (const id of ["p1", "p2"]) store.insertProject({ id, url: `https://github.com/acme/${id}.git`, branch: "main", title: id, createdAt: 0 });
    for (const vmId of ["vm1", "vm2"]) {
      store.addProjectVm("p1", vmId);
      store.setCheckout("p1", vmId, "/workspace/p1");
    }
  }
  const awake = new Set<string>();
  const woken: string[] = [];
  /** `late` is a VM whose MCP servers take longer to reach than its T3, so it lists its projects before it counts as awake. */
  const connect = async (vmId: string, late = false) => {
    if (!late) awake.add(vmId);
    await hub.fleet.onConnect(vmId, vms[vmId]!.backend);
    await settle();
    awake.add(vmId);
    hub.fleet.emit("awake", vmId);
    await settle();
  };
  const fleet = Object.assign(new EventEmitter(), {
    backend: (id: string) => (awake.has(id) ? vms[id]?.backend : undefined),
    connected: () => [...awake],
    ensure: async (id: string) => {
      if (!awake.has(id)) {
        woken.push(id);
        await connect(id);
      }
      return vms[id]!.backend;
    },
    lease: () => () => {},
    touch: () => {},
    place: async () => "vm1",
  }) as unknown as Fleet;
  const traffic = new Traffic(db);
  const hub = new Hub(store, new Settings(db), fleet, traffic, { get: () => null, lastDisk: () => null });
  const rpc = new Rpc(hub, new Clones(hub), {} as never, traffic, () => false);
  let id = 0;
  const ask = async (tag: string, payload: Wire) => {
    const sent: Wire[] = [];
    await rpc.handle({ clientId: "c1", cancels: new Map(), send: (frame) => sent.push(frame as Wire), open: () => true }, { _tag: "Request", id: ++id, tag, payload });
    await settle();
    const exit = sent.find((frame) => frame._tag === "Exit")!.exit as Wire;
    expect(exit._tag).toBe("Success");
    return exit.value as Wire;
  };
  const update = (projectId: string, change: Wire) => ask("projects.mutate", { type: "project.update", commandId: crypto.randomUUID(), projectId, ...change });
  /** What every client sees of a project. */
  const row = (projectId: string) => hub.shell().projects?.find((project) => project.id === projectId);
  const shown = (projectId: string) => ({ pinned: row(projectId)?.pinnedAt != null, archived: row(projectId)?.archivedAt != null });
  const sleep = (vmId: string) => {
    awake.delete(vmId);
    store.updateVm(vmId, { state: "sleeping" });
  };
  return { db, store, hub, ask, update, row, shown, sleep, connect, woken };
}

describe("pinning and archiving a project", () => {
  test("shows for every client and reaches every VM holding it, without waking one, also after a restart and once another VM is its primary", async () => {
    const vm1 = projectVm(true, "p1");
    const vm2 = projectVm(true, "p1");
    const { db, hub, update, row, shown, sleep, connect, woken } = setup({ vm1, vm2 });
    await connect("vm1");
    await connect("vm2");
    expect(hub.descriptor()).toMatchObject({ capabilities: { projectOrganization: true } });
    sleep("vm1");
    let told = 0;
    hub.on("shell", () => told++);
    const before = hub.shell().snapshotSequence!;

    const { pinnedAt, ...pinned } = await update("p1", { pinned: true });
    expect(pinnedAt).toEqual(expect.any(String));
    expect(pinned).toMatchObject({ id: "p1", title: "p1", workspaceRoot: "/projects/p1/p1", deletedAt: null });
    expect(shown("p1")).toEqual({ pinned: true, archived: false });
    expect(told).toBeGreaterThan(0);
    expect(hub.shell().snapshotSequence).toBeGreaterThan(before);
    // Asked again, it keeps its time, as in T3.
    await settle();
    expect((await update("p1", { pinned: true, archived: true })).pinnedAt).toBe(pinnedAt);
    expect(woken).toEqual([]);
    expect(vm2.marks("p1")).toEqual({ pinned: true, archived: true });
    expect(vm1.marks("p1")).toEqual({ pinned: false, archived: false });

    const again = setup({ vm1, vm2 }, db);
    expect(again.row("p1")).toMatchObject({ pinnedAt, archivedAt: expect.any(String) });
    // vm1 slept through it, so it wakes with what it had.
    await again.connect("vm1");
    expect(again.shown("p1")).toEqual({ pinned: true, archived: true });
    expect(vm1.marks("p1")).toEqual({ pinned: true, archived: true });
    expect(vm1.updates).toHaveLength(1);

    // vm2, which sleeps through the next change, becomes the primary VM.
    await again.update("p1", { archived: false });
    expect(vm1.marks("p1")).toEqual({ pinned: true, archived: false });
    again.store.deleteVm("vm1");
    again.hub.fleet.emit("offline", "vm1");
    expect(again.shown("p1")).toEqual({ pinned: true, archived: false });
    await again.connect("vm2");
    expect(again.shown("p1")).toEqual({ pinned: true, archived: false });
    expect(vm2.marks("p1")).toEqual({ pinned: true, archived: false });
    expect(row("p1")?.pinnedAt).toBe(pinnedAt);
  });

  test("works while its VMs run a T3 that drops both, which is not told, and for a repository on no VM", async () => {
    const vm1 = projectVm(false, "p1");
    const vm2 = projectVm(true, "p1");
    const { hub, update, shown, connect } = setup({ vm1, vm2 });
    await connect("vm1");
    expect(hub.descriptor()).toMatchObject({ capabilities: { projectOrganization: true } });
    await connect("vm2");
    await update("p1", { archived: true });
    await update("p2", { pinned: true });
    expect(vm1.updates).toEqual([]);
    expect(vm2.marks("p1")).toEqual({ pinned: false, archived: true });
    // Any other change still goes to the primary VM, whose answer and report say nothing of the archive.
    expect((await update("p1", { title: "Renamed" })).archivedAt).toEqual(expect.any(String));
    expect((await update("p1", { title: "Again", pinned: true })).pinnedAt).toEqual(expect.any(String));
    await update("p1", { pinned: false });
    expect(shown("p1")).toEqual({ pinned: false, archived: true });
    expect(shown("p2")).toEqual({ pinned: true, archived: false });
  });

  test("follows an agent that does it on the primary VM", async () => {
    const vm1 = projectVm(true, "p1");
    const vm2 = projectVm(true, "p1");
    const { update, shown, connect } = setup({ vm1, vm2 });
    await connect("vm1");
    await connect("vm2");
    vm1.mutate({ type: "project.update", projectId: "p1", archived: true });
    await settle();
    expect(shown("p1")).toEqual({ pinned: false, archived: true });
    expect(vm2.marks("p1")).toEqual({ pinned: false, archived: true });
    await update("p1", { archived: false, pinned: true });
    expect([vm1, vm2].map((vm) => vm.marks("p1"))).toEqual([{ pinned: true, archived: false }, { pinned: true, archived: false }]);
    vm1.mutate({ type: "project.update", projectId: "p1", pinned: false });
    await settle();
    expect(shown("p1")).toEqual({ pinned: false, archived: false });
    expect(vm2.marks("p1")).toEqual({ pinned: false, archived: false });
  });

  test("changed again at once ends as asked last on every VM, each told no more than it needs", async () => {
    const vm1 = projectVm(true, "p1");
    const vm2 = projectVm(true, "p1");
    const { update, shown, connect } = setup({ vm1, vm2 });
    await connect("vm1");
    await connect("vm2");
    await Promise.all([true, false, true, false].map((pinned) => update("p1", { pinned })));
    await Bun.sleep(50);
    expect(shown("p1")).toEqual({ pinned: false, archived: false });
    for (const vm of [vm1, vm2]) {
      expect(vm.marks("p1")).toEqual({ pinned: false, archived: false });
      expect(vm.updates.length).toBeLessThanOrEqual(4);
    }
  });

  test("reaches a VM that lists its projects before it counts as awake", async () => {
    const vm1 = projectVm(true, "p1");
    const { update, shown, sleep, connect } = setup({ vm1 });
    await connect("vm1");
    sleep("vm1");
    await update("p1", { archived: true });
    await connect("vm1", true);
    expect(vm1.marks("p1")).toEqual({ pinned: false, archived: true });
    expect(shown("p1")).toEqual({ pinned: false, archived: true });
  });

  test("undone while a VM is being told reaches it although that fails", async () => {
    const vm1 = projectVm(true, "p1");
    const { update, shown, connect } = setup({ vm1 });
    await connect("vm1");
    vm1.answers.with = async () => {
      vm1.answers.with = async (project) => project;
      await Bun.sleep(30);
      throw new Error("timed out");
    };
    await update("p1", { archived: true });
    await update("p1", { archived: false });
    await Bun.sleep(40);
    expect(vm1.marks("p1")).toEqual({ pinned: false, archived: false });
    expect(shown("p1")).toEqual({ pinned: false, archived: false });
  });

  test("undone by an agent on the primary VM before that VM answered stays undone, and clients hear of it", async () => {
    const vm1 = projectVm(true, "p1");
    const { hub, update, shown, connect } = setup({ vm1 });
    await connect("vm1");
    vm1.answers.with = (project) => Bun.sleep(30).then(() => project);
    let heard = shown("p1");
    hub.on("shell", () => (heard = shown("p1")));
    await update("p1", { archived: true });
    expect(heard.archived).toBe(true);
    vm1.mutate({ type: "project.update", projectId: "p1", archived: false });
    await Bun.sleep(60);
    expect(heard).toEqual({ pinned: false, archived: false });
    expect(vm1.marks("p1")).toEqual({ pinned: false, archived: false });
  });

  test("undone while another change sent with it still waits for the VM stays undone", async () => {
    const vm1 = projectVm(true, "p1");
    const { hub, update, row, shown, connect } = setup({ vm1 });
    await connect("vm1");
    Object.assign(hub.fleet, { ensure: () => Bun.sleep(30).then(() => vm1.backend) });
    const renamed = update("p1", { archived: true, title: "Renamed" });
    await update("p1", { archived: false });
    expect((await renamed).title).toBe("Renamed");
    await settle();
    expect(row("p1")?.title).toBe("Renamed");
    expect(shown("p1")).toEqual({ pinned: false, archived: false });
    expect(vm1.marks("p1")).toEqual({ pinned: false, archived: false });
  });

  test("is kept for any ID a client may pick", async () => {
    const { db, store, update } = setup({});
    store.insertProject({ id: "__proto__", url: "https://github.com/acme/odd.git", branch: "main", title: "odd", createdAt: 0 });
    await update("__proto__", { pinned: true });
    expect(setup({}, db).shown("__proto__")).toEqual({ pinned: true, archived: false });
  });

  test("stays when its primary VM comes back from an older copy of its disk", async () => {
    const vms = { vm1: projectVm(true, "p1") };
    const { update, shown, sleep, connect } = setup(vms);
    await connect("vm1");
    await update("p1", { archived: true });
    expect(vms.vm1.marks("p1").archived).toBe(true);
    sleep("vm1");
    vms.vm1 = projectVm(true, "p1");
    await connect("vm1");
    expect(shown("p1")).toEqual({ pinned: false, archived: true });
    expect(vms.vm1.marks("p1")).toEqual({ pinned: false, archived: true });
  });

  test("works for a project without a remote while its VM sleeps, and goes with the project", async () => {
    const vm1 = projectVm(true, "p1", "notes");
    const { hub, ask, update, shown, sleep, connect, woken } = setup({ vm1 });
    await connect("vm1");
    sleep("vm1");
    expect(await update("notes", { archived: true })).toMatchObject({ id: "notes", archivedAt: expect.any(String), deletedAt: null });
    expect(shown("notes")).toEqual({ pinned: false, archived: true });
    expect(woken).toEqual([]);
    await connect("vm1");
    expect(vm1.marks("notes")).toEqual({ pinned: false, archived: true });
    await ask("projects.mutate", { type: "project.delete", commandId: "d1", projectId: "notes" });
    expect(hub.settings.get("projectMarks")).toEqual({});
  });

  test("an archived repository can be removed, and cloning it again brings it back", async () => {
    const vm1 = projectVm(true, "p1");
    const vm2 = projectVm(true, "p1");
    const { hub, store, ask, update, shown, connect } = setup({ vm1, vm2 });
    await connect("vm1");
    await connect("vm2");
    await update("p1", { archived: true, pinned: true });
    expect(await ask("projectClone.start", { remoteUrl: "https://github.com/acme/p1" })).toMatchObject({ projectId: "p1" });
    await settle();
    expect(shown("p1")).toEqual({ pinned: true, archived: false });
    expect(vm2.marks("p1")).toEqual({ pinned: true, archived: false });

    await update("p1", { archived: true });
    await ask("projects.mutate", { type: "project.delete", commandId: "d1", projectId: "p1" });
    expect(store.project("p1")).toBeNull();
    expect(hub.shell().projects?.map(({ id }) => id)).toEqual(["p2"]);
    expect(hub.settings.get("projectMarks")).toEqual({});
  });
});
