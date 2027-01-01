// T3's Usage page: the tokens the agents on every VM used and what those cost, as one server's answer. What the VMs
// themselves cost is in usage.ts.
import { createHash } from "node:crypto";
import { message } from "../fleet.ts";
import type { VmRow } from "../store.ts";
import type { Backend } from "../vm/backend.ts";
import { agentName } from "./agents.ts";
import type { ToolCall } from "./agent-tools.ts";
import type { Hub } from "./hub.ts";
import type { Wire } from "./types.ts";

const summaryTag = "server.getUsageSummary";
const ratesTag = "server.refreshUsageRates";

interface Input extends Wire {
  sinceDay: string;
  untilDay: string;
  timeZone: string;
  resolution?: "day" | "hour";
  sinceTime?: string;
  untilTime?: string;
  awaitRefresh?: boolean;
  modelFilter?: Wire;
}

interface Bucket extends Wire {
  day: string;
  hourStart?: string;
  provider: string;
  sourcePath?: string;
  sessions: number;
}

/** One folder of transcripts, or one account's usage, that T3 read. */
interface Source extends Wire {
  fingerprint: Wire & { hostId: string; provider: string; resolvedHomePath: string; physicalSourceId?: string };
  status: string;
  distinctSessions: number;
  message: string | null;
  refreshing?: true;
}

interface Pricing extends Wire {
  fetchedAt: string | null;
}

/** An agent T3 may not read the usage of until the user says so. */
interface AccessRequest extends Wire {
  instanceId: string;
  driver: string;
  provider: string;
}

interface Summary extends Wire {
  contractVersion: number;
  readAt: string;
  timeZone: string;
  sinceDay: string;
  buckets: Bucket[];
  sources: Source[];
  pricing: Pricing;
  accessRequests?: AccessRequest[];
}

/** What a VM's T3 answered as the VM went to sleep, for the windows the page has: the days, longest first, and the last 24 hours. */
export interface UsageCopy {
  savedAt: number;
  days: Summary[];
  /** With a time of their own: when T3 answers for the days only, the hours from the sleep before stay. */
  hours?: { savedAt: number; summary: Summary };
}

/** What one VM adds to the answer. */
interface Part {
  vm: VmRow;
  summary: Summary | null;
  /** Lines about what the VM is missing, as sources of their own: T3 shows the message of one that failed or is partial. */
  notes: Source[];
  /** What to say of an agent whose usage `summary` lacks, as the VM was not allowed to read it then. */
  unread?: (agent: string) => string;
  /** It is away, and nothing it used is saved. */
  unsaved?: true;
}

const hourMs = 60 * 60_000;
const dayMs = 24 * hourMs;
const pageDays = [90, 30, 7];
/** T3's versions of the summary whose numbers add up with each other (`USAGE_MERGE_COMPATIBLE_SINCE` to `USAGE_CONTRACT_VERSION`). */
const versions = { oldest: 4, newest: 6 };
/** T3's names of what usage is counted by. It drops a source with any other. */
const kinds = new Set(["claude", "codex", "grok", "cursor", "opencode", "antigravity", "pi", "muse", "githubCopilot"]);
const kindOf = (driver: string) => (driver === "claudeAgent" ? "claude" : driver);

/** The calendar day in a time zone. Throws a RangeError for an unknown zone. */
const dayIn = (timeZone: string, at: number) => new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(at);

/** An account's usage, such as Cursor's, has no folder. Every VM signed in to it reports the whole of it. */
const isFolder = (source: Source) => source.fingerprint.resolvedHomePath.startsWith("/");
const sourceKey = ({ fingerprint }: Source) => `${fingerprint.provider}\n${fingerprint.resolvedHomePath}`;
const bucketKey = (bucket: Bucket) => `${bucket.provider}\n${bucket.sourcePath}`;

const newestPricing = (all: Pricing[]) => all.toSorted((a, b) => (b.fetchedAt ?? "").localeCompare(a.fetchedAt ?? ""))[0];

/** A summary without some kinds of usage. */
const without = (summary: Summary, hidden: Set<string>): Summary => ({
  ...summary,
  buckets: summary.buckets.filter(({ provider }) => !hidden.has(provider)),
  sources: summary.sources.filter(({ fingerprint }) => !hidden.has(fingerprint.provider)),
});

/** The buckets `wanted` keeps, and each source's sessions in them. */
function cut(summary: Summary, wanted: (bucket: Bucket) => boolean): Summary {
  const sources = summary.sources.map((source) => {
    const all = summary.buckets.filter((bucket) => bucketKey(bucket) === sourceKey(source));
    const kept = all.filter(wanted);
    if (kept.length === all.length) return source;
    // A session is in the bucket of each day and model it had, so there are at most this many.
    const most = kept.reduce((sum, bucket) => sum + bucket.sessions, 0);
    return { ...source, distinctSessions: Math.min(source.distinctSessions, most) };
  });
  return { ...summary, sources, buckets: summary.buckets.filter(wanted) };
}

/** A saved copy's answer for a window, when that was saved, and what of the window it lacks. Null when it has none. */
function fromCopy(copy: UsageCopy, input: Input): { summary: Summary; savedAt: number; gaps: string[] } | null {
  const startsOn = ({ sinceDay }: Summary) => `Its saved usage starts on ${sinceDay}.`;
  if (input.resolution !== "hour") {
    // The narrowest that covers the window has the fewest days to cut, so its count of sessions is the closest.
    const covering = copy.days.findLast(({ sinceDay }) => sinceDay <= input.sinceDay);
    const summary = covering ?? copy.days[0];
    if (!summary) return null;
    const gaps = [...(covering ? [] : [startsOn(summary)]), ...(summary.timeZone === input.timeZone ? [] : [`Its saved days follow the clock in ${summary.timeZone}.`])];
    return { summary: cut(summary, ({ day }) => day >= input.sinceDay && day <= input.untilDay), savedAt: copy.savedAt, gaps };
  }
  if (!copy.hours) return null;
  const { savedAt, summary: saved } = copy.hours;
  const [since, until] = [Date.parse(input.sinceTime ?? ""), Date.parse(input.untilTime ?? "")];
  const at = (bucket: Bucket) => Date.parse(bucket.hourStart ?? "");
  const summary = cut(saved, (bucket) => at(bucket) >= since && at(bucket) < until);
  // T3 counts hours from the start of the window, so the saved ones move onto the hours, and days, of this one.
  const buckets = summary.buckets.map((bucket) => {
    const hour = since + Math.floor((at(bucket) - since) / hourMs) * hourMs;
    return { ...bucket, day: dayIn(input.timeZone, hour), hourStart: new Date(hour).toISOString() };
  });
  const start = savedAt - dayMs;
  // Nothing says when in its hour usage was, so an hour the window starts within is left out whole.
  const split = since < start || saved.buckets.some((bucket) => at(bucket) < since && at(bucket) + hourMs > since);
  const gaps = since < start - hourMs ? [startsOn(saved)] : split ? ["What it used near the start of these hours may be missing."] : [];
  return { summary: { ...summary, buckets }, savedAt, gaps };
}

/**
 * The reports without the ones another VM made of the same account: the best reading of an account counts, the latest
 * of equals, as T3 picks among servers.
 */
function accountsOnce(summaries: Summary[]): Summary[] {
  const ranks = ["ok", "partial", "failed", "missing"];
  const readings = summaries
    .flatMap((summary) => summary.sources.filter((source) => !isFolder(source)).map((source) => ({ summary, source })))
    .sort((a, b) => ranks.indexOf(a.source.status) - ranks.indexOf(b.source.status) || b.summary.readAt.localeCompare(a.summary.readAt));
  const owners = new Map<string, Summary>();
  for (const { summary, source } of readings) if (!owners.has(sourceKey(source))) owners.set(sourceKey(source), summary);
  return summaries.map((summary) => {
    const owned = (key: string) => (owners.get(key) ?? summary) === summary;
    return { ...summary, sources: summary.sources.filter((source) => isFolder(source) || owned(sourceKey(source))), buckets: summary.buckets.filter((bucket) => owned(bucketKey(bucket))) };
  });
}

export const tokenUsageHandlers = (hub: Hub) => ({
  [summaryTag]: (call: ToolCall) => hub.tokenUsage.summary(call),
  [ratesTag]: (call: ToolCall) => hub.tokenUsage.rates(call),
});

export class TokenUsage {
  /** How long the page's first answer waits for a VM. T3 then asks again for what is missing, and waits `finalMs`. */
  answerMs = 8_000;
  private readonly finalMs = 60_000;

  constructor(private readonly hub: Hub) {}

  /** Saves the usage of a VM about to sleep, as `save` does. An answer VM Bridge cannot read must not keep the VM awake. */
  async keep(vmId: string, backend: Backend, budgetMs: number) {
    await this.save(vmId, backend, budgetMs).catch((error: unknown) => console.warn(`[hub] could not save what VM ${vmId} used: ${message(error)}`));
  }

  /** For while the VM is away. Without an answer in time, the last copy stays. */
  private async save(vmId: string, backend: Backend, budgetMs: number) {
    const deadline = Date.now() + budgetMs;
    await this.sendAccess(vmId, backend, deadline);
    const timeZone = this.hub.settings.get("usageTimeZone");
    const savedAt = Date.now();
    const untilDay = dayIn(timeZone, savedAt);
    const ask = (window: Wire) => backend.call<Summary>(summaryTag, { untilDay, timeZone, awaitRefresh: true, ...window }, Math.max(deadline - Date.now(), 1)).catch(() => null);
    const days: Summary[] = [];
    let hours: Summary | null = null;
    // One by one, the longest first: T3 reads the transcripts for that one, and has them in memory for the rest.
    for (const count of pageDays) {
      const summary = await ask({ sinceDay: new Date(Date.parse(untilDay) - (count - 1) * dayMs).toISOString().slice(0, 10), resolution: "day" });
      if (!summary) break;
      days.push(summary);
      hours ??= await ask({ sinceDay: dayIn(timeZone, savedAt - dayMs), resolution: "hour", sinceTime: new Date(savedAt - dayMs).toISOString(), untilTime: new Date(savedAt).toISOString() });
    }
    const { store } = this.hub;
    if (!days.length || !store.vm(vmId)) return;
    const last = hours ? { savedAt, summary: hours } : store.tokenUsage(vmId)?.hours;
    const kept = (summary: Summary) => this.allowedOnly(vmId, summary);
    store.saveTokenUsage(vmId, { savedAt, days: days.map(kept), ...(last && { hours: { ...last, summary: kept(last.summary) } }) });
  }

  /** The kinds of usage the user denied for every agent they are of. */
  private denied() {
    const preferences = this.hub.settings.get("agentPreferences");
    const agents = this.hub.agents().map(({ instanceId, driver }) => ({ kind: kindOf(driver), denied: preferences[instanceId]?.usageAccess === "denied" }));
    const allowed = new Set(agents.filter(({ denied }) => !denied).map(({ kind }) => kind));
    return new Set(agents.map(({ kind }) => kind).filter((kind) => !allowed.has(kind)));
  }

  /**
   * A VM's summary to save, without what the user denied: a T3 that could not be told still reads it. Those agents are
   * listed as not read, so that `shown` names them as missing should the user allow them while the VM sleeps.
   */
  private allowedOnly(vmId: string, summary: Summary): Summary {
    const preferences = this.hub.settings.get("agentPreferences");
    const agents = (this.hub.nativeConfig(vmId)?.providers ?? []).filter(({ instanceId, enabled }) => enabled && preferences[instanceId]?.usageAccess === "denied");
    const unread = agents.map(({ instanceId, driver }) => ({ instanceId, driver, provider: kindOf(driver), paths: [] })).filter(({ provider }) => kinds.has(provider));
    const others = (summary.accessRequests ?? []).filter((request) => !unread.some(({ instanceId }) => instanceId === request.instanceId));
    return { ...without(summary, this.denied()), accessRequests: [...others, ...unread] };
  }

  /** The VMs that count. One a move left behind, or is still filling, has the transcripts of another. */
  private vms() {
    const { store } = this.hub;
    return this.hub.workspaceHosts().filter((vm) => !vm.movedTo && store.moveWith(vm.id)?.newVmId !== vm.id);
  }

  async summary(call: ToolCall) {
    const started = Date.now();
    const { hub } = this;
    const { ifRevision, ...payload } = call.payload;
    const input = payload as Input;
    // The page's own requests name a resolution. T3's year in review does not, and counts in UTC wherever the user is.
    if (input.resolution && hub.settings.get("usageTimeZone") !== input.timeZone) {
      dayIn(input.timeZone, started);
      hub.settings.set("usageTimeZone", input.timeZone);
    }
    const parts = await Promise.all(this.vms().map((vm) => this.part(vm, input)));

    const version = Math.max(0, ...parts.map(({ summary }) => summary?.contractVersion ?? 0)) || versions.newest;
    for (const part of parts) {
      const own = part.summary?.contractVersion ?? version;
      if (own === version || (version <= versions.newest && own >= versions.oldest)) continue;
      part.summary = null;
      part.notes = [this.note(part.vm, "failed", `${part.vm.name} runs another version of T3, whose usage does not add up with the rest. It counts once their versions match.`)];
    }
    // One line for them all: after an update to a VM Bridge that saves usage, that is every VM that sleeps.
    const unsaved = parts.filter((part) => part.unsaved);
    const names = new Intl.ListFormat("en").format(unsaved.map(({ vm }) => vm.name));
    unsaved[0]?.notes.push(this.note(unsaved[0].vm, "failed", `Not counted yet: ${names}. No usage from there is saved, so it counts once the VM wakes.`));

    // As the user allows it now. They can say no while a slow VM is waited for, and a VM may not have been told yet.
    const denied = this.denied();
    const preferences = hub.settings.get("agentPreferences");
    const summaries = accountsOnce(parts.flatMap(({ summary }) => (summary ? [without(summary, denied)] : [])));
    const buckets = summaries.flatMap((summary) => summary.buckets);
    const unanswered = summaries.flatMap((summary) => summary.accessRequests ?? []).filter(({ instanceId }) => !preferences[instanceId]?.usageAccess);
    for (const { vm, summary, notes, unread } of parts) {
      const allowed = summary?.accessRequests?.filter(({ instanceId }) => preferences[instanceId]?.usageAccess === "allowed") ?? [];
      for (const { driver, instanceId, provider } of allowed) if (unread) notes.push(this.note(vm, "failed", unread(agentName(driver)), instanceId, provider));
    }
    const requests = new Map(unanswered.map((request) => [request.instanceId, request]));
    const { sinceDay, untilDay, timeZone, modelFilter } = input;
    const revision = createHash("sha256").update(JSON.stringify([version, input.resolution, input.sinceTime, input.untilTime, sinceDay, untilDay, timeZone, modelFilter, buckets])).digest("base64url");
    const same = ifRevision === revision;
    this.answer(call, {
      contractVersion: version,
      readAt: summaries.map(({ readAt }) => readAt).sort().at(-1) ?? new Date().toISOString(),
      timeZone,
      sinceDay,
      untilDay,
      buckets: same ? [] : buckets,
      sources: [...summaries.flatMap((summary) => summary.sources), ...parts.flatMap(({ notes }) => notes)],
      pricing: newestPricing(summaries.map(({ pricing }) => pricing)) ?? this.savedPricing(),
      scanDurationMs: Math.max(0, Date.now() - started),
      ...(modelFilter && { modelFilter }),
      accessRequests: [...requests.values()],
      revision,
      ...(same && { notModified: true }),
    });
  }

  /** What one VM used: as its T3 says now, or as it said when the VM last went to sleep. */
  private async part(vm: VmRow, input: Input): Promise<Part> {
    const backend = this.hub.fleet.backend(vm.id);
    if (backend) {
      const deadline = Date.now() + (input.awaitRefresh ? this.finalMs : this.answerMs);
      await this.sendAccess(vm.id, backend, deadline);
      const summary = await backend.call<Summary>(summaryTag, input, Math.max(deadline - Date.now(), 1)).catch(() => null);
      if (summary) return this.shown(vm, summary, (agent) => `${vm.name} could not read what ${agent} used.`);
    }
    const why = `${vm.name} ${backend ? "did not answer" : vm.state === "sleeping" ? "is asleep" : "is not connected"}`;
    // T3 asks again for a source that is refreshing, and waits longer then.
    const pending = backend !== undefined && !input.awaitRefresh;
    const note = (status: "partial" | "failed", text: string) => (pending ? { ...this.note(vm, status, null), refreshing: true as const } : this.note(vm, status, text));

    const copy = this.hub.store.tokenUsage(vm.id);
    if (copy && input.modelFilter) return { vm, summary: null, notes: [note("failed", `${why}, and its saved usage cannot be counted for some models only.`)] };
    const saved = copy && fromCopy(copy, input);
    if (!saved) return backend ? { vm, summary: null, notes: [note("failed", `${why}, and none of its usage is saved yet.`)] } : { vm, summary: null, notes: [], unsaved: true };
    const limits = [...(backend || (vm.lastActivityAt ?? 0) > saved.savedAt ? ["What it used most recently may be missing."] : []), ...saved.gaps];
    const part = this.shown(vm, saved.summary, (agent) => `${why}, and what ${agent} used there was never read. It counts once the VM is back.`);
    if (pending && part.summary) part.summary.sources = part.summary.sources.map((source) => ({ ...source, refreshing: true }));
    return { ...part, notes: [...part.notes, ...(limits.length ? [note("partial", [`${why}.`, ...limits].join(" "))] : [])] };
  }

  /**
   * A VM's summary as clients see it. VMs share a host name, folders and even device numbers, by which T3 would take
   * them for one machine and count one, so each VM's folders get its ID for a host. It keeps that in a move.
   */
  private shown(vm: VmRow, native: Summary, unread: Part["unread"]): Part {
    const summary = this.hub.out(native, vm.id) as Summary;
    return {
      vm,
      summary: {
        ...summary,
        sources: summary.sources.map((source) => {
          if (!isFolder(source)) return source;
          const { physicalSourceId: _, ...fingerprint } = source.fingerprint;
          return { ...source, fingerprint: { ...fingerprint, hostId: vm.id } };
        }),
      },
      notes: [],
      unread,
    };
  }

  private note(vm: VmRow, status: "partial" | "failed", message: string | null, about = "", provider = this.kindOn(vm.id)): Source {
    const fingerprint = { hostId: vm.id, provider, resolvedHomePath: `/vms/${vm.id}`, volumeId: about };
    return { fingerprint, status, scannedFiles: 0, skippedFiles: 0, malformedRecords: 0, distinctSessions: 0, message };
  }

  /** An agent the VM has, as T3 files every source under one. */
  private kindOn(vmId: string) {
    const agents = this.hub.nativeConfig(vmId)?.providers ?? [];
    return agents.filter(({ enabled }) => enabled).map(({ driver }) => kindOf(driver)).find((kind) => kinds.has(kind)) ?? "claude";
  }

  /** Tells a VM's T3 which agents' usage the user let it read, or not. It reads none that it was not told of. */
  private async sendAccess(vmId: string, backend: Backend, deadline: number) {
    const config = this.hub.nativeConfig(vmId);
    const instances = (config?.settings?.providerInstances ?? {}) as Record<string, Wire>;
    for (const [instanceId, { usageAccess }] of Object.entries(this.hub.settings.get("agentPreferences"))) {
      const current = instances[instanceId];
      const driver = current?.driver ?? config?.providers?.find((agent) => agent.instanceId === instanceId)?.driver;
      if (!usageAccess || !driver || current?.usageAccess === usageAccess) continue;
      const leftMs = deadline - Date.now();
      if (leftMs <= 0) return;
      const providerInstanceMutation = { operation: "upsert", instanceId, instance: { driver, ...current, usageAccess } };
      // Not told, it reports the agent as one to ask about, which `shown` then names.
      this.hub.noteSettings(vmId, await backend.call("server.updateSettings", { patch: {}, providerInstanceMutation }, leftMs).catch(() => null));
    }
  }

  /** Has every awake VM fetch the models' prices again. Sleeping VMs' usage keeps the prices it was saved with. */
  async rates(call: ToolCall) {
    const answers = await Promise.all(this.vms().map((vm) => this.hub.fleet.backend(vm.id)?.call<Pricing>(ratesTag, {}, 2 * this.answerMs).catch(() => null)));
    this.answer(call, newestPricing(answers.flatMap((pricing) => pricing ?? [])) ?? this.savedPricing());
  }

  private savedPricing(): Pricing {
    const saved = newestPricing(this.vms().flatMap((vm) => this.hub.store.tokenUsage(vm.id)?.days[0]?.pricing ?? []));
    return saved?.fetchedAt ? { ...saved, status: "cached" } : { status: "unavailable", source: "VM Bridge", fetchedAt: null, knownModels: 0 };
  }

  private answer(call: ToolCall, value: unknown) {
    call.client.send({ _tag: "Exit", requestId: call.id, exit: { _tag: "Success", value } });
  }
}
