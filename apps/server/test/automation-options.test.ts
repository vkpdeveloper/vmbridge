import { EventEmitter } from "node:events";
import { afterEach, describe, expect, test } from "bun:test";
import { openDatabase } from "../src/bun/sqlite.ts";
import type { Fleet } from "../src/fleet.ts";
import { Hub } from "../src/gateway/hub.ts";
import { Rpc, type RpcClient } from "../src/gateway/rpc.ts";
import type { Shell, Wire } from "../src/gateway/types.ts";
import { Settings } from "../src/settings.ts";
import { Store, type OwnVm } from "../src/store.ts";
import type { Traffic } from "../src/traffic.ts";
import type { Backend, Frame } from "../src/vm/backend.ts";
import { testEncryption } from "./key.ts";

const minute = 60_000;
const options = { oneTimeSchedules: true, scheduledTaskThreadModes: true, scheduledTaskSendMode: true, scheduledTaskGateScripts: true };
const traffic = { record: () => {}, refused: () => {} } as unknown as Traffic;
const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((clean) => clean()));

/** A VM's T3, which keeps the automations it is sent and streams its list after each change. */
function fakeT3(vmId: string, capabilities: Wire) {
  const saves: Wire[] = [];
  let tasks: Wire[] = [];
  let tell = () => {};
  const change = (next: Wire[]) => {
    tasks = next;
    tell();
  };
  const answer = (tag: string, payload: Wire): unknown => {
    if (tag === "server.getConfig") return { environment: { orchestrationProtocolVersion: 2, environmentId: `env-${vmId}`, capabilities }, providers: [], settings: {} };
    if (tag !== "scheduledTasks.upsert") return {};
    saves.push(payload);
    const { requireExisting: _, ...input } = payload;
    const schedule = input.schedule as Wire;
    const task = { id: `${vmId}-task`, nextRunAt: schedule.type === "once" ? schedule.runAt : null, ...input };
    change([...tasks.filter((entry) => entry.id !== task.id), task]);
    return { task };
  };
  const backend = {
    open: true,
    call: async (tag: string, payload: Wire) => answer(tag, payload),
    json: async () => ({}),
    request(tag: string, payload: Wire, handler: (frame: Frame) => void) {
      if (tag === "scheduledTasks.subscribe") {
        tell = () => handler({ _tag: "Chunk", values: [{ tasks, timeZone: "UTC" }] });
        tell();
      } else if (!/subscribe/i.test(tag)) queueMicrotask(() => handler({ _tag: "Exit", exit: { _tag: "Success", value: answer(tag, payload) } }));
      return () => {};
    },
  } as unknown as Backend;
  return { backend, saves, tasks: () => tasks, change };
}

/** Project p1 on both VMs, vm1 its primary and kept to `own`, with thread tN on vmN. Every VM sleeps, having connected once before. */
async function setup(capabilities: Record<"vm1" | "vm2", Wire> = { vm1: options, vm2: options }, own?: OwnVm) {
  const store = new Store(openDatabase(":memory:"), testEncryption);
  const t3 = { vm1: fakeT3("vm1", capabilities.vm1), vm2: fakeT3("vm2", capabilities.vm2) };
  store.insertProject({ id: "p1", url: "https://github.com/acme/app.git", branch: "main", title: "app", createdAt: 0 });
  for (const vmId of ["vm1", "vm2"] as const) {
    store.insertVm({ id: vmId, provider: "boxd", name: vmId, size: "2x8", state: "sleeping", createdAt: 0, ...(vmId === "vm1" && own && { own }) });
    store.addProjectVm("p1", vmId);
    store.setCheckout("p1", vmId, "/workspace/app");
    store.setThreadVm(`t${vmId.at(-1)}`, vmId);
    const shell: Shell = { projects: [], threads: [{ id: `t${vmId.at(-1)}`, projectId: "p1" }], archivedThreads: [] };
    store.saveSnapshot(vmId, "shell", shell);
  }
  const awake = new Set<string>();
  const woken: string[] = [];
  /** VM Bridge on this database, as after a start. */
  const open = () => {
    const fleet: Fleet = Object.assign(new EventEmitter(), {
      backend: (id: "vm1" | "vm2") => (awake.has(id) ? t3[id].backend : undefined),
      ensure: async (id: "vm1" | "vm2") => {
        if (!awake.has(id)) {
          woken.push(id);
          await fleet.onConnect(id, t3[id].backend);
          awake.add(id);
          store.updateVm(id, { state: "ready" });
        }
        return t3[id].backend;
      },
      place: async () => "vm1",
      lease: () => () => {},
      fetchRef: async () => {},
      connected: () => [],
      refusal: () => null,
      reserved: () => null,
      leased: () => false,
      machineAway: () => false,
      waitingForMachine: () => false,
      idleMinutes: () => 5,
      shareCredentials: async () => {},
    }) as unknown as Fleet;
    const settings = new Settings(store.db);
    const hub = new Hub(store, settings, fleet, traffic, { get: () => null, lastDisk: () => null });
    cleanups.push(() => hub.close());
    const rpc = new Rpc(hub, { requireReady: () => {} } as never, {} as never, traffic, () => false);
    /** The answer to one request, or the first value of a stream. */
    const ask = async (tag: string, payload: Wire = {}) => {
      const sent: Wire[] = [];
      const client: RpcClient = { clientId: "c1", cancels: new Map(), send: (frame) => sent.push(frame as Wire), open: () => true };
      await rpc.handle(client, { _tag: "Request", id: 1, tag, payload });
      for (let i = 0; i < 100 && !sent.length; i++) await Bun.sleep(1);
      const exit = sent[0]?.exit as Wire | undefined;
      return { value: (exit?.value ?? (sent[0]?.values as Wire[] | undefined)?.[0]) as Wire, error: ((exit?.cause as Wire[] | undefined)?.[0] as Wire | undefined)?.error as Wire | undefined };
    };
    return { hub, settings, fleet, ask };
  };
  const sleep = (at = Date.now()) => {
    for (const id of awake) store.updateVm(id, { state: "sleeping", lastSleptAt: at });
    awake.clear();
    woken.length = 0;
  };
  const first = open();
  for (const id of ["vm1", "vm2"]) await first.fleet.ensure(id);
  sleep();
  return { store, t3, woken, sleep, open, ...first };
}

/** What a client sends for a new automation, with every option as it is when nobody touched it. */
const plain = (change: Wire = {}) => ({
  title: "Check the build",
  prompt: "Is main green?",
  enabled: true,
  projectId: "p1",
  schedule: { type: "interval", everyMs: 60 * minute },
  threadId: null,
  threadMode: "new_thread",
  gateScript: null,
  workspaceStrategy: { type: "root" },
  modelSelection: { instanceId: "codex", model: "gpt" },
  runtimeMode: "full-access",
  interactionMode: "default",
  ...change,
});
const runAt = new Date(Date.now() + 3 * 60 * minute).toISOString();
const chosen = { schedule: { type: "once", runAt }, threadId: "t2", threadMode: "continue", sendMode: "auto", gateScript: "cd /projects/p1/app && ./changed.sh" };

describe("T3's newer automation options", () => {
  test("show while any VM's T3 has them", async () => {
    const shown = async (vm1: Wire, vm2: Wire) => (await setup({ vm1, vm2 })).hub.descriptor().capabilities as Wire;
    expect(await shown({}, options)).toMatchObject(options);
    const none = await shown({}, {});
    for (const option of Object.keys(options)) expect(none).not.toHaveProperty(option);
  });

  test("reach the VM with the thread to continue, and show for every VM while they sleep and after a restart", async () => {
    const { ask, t3, woken, sleep, open } = await setup();
    // On vm2, though new automations of its project go to vm1.
    const { value } = await ask("scheduledTasks.upsert", plain(chosen));
    expect(woken).toEqual(["vm2"]);
    expect(t3.vm2.saves).toEqual([plain(chosen)]);
    expect(value.task).toMatchObject(chosen);

    const fresh = { threadMode: "fresh_session", gateScript: "test -f go" };
    await ask("scheduledTasks.upsert", plain(fresh));
    expect(t3.vm1.saves).toEqual([plain(fresh)]);

    sleep();
    const { value: list } = await open().ask("scheduledTasks.subscribe");
    expect(list.tasks).toEqual([expect.objectContaining({ id: "vm1-task", ...fresh }), expect.objectContaining({ id: "vm2-task", nextRunAt: runAt, ...chosen })]);
    expect(woken).toEqual([]);
  });

  test("a new automation in a worktree goes to the VM that has it", async () => {
    const { ask, t3 } = await setup();
    await ask("scheduledTasks.upsert", plain({ workspaceStrategy: { type: "existing_worktree", worktreePath: "/vms/vm2/workspace/wt/fix" } }));
    expect(t3.vm1.saves).toEqual([]);
    expect(t3.vm2.saves).toMatchObject([{ workspaceStrategy: { type: "existing_worktree", worktreePath: "/workspace/wt/fix" } }]);
  });

  test("a new automation starts no threads on a VM its repository may no longer use, but can go on in one there", async () => {
    const separate = { github: false, agent: null };
    const { ask, t3, woken, settings } = await setup(undefined, { repo: "acme/app", separate });
    settings.set("repoRules", [{ repo: "acme/app", provider: null, size: null, separate }]);
    const worktree = { workspaceStrategy: { type: "existing_worktree", worktreePath: "/vms/vm2/workspace/wt/fix" } };
    const { error } = await ask("scheduledTasks.upsert", plain(worktree));
    expect(error).toEqual({ _tag: "ScheduledTaskError", message: "New automations of app cannot run on vm2. Use a new worktree instead." });
    // T3 leaves the thread out of one that starts a new thread for every run, so it does not pick the VM either.
    await ask("scheduledTasks.upsert", plain({ threadId: "t2", threadMode: "new_thread" }));
    expect(woken).toEqual(["vm1"]);
    expect(t3.vm2.saves).toEqual([]);

    await ask("scheduledTasks.upsert", plain({ threadId: "t2", threadMode: "continue" }));
    expect(t3.vm2.saves).toMatchObject([{ threadId: "t2", threadMode: "continue" }]);
  });

  test("an edit stays on the automation's VM, which cannot continue a thread of another", async () => {
    const { ask, t3, woken, sleep, store } = await setup();
    await ask("scheduledTasks.upsert", plain({ threadId: "t2", threadMode: "continue" }));
    sleep();
    const edit = (change: Wire) => ask("scheduledTasks.upsert", plain({ id: "vm2-task", requireExisting: true, ...change }));

    const { error } = await edit({ threadId: "t1", threadMode: "continue" });
    expect(error).toEqual({ _tag: "ScheduledTaskError", taskId: "vm2-task", message: "This automation runs on another VM than that thread, so it cannot continue it. Make a new automation for that thread." });
    expect(woken).toEqual([]);

    const unbound = { threadMode: "new_thread", unbindThread: true, gateScript: "test -f go", schedule: { type: "once", runAt } };
    expect((await edit(unbound)).value.task).toMatchObject(unbound);
    expect(woken).toEqual(["vm2"]);

    // Its own thread moved to another VM since: the automation can still be turned off.
    await edit({ threadId: "t2", threadMode: "continue" });
    store.setThreadVm("t2", "vm1");
    expect((await edit({ threadId: "t2", threadMode: "continue", enabled: false })).error).toBeUndefined();
    expect(t3.vm2.saves).toHaveLength(4);
    expect(t3.vm1.saves).toEqual([]);
  });

  test("are refused on a VM whose older T3 would drop them, which still saves what it can do", async () => {
    const { ask, t3 } = await setup({ vm1: { oneTimeSchedules: true }, vm2: options });
    const release = "This automation's VM runs a T3 release";
    const lost: [Wire, string][] = [
      [{ threadMode: "fresh_session", threadId: "t1" }, `${release} that cannot keep one thread for every run.`],
      [{ threadMode: "continue" }, `${release} that cannot keep one thread for every run.`],
      [{ threadMode: "new_thread", unbindThread: true }, `${release} that cannot keep one thread for every run.`],
      // It would go on in the thread, where a newer one leaves it alone.
      [{ threadMode: "new_thread", threadId: "t1" }, `${release} that cannot keep one thread for every run.`],
      [{ threadMode: "continue", threadId: "t1", sendMode: "auto" }, `${release} that cannot change how automations deliver their prompt.`],
      // It has one-time schedules, but not the script that comes with this one.
      [{ schedule: { type: "once", runAt }, gateScript: "test -f go" }, `${release} without gate scripts.`],
    ];
    for (const [change, message] of lost) expect((await ask("scheduledTasks.upsert", plain(change))).error).toEqual({ _tag: "ScheduledTaskError", message });
    expect(t3.vm1.saves).toEqual([]);

    const kept = [plain(), plain({ sendMode: "queue" }), plain({ threadId: "t1", threadMode: "continue" }), plain({ schedule: { type: "once", runAt } })];
    for (const payload of kept) expect((await ask("scheduledTasks.upsert", payload)).error).toBeUndefined();
    expect(t3.vm1.saves).toEqual(kept);

    const oldest = await setup({ vm1: {}, vm2: options });
    const { error } = await oldest.ask("scheduledTasks.upsert", plain({ schedule: { type: "once", runAt } }));
    expect(error?.message).toBe(`${release} without one-time schedules.`);
  });

  test.each<[string, (task: Wire) => Wire[]]>([
    // T3 deletes a one-time task that succeeded, and leaves a failed one without a next run.
    ["done", () => []],
    ["failed", (task) => [{ ...task, nextRunAt: null, lastRunStatus: "failed" }]],
    ["not reported back before the VM slept", (task) => [task]],
  ])("a one-time automation wakes its VM shortly before it runs, and not again once it is %s", async (_, ran) => {
    const { ask, hub, t3, woken, sleep, open } = await setup();
    await ask("scheduledTasks.upsert", plain(chosen));
    sleep();
    const at = Date.parse(runAt);
    await hub.sweep(at - 10 * minute);
    expect(woken).toEqual([]);
    await hub.sweep(at - minute);
    expect(woken).toEqual(["vm2"]);
    await Bun.sleep(1);

    t3.vm2.change(ran(t3.vm2.tasks()[0]!));
    sleep(at + 5 * minute);
    for (const bridge of [hub, open().hub]) for (const later of [6, 60, 24 * 60]) await bridge.sweep(at + later * minute);
    expect(woken).toEqual([]);
  });
});
