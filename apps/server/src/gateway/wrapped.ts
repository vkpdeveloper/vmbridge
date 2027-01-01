// T3's Wrapped: a year of everything the user did on every VM, as one server's answer.
import type { Backend } from "../vm/backend.ts";
import type { ToolCall } from "./agent-tools.ts";
import type { Hub } from "./hub.ts";

const tag = "server.getWrappedHistory";
const dayMs = 24 * 60 * 60_000;
/** T3's client gives up after 2 minutes, in which it may still have to read the threads. */
const answerMs = 30_000;

/** Its thread, a time, and what was spent then. */
type SpentAt = [thread: number, at: number, usd: number];

/**
 * T3's `WrappedHistory` (t3code packages/contracts/src/wrapped.ts): when things happened on one server in the year.
 * `t` is an index into `threads`, and `m`, `from` and `to` are ones into `models`.
 */
export interface WrappedHistory {
  threads: string[];
  models: { name: string; family: string }[];
  prompts: { t: number; at: number; f: string; m?: number; phone?: 1; untyped?: 1 }[];
  settled: [thread: number, at: number][];
  turns: [thread: number, start: number, end: number][];
  tasks: { t: number; at: number; from?: number; to?: number }[];
  spend?: {
    since: number;
    items: { t: number; m?: number; d?: string; usd: number }[];
    byDay?: SpentAt[];
    byQuarterHour?: SpentAt[];
  };
  namesRetired?: 1;
  countsPaths?: 1;
}

/**
 * The years of several VMs as one, by the rules T3's client adds up several servers with (`mergeHistories` in t3code
 * packages/shared/src/wrappedReport.ts). A thread that moved between VMs is on both: what both have counts once, and its
 * spend is the larger of the two, as the newer copy can include the older.
 *
 * T3's client keeps a year that has every optional field for good, and reads any other again. So a field one VM's T3
 * left out is left out here, instead of passing off the others' part as the whole.
 */
export function mergeWrapped(years: WrappedHistory[]): WrappedHistory {
  const threads = new Map<string, number>();
  const models = new Map<string, { index: number; model: WrappedHistory["models"][number] }>();
  const prompts: WrappedHistory["prompts"] = [];
  const settled = new Map<number, number>();
  const turns: WrappedHistory["turns"] = [];
  const tasks: WrappedHistory["tasks"] = [];
  const items = new Map<string, NonNullable<WrappedHistory["spend"]>["items"][number]>();
  const days = new Map<string, { day: SpentAt; quarterHours: SpentAt[] }>();
  // Only another VM's copy is a duplicate: one VM can have two events at one moment.
  const seen = new Set<string>();
  for (const year of years) {
    const own: string[] = [];
    const isNew = (...parts: (string | number)[]) => {
      const key = parts.join(" ");
      own.push(key);
      return !seen.has(key);
    };
    const threadAt = year.threads.map((id) => {
      const index = threads.get(id) ?? threads.size;
      threads.set(id, index);
      return index;
    });
    const modelAt = year.models.map((model) => {
      const known = models.get(model.name) ?? { index: models.size, model };
      models.set(model.name, known);
      return known.index;
    });
    const thread = (index: number) => threadAt[index]!;
    for (const { m, ...prompt } of year.prompts) {
      const t = thread(prompt.t);
      if (isNew("prompt", t, prompt.at)) prompts.push({ ...prompt, t, ...(m !== undefined && { m: modelAt[m]! }) });
    }
    for (const [t, at] of year.settled) settled.set(thread(t), Math.max(at, settled.get(thread(t)) ?? 0));
    for (const [t, start, end] of year.turns) if (isNew("turn", thread(t), start, end)) turns.push([thread(t), start, end]);
    for (const { from, to, ...task } of year.tasks) {
      const t = thread(task.t);
      if (isNew("task", t, task.at)) tasks.push({ ...task, t, ...(from !== undefined && { from: modelAt[from]! }), ...(to !== undefined && { to: modelAt[to]! }) });
    }
    for (const key of own) seen.add(key);

    for (const { m, ...item } of year.spend?.items ?? []) {
      const spent = { ...item, t: thread(item.t), ...(m !== undefined && { m: modelAt[m]! }) };
      const key = [spent.t, spent.m, spent.d].join(" ");
      if (item.usd > (items.get(key)?.usd ?? 0)) items.set(key, spent);
    }
    const dayKey = (t: number, at: number) => `${thread(t)} ${Math.floor(at / dayMs)}`;
    const quarterHours = Map.groupBy(year.spend?.byQuarterHour ?? [], ([t, at]) => dayKey(t, at));
    for (const [t, at, usd] of year.spend?.byDay ?? []) {
      const key = dayKey(t, at);
      if (usd <= (days.get(key)?.day[2] ?? 0)) continue;
      days.set(key, { day: [thread(t), at, usd], quarterHours: (quarterHours.get(key) ?? []).map(([, at, usd]) => [thread(t), at, usd]) });
    }
  }
  const all = (has: (year: WrappedHistory) => unknown) => years.every(has);
  const starts = years.flatMap(({ spend }) => (spend && spend.since > 0 ? [spend.since] : []));
  return {
    threads: [...threads.keys()],
    models: [...models.values()].map(({ model }) => model),
    prompts: prompts.sort((left, right) => left.at - right.at),
    settled: [...settled],
    turns,
    tasks,
    ...(all(({ spend }) => spend) && {
      spend: {
        since: starts.length ? Math.min(...starts) : 0,
        items: [...items.values()],
        ...(all(({ spend }) => spend?.byDay) && { byDay: [...days.values()].map(({ day }) => day) }),
        ...(all(({ spend }) => spend?.byQuarterHour) && { byQuarterHour: [...days.values()].flatMap(({ quarterHours }) => quarterHours) }),
      },
    }),
    ...(all(({ namesRetired }) => namesRetired) && { namesRetired: 1 }),
    ...(all(({ countsPaths }) => countsPaths) && { countsPaths: 1 }),
  };
}

/** The year of each VM, kept for while it sleeps. T3 only shows a year that is over, so a copy stays right. */
export class Wrapped {
  constructor(private readonly hub: Hub) {}

  /** Reads the year of a VM about to sleep, unless this T3 release already gave it. */
  async keep(vmId: string, backend: Backend, budgetMs: number) {
    if (this.hub.store.wrappedRelease(vmId) !== this.release(vmId)) await this.read(vmId, backend, budgetMs).catch(() => {});
  }

  /** Another T3 release can cover another year, or tell more about this one. */
  private release(vmId: string) {
    return this.hub.nativeConfig(vmId)?.environment?.serverVersion ?? "";
  }

  private async read(vmId: string, backend: Backend, timeoutMs: number) {
    const year = await backend.call<WrappedHistory>(tag, {}, timeoutMs);
    // Without prices, T3 leaves the spend out, and has it another time.
    if (year.spend && this.hub.store.vm(vmId)) this.hub.store.saveWrapped(vmId, this.release(vmId), year);
    return year;
  }

  /** The copy from an older T3 release only counts for a lost VM, of which it is all there is. */
  private async year(vmId: string, isLost: boolean) {
    const { store, fleet } = this.hub;
    const copy = store.wrapped<WrappedHistory>(vmId);
    if (isLost || (copy && store.wrappedRelease(vmId) === this.release(vmId))) return copy;
    const backend = fleet.backend(vmId);
    return backend ? this.read(vmId, backend, answerMs).catch(() => null) : null;
  }

  /**
   * T3's client keeps the answer for good, so it only gets one with every VM's year in it. While a sleeping VM's is not
   * known, it is told what a T3 from before Wrapped says. It then puts the year together from the threads, which VM
   * Bridge has a copy of, without what T3 cannot tell from those, such as the spend, and asks again the next time. Where
   * a thread has no copy, that fails as a whole, and T3 says the year could not be read.
   */
  async answer(call: ToolCall) {
    // A VM whose T3 never ran has no year, and the work of one that moved is on the VM it moved to.
    const vms = this.hub.store.vms().filter((vm) => !vm.movedTo && this.hub.nativeConfig(vm.id));
    const years = await Promise.all(
      vms.map(async (vm) => {
        // Nothing can ask these anymore, so without a copy their year is lost, and the others' is all there is.
        const lost = vm.state === "gone" || vm.distrustedAt !== null;
        return { year: await this.year(vm.id, lost), lost };
      }),
    );
    const known = years.flatMap(({ year }) => year ?? []);
    const isWhole = known.length > 0 && years.every(({ year, lost }) => year || lost);
    call.client.send({
      _tag: "Exit",
      requestId: call.id,
      exit: isWhole ? { _tag: "Success", value: mergeWrapped(known) } : { _tag: "Failure", cause: [{ _tag: "Die", defect: `Unknown request tag: ${tag}` }] },
    });
  }
}
