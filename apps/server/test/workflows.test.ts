import { Database } from "bun:sqlite";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import type { DeviceAccess } from "@vmbridge/contracts";
import { openDatabase } from "../src/bun/sqlite.ts";
import type { Fleet } from "../src/fleet.ts";
import { Hub } from "../src/gateway/hub.ts";
import { Rpc, type RpcClient } from "../src/gateway/rpc.ts";
import { runningOn } from "../src/gateway/sleep.ts";
import type { Wire } from "../src/gateway/types.ts";
import type { Box } from "../src/providers/index.ts";
import { Settings } from "../src/settings.ts";
import { Store } from "../src/store.ts";
import type { Traffic } from "../src/traffic.ts";
import type { Backend, Frame } from "../src/vm/backend.ts";
import { root } from "../src/vm/runtime.ts";
import { readWorkflowNeeds, type WorkflowNeeds } from "../src/vm/workflows.ts";
import { testEncryption } from "./key.ts";

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;
/** Moves the clock on, for VM Bridge too. */
const pass = (ms: number) => setSystemTime(new Date(Date.now() + ms));
const cleanups: (() => unknown)[] = [];
afterEach(() => {
  setSystemTime();
  for (const clean of cleanups.splice(0).reverse()) clean();
});

const run = (runId: string, more: Wire = {}) => ({
  runId, workflow: "triage", version: 1, title: runId, status: "completed", detail: null, result: null, pauses: 0, retired: false, resumesAt: null,
  parentRunId: null, parentStep: null, startedAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z", endedAt: "2026-12-01T00:00:00.000Z", ...more,
});
const question = (runId: string, askedAt: string) => ({ runId, name: "ship", request: { title: "Ship it?" }, askedAt, thread: null });
const idle: WorkflowNeeds = { running: [], times: [], polls: [], hooks: [] };

/** One VM's T3, with its own files and runs. */
function fakeT3(vmId: string, { served = true } = {}) {
  const files = new Map<string, string>();
  const state = {
    files,
    list: { workflows: [] as Wire[], runs: [] as Wire[], questions: [] as Wire[] },
    counts: { needsYou: 0, active: 0, total: 0 },
    details: {} as Record<string, Wire>,
    needs: idle,
    revision: 1,
    shell: { projects: [] as Wire[], threads: [] as Wire[], archivedThreads: [] },
    asked: [] as { tag: string; payload: Wire }[],
    failing: false,
    /** Its database cannot be read. */
    unreadable: false,
  };
  let follow: ((frame: Frame) => void) | undefined;
  let count: ((frame: Frame) => void) | undefined;
  const whole = () => ({ ...state.list, definition: { revision: state.revision, problem: null } });
  const answer = (tag: string, payload: Wire): unknown => {
    state.asked.push({ tag, payload });
    if (state.failing) throw new Error("broken");
    if (tag === "server.getConfig") {
      return { environment: { orchestrationProtocolVersion: 2, environmentId: `env-${vmId}`, capabilities: {} }, providers: [], settings: served ? { workflowsEnabled: true } : {} };
    }
    if (tag === "workflows.getDefinition") {
      const list = [...files].map(([name, source]) => ({ name, source, workflows: [], problems: [] }));
      return { directory: "/workspace/.vmbridge/t3/workflows", single: false, files: list, problems: [], revision: state.revision, problem: null };
    }
    if (tag === "workflows.saveDefinition") files.set(String(payload.name), String(payload.source));
    if (tag === "workflows.deleteDefinition") files.delete(String(payload.name));
    if (tag.endsWith("Definition")) return { changed: true, problems: [] };
    if (tag === "workflows.get") return state.details[String(payload.runId)];
    if (tag === "workflows.about") return { runs: state.list.runs, questions: state.list.questions };
    return null;
  };
  const backend = {
    open: true,
    call: async (tag: string, payload: Wire) => answer(tag, payload),
    json: async () => state.shell,
    request(tag: string, payload: Wire, handler: (frame: Frame) => void) {
      if (tag === "workflows.subscribe") {
        follow = handler;
        state.asked.push({ tag, payload });
        handler({ _tag: "Chunk", values: [whole()] });
      } else if (tag === "workflows.counts") {
        count = handler;
        handler({ _tag: "Chunk", values: [state.counts] });
      } else if (!tag.includes("ubscribe")) {
        const value = answer(tag, payload);
        const refused = tag === "workflows.get" && !value;
        queueMicrotask(() =>
          handler({ _tag: "Exit", exit: refused ? { _tag: "Failure", cause: [{ _tag: "Fail", error: { _tag: "WorkflowRequestError", message: "No such run." } }] } : { _tag: "Success", value } }),
        );
      }
      return () => {};
    },
  } as unknown as Backend;
  const box = { provider: "boxd", run: async () => ({ ok: !state.unreadable, exitCode: Number(state.unreadable), stdout: JSON.stringify(state.needs), stderr: "no such column" }) } as unknown as Box;
  return {
    ...state,
    state,
    backend,
    box,
    /** The files loaded again, which T3 tells with a whole list. */
    reload: () => {
      state.revision++;
      follow?.({ _tag: "Chunk", values: [whole()] });
    },
    change: (change: Wire) => follow?.({ _tag: "Chunk", values: [{ _tag: "changed", runs: [], removed: [], questions: [], closed: [], ...change }] }),
    count: () => count?.({ _tag: "Chunk", values: [state.counts] }),
  };
}

/** vm1 is the home VM and holds project p1, vm2 holds p2. `start` opens VM Bridge again on the same database. */
function setup(t3s: Record<string, ReturnType<typeof fakeT3>>, vmName = (n: number) => `box-${n}`) {
  const store = new Store(openDatabase(":memory:"), testEncryption);
  Object.keys(t3s).forEach((vmId, index) => {
    const n = index + 1;
    store.insertVm({ id: vmId, provider: "boxd", name: vmName(n), size: "2x8", state: "sleeping", createdAt: n });
    store.insertProject({ id: `p${n}`, url: `https://github.com/acme/app${n}.git`, branch: null, title: `app${n}`, createdAt: 0 });
    store.addProjectVm(`p${n}`, vmId);
    store.setCheckout(`p${n}`, vmId, `/workspace/app${n}`);
  });
  const settings = new Settings(store.db);
  settings.set("t3Settings", { workflowsEnabled: true });
  const woken: string[] = [];
  const slept: string[] = [];
  const restarted: string[] = [];
  const control = { refusal: null as string | null, early: true, stale: false, sleepMs: 0 };

  const start = () => {
    const awake = new Map<string, Backend>();
    const connect = async (id: string) => {
      const { backend } = t3s[id]!;
      await fleet.onConnect(id, backend);
      awake.set(id, backend);
      store.updateVm(id, { state: "ready", lastConnectedAt: Date.now() });
      fleet.emit("awake", id);
      return backend;
    };
    const fleet: Fleet = Object.assign(new EventEmitter(), {
      onConnect: async () => {},
      backend: (id: string) => awake.get(id),
      box: (id: string) => (awake.has(id) ? t3s[id]!.box : undefined),
      connected: () => [...awake.keys()],
      ensure: async (id: string) => {
        const live = awake.get(id);
        if (live) return live;
        if (control.refusal) throw new Error(control.refusal);
        woken.push(id);
        return connect(id);
      },
      lease: (id: string, { touch = true } = {}) => {
        if (touch) fleet.touch(id);
        return () => {};
      },
      leased: () => false,
      place: async (projectId: string) => store.project(projectId)!.vms[0]!.vmId,
      any: async () => "vm1",
      touch: (id: string, at = Date.now()) => store.updateVm(id, { lastActivityAt: at }),
      keepAlive: async () => {},
      moving: () => null,
      reserved: () => null,
      ending: async () => false,
      atRisk: async () => false,
      stale: () => control.stale,
      restart: async (id: string, idle: (backend: Backend) => Promise<boolean>) => {
        if (await idle(awake.get(id)!)) restarted.push(id);
      },
      t3Update: () => null,
      waitingForMachine: () => false,
      writingCredentials: () => false,
      shareCredentials: async () => {},
      openCodeBusy: async () => false,
      idleMinutes: () => 5,
      temporary: () => false,
      checkMoving: () => {},
      machineReady: () => true,
      sleep: async (id: string, settled?: (backend: Backend) => Promise<boolean>) => {
        if (settled && !(await settled(awake.get(id)!))) return false;
        awake.delete(id);
        slept.push(id);
        store.updateVm(id, { state: "sleeping" });
        fleet.emit("offline", id);
        await Bun.sleep(control.sleepMs);
        store.updateVm(id, { lastSleptAt: Date.now() });
        return true;
      },
    }) as unknown as Fleet;
    /** The provider paused the VM, so nothing could be asked first. */
    const drop = (id: string) => {
      awake.delete(id);
      store.updateVm(id, { state: "sleeping", lastSleptAt: Date.now() });
      fleet.emit("offline", id);
    };
    const recorded: Parameters<Traffic["record"]>[0][] = [];
    const traffic = { record: (event: (typeof recorded)[number]) => void recorded.push(event), problems: () => ({ vms: new Map() }) } as unknown as Traffic;
    const hub = new Hub(store, settings, fleet, traffic, { get: () => null, lastDisk: () => null }, { refusal: () => control.refusal, notice: () => null, allowsEarlyWake: () => control.early });
    const rpc = new Rpc(hub, {} as never, {} as never, traffic, () => false);
    cleanups.push(() => hub.close());
    let id = 0;
    /** What the device got: each value of a stream, or the answer. */
    const ask = async (tag: string, payload: Wire = {}, access?: DeviceAccess) => {
      const sent: Wire[] = [];
      const client: RpcClient = { clientId: "c1", access, cancels: new Map(), send: (frame) => void sent.push(frame), open: () => true };
      await rpc.handle(client, { _tag: "Request", id: ++id, tag, payload });
      const exit = () => sent.find((frame) => frame._tag === "Exit")?.exit as Wire | undefined;
      return {
        values: () => sent.filter((frame) => frame._tag === "Chunk").flatMap((frame) => frame.values as Wire[]),
        value: exit()?.value as Wire,
        error: () => ((exit()?.cause as Wire[] | undefined)?.[0]?.error ?? (exit()?.cause as Wire[] | undefined)?.[0]) as Wire | undefined,
      };
    };
    return { hub, fleet, ask, recorded, connect, drop };
  };
  return { store, settings, woken, slept, restarted, control, start };
}

const settle = () => Bun.sleep(1);
const ids = (list: unknown) => (list as { runId: string }[]).map((entry) => entry.runId);
const names = (value: Wire) => (value.files as { name: string }[]).map((file) => file.name);

describe("workflow runs on every VM", () => {
  test("are one list, newest first, where the same run ID on two VMs is two runs", async () => {
    const vm1 = fakeT3("vm1");
    const vm2 = fakeT3("vm2");
    vm1.state.list = { workflows: [{ name: "triage", version: 1, triggers: ["every 1h"] }], runs: [run("same", { startedAt: "2026-12-01T00:00:00Z" })], questions: [question("same", "2026-12-02T00:00:00Z")] };
    vm2.state.list = {
      workflows: [{ name: "triage", version: 2, triggers: ["new issues in /workspace/app2"] }],
      runs: [run("same", { startedAt: "2026-12-03T00:00:00Z" }), run("child", { parentRunId: "same", startedAt: "2026-12-02T00:00:00Z" })],
      questions: [question("same", "2026-12-01T00:00:00Z")],
    };
    vm1.state.counts = { needsYou: 1, active: 1, total: 4 };
    vm2.state.counts = { needsYou: 1, active: 2, total: 7 };
    const { start } = setup({ vm1, vm2 });
    const { connect, ask } = start();
    await Promise.all([connect("vm1"), connect("vm2")]);

    const [list] = (await ask("workflows.subscribe", { changes: true })).values();
    expect(ids(list!.runs)).toEqual(["vm2.same", "vm2.child", "vm1.same"]);
    expect((list!.runs as Wire[])[1]!.parentRunId).toBe("vm2.same");
    expect(ids(list!.questions)).toEqual(["vm2.same", "vm1.same"]);
    // Listed once, with the folder clients know the project by.
    expect(list!.workflows).toEqual([{ name: "triage", version: 2, triggers: ["every 1h", "new issues in /projects/p2/app2"] }]);
    expect((await ask("workflows.counts")).values()).toEqual([{ needsYou: 2, active: 3, total: 11 }]);
  });

  test("reach clients as they change: only the change for a client that takes changes, the whole list for one that does not", async () => {
    const vm1 = fakeT3("vm1");
    const vm2 = fakeT3("vm2");
    vm1.state.list.runs = [run("a", { status: "running", endedAt: null })];
    vm2.state.list.runs = [run("b")];
    const { start } = setup({ vm1, vm2 });
    const { connect, ask } = start();
    await Promise.all([connect("vm1"), connect("vm2")]);
    await settle();
    const [changes, whole] = [await ask("workflows.subscribe", { changes: true }), await ask("workflows.subscribe", {})];
    vm1.change({ runs: [run("c")], removed: ["a"], questions: [question("c", "2026-12-01T00:00:00Z")], closed: [{ runId: "a", name: "ship" }] });

    expect(changes.values()).toHaveLength(2);
    expect(changes.values()[1]).toMatchObject({ _tag: "changed", removed: ["vm1.a"], closed: [{ runId: "vm1.a", name: "ship" }] });
    expect([ids(changes.values()[1]!.runs), ids(changes.values()[1]!.questions)]).toEqual([["vm1.c"], ["vm1.c"]]);
    expect(whole.values()).toHaveLength(2);
    expect(ids(whole.values()[1]!.runs).sort()).toEqual(["vm1.c", "vm2.b"]);
  });

  test("stay listed and open while their VM sleeps and after VM Bridge restarts, without waking it, and go with the VM", async () => {
    const vm1 = fakeT3("vm1");
    vm1.state.list.runs = [run("a", { status: "waiting", endedAt: null })];
    vm1.state.details = { a: { run: run("a"), steps: [{ name: "ask", threadId: null, environmentId: null, result: "a secret result" }], references: [] } };
    vm1.files.set("triage.ts", "workflow()");
    const bridge = setup({ vm1 });
    const first = bridge.start();
    await first.connect("vm1");
    await settle();
    await first.hub.sweep(Date.now() + hour);
    expect(bridge.slept).toEqual(["vm1"]);

    const { ask, fleet, hub } = bridge.start();
    const live = await ask("workflows.subscribe", { changes: true });
    expect(ids(live.values()[0]!.runs)).toEqual(["vm1.a"]);
    expect(names((await ask("workflows.getDefinition")).value)).toEqual(["triage.ts"]);
    expect((await ask("workflows.get", { runId: "vm1.a" })).value).toMatchObject({ run: { runId: "vm1.a" }, steps: [{ name: "ask" }] });
    expect(bridge.woken).toEqual([]);
    expect(JSON.stringify(bridge.store.db.all("SELECT data FROM workflow_copies"))).not.toContain("secret result");

    bridge.store.db.run("DELETE FROM vms WHERE id = 'vm1'");
    fleet.emit("offline", "vm1");
    expect(live.values().at(-1)!.runs).toEqual([]);
    expect(bridge.store.db.all("SELECT name FROM workflow_copies")).toEqual([]);
    hub.close();
  });

  test("a run with no copy wakes its VM for a device that may act, not for one that only views", async () => {
    const vm1 = fakeT3("vm1");
    vm1.state.details = { old: { run: run("old"), steps: [], references: [] } };
    const { start, woken } = setup({ vm1 });
    const { ask } = start();
    const refused = await ask("workflows.get", { runId: "vm1.old" }, { level: "view", projects: null });
    expect([refused.error()?._tag, woken]).toEqual(["WorkflowRequestError", []]);
    expect((await ask("workflows.get", { runId: "vm1.old" })).value).toMatchObject({ run: { runId: "vm1.old" } });
    expect(woken).toEqual(["vm1"]);
    // T3's own words for a run it does not have.
    expect((await ask("workflows.get", { runId: "vm1.none" })).error()).toEqual({ _tag: "WorkflowRequestError", message: "No such run." });
  });

  test("an answer, resume or cancel reaches the VM that has the run, with T3's own ID for it, and wakes only that VM", async () => {
    const vm1 = fakeT3("vm1");
    const vm2 = fakeT3("vm2");
    const { start, woken } = setup({ vm1, vm2 });
    const { ask } = start();
    await ask("workflows.answer", { runId: "vm2.same", name: "ship", choice: "yes", reason: "looks good" });
    await ask("workflows.resume", { runId: "vm2.same" });
    await ask("workflows.cancel", { runId: "vm2.same", reason: "no" });
    expect(vm2.asked.filter(({ tag }) => /answer|resume|cancel/.test(tag))).toEqual([
      { tag: "workflows.answer", payload: { runId: "same", name: "ship", choice: "yes", reason: "looks good" } },
      { tag: "workflows.resume", payload: { runId: "same" } },
      { tag: "workflows.cancel", payload: { runId: "same", reason: "no" } },
    ]);
    expect([woken, vm1.asked]).toEqual([["vm2"], []]);
    for (const runId of ["same", "vm9.same", ""]) expect((await ask("workflows.cancel", { runId })).error()?._tag).toBe("WorkflowRequestError");
  });

  test("the runs about an issue come from every VM, a sleeping or failing one from its copy, and wake none", async () => {
    const subject = { kind: "issue", key: "k", title: "", url: "https://github.com/acme/app1/issues/7", address: { projectId: "p1", tracker: "github", host: "github.com", scope: "Acme/app1", key: "7" } };
    const about = (id: string) => run(id, { subject });
    const t3s = { vm1: fakeT3("vm1"), vm2: fakeT3("vm2"), vm3: fakeT3("vm3") };
    t3s.vm1.state.list = { workflows: [], runs: [about("live")], questions: [] };
    t3s.vm2.state.list = { workflows: [], runs: [about("asleep"), run("other")], questions: [question("asleep", "2026-12-01T00:00:00Z"), question("other", "2026-12-01T00:00:00Z")] };
    t3s.vm3.state.list = { workflows: [], runs: [about("failing")], questions: [] };
    const { start, woken } = setup(t3s);
    const { ask, connect, fleet } = start();
    for (const id of Object.keys(t3s)) await connect(id);
    await fleet.sleep("vm2");
    t3s.vm3.state.failing = true;
    // Named as an issue's own page does, whose address is written another way than the listing's.
    const { value } = await ask("workflows.about", { subject: "https://github.com/acme/app1/issues/7?x", issue: { projectId: "p1", tracker: "github", host: "github.com", scope: "acme/app1", key: "7" } });
    expect(ids(value.runs).sort()).toEqual(["vm1.live", "vm2.asleep", "vm3.failing"]);
    expect(ids(value.questions)).toEqual(["vm2.asleep"]);
    expect(woken).toEqual([]);
  });

  test("a thread that is a step of a run links to that run, as does a link to it in a message", async () => {
    const vm1 = fakeT3("vm1");
    const { start, settings } = setup({ vm1 });
    const { hub, connect } = start();
    await connect("vm1");
    const bridgeId = settings.get("bridgeId");
    const link = "[run](/workflows?env=env-vm1&run=abc)";
    const shown = hub.out({ workflowRun: { environmentId: "env-vm1", runId: "abc", workflow: "triage", step: "fix" }, text: link }, "vm1");
    expect(shown).toEqual({ workflowRun: { environmentId: bridgeId, runId: "vm1.abc", workflow: "triage", step: "fix" }, text: `[run](/workflows?env=${bridgeId}&run=vm1.abc)` });
    expect(hub.into({ text: (shown as { text: string }).text }, "vm1")).toEqual({ text: link });
  });

  test("a thread that a run on another VM started links to the run on that VM", async () => {
    const t3s = { vm1: fakeT3("vm1"), vm2: fakeT3("vm2") };
    const { start, settings } = setup(t3s);
    const { hub, connect } = start();
    await Promise.all([connect("vm1"), connect("vm2")]);
    const client = settings.get("bridgeId");
    const origin = (environmentId: string) => ({ workflowRun: { environmentId, runId: "abc" }, text: `/workflows?env=${environmentId}&run=abc` });
    expect(hub.out(origin("env-vm1"), "vm2")).toEqual({ workflowRun: { environmentId: client, runId: "vm1.abc" }, text: `/workflows?env=${client}&run=vm1.abc` });
    // A machine that is none of the VMs keeps its own.
    expect(hub.out(origin("env-laptop"), "vm2")).toEqual(origin("env-laptop"));
  });

  test("an open page that reads a run again and again does not keep its VM awake", async () => {
    const vm1 = fakeT3("vm1");
    vm1.state.list.runs = [run("a")];
    vm1.state.details = { a: { run: run("a"), steps: [], references: [] } };
    const { start, slept } = setup({ vm1 });
    const { connect, hub, ask, fleet } = start();
    await connect("vm1");
    fleet.touch("vm1");
    for (let i = 0; i < 6; i++) {
      pass(minute);
      expect((await ask("workflows.get", { runId: "vm1.a" })).value).toMatchObject({ run: { runId: "vm1.a" } });
    }
    await hub.sweep();
    expect(slept).toEqual(["vm1"]);
    // Acting on a run is use.
    await connect("vm1");
    pass(hour);
    await ask("workflows.resume", { runId: "vm1.a" });
    await hub.sweep();
    expect(slept).toEqual(["vm1"]);
  });
});

describe("workflow files", () => {
  test("a new file goes to the VM of the project it names, by folder or ID, and one that names none to the home VM", async () => {
    const t3s = { vm1: fakeT3("vm1"), vm2: fakeT3("vm2") };
    const { start, woken } = setup(t3s);
    const { ask, connect, fleet } = start();
    // The home VM is the oldest one that has said what its T3 is.
    await connect("vm1");
    await fleet.sleep("vm1");
    const source = 'agent("fix", { project: "/projects/p2/app2", brief: "/projects/p2/app2-old" })';
    expect((await ask("workflows.saveDefinition", { name: "two.ts", source })).value).toEqual({ changed: true, problems: [] });
    // T3 there knows the project by its folder on the VM.
    expect([...t3s.vm2.files]).toEqual([["two.ts", 'agent("fix", { project: "/workspace/app2", brief: "/projects/p2/app2-old" })']]);
    expect(woken).toEqual(["vm2"]);

    await ask("workflows.saveDefinition", { name: "none.ts", source: "workflow()" });
    expect([...t3s.vm1.files.keys()]).toEqual(["none.ts"]);
    // The editor gets back the text it saved.
    const { value } = await ask("workflows.getDefinition");
    expect(value.files).toMatchObject([{ name: "none.ts" }, { name: "two.ts", source }]);
    expect(value).toMatchObject({ directory: "/vms/vm1/workspace/.vmbridge/t3/workflows", single: false });

    // Saved again without the project, it stays where it is instead of running on two VMs.
    await ask("workflows.saveDefinition", { name: "two.ts", source: "workflow()" });
    expect([[...t3s.vm1.files.keys()], t3s.vm2.files.get("two.ts")]).toEqual([["none.ts"], "workflow()"]);
    await ask("workflows.deleteDefinition", { name: "two.ts" });
    expect([...t3s.vm2.files]).toEqual([]);
    // A project with no remote, which clients know by its folder on its VM.
    const own = 'agent("fix", { project: "/vms/vm2/workspace/notes" })';
    await ask("workflows.saveDefinition", { name: "own.ts", source: own });
    expect(t3s.vm2.files.get("own.ts")).toBe('agent("fix", { project: "/workspace/notes" })');
    expect((await ask("workflows.getDefinition")).value.files).toContainEqual(expect.objectContaining({ name: "own.ts", source: own }));
    await ask("workflows.deleteDefinition", { name: "own.ts" });
    expect(names((await ask("workflows.getDefinition")).value)).toEqual(["none.ts"]);
  });

  test("a name two VMs have is shown after its VM's, and is never guessed at", async () => {
    const t3s = { vm1: fakeT3("vm1"), vm2: fakeT3("vm2") };
    t3s.vm1.files.set("release.ts", "one");
    t3s.vm2.files.set("release.ts", "two");
    const { start } = setup(t3s);
    const { ask, connect } = start();
    await Promise.all([connect("vm1"), connect("vm2")]);
    await settle();
    expect(names((await ask("workflows.getDefinition")).value)).toEqual(["box-1/release.ts", "box-2/release.ts"]);
    for (const name of ["release.ts", "box-9/release.ts"]) {
      expect((await ask("workflows.saveDefinition", { name, source: "x" })).value).toMatchObject({ changed: false, problems: [{ message: expect.any(String) }] });
      expect((await ask("workflows.deleteDefinition", { name })).value).toMatchObject({ changed: false });
    }
    await ask("workflows.saveDefinition", { name: "box-2/release.ts", source: "new" });
    expect([t3s.vm1.files.get("release.ts"), t3s.vm2.files.get("release.ts")]).toEqual(["one", "new"]);
  });

  test("VMs of the same name go by their IDs, so a file's name means the same file after a restart and once a VM is gone", async () => {
    const t3s = { vm1: fakeT3("vm1"), vm2: fakeT3("vm2") };
    for (const [id, t3] of Object.entries(t3s)) t3.files.set("release.ts", id);
    const bridge = setup(t3s, () => "box");
    const first = bridge.start();
    await first.connect("vm2");
    await first.connect("vm1");
    await settle();
    const list = async ({ ask }: typeof first) => (await ask("workflows.getDefinition")).value.files as { name: string; source: string }[];
    const before = await list(first);
    expect(before.map(({ name, source }) => [name, source])).toEqual([["vm1/release.ts", "vm1"], ["vm2/release.ts", "vm2"]]);
    for (const id of ["vm1", "vm2"]) await first.fleet.sleep(id);

    const again = bridge.start();
    expect(await list(again)).toEqual(before);
    for (const { name } of before) await again.ask("workflows.saveDefinition", { name, source: `saved as ${name}` });
    expect([t3s.vm1.files.get("release.ts"), t3s.vm2.files.get("release.ts")]).toEqual(["saved as vm1/release.ts", "saved as vm2/release.ts"]);
    await again.ask("workflows.deleteDefinition", { name: "box/release.ts" });
    expect([t3s.vm1.files.size, t3s.vm2.files.size]).toEqual([1, 1]);

    bridge.store.db.run("DELETE FROM vms WHERE id = 'vm1'");
    again.fleet.emit("offline", "vm1");
    expect((await again.ask("workflows.deleteDefinition", { name: "vm1/release.ts" })).value).toMatchObject({ changed: false });
    expect(t3s.vm2.files.size).toBe(1);
    // Open in an editor since before, under the name it had then.
    await again.ask("workflows.deleteDefinition", { name: "vm2/release.ts" });
    expect(t3s.vm2.files.size).toBe(0);
  });

  test("renaming or deleting a VM has clients read the files again, as a name can now mean another VM's", async () => {
    const t3s = { vm1: fakeT3("vm1"), vm2: fakeT3("vm2") };
    for (const [id, t3] of Object.entries(t3s)) t3.files.set("release.ts", id);
    const { store, start } = setup(t3s);
    const { ask, connect, fleet } = start();
    await connect("vm1");
    await connect("vm2");
    await settle();
    const live = await ask("workflows.subscribe", { changes: true });
    const revision = () => (live.values().at(-1)!.definition as { revision: number }).revision;
    const changed = (vmId: string, update: Parameters<typeof store.updateVm>[1]) => {
      const before = revision();
      store.updateVm(vmId, update);
      fleet.emit("changed");
      return revision() > before;
    };
    // An editor open on `box-1/release.ts` would now save to the other VM.
    expect(changed("vm1", { name: "old" })).toBeTrue();
    expect(changed("vm2", { name: "box-1" })).toBeTrue();
    expect(changed("vm2", { lastActivityAt: 1 })).toBeFalse();
    expect(changed("vm1", { state: "gone" })).toBeTrue();
  });

  test("a new file never replaces one on a VM whose files were not read yet", async () => {
    const vm1 = fakeT3("vm1");
    vm1.files.set("triage.ts", "written before VM Bridge read workflows");
    const { start } = setup({ vm1 });
    const { ask } = start();
    const refused = { changed: false, problems: [{ message: "A file with this name already exists." }] };
    expect((await ask("workflows.saveDefinition", { name: "triage.ts", source: "p1" })).value).toEqual(refused);
    expect(vm1.files.get("triage.ts")).toBe("written before VM Bridge read workflows");
    // Known from here on, so its editor shows it, and saving there is a change to it.
    expect(names((await ask("workflows.getDefinition")).value)).toEqual(["triage.ts"]);
    expect((await ask("workflows.saveDefinition", { name: "triage.ts", source: "p1" })).value).toMatchObject({ changed: true });
    vm1.state.failing = true;
    expect((await ask("workflows.saveDefinition", { name: "other.ts", source: "p1" })).value).toMatchObject({ changed: false });
    expect([...vm1.files.keys()]).toEqual(["triage.ts"]);
  });

  test("a change to the files on a VM has clients read them again, with a revision a restart does not repeat", async () => {
    const vm1 = fakeT3("vm1");
    const bridge = setup({ vm1 });
    const { ask, connect } = bridge.start();
    await connect("vm1");
    await settle();
    const live = await ask("workflows.subscribe", { changes: true });
    const revision = (list: Wire | undefined) => (list!.definition as { revision: number }).revision;
    vm1.files.set("new.ts", "written by an agent");
    vm1.reload();
    await settle();
    expect(revision(live.values().at(-1))).toBeGreaterThan(revision(live.values()[0]));
    expect(names((await ask("workflows.getDefinition")).value)).toEqual(["new.ts"]);
    await Bun.sleep(5);
    const again = await bridge.start().ask("workflows.subscribe");
    expect(revision(again.values()[0])).toBeGreaterThan(revision(live.values().at(-1)));
  });

  test("a save that cannot reach a VM says why beside the file, and a T3 without workflows is not asked", async () => {
    const old = fakeT3("vm1", { served: false });
    const { start, control } = setup({ vm1: old });
    control.refusal = "This month's budget is spent.";
    const { ask } = start();
    expect((await ask("workflows.saveDefinition", { name: "a.ts", source: "x p1" })).value).toEqual({ changed: false, problems: [{ message: "This month's budget is spent." }] });
    control.refusal = null;
    expect((await ask("workflows.saveDefinition", { name: "a.ts", source: "x p1" })).value).toMatchObject({ changed: false, problems: [{ message: "box-1 runs a T3 release without workflows." }] });
    expect(old.asked.some(({ tag }) => tag.startsWith("workflows."))).toBe(false);
  });
});

test("a device that only views may read workflows, and one for some projects is told they are off", async () => {
  const vm1 = fakeT3("vm1");
  const { start, woken } = setup({ vm1 });
  const { ask, connect } = start();
  await connect("vm1");
  const view: DeviceAccess = { level: "view", projects: null };
  expect((await ask("workflows.subscribe", {}, view)).values()).toHaveLength(1);
  expect((await ask("workflows.getDefinition", {}, view)).value).toMatchObject({ files: [] });
  const changes = ["answer", "resume", "cancel", "saveDefinition", "deleteDefinition"].map((name) => `workflows.${name}`);
  for (const tag of changes) expect((await ask(tag, { runId: "vm1.a", name: "a.ts" }, view)).error()?._tag).toBe("EnvironmentAuthorizationError");
  for (const level of ["view", "full"] as const) {
    const some: DeviceAccess = { level, projects: ["p1"] };
    expect((await ask("server.getSettings", {}, some)).value.workflowsEnabled).toBe(false);
    for (const tag of ["workflows.subscribe", "workflows.counts", "workflows.get", "workflows.about", "workflows.getDefinition", ...changes]) {
      expect((await ask(tag, { runId: "vm1.a", name: "a.ts" }, some)).error()?._tag).toBe("EnvironmentAuthorizationError");
    }
  }
  expect([woken, vm1.files.size]).toEqual([[], 0]);
});

describe("a VM with workflows", () => {
  const scheduled = [{ name: "tick", version: 1, triggers: ["every 3h"] }];

  test("sleeps between runs and wakes shortly before the next, while the budget allows it", async () => {
    const vm1 = fakeT3("vm1");
    const at = Date.now() + 3 * hour;
    vm1.state.list.workflows = scheduled;
    vm1.state.needs = { ...idle, times: [{ trigger: "tick/every:10800000", at }, { trigger: "gone/every:60000", at: Date.now() + hour }] };
    const { start, slept, woken, control } = setup({ vm1 });
    const { connect, hub } = start();
    await connect("vm1");
    await hub.sweep(Date.now() + 30 * minute);
    expect(slept).toEqual(["vm1"]);
    // The schedule of a workflow no file has any more does not count.
    await hub.sweep(Date.now() + hour);
    expect(woken).toEqual([]);
    control.refusal = "This month's budget is spent.";
    await hub.sweep(at - minute);
    expect(woken).toEqual([]);
    control.refusal = null;
    // Another VM Bridge on the database, as after a restart.
    await start().hub.sweep(at - minute);
    await settle();
    expect(woken).toEqual(["vm1"]);
  });

  test("stays awake while a run works, not while one only waits for a person or can no longer go on", async () => {
    const vm1 = fakeT3("vm1");
    vm1.state.list = { workflows: scheduled, runs: [run("stuck", { status: "running", endedAt: null, retired: true }), run("asks", { status: "waiting", endedAt: null })], questions: [] };
    vm1.state.needs = { ...idle, running: ["stuck", "works"].map((id) => ({ run: id, changedAt: Date.now() })) };
    vm1.state.list.runs.push(run("works", { status: "running", endedAt: null, title: "Release 1.2" }));
    const { start, slept, store } = setup({ vm1 });
    const { connect, hub } = start();
    await connect("vm1");
    await hub.sweep(Date.now() + hour);
    expect(slept).toEqual([]);
    // Named to whoever asks for a sleep, a restart or a delete.
    expect(await runningOn({ store, hub, openCodeSessions: { get: () => [] }, commands: { on: () => [] } } as never, store.vm("vm1")!)).toEqual(["Release 1.2"]);
    vm1.state.needs = { ...idle, running: [{ run: "stuck", changedAt: Date.now() }] };
    await hub.sweep(Date.now() + 2 * hour);
    expect(slept).toEqual(["vm1"]);
  });

  test("wakes when a paused run resumes by itself", async () => {
    const vm1 = fakeT3("vm1");
    const resumesAt = new Date(Date.now() + 40 * minute).toISOString();
    vm1.state.list = { workflows: [], runs: [run("paused", { status: "paused", endedAt: null, resumesAt })], questions: [] };
    const { start, woken } = setup({ vm1 });
    const { connect, hub } = start();
    await connect("vm1");
    await hub.sleepNow("vm1");
    pass(37 * minute);
    await hub.sweep();
    expect(woken).toEqual([]);
    pass(2 * minute);
    await hub.sweep();
    expect(woken).toEqual(["vm1"]);
  });

  test("wakes every hour for new issues and pull requests, daily for a run that waited a week for one, and for neither past the budget", async () => {
    const look = async (polls: WorkflowNeeds["polls"], early = true) => {
      setSystemTime();
      const vm1 = fakeT3("vm1");
      vm1.state.list = { workflows: [{ name: "tick", version: 1, triggers: ["new issues in p1"] }], runs: [run("pr", { status: "waiting", endedAt: null })], questions: [] };
      vm1.state.needs = { ...idle, polls };
      const { start, woken, control } = setup({ vm1 });
      control.early = early;
      const { connect, hub } = start();
      await connect("vm1");
      await hub.sleepNow("vm1");
      const wokenBy = [];
      for (const ms of [50 * minute, 10 * minute, 22 * hour, hour]) {
        pass(ms);
        await hub.sweep();
        wokenBy.push(woken.length > 0);
      }
      return wokenBy;
    };
    const waits = (since: number) => [{ run: "pr", since: Date.now() - since }];
    expect(await look([{ trigger: 'tick/["issues","p1",[],""]' }])).toEqual([false, true, true, true]);
    expect(await look(waits(6 * day))).toEqual([false, true, true, true]);
    expect(await look(waits(8 * day))).toEqual([false, false, false, true]);
    expect(await look([{ trigger: 'tick/["issues","p1",[],""]' }], false)).toEqual([false, false, false, false]);
  });

  test("keeps its schedule when the read before a sleep fails, and looks within the hour when the time is far off", async () => {
    for (const [ahead, wakesAfter] of [[30 * minute, 29 * minute], [5 * hour, 59 * minute]] as const) {
      setSystemTime();
      const vm1 = fakeT3("vm1");
      vm1.state.list.workflows = scheduled;
      vm1.state.needs = { ...idle, times: [{ trigger: "tick/every:10800000", at: Date.now() + ahead }] };
      const { start, woken } = setup({ vm1 });
      const { connect, hub } = start();
      await connect("vm1");
      await settle();
      vm1.state.unreadable = true;
      await hub.sleepNow("vm1");
      pass(wakesAfter - 5 * minute);
      await hub.sweep();
      expect(woken).toEqual([]);
      pass(5 * minute);
      await hub.sweep();
      expect(woken).toEqual(["vm1"]);
    }
  });

  test("wakes for a time that came while it went to sleep, also right after a read that failed", async () => {
    for (const unreadable of [false, true]) {
      const vm1 = fakeT3("vm1");
      vm1.state.list.workflows = scheduled;
      vm1.state.needs = { ...idle, times: [{ trigger: "tick/every:10800000", at: Date.now() + 20 }] };
      const { start, woken, control, store } = setup({ vm1 });
      const { connect, hub } = start();
      await connect("vm1");
      await settle();
      vm1.state.unreadable = unreadable;
      control.sleepMs = 40;
      const { at } = vm1.state.needs.times[0]!;
      await hub.sleepNow("vm1");
      expect(store.vm("vm1")!.lastSleptAt).toBeGreaterThan(at);
      await hub.sweep();
      expect(woken).toEqual(["vm1"]);
    }
  });

  test("wakes for a schedule saved just before its connection was lost, and within the hour for what was not read yet", async () => {
    const vm1 = fakeT3("vm1");
    const { start, woken } = setup({ vm1 });
    const { connect, hub, drop } = start();
    await connect("vm1");
    await settle();
    vm1.state.list.workflows = scheduled;
    vm1.state.needs = { ...idle, times: [{ trigger: "tick/every:10800000", at: Date.now() + 30 * minute }] };
    vm1.reload();
    await settle();
    drop("vm1");
    pass(29 * minute);
    await hub.sweep();
    expect(woken).toEqual(["vm1"]);

    // Awake for long since the last read, it may have started a run that sleeps, or a schedule that moved on.
    vm1.state.needs = { ...idle, times: [{ trigger: "tick/every:10800000", at: Date.now() + 5 * hour }] };
    await settle();
    vm1.reload();
    await settle();
    pass(10 * minute);
    drop("vm1");
    pass(59 * minute);
    await hub.sweep();
    expect(woken).toEqual(["vm1", "vm1"]);
  });

  test("is looked at within the hour when VM Bridge stopped while it was awake", async () => {
    const vm1 = fakeT3("vm1");
    vm1.state.list.workflows = scheduled;
    vm1.state.needs = { ...idle, times: [{ trigger: "tick/every:10800000", at: Date.now() + 5 * hour }] };
    const bridge = setup({ vm1 });
    const first = bridge.start();
    await first.connect("vm1");
    await settle();
    first.hub.close();
    const { hub } = bridge.start();
    bridge.store.updateVm("vm1", { state: "sleeping" });
    pass(59 * minute);
    await hub.sweep();
    expect(bridge.woken).toEqual(["vm1"]);
  });

  test("a copy saved before wakes were counted has the same limit", async () => {
    const vm1 = fakeT3("vm1");
    vm1.state.unreadable = true;
    vm1.state.list.workflows = scheduled;
    vm1.files.set("tick.ts", "");
    const { store, start, woken } = setup({ vm1 });
    const files = { files: [{ name: "tick.ts", source: "", problems: [] }], problems: [] };
    store.saveWorkflowCopy("vm1", "state", "", { list: { workflows: scheduled, runs: [], questions: [] }, counts: { needsYou: 0, active: 0, total: 0 }, files, nextAt: Date.now(), hooks: [] });
    const { hub } = start();
    for (let i = 0; i < 12; i++) {
      await hub.sweep();
      await settle();
      if (hub.fleet.backend("vm1")) await hub.sleepNow("vm1");
      pass(hour);
    }
    expect(woken).toHaveLength(3);
  });

  test("is woken three times at most while its database cannot be read, and again once it can", async () => {
    const vm1 = fakeT3("vm1");
    vm1.state.list.workflows = scheduled;
    vm1.state.unreadable = true;
    const { start, woken } = setup({ vm1 });
    const { connect, hub } = start();
    await connect("vm1");
    await settle();
    await hub.sleepNow("vm1");
    const at: number[] = [];
    const began = Date.now();
    // Every quarter of an hour for two days, asleep again right after each wake.
    for (let i = 0; i < 2 * 24 * 4; i++) {
      pass(15 * minute);
      await hub.sweep();
      if (woken.length === at.length) continue;
      at.push(Math.round((Date.now() - began) / hour));
      await settle();
      await hub.sleepNow("vm1");
    }
    expect(at).toEqual([1, 2, 3]);

    vm1.state.unreadable = false;
    vm1.state.needs = { ...idle, times: [{ trigger: "tick/every:10800000", at: Date.now() + 3 * hour }] };
    await connect("vm1");
    await settle();
    await hub.sleepNow("vm1");
    pass(3 * hour);
    await hub.sweep();
    expect(woken).toHaveLength(4);
  });

  test("is not woken for a time T3 left behind, such as of a schedule it cannot start", async () => {
    const vm1 = fakeT3("vm1");
    vm1.state.list.workflows = scheduled;
    vm1.state.needs = { ...idle, times: [{ trigger: "tick/every:10800000", at: Date.now() - 10 * minute }] };
    const { start, woken } = setup({ vm1 });
    const { connect, hub } = start();
    await connect("vm1");
    await settle();
    await hub.sleepNow("vm1");
    for (let i = 0; i < 4; i++) {
      pass(hour);
      await hub.sweep();
    }
    expect(woken).toEqual([]);
  });

  test("is not held awake by a run in which nothing changed for six hours", async () => {
    const vm1 = fakeT3("vm1");
    vm1.state.list = { workflows: scheduled, runs: [run("hangs", { status: "running", endedAt: null })], questions: [] };
    vm1.state.needs = { ...idle, running: [{ run: "hangs", changedAt: Date.now() }] };
    const { start, slept } = setup({ vm1 });
    const { connect, hub } = start();
    await connect("vm1");
    pass(5 * hour);
    await hub.sweep();
    expect(slept).toEqual([]);
    pass(2 * hour);
    await hub.sweep();
    expect(slept).toEqual(["vm1"]);
  });

  test("neither sleeps nor restarts when a run starts after VM Bridge first looked", async () => {
    const vm1 = fakeT3("vm1");
    vm1.state.list.workflows = scheduled;
    const { start, slept, restarted, control } = setup({ vm1 });
    const { connect, hub } = start();
    await connect("vm1");
    await settle();
    const works = { ...idle, running: [{ run: "works", changedAt: Date.now() + 2 * hour }] };
    // It starts while the sleep saves what the VM has.
    hub.workflows.keep = async () => void (vm1.state.needs = works);
    pass(hour);
    await hub.sweep();
    expect(slept).toEqual([]);

    control.stale = true;
    await hub.credentialsChanged();
    expect(restarted).toEqual([]);
    vm1.state.needs = idle;
    await hub.credentialsChanged();
    expect(restarted).toEqual(["vm1"]);
  });

  test("still sleeps when its next run cannot be read, and says so", async () => {
    const vm1 = fakeT3("vm1");
    vm1.state.list.workflows = scheduled;
    vm1.state.unreadable = true;
    const { start, slept } = setup({ vm1 });
    const { connect, hub, recorded } = start();
    await connect("vm1");
    pass(hour);
    await hub.sweep();
    expect(slept).toEqual(["vm1"]);
    expect(recorded.find((event) => event.status === "error")).toMatchObject({ operation: "Could not read when workflows run next", vmId: "vm1" });
  });

  test("gives its workflows' webhooks an address on VM Bridge, until the workflow is gone or Labs is off", async () => {
    const vm1 = fakeT3("vm1");
    vm1.state.list.workflows = [{ name: "on push", version: 1, triggers: ["webhook in.box"] }];
    vm1.state.needs = { ...idle, hooks: [{ id: "wf-on%20push.in%2Ebox", token: "t1" }, { id: "wf-old.hook", token: "t2" }] };
    const { start, settings } = setup({ vm1 });
    const { connect, hub } = start();
    await connect("vm1");
    await settle();
    const hooks = () => hub.webhooksOnVms().map(({ vmId, task, token }) => [vmId, task.id, task.enabled, token]);
    expect(hooks()).toEqual([["vm1", "wf-on%20push.in%2Ebox", true, "t1"]]);
    settings.set("t3Settings", { workflowsEnabled: false });
    expect(hooks()).toEqual([]);
  });

  test("keeps them through Labs being off, and wakes once it is on again to see what came due", async () => {
    const vm1 = fakeT3("vm1");
    vm1.state.list = { workflows: scheduled, runs: [run("a")], questions: [] };
    const { start, settings, slept, woken } = setup({ vm1 });
    const { connect, hub, ask } = start();
    await connect("vm1");
    await settle();
    settings.set("t3Settings", { workflowsEnabled: false });
    vm1.state.list = { workflows: [], runs: [], questions: [] };
    vm1.reload();
    pass(hour);
    await hub.sweep();
    pass(5 * hour);
    await hub.sweep();
    expect([slept, woken]).toEqual([["vm1"], []]);
    settings.set("t3Settings", { workflowsEnabled: true });
    expect(ids((await ask("workflows.subscribe")).values()[0]!.runs)).toEqual(["vm1.a"]);
    await hub.sweep();
    await settle();
    expect(woken).toEqual(["vm1"]);
  });
});

describe("what T3's database says of its workflows", () => {
  /** A VM that is a folder. Its env file is VM Bridge's own, which this computer may really have. */
  const box = {
    provider: "boxd",
    async run(command: string, { stdin = "" } = {}) {
      const child = Bun.spawn(["bash", "-c", command], { stdin: new Blob([stdin.replace(`. ${root}/env`, "true")]), stdout: "pipe", stderr: "pipe" });
      const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      return { ok: exitCode === 0, exitCode, stdout, stderr };
    },
  } as unknown as Box;

  test("tells work a sleep would cut off from waits, and lists the times, polls and webhooks", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vmbridge-workflows-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    expect(await readWorkflowNeeds(box, dir)).toEqual(idle);
    mkdirSync(join(dir, "userdata"));
    const db = new Database(join(dir, "userdata/statev2.sqlite"));
    expect(await readWorkflowNeeds(box, dir)).toEqual(idle);
    // The columns of T3 0.1.17 that are read.
    db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE workflow_runs (run_id TEXT, status TEXT, updated_at TEXT, ended_at TEXT);
      CREATE TABLE workflow_steps (run_id TEXT, name TEXT, kind TEXT, status TEXT, detail TEXT, thread_id TEXT, environment_id TEXT, started_at TEXT, ended_at TEXT);
      CREATE TABLE workflow_waits (run_id TEXT, deadline TEXT, opened_at TEXT, signalled_at TEXT, watch_json TEXT);
      CREATE TABLE workflow_triggers (trigger_id TEXT, next_at TEXT);
      CREATE TABLE workflow_hooks (hook_id TEXT, token TEXT);
      INSERT INTO workflow_runs SELECT column1, column2, '2026-12-25T01:00:00.000Z', column3 FROM (VALUES ('code', 'running', NULL), ('beside', 'waiting', NULL), ('linked', 'waiting', NULL), ('starting', 'waiting', NULL),
        ('local', 'waiting', NULL), ('naps', 'waiting', NULL), ('asks', 'waiting', NULL), ('pr', 'waiting', NULL), ('paused', 'paused', NULL), ('done', 'completed', '2026-12-01T00:00:00Z'));
      INSERT INTO workflow_steps VALUES ('beside', 's', 'step', 'running', NULL, NULL, NULL, '2026-12-25T03:00:00.000Z', NULL), ('linked', 's', 'agent', 'running', NULL, 't1', 'env-2', '2026-12-25T00:30:00.000Z', NULL),
        ('starting', 'first', 'step', 'completed', NULL, NULL, NULL, '2026-12-25T01:00:00.000Z', '2026-12-25T02:00:00.000Z'), ('starting', 's', 'agent', 'running', NULL, NULL, NULL, '2026-12-25T01:30:00.000Z', NULL),
        ('local', 's', 'agent', 'running', NULL, 't2', NULL, '2026-12-25T01:00:00.000Z', NULL), ('naps', 's', 'sleep', 'running', '2026-12-26T10:00:00.000Z', NULL, NULL, '2026-12-25T01:00:00.000Z', NULL),
        ('naps', 'before', 'sleep', 'completed', '2026-12-24T10:00:00.000Z', NULL, NULL, '2026-12-24T01:00:00.000Z', '2026-12-24T10:00:00.000Z'), ('paused', 's', 'step', 'running', NULL, NULL, NULL, '2026-12-25T01:00:00.000Z', NULL);
      INSERT INTO workflow_waits VALUES ('asks', '2026-12-27T10:00:00.000Z', '2026-12-25T01:00:00.000Z', NULL, NULL), ('asks', '2026-12-25T10:00:00.000Z', '2026-12-25T01:00:00.000Z', '2026-12-25T09:00:00.000Z', NULL),
        ('pr', NULL, '2026-12-20T01:00:00.000Z', NULL, '{"pullRequest":{},"until":"merged"}'), ('local', NULL, '2026-12-25T01:00:00.000Z', NULL, '{"agent":{"turn":{"thread":"t2"}}}'),
        ('linked', NULL, '2026-12-25T00:30:00.000Z', NULL, '{"agent":{"turn":{"thread":"t1","environment":"env-2"}}}');
      INSERT INTO workflow_triggers VALUES ('a/b/every:3600000', '2026-12-25T11:00:00.000Z'), ('a/daily:09:00:1,2', '2026-12-28T09:00:00.000Z'), ('a/["issues","p1",["every:1"],""]', '2026-12-25T00:00:00.000Z');
      INSERT INTO workflow_hooks VALUES ('wf-a.push', 'token');
    `);
    const needs = await readWorkflowNeeds(box, dir);
    expect({ ...needs, running: needs.running.map(({ run, changedAt }) => [run, new Date(changedAt).toISOString().slice(11, 16)]).sort() }).toEqual({
      // The last of what T3 noted of the run and of its steps, as a step's start does not count as a change of its run.
      running: [["beside", "03:00"], ["code", "01:00"], ["linked", "01:00"], ["starting", "02:00"]],
      times: [
        { trigger: "a/b/every:3600000", at: Date.parse("2026-12-25T11:00:00.000Z") },
        { trigger: "a/daily:09:00:1,2", at: Date.parse("2026-12-28T09:00:00.000Z") },
        { run: "asks", at: Date.parse("2026-12-27T10:00:00.000Z") },
        { run: "naps", at: Date.parse("2026-12-26T10:00:00.000Z") },
      ],
      // T3 asks the other machine how its agent is doing. One on this VM has a thread that keeps the VM awake.
      polls: [{ trigger: 'a/["issues","p1",["every:1"],""]' }, { run: "pr", since: Date.parse("2026-12-20T01:00:00.000Z") }, { run: "linked", since: Date.parse("2026-12-25T00:30:00.000Z") }],
      hooks: [{ id: "wf-a.push", token: "token" }],
    });
    db.close();
  });
});
