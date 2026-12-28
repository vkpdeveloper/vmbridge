import { EventEmitter } from "node:events";
import { describe, expect, test } from "bun:test";
import { openDatabase } from "../src/bun/sqlite.ts";
import type { Fleet } from "../src/fleet.ts";
import { Hub } from "../src/gateway/hub.ts";
import { Rpc, type RpcClient } from "../src/gateway/rpc.ts";
import type { Row, ShellItem, Wire } from "../src/gateway/types.ts";
import { Settings } from "../src/settings.ts";
import { Store } from "../src/store.ts";
import type { Traffic } from "../src/traffic.ts";
import { T3Rejected, type Backend } from "../src/vm/backend.ts";
import { testEncryption } from "./key.ts";

const traffic = { record: () => {} } as unknown as Traffic;

const blue = { id: "g1", name: "Checkout", icon: { kind: "lucide", name: "rocket", color: "blue" } };
const red = { ...blue, icon: { ...blue.icon, color: "red" } };

/**
 * A VM's T3 server with one thread. It answers settings and group changes as T3 does (`dispatchThreadMutation` in T3's
 * `Orchestrator.ts`): an older one drops the setting, and one with the setting off refuses the command.
 */
function groupVm(threadId: string, release: "current" | "older" = "current") {
  const current = release === "current";
  const vm = {
    capabilities: (current ? { threadGroups: true } : {}) as Wire,
    settings: (current ? { threadGroupsEnabled: false } : {}) as Wire,
    thread: { id: threadId, title: threadId, updatedAt: "2026-12-01T00:00:00.000Z" } as Row,
    /** Settings patches and commands, in the order the VM got them. */
    received: [] as Wire[],
    /** A settings patch waits for this before it applies. */
    saving: undefined as Promise<void> | undefined,
  };
  // Far from VM Bridge's own, as on a VM in use.
  let sequence = 5000;
  let shell: (frame: Wire) => void = () => {};
  const push = (item: Wire) => shell({ _tag: "Chunk", values: [item] });
  const call = async (tag: string, payload: Wire) => {
    if (tag === "server.getConfig") {
      const environment = { environmentId: `env-${threadId}`, orchestrationProtocolVersion: 2, capabilities: vm.capabilities };
      return { environment, settings: { ...vm.settings }, providers: [] };
    }
    if (tag === "server.updateSettings") {
      const patch = payload.patch as Wire;
      vm.received.push(patch);
      await vm.saving;
      for (const [key, value] of Object.entries(patch)) if (key in vm.settings) vm.settings[key] = value;
      return { ...vm.settings };
    }
    if (tag !== "orchestration.dispatchCommand") return null;
    vm.received.push(payload);
    if (payload.type !== "thread.group.set") return { sequence };
    const group = vm.thread.group as Wire | null | undefined;
    const expected = payload.expectedGroup as Wire | null | undefined;
    const moved = expected !== undefined && (expected?.id !== group?.id || expected?.name !== group?.name);
    if (!vm.settings.threadGroupsEnabled || moved) throw new T3Rejected(tag, threadId);
    vm.thread = { ...vm.thread, group: payload.group };
    sequence++;
    push({ kind: "thread.updated", location: "active", sequence, thread: vm.thread });
    return { sequence };
  };
  const backend = {
    call,
    request: (tag: string, payload: Wire, handler: (frame: Wire) => void) => {
      if (tag === "orchestration.subscribeShell") {
        shell = handler;
        push({ kind: "snapshot", snapshot: { snapshotSequence: sequence, projects: [], threads: [vm.thread], archivedThreads: [] } });
      }
      if (tag === "orchestration.dispatchCommand") {
        call(tag, payload).then(
          (value) => handler({ _tag: "Exit", exit: { _tag: "Success", value } }),
          (error: Error) => handler({ _tag: "Exit", exit: { _tag: "Failure", cause: [{ _tag: "Fail", error: { message: error.message } }] } }),
        );
      }
      return () => {};
    },
  } as unknown as Backend;
  return Object.assign(vm, { backend, groups: () => vm.received.filter((entry) => entry.type === "thread.group.set").map((entry) => entry.group) });
}

/** vm1 and vm2, each with the thread of the T3 given for it. Both sleep until `wake`. */
function setup(vms: Record<string, ReturnType<typeof groupVm>>) {
  const store = new Store(openDatabase(":memory:"), testEncryption);
  for (const id of Object.keys(vms)) store.insertVm({ id, provider: "boxd", name: id, size: "2x8", state: "ready", createdAt: 0 });
  const awake = new Map<string, Backend>();
  const woken: string[] = [];
  const fleet = Object.assign(new EventEmitter(), {
    backend: (id: string) => awake.get(id),
    connected: () => [...awake.keys()],
    touch: () => {},
    lease: () => () => {},
    machineAway: () => false,
    refusal: () => null,
    ensure: async (id: string) => (woken.push(id), awake.get(id)),
  }) as unknown as Fleet;
  const hub = new Hub(store, new Settings(store.db), fleet, traffic, { get: () => null, lastDisk: () => null });
  const rpc = new Rpc(hub, {} as never, {} as never, traffic, () => false);
  const wake = async (id: string) => {
    await fleet.onConnect(id, vms[id]!.backend);
    awake.set(id, vms[id]!.backend);
    store.updateVm(id, { state: "ready" });
    fleet.emit("awake", id);
    await Bun.sleep(0);
  };
  const sleep = (id: string) => {
    awake.delete(id);
    store.updateVm(id, { state: "sleeping" });
    fleet.emit("offline", id);
  };
  const sent: Wire[] = [];
  const client: RpcClient = { clientId: "c1", cancels: new Map(), send: (frame) => sent.push(frame as Wire), open: () => true };
  let requests = 0;
  const call = async (tag: string, payload: Wire) => {
    const id = ++requests;
    await rpc.handle(client, { _tag: "Request", id, tag, payload });
    await Bun.sleep(0);
    return sent.find((frame) => frame.requestId === id && frame._tag === "Exit")?.exit as Wire;
  };
  const enable = () => call("server.updateSettings", { patch: { threadGroupsEnabled: true } });
  /** What T3 clients send for each thread they group, recolor or take out of a group. */
  const setGroup = (threadId: string, group: Wire | null, expectedGroup: Wire | null) =>
    call("orchestration.dispatchCommand", { type: "thread.group.set", commandId: crypto.randomUUID(), threadId, group, expectedGroup });
  const shown = () => Object.fromEntries((hub.shell().threads ?? []).map((thread) => [thread.id, thread.group ?? null]));
  const rename = (threadId: string, title: string) => call("orchestration.dispatchCommand", { type: "thread.metadata.update", commandId: crypto.randomUUID(), threadId, title });
  return { store, hub, rpc, woken, wake, sleep, call, enable, setGroup, rename, shown };
}

const refusal = (exit: Wire) => ((exit.cause as Wire[])[0]!.error as Wire).message;

describe("the Thread groups setting", () => {
  test("it is saved for every VM, offered while any VM has it, and never sent to a T3 without it", async () => {
    const vm1 = groupVm("a");
    const vm2 = groupVm("b", "older");
    const { hub, wake, sleep, call, enable } = setup({ vm1, vm2 });
    // The older VM reports first, so VM Bridge checks the setting against a T3 that does not have it.
    await wake("vm2");
    expect(hub.descriptor().capabilities).not.toHaveProperty("threadGroups");
    await wake("vm1");
    expect(hub.descriptor().capabilities).toMatchObject({ threadGroups: true });

    expect((await call("server.updateSettings", { patch: { threadGroupsEnabled: "yes" } }))._tag).toBe("Failure");
    expect(await enable()).toMatchObject({ _tag: "Success", value: { threadGroupsEnabled: true } });
    await Bun.sleep(0);
    expect(hub.config().settings).toMatchObject({ threadGroupsEnabled: true });
    expect(vm1.settings.threadGroupsEnabled).toBe(true);
    expect(vm2.received).toEqual([]);

    // It wakes on a T3 release that has the setting.
    sleep("vm2");
    Object.assign(vm2, { capabilities: { threadGroups: true }, settings: { threadGroupsEnabled: false } });
    await wake("vm2");
    expect(vm2.received).toEqual([{ threadGroupsEnabled: true }]);
    hub.close();
  });
});

describe("a group with threads on two VMs", () => {
  test("grouping, recoloring, renaming and ungrouping reach each thread's own VM, and clients see every field", async () => {
    const vm1 = groupVm("a");
    const vm2 = groupVm("b");
    const { hub, rpc, woken, wake, enable, setGroup, shown } = setup({ vm1, vm2 });
    await wake("vm1");
    await wake("vm2");
    await enable();
    await Bun.sleep(0);
    const items: ShellItem[] = [];
    const follower: RpcClient = { clientId: "c2", cancels: new Map(), send: (frame) => items.push(...((frame as Wire).values as ShellItem[])), open: () => true };
    await rpc.handle(follower, { _tag: "Request", id: 1, tag: "orchestration.subscribeShell", payload: { acceptShellDeltas: true } });

    for (const [group, expected] of [[blue, null], [red, blue], [{ ...red, name: "Payments" }, red]] as const) {
      const exits = await Promise.all([setGroup("a", group, expected), setGroup("b", group, expected)]);
      // The sequence is one clients see the change at, or they would keep showing their own guess.
      for (const exit of exits) expect((exit.value as Wire).sequence).toBeLessThanOrEqual(hub.shell().snapshotSequence!);
      expect(shown()).toEqual({ a: group, b: group });
      await Bun.sleep(0);
      expect([vm1.thread.group, vm2.thread.group]).toEqual([group, group]);
    }
    const payments = { ...red, name: "Payments" };
    await Bun.sleep(600);
    expect(items.filter((item) => item.kind === "thread.updated").map((item) => item.thread?.group)).toContainEqual(payments);

    // One thread leaves; the other VM hears nothing of it.
    await setGroup("b", null, payments);
    await Bun.sleep(0);
    expect(shown()).toEqual({ a: payments, b: null });
    expect(vm1.groups()).toEqual([blue, red, payments]);
    expect(vm2.groups()).toEqual([blue, red, payments, null]);
    expect(woken).toEqual([]);
    hub.close();
  });

  test("a recolor shows at once on a sleeping member without waking it, and reaches it when it wakes", async () => {
    const vm1 = groupVm("a");
    const vm2 = groupVm("b");
    const { store, hub, woken, wake, sleep, enable, setGroup, shown } = setup({ vm1, vm2 });
    await wake("vm1");
    await wake("vm2");
    sleep("vm2");
    // Turned on while vm2 sleeps, so it has to get the setting before the group.
    await enable();
    await Bun.sleep(0);
    for (const [group, expected] of [[blue, null], [red, blue]] as const) {
      expect((await setGroup("a", group, expected))._tag).toBe("Success");
      expect((await setGroup("b", group, expected))._tag).toBe("Success");
    }
    expect(shown()).toEqual({ a: red, b: red });
    expect(woken).toEqual([]);
    expect(vm2.received).toEqual([]);

    await wake("vm2");
    await Bun.sleep(0);
    expect(vm2.received[0]).toEqual({ threadGroupsEnabled: true });
    expect(vm2.groups()).toEqual([blue, red]);
    expect(vm2.thread.group).toEqual(red);
    expect(shown()).toEqual({ a: red, b: red });
    expect(store.heldCommands("vm2")).toEqual([]);
    hub.close();
  });

  test("a change made against a group the thread has left is refused as T3 refuses it, also on a sleeping VM", async () => {
    const vm1 = groupVm("a");
    const { store, hub, wake, sleep, enable, setGroup, shown } = setup({ vm1 });
    await wake("vm1");
    await enable();
    sleep("vm1");
    const other = { id: "g2", name: "Search" };
    await setGroup("a", other, null);
    // T3's web client looks for these words.
    expect(refusal(await setGroup("a", red, blue))).toBe("The thread group changed. Review its membership and try again.");
    expect(shown()).toEqual({ a: other });
    expect(store.heldCommands("vm1")).toHaveLength(1);
    hub.close();
  });

  test("a thread on a VM whose T3 has no groups is refused with the reason, and the others still join", async () => {
    const vm1 = groupVm("a");
    const vm2 = groupVm("b", "older");
    const { store, hub, wake, sleep, enable, setGroup, shown } = setup({ vm1, vm2 });
    await wake("vm1");
    await wake("vm2");
    await enable();
    sleep("vm2");
    const [joined, refused] = await Promise.all([setGroup("a", blue, null), setGroup("b", blue, null)]);
    expect(joined._tag).toBe("Success");
    expect(refusal(refused)).toBe("This thread's VM runs a T3 release without thread groups.");
    expect(shown()).toEqual({ a: blue, b: null });
    expect(store.heldCommands("vm2")).toEqual([]);
    hub.close();
  });

  test("a group made right after turning the setting on waits for the VM to have it", async () => {
    const vm1 = groupVm("a");
    const { hub, wake, enable, setGroup, rename } = setup({ vm1 });
    await wake("vm1");
    let saved = () => {};
    vm1.saving = new Promise((resolve) => (saved = resolve));
    await enable();
    await setGroup("a", blue, null);
    await Bun.sleep(0);
    expect(vm1.groups()).toEqual([]);
    // Only the group waits: what follows it, such as a message, does not.
    expect((await rename("a", "Renamed"))._tag).toBe("Success");
    await Bun.sleep(5);
    expect(vm1.received.map((item) => item.type)).toContain("thread.metadata.update");
    expect(vm1.groups()).toEqual([]);
    saved();
    await Bun.sleep(5);
    expect(vm1.thread.group).toEqual(blue);
    hub.close();
  });

  test("a group stays when the VM could not save the setting, and reaches it after the next save that works", async () => {
    const vm1 = groupVm("a");
    const { store, hub, wake, call, enable, setGroup, shown } = setup({ vm1 });
    await wake("vm1");
    vm1.saving = Promise.reject(new Error("timed out"));
    vm1.saving.catch(() => {});
    await enable();
    expect((await setGroup("a", blue, null))._tag).toBe("Success");
    await Bun.sleep(5);
    expect(vm1.groups()).toEqual([]);
    expect(shown()).toEqual({ a: blue });

    vm1.saving = undefined;
    await call("server.updateSettings", { patch: { threadGroupsEnabled: true } });
    await Bun.sleep(5);
    expect(vm1.thread.group).toEqual(blue);
    expect(store.heldCommands("vm1")).toEqual([]);
    hub.close();
  });

  test("a group is refused in T3's words while the setting is off, also for a VM that still has it on", async () => {
    const vm1 = groupVm("a");
    const { store, hub, wake, sleep, call, enable, setGroup, shown } = setup({ vm1 });
    await wake("vm1");
    const off = "Thread groups is off on this machine. Turn it on in its Settings → Labs.";
    expect(refusal(await setGroup("a", blue, null))).toBe(off);
    await enable();
    await Bun.sleep(0);
    sleep("vm1");
    await call("server.updateSettings", { patch: { threadGroupsEnabled: false } });
    expect(vm1.settings.threadGroupsEnabled).toBe(true);
    expect(refusal(await setGroup("a", blue, null))).toBe(off);
    expect(shown()).toEqual({ a: null });
    expect(store.heldCommands("vm1")).toEqual([]);
    hub.close();
  });
});
