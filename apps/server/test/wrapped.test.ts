import { EventEmitter } from "node:events";
import { expect, test } from "bun:test";
import { openDatabase } from "../src/bun/sqlite.ts";
import type { Fleet } from "../src/fleet.ts";
import { Hub } from "../src/gateway/hub.ts";
import { Rpc, type RpcClient } from "../src/gateway/rpc.ts";
import type { Wire } from "../src/gateway/types.ts";
import type { WrappedHistory } from "../src/gateway/wrapped.ts";
import { Settings } from "../src/settings.ts";
import { Store } from "../src/store.ts";
import type { Traffic } from "../src/traffic.ts";
import type { Backend } from "../src/vm/backend.ts";
import { testEncryption } from "./key.ts";

const traffic = { record: () => {}, refused: () => {} } as unknown as Traffic;
const day = Date.UTC(2026, 11, 10);
const hour = 3_600_000;
/** What makes T3's client read a server's threads instead, where the server is older than Wrapped. */
const readThreadsInstead = { _tag: "Failure", cause: [{ _tag: "Die", defect: "Unknown request tag: server.getWrappedHistory" }] };

/** A year with one prompt, turn, task and dollar amount in each of `threads`, by a T3 with every field. */
const year = (threads: Record<string, { at: number; usd: number }>, model = "Opus 5.6"): WrappedHistory => {
  const rows = Object.values(threads);
  return {
    threads: Object.keys(threads),
    models: [{ name: model, family: "claude" }],
    prompts: rows.map(({ at }, t) => ({ t, at, f: "claude", m: 0 })),
    settled: rows.map(({ at }, t) => [t, at + hour]),
    turns: rows.map(({ at }, t) => [t, at, at + hour]),
    tasks: rows.map(({ at }, t) => ({ t, at, from: 0, to: 0 })),
    spend: {
      since: Math.min(...rows.map(({ at }) => at)),
      items: rows.map(({ usd }, t) => ({ t, m: 0, d: "claudeAgent", usd })),
      byDay: rows.map(({ usd }, t) => [t, day, usd]),
      byQuarterHour: rows.map(({ at, usd }, t) => [t, at, usd]),
    },
    namesRetired: 1,
    countsPaths: 1,
  };
};

/** A fleet whose VMs' T3 answer with `years`. Null is a T3 that fails to. */
function setup(years: Record<string, WrappedHistory | null>) {
  const store = new Store(openDatabase(":memory:"), testEncryption);
  const release = { serverVersion: "0.1.18" };
  for (const vmId of Object.keys(years)) {
    store.insertVm({ id: vmId, provider: "instabox", name: vmId, size: "4x8", state: "ready", createdAt: 0 });
    store.saveSnapshot(vmId, "config", { environment: { ...release, capabilities: {} } });
    store.saveSnapshot(vmId, "shell", { projects: [], threads: [], archivedThreads: [] });
  }
  const asked: string[] = [];
  const woken: string[] = [];
  const awake = new Set(Object.keys(years));
  const backend = (vmId: string) =>
    ({
      call: async (tag: string) => {
        if (tag !== "server.getWrappedHistory") throw new Error(`Unexpected ${tag}`);
        asked.push(vmId);
        if (!years[vmId]) throw new Error("Failed to read this year's history.");
        return years[vmId];
      },
    }) as unknown as Backend;
  const fleet = Object.assign(new EventEmitter(), {
    backend: (vmId: string) => (awake.has(vmId) ? backend(vmId) : undefined),
    box: () => undefined,
    connected: () => [...awake],
    ensure: async (vmId: string) => void woken.push(vmId),
    lease: () => () => {},
  }) as unknown as Fleet;
  const hub = new Hub(store, new Settings(store.db), fleet, traffic, { get: () => null, lastDisk: () => null });
  const rpc = new Rpc(hub, {} as never, {} as never, traffic, () => false);
  const ask = async (tag: string, payload: Wire = {}) => {
    const sent: Wire[] = [];
    const client: RpcClient = { clientId: "c1", cancels: new Map(), send: (frame) => sent.push(frame as Wire), open: () => true };
    await rpc.handle(client, { _tag: "Request", id: 1, tag, payload });
    return sent.at(-1)!.exit as Wire;
  };
  const fallAsleep = (vmId: string, state: "sleeping" | "gone" = "sleeping") => {
    awake.delete(vmId);
    store.updateVm(vmId, { state });
  };
  return {
    hub, store, asked, woken, ask, fallAsleep,
    wrapped: () => ask("server.getWrappedHistory"),
    sleep: async (vmId: string) => {
      await hub.saveBeforeSleep(vmId);
      fallAsleep(vmId);
    },
  };
}

/** Each event with its thread's and models' names, as what T3's client counts. */
function events({ value }: Wire) {
  const { threads, models, prompts, settled, turns, tasks, spend } = value as WrappedHistory;
  const named = (index?: number) => (index === undefined ? undefined : models[index]!.name);
  return {
    prompts: prompts.map(({ t, at, m }) => [threads[t], at, named(m)]),
    settled: settled.map(([t, at]) => [threads[t], at]),
    turns: turns.map(([t, start]) => [threads[t], start]),
    tasks: tasks.map(({ t, at, to }) => [threads[t], at, named(to)]),
    since: spend?.since,
    items: spend?.items.map(({ t, m, usd }) => [threads[t], named(m), usd]),
    days: spend?.byDay?.map(([t, , usd]) => [threads[t], usd]),
    quarters: spend?.byQuarterHour?.map(([t, at, usd]) => [threads[t], at, usd]),
  };
}

test("every VM's year is one, a sleeping one's from its copy, and a thread that moved between them counts once", async () => {
  const [early, late] = [day + hour, day + 5 * hour];
  // The thread moved to vm2, which has what vm1 has of it, and what came after.
  const vm2 = year({ moved: { at: early, usd: 7 }, own2: { at: late, usd: 2 } }, "GPT-6.3 Astra");
  vm2.prompts.push({ t: 0, at: late, f: "codex", m: 0 });
  vm2.models.push({ name: "Opus 5.6", family: "claude" });
  vm2.spend!.items[0]!.m = 1;
  const { wrapped, sleep, hub, store, asked, woken } = setup({ vm1: year({ own1: { at: late, usd: 1 }, moved: { at: early, usd: 4 } }), vm2 });
  await sleep("vm1");

  const answer = await wrapped();
  expect(answer.value).toMatchObject({ namesRetired: 1, countsPaths: 1, threads: ["own1", "moved", "own2"] });
  expect(events(answer)).toEqual({
    prompts: [["moved", early, "Opus 5.6"], ["own1", late, "Opus 5.6"], ["own2", late, "GPT-6.3 Astra"], ["moved", late, "GPT-6.3 Astra"]],
    settled: [["own1", late + hour], ["moved", early + hour], ["own2", late + hour]],
    turns: [["own1", late], ["moved", early], ["own2", late]],
    tasks: [["own1", late, "Opus 5.6"], ["moved", early, "Opus 5.6"], ["own2", late, "GPT-6.3 Astra"]],
    since: early,
    // The larger of its two copies, never their sum.
    items: [["own1", "Opus 5.6", 1], ["moved", "Opus 5.6", 7], ["own2", "GPT-6.3 Astra", 2]],
    days: [["own1", 1], ["moved", 7], ["own2", 2]],
    quarters: [["own1", late, 1], ["moved", early, 7], ["own2", late, 2]],
  });
  expect(woken).toEqual([]);

  // The year is over, so one read per T3 release is enough, also over many sleeps.
  await wrapped();
  await sleep("vm2");
  await wrapped();
  expect(asked).toEqual(["vm1", "vm2"]);
  expect(JSON.stringify(store.db.all("SELECT * FROM wrapped_copies"))).not.toContain("Opus");
  hub.close();
});

test("while a VM's year is not known, T3 is told to read the threads instead of getting a smaller year", async () => {
  const known = year({ a: { at: day, usd: 1 } });
  const { wrapped, fallAsleep, store, hub, woken } = setup({ vm1: known, vm2: known });
  fallAsleep("vm2");
  expect(await wrapped()).toEqual(readThreadsInstead);
  expect(woken).toEqual([]);
  // Nobody can read a lost VM's again, so it does not hold back the others'.
  store.updateVm("vm2", { state: "gone" });
  expect(await wrapped()).toMatchObject({ _tag: "Success", value: { threads: ["a"] } });
  hub.close();

  const failing = setup({ vm1: known, vm2: null });
  expect(await failing.wrapped()).toEqual(readThreadsInstead);
  failing.hub.close();
  const none = setup({});
  expect(await none.wrapped()).toEqual(readThreadsInstead);
  none.hub.close();
});

test("what one VM's T3 leaves out is left out for all, so that T3 reads the year again", async () => {
  // T3 0.1.18 has neither flag, nor the spend by quarter hour.
  const older = year({ a: { at: day, usd: 1 } });
  delete older.namesRetired;
  delete older.countsPaths;
  delete older.spend!.byQuarterHour;
  const mixed = setup({ vm1: older, vm2: year({ b: { at: day, usd: 2 } }) });
  const { value } = (await mixed.wrapped()) as { value: WrappedHistory };
  expect(Object.keys(value).sort()).toEqual(["models", "prompts", "settled", "spend", "tasks", "threads", "turns"]);
  expect(Object.keys(value.spend!).sort()).toEqual(["byDay", "items", "since"]);
  mixed.hub.close();

  // A T3 that could not load prices has no spend, and is asked again.
  const unpriced = year({ a: { at: day, usd: 1 } });
  delete unpriced.spend;
  const vms = setup({ vm1: unpriced, vm2: year({ b: { at: day, usd: 2 } }) });
  const answer = (await vms.wrapped()).value as WrappedHistory;
  expect(answer.prompts).toHaveLength(2);
  expect(answer.spend).toBeUndefined();
  await vms.wrapped();
  expect(vms.asked).toEqual(["vm1", "vm2", "vm1"]);
  vms.hub.close();
});

test("after a T3 update, the copy from the release before does not stand in for a year that could not be read", async () => {
  const years: Record<string, WrappedHistory | null> = { vm1: year({ a: { at: day, usd: 1 } }), vm2: year({ b: { at: day, usd: 2 } }) };
  const { wrapped, fallAsleep, hub } = setup(years);
  expect(await wrapped()).toMatchObject({ _tag: "Success", value: { threads: ["a", "b"] } });
  hub.nativeConfig("vm1")!.environment!.serverVersion = "0.1.19";
  years.vm1 = null;
  expect(await wrapped()).toEqual(readThreadsInstead);
  // Of a VM that is lost, it is all there will ever be.
  fallAsleep("vm1", "gone");
  expect(await wrapped()).toMatchObject({ _tag: "Success", value: { threads: ["a", "b"] } });
  hub.close();
});

test("a copy that cannot be opened any more is read again", async () => {
  const { wrapped, store, hub } = setup({ vm1: year({ a: { at: day, usd: 1 } }) });
  await wrapped();
  store.db.run("UPDATE wrapped_copies SET data = ?", testEncryption.seal("{}", "another key's"));
  expect(await wrapped()).toMatchObject({ _tag: "Success", value: { threads: ["a"] } });
  hub.close();
});

test("a sleeping VM's thread gives only the lists T3 asks for, and one that was never saved is no thread T3 may skip", async () => {
  const { ask, store, fallAsleep, hub, woken } = setup({ vm1: null });
  fallAsleep("vm1");
  for (const id of ["saved", "unsaved"]) store.setThreadVm(id, "vm1");
  const projection = { thread: { id: "saved" }, runs: [{ id: "r1" }], subagents: [{ id: "s1" }], messages: [{ id: "m1" }], turnItems: [{ id: "i1" }], visibleTurnItems: [{ position: 0 }], updatedAt: "2026-12-10T00:00:00.000Z" };
  store.saveProjection("saved", "vm1", projection.updatedAt, null, projection);
  const read = (threadId: string, fields?: string[]) => ask("orchestration.getThreadProjection", { threadId, ...(fields && { fields }) });
  // T3's Wrapped gives up on a server whose answer has more than it asked for.
  expect((await read("saved", ["runs", "subagents"])).value).toEqual({ ...projection, messages: [], turnItems: [], visibleTurnItems: [] });
  expect((await read("saved")).value).toEqual(projection);
  // Of T3's own error for a thread it cannot load, T3's Wrapped would make a smaller year. Any other ends it.
  expect(await read("unsaved", ["runs"])).toEqual({ _tag: "Failure", cause: [{ _tag: "Die", defect: "This VM is asleep. Sending a message wakes it." }] });
  expect(woken).toEqual([]);
  hub.close();
});
