import { EventEmitter } from "node:events";
import { afterEach, expect, setSystemTime, test } from "bun:test";
import { openDatabase } from "../src/bun/sqlite.ts";
import type { Fleet } from "../src/fleet.ts";
import { Hub } from "../src/gateway/hub.ts";
import { Rpc, type RpcClient } from "../src/gateway/rpc.ts";
import type { Wire } from "../src/gateway/types.ts";
import { Settings } from "../src/settings.ts";
import { Store } from "../src/store.ts";
import type { Traffic } from "../src/traffic.ts";
import type { Backend } from "../src/vm/backend.ts";
import { testEncryption } from "./key.ts";

const traffic = { record: () => {}, refused: () => {} } as unknown as Traffic;
const hourMs = 60 * 60_000;
const dayMs = 24 * hourMs;
const now = Date.parse("2026-12-20T12:00:00Z");
const home = "/workspace/.vmbridge/claude/projects";
const account = "cursor-account:me";

/** One answer of an agent, `ago` before the test's clock started. */
interface Use {
  ago: number;
  session: string;
  tokens?: number;
  provider?: string;
}
interface Bucket {
  day: string;
  hourStart?: string;
  provider: string;
  sourcePath: string;
  totals: { outputTokens: number };
  sessions: number;
}
interface Source {
  fingerprint: { hostId: string; provider: string; resolvedHomePath: string; volumeId: string };
  status: string;
  distinctSessions: number;
  message: string | null;
  refreshing?: true;
}
interface Summary {
  contractVersion: number;
  buckets: Bucket[];
  sources: Source[];
  accessRequests: Wire[];
  pricing: Wire;
  revision: string;
  notModified?: true;
}

afterEach(() => setSystemTime());

const dayOf = (at: number, timeZone: string) => new Intl.DateTimeFormat("en-CA", { timeZone }).format(at);

/**
 * A VM's T3. It counts `uses` as T3 does: by day, or by hour from the start of the window, with each source's sessions
 * counted once. Like every VM, it has the same host name, folder and device number as the others.
 */
function fakeT3(uses: Use[], { version = 6, access = { claudeAgent: "allowed" } as Record<string, string> } = {}) {
  const asked: { tag: string; payload: Wire }[] = [];
  const instances: Record<string, Wire> = Object.fromEntries(Object.entries(access).map(([id, usageAccess]) => [id, { driver: id, usageAccess }]));
  const config = {
    environment: { orchestrationProtocolVersion: 2, capabilities: {} },
    providers: [{ instanceId: "claudeAgent", driver: "claudeAgent", enabled: true, installed: true }],
    settings: { providerInstances: instances },
  };
  /** `silent` picks requests it never answers, `refuses` is a request it answers with an error. */
  const vm = { failing: false, silent: (_tag: string, _payload: Wire): boolean => false, refuses: "", slow: undefined as Promise<void> | undefined, pricing: { status: "fresh", source: "LiteLLM", fetchedAt: "2026-12-20T00:00:00.000Z", knownModels: 9 } as Wire };
  const summary = (input: Wire): Wire => {
    const zone = String(input.timeZone);
    const since = Date.parse(String(input.sinceTime));
    const read = instances.claudeAgent?.usageAccess === "allowed" ? uses : [];
    const inWindow = read.flatMap(({ ago, session, tokens = 1, provider = "claude" }) => {
      const at = now - ago;
      const day = dayOf(at, zone);
      if (input.resolution === "hour" ? at < since || at >= Date.parse(String(input.untilTime)) : day < String(input.sinceDay) || day > String(input.untilDay)) return [];
      const hourStart = input.resolution === "hour" ? new Date(since + Math.floor((at - since) / hourMs) * hourMs).toISOString() : undefined;
      return at <= Date.now() ? [{ day, hourStart, session, tokens, provider, sourcePath: provider === "cursor" ? account : home }] : [];
    });
    const cells = Map.groupBy(inWindow, ({ day, hourStart, provider }) => [day, hourStart, provider].join());
    return {
      contractVersion: version, readAt: new Date().toISOString(), timeZone: zone, sinceDay: input.sinceDay, untilDay: input.untilDay,
      buckets: [...cells.values()].map((cell) => ({
        day: cell[0]!.day, ...(cell[0]!.hourStart && { hourStart: cell[0]!.hourStart }), provider: cell[0]!.provider, model: "sonnet", sourcePath: cell[0]!.sourcePath,
        totals: { uncachedInputTokens: 0, cachedInputTokens: 0, cacheCreationTokens: 0, outputTokens: cell.reduce((sum, { tokens }) => sum + tokens, 0), reasoningTokens: 0 },
        costUsd: 0, cacheSavingsUsd: 0, costSource: "modelPriced", records: cell.length, unpricedRecords: 0, sessions: new Set(cell.map(({ session }) => session)).size,
      })),
      sources: [...new Set(["claude", ...read.map(({ provider = "claude" }) => provider)])].filter(() => read === uses).map((provider) => ({
        fingerprint: provider === "cursor" ? { hostId: "cursor.com", provider, resolvedHomePath: account, volumeId: "me" } : { hostId: "ubuntu", provider, resolvedHomePath: home, volumeId: "1:2" },
        status: "ok", scannedFiles: 1, skippedFiles: 0, malformedRecords: 0, message: null,
        distinctSessions: new Set(inWindow.filter((use) => use.provider === provider).map(({ session }) => session)).size,
      })),
      pricing: vm.pricing, scanDurationMs: 5,
      accessRequests: instances.claudeAgent?.usageAccess ? [] : [{ instanceId: "claudeAgent", driver: "claudeAgent", provider: "claude", paths: [home] }],
      revision: "the VM's own",
    };
  };
  const answer = async (tag: string, payload: Wire) => {
    if (tag === vm.refuses) throw new Error("refused");
    if (tag === "server.getConfig") return config;
    if (tag === "server.updateSettings") {
      const { instanceId, instance } = payload.providerInstanceMutation as { instanceId: string; instance: Wire };
      instances[instanceId] = instance;
      return config.settings;
    }
    await vm.slow;
    if (vm.failing) throw new Error("no transcripts");
    return tag === "server.refreshUsageRates" ? vm.pricing : summary(payload);
  };
  const backend = {
    call: (tag: string, payload: Wire, timeoutMs = 60_000) => {
      asked.push({ tag, payload });
      if (vm.silent(tag, payload)) {
        // The clock stands still in these tests, so the wait is added to it.
        setSystemTime(new Date(Date.now() + timeoutMs));
        return Promise.reject(new Error("timed out"));
      }
      return Promise.race([answer(tag, payload), Bun.sleep(timeoutMs).then(() => Promise.reject(new Error("timed out")))]);
    },
  } as unknown as Backend;
  return { vm, backend, config, asked, tokens: (input: Wire) => tokensOf(summary(input) as unknown as Summary) };
}

const tokensOf = (summary: Summary) => summary.buckets.reduce((sum, { totals }) => sum + totals.outputTokens, 0);
/** As T3's `mergeUsage` counts them: per source, as a session is in the bucket of each day it ran. */
const sessionsOf = (summary: Summary) => summary.sources.reduce((sum, { distinctSessions }) => sum + distinctSessions, 0);
const messagesOf = (summary: Summary) => summary.sources.flatMap(({ status, message }) => (message ? [`${status}: ${message}`] : []));

/** T3's window of the last `days` days, or of the last 24 hours. */
function page(days: number, timeZone = "UTC"): Wire {
  const today = Date.parse(`${dayOf(Date.now(), timeZone)}T00:00:00Z`);
  const [sinceDay, untilDay] = [today - (days - 1) * dayMs, today].map((at) => new Date(at).toISOString().slice(0, 10));
  return { sinceDay, untilDay, timeZone, resolution: "day" };
}
const lastDay = (): Wire => ({ ...page(2), resolution: "hour", sinceTime: new Date(Date.now() - dayMs).toISOString(), untilTime: new Date().toISOString() });

function setup(vms: Record<string, ReturnType<typeof fakeT3>>) {
  setSystemTime(new Date(now));
  const awake = new Set(Object.keys(vms));
  const store = new Store(openDatabase(":memory:"), testEncryption);
  for (const [vmId, { config }] of Object.entries(vms)) {
    store.insertVm({ id: vmId, provider: "instabox", name: vmId, size: "4x8", state: "ready", createdAt: 0 });
    store.saveSnapshot(vmId, "config", config);
  }
  const woken: string[] = [];
  const fleet = Object.assign(new EventEmitter(), {
    backend: (id: string) => (awake.has(id) ? vms[id]?.backend : undefined),
    connected: () => [...awake],
    ensure: async (id: string) => void woken.push(id),
  }) as unknown as Fleet;
  const hub = new Hub(store, new Settings(store.db), fleet, traffic, { get: () => null, lastDisk: () => null });
  hub.settings.set("usageTimeZone", "UTC");
  const rpc = new Rpc(hub, {} as never, {} as never, traffic, () => false);
  let id = 0;
  const ask = async <T = Summary>(tag: string, payload: Wire = {}) => {
    const sent: Wire[] = [];
    const client: RpcClient = { clientId: "c1", cancels: new Map(), send: (frame) => sent.push(frame), open: () => true };
    await rpc.handle(client, { _tag: "Request", id: ++id, tag, payload });
    const exit = sent.at(-1)?.exit as Wire;
    if (exit._tag !== "Success") throw new Error(JSON.stringify(exit));
    return exit.value as T;
  };
  const fallAsleep = (vmId: string) => {
    awake.delete(vmId);
    store.updateVm(vmId, { state: "sleeping" });
  };
  return {
    hub, store, woken, fallAsleep,
    usage: (input: Wire) => ask("server.getUsageSummary", input),
    ask,
    sleep: async (vmId: string) => {
      await hub.saveBeforeSleep(vmId);
      fallAsleep(vmId);
    },
    wake: (vmId: string) => {
      awake.add(vmId);
      store.updateVm(vmId, { state: "ready", lastActivityAt: Date.now() });
    },
  };
}

test("without a VM the page gets an answer T3 can read", async () => {
  const { usage, hub } = setup({});
  expect(await usage(page(7))).toMatchObject({ contractVersion: 6, buckets: [], sources: [] });
  hub.close();
});

test("a sleeping VM's hours are filed under the days of the time zone asked for", async () => {
  const uses = Array.from({ length: 23 }, (_, index): Use => ({ ago: (index + 0.5) * hourMs, session: `s${index}` }));
  const { usage, sleep, hub } = setup({ vm1: fakeT3(uses) });
  await sleep("vm1");
  const { buckets } = await usage({ ...lastDay(), ...page(2, "Asia/Kolkata"), resolution: "hour" });
  expect(buckets.length).toBeGreaterThan(20);
  for (const { day, hourStart } of buckets) expect(day).toBe(dayOf(Date.parse(hourStart!), "Asia/Kolkata"));
  hub.close();
});

test("VMs that look like one machine count once each, and an account they share counts once", async () => {
  const shared: Use = { ago: hourMs, session: "cursor", tokens: 1_000, provider: "cursor" };
  const vm1 = fakeT3([{ ago: hourMs, session: "a", tokens: 10 }, { ago: dayMs, session: "a", tokens: 20 }, shared]);
  const vm2 = fakeT3([{ ago: hourMs, session: "b", tokens: 5 }, shared]);
  const { usage, hub } = setup({ vm1, vm2 });
  const summary = await usage(page(7));
  expect(tokensOf(summary)).toBe(10 + 20 + 5 + 1_000);
  expect(sessionsOf(summary)).toBe(3);
  const keys = summary.sources.map(({ fingerprint }) => [fingerprint.hostId, fingerprint.provider, fingerprint.resolvedHomePath]);
  expect(keys).toEqual([["vm1", "claude", `/vms/vm1${home}`], ["cursor.com", "cursor", account], ["vm2", "claude", `/vms/vm2${home}`]]);
  expect(new Set(summary.buckets.map(({ sourcePath }) => sourcePath))).toEqual(new Set(keys.map(([, , path]) => path!)));
  // Asked again with nothing new, the buckets stay out. No VM knows the merged answer's revision.
  expect(await usage({ ...page(7), ifRevision: summary.revision })).toMatchObject({ notModified: true, buckets: [], sources: summary.sources });
  expect(vm1.asked.some(({ payload }) => "ifRevision" in payload)).toBe(false);
  hub.close();
});

test("a sleeping VM counts from what it said as it went to sleep, cut to the window, and is not woken", async () => {
  // One session over three days, one from ten days ago, and one from last month.
  const uses = [{ ago: 2 * hourMs, session: "a", tokens: 1 }, { ago: dayMs, session: "a", tokens: 2 }, { ago: 2 * dayMs, session: "a", tokens: 4 }, { ago: 10 * dayMs, session: "b", tokens: 8 }, { ago: 40 * dayMs, session: "c", tokens: 16 }];
  const vm1 = fakeT3(uses);
  const vm2 = fakeT3([{ ago: hourMs, session: "z", tokens: 100 }]);
  const { usage, hub, store, sleep, woken } = setup({ vm1, vm2 });
  await sleep("vm1");
  for (const [days, sessions] of [[7, 1], [30, 2], [90, 3]] as const) {
    const summary = await usage(page(days));
    expect([tokensOf(summary), sessionsOf(summary), messagesOf(summary)]).toEqual([vm1.tokens(page(days)) + 100, sessions + 1, []]);
  }
  const hours = await usage(lastDay());
  expect(tokensOf(hours)).toBe(vm1.tokens(lastDay()) + 100);

  // Five days on it still sleeps, so its days leave the window as they would if it were awake.
  setSystemTime(new Date(now + 5 * dayMs));
  const later = await usage(page(7));
  expect([tokensOf(later), sessionsOf(later), messagesOf(later)]).toEqual([1 + 2 + 100, 2, []]);
  expect(tokensOf(await usage(lastDay()))).toBe(0);

  // What the copy cannot answer is said, and not passed off as the whole.
  expect(messagesOf(await usage(page(120)))).toEqual(["partial: vm1 is asleep. Its saved usage starts on 2026-09-22."]);
  expect(messagesOf(await usage(page(7, "Asia/Kolkata")))).toEqual(["partial: vm1 is asleep. Its saved days follow the clock in UTC."]);
  store.updateVm("vm1", { lastActivityAt: Date.now() });
  expect(messagesOf(await usage(page(7)))).toEqual(["partial: vm1 is asleep. What it used most recently may be missing."]);

  expect(woken).toEqual([]);
  expect(JSON.stringify(store.db.all("SELECT * FROM token_usage_copies"))).not.toContain("sonnet");
  hub.close();
});

test("a sleeping VM's last 24 hours say what they lack, and outlast a save that got only the days", async () => {
  // The last one is an hour after the first sleep.
  const vm1 = fakeT3([{ ago: 23.25 * hourMs, session: "a", tokens: 7 }, { ago: 2 * hourMs, session: "a", tokens: 1 }, { ago: -hourMs, session: "a", tokens: 100 }]);
  const { usage, hub, sleep, wake } = setup({ vm1 });
  const shows = async (window: Wire) => {
    const summary = await usage(window);
    return [tokensOf(summary), messagesOf(summary)];
  };
  await sleep("vm1");
  expect(await shows(lastDay())).toEqual([8, []]);
  // The window now starts within the first saved hour, which holds usage from both sides of that moment.
  setSystemTime(new Date(now + hourMs / 2));
  expect(await shows(lastDay())).toEqual([1, ["partial: vm1 is asleep. What it used near the start of these hours may be missing."]]);
  setSystemTime(new Date(now + hourMs));
  expect(await shows(lastDay())).toEqual([1, []]);

  wake("vm1");
  setSystemTime(new Date(now + hourMs + 60_000));
  vm1.vm.silent = (_tag, { resolution }) => resolution === "hour";
  await sleep("vm1");
  expect(await shows(page(7))).toEqual([108, []]);
  expect(await shows(lastDay())).toEqual([1, ["partial: vm1 is asleep. What it used most recently may be missing."]]);
  hub.close();
});

test("a VM that takes no settings is waited for no longer than any other that does not answer", async () => {
  const vm1 = fakeT3([], { access: { claudeAgent: "denied", codex: "denied", opencode: "denied" } });
  const { usage, hub } = setup({ vm1 });
  hub.settings.set("agentPreferences", { claudeAgent: { usageAccess: "allowed" }, codex: { usageAccess: "allowed" }, opencode: { usageAccess: "allowed" } });
  vm1.vm.silent = () => true;
  const took = async (work: () => Promise<unknown>) => {
    const started = Date.now();
    await work();
    return Date.now() - started;
  };
  expect(await took(() => hub.tokenUsage.keep("vm1", vm1.backend, 15_000))).toBeLessThan(15_100);
  expect(await took(() => usage(page(7)))).toBeLessThan(hub.tokenUsage.answerMs + 100);
  hub.close();
});

test("a VM that fails, is slow or has nothing saved is named, never counted as zero, and holds nothing up", async () => {
  const good = fakeT3([{ ago: hourMs, session: "a", tokens: 7 }]);
  const [failing, slow, old, older] = [fakeT3([]), fakeT3([{ ago: hourMs, session: "b", tokens: 30 }]), fakeT3([]), fakeT3([])];
  const { usage, hub, fallAsleep } = setup({ good, failing, slow, old, older });
  await hub.saveBeforeSleep("slow");
  fallAsleep("old");
  fallAsleep("older");
  failing.vm.failing = true;
  let release = () => {};
  slow.vm.slow = new Promise((resolve) => (release = resolve));
  hub.tokenUsage.answerMs = 20;

  // The first answer goes out without them, marked so that T3 asks again and waits.
  const first = await usage({ ...page(7), provisional: true });
  expect(tokensOf(first)).toBe(37);
  expect(first.sources.filter(({ refreshing }) => refreshing).map(({ fingerprint }) => fingerprint.hostId)).toEqual(["slow", "failing", "slow"]);
  const unsaved = "failed: Not counted yet: old and older. No usage from there is saved, so it counts once the VM wakes.";
  expect(messagesOf(first)).toEqual([unsaved]);

  const second = usage({ ...page(7), awaitRefresh: true });
  setTimeout(release, 60);
  expect(tokensOf(await second)).toBe(37);
  expect((await second).sources.some(({ refreshing }) => refreshing)).toBe(false);
  expect(messagesOf(await second)).toEqual(["failed: failing did not answer, and none of its usage is saved yet.", unsaved]);
  hub.close();
});

test("old copies, untrusted VMs and versions that do not add up are left out", async () => {
  const use = (tokens: number) => [{ ago: hourMs, session: "a", tokens }];
  const vms = { vm1: fakeT3(use(1)), left: fakeT3(use(10)), untrusted: fakeT3(use(100)), older: fakeT3(use(1_000), { version: 5 }), ancient: fakeT3(use(10_000), { version: 3 }) };
  const { usage, hub, store } = setup(vms);
  store.db.run("INSERT INTO old_vms (vm_id, moved_to) VALUES ('left', 'vm1')");
  store.db.run("INSERT INTO distrusted_vms (vm_id, at) VALUES ('untrusted', 1)");
  const summary = await usage(page(7));
  expect(tokensOf(summary)).toBe(1_001);
  expect(summary.contractVersion).toBe(6);
  expect(messagesOf(summary)).toEqual(["failed: ancient runs another version of T3, whose usage does not add up with the rest. It counts once their versions match."]);
  hub.close();
});

test("allowing an agent's usage in T3 reaches every VM, and denying it hides what is saved", async () => {
  const uses = [{ ago: hourMs, session: "a", tokens: 7 }];
  const [vm1, vm2] = [fakeT3(uses, { access: {} }), fakeT3(uses, { access: {} })];
  const { usage, ask, hub, sleep } = setup({ vm1, vm2 });
  await sleep("vm2");
  // T3 reads nothing until the user answers, so its question is passed on, once.
  const before = await usage(page(7));
  expect(before.accessRequests.map(({ instanceId }) => instanceId)).toEqual(["claudeAgent"]);
  expect(tokensOf(before)).toBe(0);

  const answer = (usageAccess: string) =>
    ask<Wire>("server.updateSettings", { patch: {}, providerInstanceMutation: { operation: "upsert", instanceId: "claudeAgent", instance: { driver: "claudeAgent", enabled: true, usageAccess } } });
  const settings = await answer("allowed");
  expect((settings.providerInstances as Record<string, Wire>).claudeAgent).toMatchObject({ usageAccess: "allowed" });
  const after = await usage(page(7));
  expect([tokensOf(after), after.accessRequests]).toEqual([7, []]);
  expect(messagesOf(after)).toEqual(["failed: vm2 is asleep, and what Claude used there was never read. It counts once the VM is back."]);

  await sleep("vm1");
  expect(tokensOf(await usage(page(7)))).toBe(7);
  await answer("denied");
  expect(await usage(page(7))).toMatchObject({ buckets: [], sources: [], accessRequests: [] });
  hub.close();
});

test("usage allowed while a slow VM is waited for is named as missing where it was not read", async () => {
  const uses = [{ ago: hourMs, session: "a", tokens: 7 }];
  const [quick, slow] = [fakeT3(uses, { access: {} }), fakeT3(uses)];
  const { usage, ask, hub } = setup({ quick, slow });
  let release = () => {};
  slow.vm.slow = new Promise((resolve) => (release = resolve));
  const waiting = usage(page(7));
  await Bun.sleep(5);
  await ask("server.updateSettings", { patch: {}, providerInstanceMutation: { operation: "upsert", instanceId: "claudeAgent", instance: { driver: "claudeAgent", enabled: true, usageAccess: "allowed" } } });
  release();
  const summary = await waiting;
  expect([tokensOf(summary), summary.accessRequests, messagesOf(summary)]).toEqual([7, [], ["failed: quick could not read what Claude used."]]);
  hub.close();
});

test("usage denied while a slow VM is waited for is left out of that answer too", async () => {
  const uses = [{ ago: hourMs, session: "a", tokens: 7 }];
  const [quick, slow] = [fakeT3(uses), fakeT3(uses)];
  const { usage, ask, hub } = setup({ quick, slow });
  let release = () => {};
  slow.vm.slow = new Promise((resolve) => (release = resolve));
  const waiting = usage(page(7));
  await Bun.sleep(5);
  expect(quick.asked.some(({ tag }) => tag === "server.getUsageSummary")).toBe(true);
  await ask("server.updateSettings", { patch: {}, providerInstanceMutation: { operation: "upsert", instanceId: "claudeAgent", instance: { driver: "claudeAgent", enabled: true, usageAccess: "denied" } } });
  release();
  expect(await waiting).toMatchObject({ buckets: [], sources: [], accessRequests: [] });
  hub.close();
});

test("a denied agent's usage is not saved, also by a VM that was not told, and is named as missing once allowed again", async () => {
  const uses = [{ ago: hourMs, session: "a", tokens: 7 }];
  const [told, untold] = [fakeT3(uses), fakeT3(uses)];
  const { usage, hub, store, sleep } = setup({ told, untold });
  hub.settings.set("agentPreferences", { claudeAgent: { usageAccess: "denied" } });
  untold.vm.refuses = "server.updateSettings";
  await sleep("told");
  await sleep("untold");
  expect(JSON.stringify(store.tokenUsage("untold"))).not.toContain("sonnet");
  expect(await usage(page(7))).toMatchObject({ buckets: [], sources: [], accessRequests: [] });

  hub.settings.set("agentPreferences", { claudeAgent: { usageAccess: "allowed" } });
  const missing = (name: string) => `failed: ${name} is asleep, and what Claude used there was never read. It counts once the VM is back.`;
  expect(messagesOf(await usage(page(7)))).toEqual([missing("told"), missing("untold")]);
  hub.close();
});

test("new rates are fetched on the awake VMs, and with none awake the last known ones are given", async () => {
  const [vm1, vm2] = [fakeT3([]), fakeT3([])];
  const { ask, hub, sleep } = setup({ vm1, vm2 });
  const newest = { status: "fresh", source: "LiteLLM", fetchedAt: "2026-12-20T11:59:00.000Z", knownModels: 12 };
  vm2.vm.pricing = newest;
  vm1.vm.failing = true;
  expect(await ask<Wire>("server.refreshUsageRates")).toEqual(newest);
  await sleep("vm1");
  expect((await ask<Wire>("server.refreshUsageRates")).status).toBe("fresh");
  await sleep("vm2");
  expect(await ask<Wire>("server.refreshUsageRates")).toEqual({ ...newest, status: "cached" });
  hub.close();
});
