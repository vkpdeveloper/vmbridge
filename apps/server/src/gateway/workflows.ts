import { EventEmitter } from "node:events";
import { message } from "../fleet.ts";
import { sleep } from "../runtime.ts";
import type { Backend, Exit } from "../vm/backend.ts";
import { checkoutRoot } from "../vm/runtime.ts";
import { readWorkflowNeeds, workflowHookId, workflowsDir, type WorkflowNeeds } from "../vm/workflows.ts";
import type { ToolCall } from "./agent-tools.ts";
import type { Hub } from "./hub.ts";
import { projectRoot, runOnVm, type Direction } from "./paths.ts";
import { str, type ScheduledTasks, type Wire } from "./types.ts";

type Run = Wire & {
  runId: string;
  parentRunId: string | null;
  status: string;
  startedAt: string;
  updatedAt: string;
  endedAt: string | null;
  resumesAt?: string | null;
  retired?: boolean;
  subject?: Wire & { kind: string; url: string | null; address: Wire | null };
};
type Question = Wire & { runId: string; name: string; askedAt: string; thread: ThreadLink | null };
type Step = Wire & ThreadLink;
type Problem = Wire & { message: string; file?: string };
type DefinitionFile = Wire & { name: string; source: string; problems: Problem[] };
type Summary = Wire & { name: string; version: number; triggers: string[] };

interface ThreadLink {
  threadId: string | null;
  environmentId: string | null;
}

interface List {
  workflows: Summary[];
  runs: Run[];
  questions: Question[];
  definition?: { revision: number; problem: string | null };
  unlisted?: { runs: number; questions: number };
}

interface Change {
  _tag: "changed";
  runs: Run[];
  removed: string[];
  questions: Question[];
  closed: { runId: string; name: string }[];
  unlisted?: List["unlisted"];
}

interface Detail extends Wire {
  run: Run;
  steps: Step[];
  questions?: Question[];
  children?: Run[];
}

interface Counts {
  needsYou: number;
  active: number;
  total: number;
}

/** What a VM's T3 last said of its workflows, with its own IDs and paths. */
interface Copy {
  list: List;
  counts: Counts;
  files: { files: DefinitionFile[]; problems: Problem[] };
  /** When a schedule or a run next goes on by itself, as last read from the VM, or guessed where that failed. */
  nextAt: number | null;
  /** When to wake the VM for what its T3 finds only by asking. */
  lookAt: number | null;
  /** When both were last read. */
  readAt: number;
  /** How often VM Bridge woke the VM for them since a read last worked. */
  tries: number;
  hooks: WorkflowNeeds["hooks"];
}

const emptyCopy = (): Copy => ({
  list: { workflows: [], runs: [], questions: [] },
  counts: { needsYou: 0, active: 0, total: 0 },
  files: { files: [], problems: [] },
  nextAt: null,
  lookAt: null,
  readAt: 0,
  tries: 0,
  hooks: [],
});

/**
 * How often a sleeping VM wakes for what its T3 finds only by asking: new issues and pull requests, or one a run waits
 * on. T3 asks every minute, which would keep the VM awake for good, and misses nothing by asking later.
 */
const lookEveryMs = 60 * 60_000;
/** A run that has waited this long for its pull request can wait a day between looks. */
const longWaitMs = 7 * 24 * 60 * 60_000;
const lookDailyMs = 24 * 60 * 60_000;
/** A VM wakes this long before T3 needs it. A time longer past than this is one T3 did not act on, and will not now. */
const nearMs = 2 * 60_000;
/** A run in which nothing changed for this long hangs, and no longer keeps its VM awake. */
const hungMs = 6 * 60 * 60_000;
/** Wakes in a row after which T3's record could still not be read. Then only something else wakes the VM. */
const maxTries = 3;
const saveDelayMs = 2_000;
/** The most runs T3 lists about one issue or pull request. */
const maxAbout = 500;

const byText = (left: string, right: string) => (left === right ? 0 : left < right ? -1 : 1);
const newestFirst = (left: Run, right: Run) => byText(right.startedAt, left.startedAt);
const oldestFirst = (left: Question, right: Question) => byText(left.askedAt, right.askedAt) || byText(left.runId, right.runId) || byText(left.name, right.name);
const questionKey = ({ runId, name }: { runId: string; name: string }) => JSON.stringify([runId, name]);
/** Changes whenever T3 changed the run, so a saved copy with the same stamp is current. */
const stampOf = (run: Run) => JSON.stringify([run.updatedAt, run.progress ?? null]);
const isSchedule = (trigger: string) => /^(every|daily at) /.test(trigger);
const folded = (value: unknown) => (typeof value === "string" ? value.trim().toLowerCase() : value);

const answer = (call: ToolCall, value: unknown) => call.client.send({ _tag: "Exit", requestId: call.id, exit: { _tag: "Success", value } });
const chunk = (call: ToolCall, value: unknown) => call.client.send({ _tag: "Chunk", requestId: call.id, values: [value] });

function applyChange(list: List, change: Change): List {
  const runs = new Map(list.runs.map((run) => [run.runId, run]));
  for (const runId of change.removed) runs.delete(runId);
  for (const run of change.runs) runs.set(run.runId, run);
  const questions = new Map(list.questions.map((question) => [questionKey(question), question]));
  for (const closed of change.closed) questions.delete(questionKey(closed));
  for (const question of change.questions) questions.set(questionKey(question), question);
  return { ...list, runs: [...runs.values()], questions: [...questions.values()], unlisted: change.unlisted };
}

export const workflowHandlers = (hub: Hub): Record<string, (call: ToolCall) => unknown> => ({
  "workflows.subscribe": (call) => hub.workflows.subscribe(call),
  "workflows.counts": (call) => hub.workflows.counts(call),
  "workflows.get": (call) => hub.workflows.get(call),
  "workflows.about": (call) => hub.workflows.about(call),
  "workflows.answer": (call) => hub.workflows.act(call),
  "workflows.resume": (call) => hub.workflows.act(call),
  "workflows.cancel": (call) => hub.workflows.act(call),
  "workflows.getDefinition": (call) => answer(call, hub.workflows.definitions()),
  "workflows.saveDefinition": (call) => hub.workflows.saveFile(call),
  "workflows.deleteDefinition": (call) => hub.workflows.deleteFile(call),
});

/**
 * T3's Workflows over every VM. Each VM's T3 runs the files in its own folder, so a file is on one VM only: on two, its
 * triggers would start everything twice. VM Bridge shows them all as one server's, from what each VM last said, and
 * sends what someone does with a run or file to its VM.
 *
 * T3 makes a run's ID from its workflow and what started it, so two VMs can have the same one. Clients get each with its
 * VM's ID in front (`runOnVm`).
 */
export class Workflows {
  private readonly copies = new Map<string, Copy>();
  private readonly events = new EventEmitter<{ change: [vmId?: string, change?: Change]; counts: [] }>();
  private readonly saves = new Map<string, ReturnType<typeof setTimeout>>();
  /** Goes up whenever a VM's files changed, which has clients read them again. From the clock, so a restart never repeats one. */
  private revision = Date.now();
  /** Which VM each file name stood for when clients last read them. */
  private owners = "";

  constructor(private readonly hub: Hub) {
    this.events.setMaxListeners(0);
    for (const vm of hub.store.vms()) {
      const kept = hub.store.workflowCopy<Copy>(vm.id, "state");
      if (!kept) continue;
      const saved = { ...emptyCopy(), ...kept };
      this.copies.set(vm.id, saved);
      // VM Bridge stopped while it was awake, so what came up since is not known.
      if (vm.state !== "sleeping") this.guess(saved, Date.now());
    }
    hub.on("awake", (vmId) => void this.running(vmId));
    hub.on("offline", (vmId) => {
      const copy = this.copies.get(vmId);
      // Not read just before, as a sleep does: its connection was lost, or Labs is off.
      if (copy && Date.now() - copy.readAt > nearMs) this.guess(copy, Date.now());
      this.save(vmId);
      if (!hub.store.vm(vmId)) this.copies.delete(vmId);
      if (hub.store.vmState(vmId) === "gone" || !this.copies.has(vmId)) this.events.emit("change");
    });
    this.owners = this.fileOwners();
    // A VM's name is part of its files' names. Renamed or deleted, it can leave an open editor on another VM's file.
    const renamed = () => {
      if (this.owners === this.fileOwners()) return;
      this.filesChanged();
      this.events.emit("change");
    };
    hub.fleet.on("changed", renamed);
    hub.on("close", () => {
      hub.fleet.off("changed", renamed);
      for (const timer of this.saves.values()) clearTimeout(timer);
    });
  }

  // What each VM reports

  /** Follows the workflows of a VM whose T3 has them. */
  attach(vmId: string, backend: Backend) {
    if (!this.served(vmId)) return;
    const copy = this.copies.get(vmId) ?? emptyCopy();
    this.copies.set(vmId, copy);
    let revision: number | undefined;
    backend.request("workflows.subscribe", { changes: true }, (frame) => {
      if (frame._tag !== "Chunk") return;
      for (const update of frame.values as (List | Change)[]) {
        // While Labs is off T3 lists nothing, though it keeps it all.
        if (!this.on(vmId)) continue;
        const change = "_tag" in update ? update : undefined;
        copy.list = change ? applyChange(copy.list, change) : (update as List);
        this.saveSoon(vmId);
        this.events.emit("change", vmId, change);
        const latest = copy.list.definition?.revision;
        if (change || latest === revision) continue;
        revision = latest;
        void this.readFiles(vmId, backend);
      }
    });
    backend.request("workflows.counts", {}, (frame) => {
      if (frame._tag !== "Chunk") return;
      copy.counts = (frame.values as Counts[]).at(-1) ?? copy.counts;
      this.saveSoon(vmId);
      this.events.emit("counts");
    });
  }

  /** Returns whether T3 said which files there are. Schedules and webhooks are new with the files, so those are read again too. */
  private async readFiles(vmId: string, backend: Backend) {
    const copy = this.copies.get(vmId);
    const read = await backend.call<Copy["files"]>("workflows.getDefinition", {}).catch(() => null);
    if (!copy || !read) return false;
    copy.files = { files: read.files, problems: read.problems };
    this.filesChanged();
    this.saveSoon(vmId);
    this.events.emit("change");
    void this.running(vmId);
    return true;
  }

  private saveSoon(vmId: string) {
    if (this.saves.has(vmId)) return;
    const timer = setTimeout(() => this.save(vmId), saveDelayMs);
    timer.unref?.();
    this.saves.set(vmId, timer);
  }

  private save(vmId: string) {
    clearTimeout(this.saves.get(vmId));
    this.saves.delete(vmId);
    const copy = this.copies.get(vmId);
    if (copy && this.hub.store.vm(vmId)) this.hub.store.saveWorkflowCopy(vmId, "state", "", copy);
  }

  /** Keeps each run of a VM about to sleep that changed since its copy, newest first, so it opens without waking the VM. */
  async keep(vmId: string, backend: Backend, budgetMs: number) {
    const copy = this.copies.get(vmId);
    if (!copy) return;
    this.save(vmId);
    const { store } = this.hub;
    const stamps = store.workflowStamps(vmId);
    const listed = new Set(copy.list.runs.map((run) => `run:${run.runId}`));
    for (const name of stamps.keys()) if (name !== "state" && !listed.has(name)) store.dropWorkflowCopy(vmId, name);
    const queue = copy.list.runs.filter((run) => stamps.get(`run:${run.runId}`) !== stampOf(run)).sort(newestFirst);
    const deadline = Date.now() + budgetMs;
    const next = async (): Promise<void> => {
      const run = queue.shift();
      const left = deadline - Date.now();
      if (!run || left <= 0) return;
      const detail = await backend.call<Detail>("workflows.get", { runId: run.runId }, left).catch(() => null);
      if (detail && store.vm(vmId)) store.saveWorkflowCopy(vmId, `run:${run.runId}`, stampOf(run), detail);
      return next();
    };
    await Promise.race([Promise.all([next(), next(), next()]), sleep(budgetMs)]);
  }

  // What each VM has, for its sleep, its webhooks and the dashboard

  /** Whether a VM's T3 has workflows, which its settings show from T3 0.1.17 on. */
  private served(vmId: string) {
    return typeof this.hub.nativeConfig(vmId)?.settings?.workflowsEnabled === "boolean";
  }

  /** The Labs switch, which is one for all VMs. While it is off, T3 starts nothing and knows no webhook. */
  private on(vmId: string) {
    return (this.hub.settings.get("t3Settings").workflowsEnabled ?? this.hub.nativeConfig(vmId)?.settings?.workflowsEnabled) === true;
  }

  /**
   * The titles of the runs a sleep now would cut off on an awake VM. Asking runs a command on the VM, which also reads
   * when T3 next needs it awake, so callers ask only when the answer matters.
   */
  async running(vmId: string): Promise<string[]> {
    const copy = this.copies.get(vmId);
    if (!copy || !this.on(vmId) || !this.holds(vmId)) return [];
    const box = this.hub.fleet.box(vmId);
    if (!box) return [];
    let needs: WorkflowNeeds | undefined;
    try {
      needs = await readWorkflowNeeds(box);
    } catch (error) {
      const stopped = copy.tries >= maxTries ? " The VM no longer wakes for them until this works." : "";
      this.hub.traffic.record({ kind: "system", operation: "Could not read when workflows run next", vmId, status: "error", reason: message(error) + stopped });
    }
    const now = Date.now();
    const { list } = copy;
    // A run whose version is no longer in any file does not go on.
    const stuck = new Set(list.runs.filter((run) => run.retired).map((run) => run.runId));
    if (needs) {
      const live = <T extends { trigger?: string; run?: string }>({ trigger, run }: T) =>
        run !== undefined ? !stuck.has(run) : list.workflows.some(({ name }) => trigger?.startsWith(`${name}/`));
      const resumes = list.runs.flatMap((run) => (run.status === "paused" && run.resumesAt ? [Date.parse(run.resumesAt)] : []));
      const times = [...needs.times.filter(live).map(({ at }) => at), ...resumes].filter((at) => at > now - nearMs);
      const looks = needs.polls.filter(live).map(({ since = now }) => now + (now - since > longWaitMs ? lookDailyMs : lookEveryMs));
      copy.nextAt = times.length ? Math.min(...times) : null;
      copy.lookAt = looks.length ? Math.min(...looks) : null;
      copy.hooks = needs.hooks;
      copy.tries = 0;
    } else this.guess(copy, now);
    copy.readAt = now;
    this.save(vmId);
    // What T3 lists still says what runs.
    const running = needs?.running ?? list.runs.filter((run) => run.status === "running").map((run) => ({ run: run.runId, changedAt: Date.parse(run.updatedAt) }));
    const titles = new Map(list.runs.map((run) => [run.runId, str(run.title)]));
    return running.flatMap(({ run, changedAt }) => (stuck.has(run) || now - changedAt > hungMs ? [] : [titles.get(run) || "A workflow run"]));
  }

  /** Without a read, a VM with something to wake for wakes at the time known so far, or in an hour where that is sooner or past. */
  private guess(copy: Copy, now: number) {
    const { workflows, runs } = copy.list;
    const triggers = workflows.flatMap((workflow) => workflow.triggers);
    const goesOn = runs.some((run) => run.endedAt === null && !run.retired && (run.status !== "paused" || run.resumesAt));
    const soonest = (known: number | null) => Math.min(known !== null && known > now - nearMs ? known : Infinity, now + lookEveryMs);
    copy.nextAt = goesOn || triggers.some(isSchedule) ? soonest(copy.nextAt) : null;
    copy.lookAt = triggers.some((trigger) => trigger.startsWith("new ")) ? soonest(copy.lookAt) : null;
  }

  /** When a schedule or a run on a VM next goes on by itself, as last read. Null: never, or not known. */
  nextRun(vmId: string): number | null {
    return this.on(vmId) ? (this.copies.get(vmId)?.nextAt ?? null) : null;
  }

  /** Whether a sleeping VM has to wake for its workflows now. `mayLook` is whether the budget allows a wake nobody asked for. */
  due(vmId: string, now: number, mayLook: () => boolean) {
    const copy = this.copies.get(vmId);
    if (!copy || !this.on(vmId) || copy.tries >= maxTries) return false;
    const near = (at: number | null) => at !== null && now >= at - nearMs;
    return near(copy.nextAt) || (near(copy.lookAt) && mayLook());
  }

  /** Noted as such a wake starts. Until a read works, the next is an hour later, and only a few follow. */
  waking(vmId: string, now: number) {
    const copy = this.copies.get(vmId);
    if (!copy) return;
    copy.tries++;
    copy.nextAt = null;
    copy.lookAt = null;
    this.guess(copy, now);
    this.save(vmId);
  }

  /** Whether a VM has a workflow, or a run that has not ended. */
  holds(vmId: string) {
    const copy = this.copies.get(vmId);
    return Boolean(copy && (copy.files.files.length || copy.list.workflows.length || copy.list.runs.some((run) => run.endedAt === null)));
  }

  /** The workflows a VM runs, by name. */
  names(vmId: string) {
    return (this.copies.get(vmId)?.list.workflows ?? []).map(({ name }) => name);
  }

  /** The webhooks of workflows on every VM, in the shape of a webhook automation. */
  hooks(): { vmId: string; task: ScheduledTasks["tasks"][number]; token: string }[] {
    return this.live().flatMap(([vmId, copy]) => {
      if (!this.on(vmId)) return [];
      // T3 keeps the token of a webhook that was taken out of its file.
      const current = new Set(
        copy.list.workflows.flatMap(({ name, triggers }) =>
          triggers.filter((trigger) => trigger.startsWith("webhook ")).map((trigger) => workflowHookId(name, trigger.slice("webhook ".length))),
        ),
      );
      return copy.hooks.flatMap(({ id, token }) => (current.has(id) ? [{ vmId, task: { id, enabled: true, schedule: { type: "webhook" } }, token }] : []));
    });
  }

  private live() {
    return [...this.copies].filter(([vmId]) => {
      const state = this.hub.store.vmState(vmId);
      return state && state !== "gone";
    });
  }

  // As clients see it

  /** An agent on a linked machine that is one of the fleet's VMs is in this environment, as clients see it. */
  private thread<T extends ThreadLink>(link: T): T {
    const owner = link.environmentId && link.threadId ? this.hub.store.threadVm(link.threadId) : null;
    return owner && this.hub.nativeConfig(owner)?.environment?.environmentId === link.environmentId ? { ...link, environmentId: null } : link;
  }

  private shownRun = (vmId: string) => (run: Run): Run => ({
    ...run,
    runId: runOnVm(vmId, run.runId),
    parentRunId: run.parentRunId && runOnVm(vmId, run.parentRunId),
  });

  private shownQuestion = (vmId: string) => (question: Question): Question => ({
    ...question,
    runId: runOnVm(vmId, question.runId),
    thread: question.thread && this.thread(question.thread),
  });

  private shownDetail(vmId: string, detail: Detail): Detail {
    const shown = this.hub.out(detail, vmId) as Detail;
    return {
      ...shown,
      run: this.shownRun(vmId)(shown.run),
      steps: shown.steps.map((step) => this.thread(step)),
      ...(shown.questions && { questions: shown.questions.map(this.shownQuestion(vmId)) }),
      ...(shown.children && { children: shown.children.map(this.shownRun(vmId)) }),
    };
  }

  /** What the VMs leave out of their lists, together. */
  private unlisted() {
    const left = this.live().flatMap(([, { list }]) => (list.unlisted ? [list.unlisted] : []));
    if (!left.length) return {};
    return { unlisted: { runs: left.reduce((sum, { runs }) => sum + runs, 0), questions: left.reduce((sum, { questions }) => sum + questions, 0) } };
  }

  /** Every VM's list as one server's. Two VMs can have a workflow of the same name, which clients list once. */
  private list() {
    const workflows = new Map<string, Summary>();
    const runs: Run[] = [];
    const questions: Question[] = [];
    for (const [vmId, copy] of this.live()) {
      const list = this.hub.out(copy.list, vmId) as List;
      for (const summary of list.workflows) {
        const seen = workflows.get(summary.name);
        const newest = seen && seen.version > summary.version ? seen : summary;
        const triggers = summary.triggers.map((trigger) => this.paths(trigger, vmId, "out"));
        workflows.set(summary.name, { ...newest, triggers: [...new Set([...(seen?.triggers ?? []), ...triggers])] });
      }
      runs.push(...list.runs.map(this.shownRun(vmId)));
      questions.push(...list.questions.map(this.shownQuestion(vmId)));
    }
    return { workflows: [...workflows.values()], runs: runs.sort(newestFirst), questions: questions.sort(oldestFirst), definition: this.definition(), ...this.unlisted() };
  }

  private definition() {
    return { revision: this.revision, problem: this.live().map(([, { list }]) => list.definition?.problem).find((problem) => problem) ?? null };
  }

  private shownChange(vmId: string, change: Change) {
    const { runs, questions } = this.hub.out({ runs: change.runs, questions: change.questions }, vmId) as Pick<Change, "runs" | "questions">;
    return {
      _tag: "changed",
      runs: runs.map(this.shownRun(vmId)),
      removed: change.removed.map((runId) => runOnVm(vmId, runId)),
      questions: questions.map(this.shownQuestion(vmId)),
      closed: change.closed.map(({ runId, name }) => ({ runId: runOnVm(vmId, runId), name })),
      ...this.unlisted(),
    };
  }

  subscribe(call: ToolCall) {
    const send = (vmId?: string, change?: Change) => chunk(call, vmId && change && call.payload.changes === true ? this.shownChange(vmId, change) : this.list());
    this.events.on("change", send);
    call.client.cancels.set(String(call.id), () => this.events.off("change", send));
    send();
  }

  counts(call: ToolCall) {
    let last = "";
    const send = () => {
      const all = this.live().map(([, copy]) => copy.counts);
      const total = (key: keyof Counts) => all.reduce((sum, counts) => sum + counts[key], 0);
      const counts: Counts = { needsYou: total("needsYou"), active: total("active"), total: total("total") };
      if (JSON.stringify(counts) === last) return;
      last = JSON.stringify(counts);
      chunk(call, counts);
    };
    // A VM that is gone takes its runs with it, which only "change" says.
    this.events.on("counts", send).on("change", send);
    call.client.cancels.set(String(call.id), () => this.events.off("counts", send).off("change", send));
    send();
  }

  // Runs

  private ownerOf(payload: Wire) {
    const id = str(payload.runId) ?? "";
    const at = id.indexOf(".");
    const vmId = id.slice(0, at);
    const state = at > 0 ? this.hub.store.vmState(vmId) : undefined;
    if (!state || state === "gone") throw new Error("No VM has this workflow run any more.");
    return { vmId, runId: id.slice(at + 1) };
  }

  /** The T3 of a VM, which wakes if it sleeps. */
  private async reach(vmId: string) {
    const backend = await this.hub.fleet.ensure(vmId);
    if (!this.served(vmId)) throw new Error(`${this.hub.store.vmLabel(vmId)?.name ?? "This VM"} runs a T3 release without workflows.`);
    return backend;
  }

  /**
   * T3's own answer, which says what is wrong when it refuses. Holds the VM awake until then, waking it if it sleeps.
   * With `touch` off, it does not count as use of the VM.
   */
  private async ask(call: ToolCall, vmId: string, payload: Wire, { touch = true } = {}): Promise<Exit["exit"]> {
    const release = this.hub.fleet.lease(vmId, { touch });
    try {
      const backend = await this.reach(vmId);
      return await new Promise((resolve, reject) => {
        try {
          backend.request(call.tag, this.hub.into(payload, vmId), (frame) => frame._tag === "Exit" && resolve((frame as Exit).exit));
        } catch (error) {
          reject(error);
        }
      });
    } finally {
      release();
    }
  }

  async act(call: ToolCall) {
    const { vmId, runId } = this.ownerOf(call.payload);
    call.client.send({ _tag: "Exit", requestId: call.id, exit: await this.ask(call, vmId, { ...call.payload, runId }) });
  }

  /** The page opens its first run by itself, so a run of a sleeping VM comes from its copy. Only one without a copy wakes it. */
  async get(call: ToolCall) {
    const { vmId, runId } = this.ownerOf(call.payload);
    if (!this.hub.fleet.backend(vmId)) {
      const kept = this.hub.store.workflowCopy<Detail>(vmId, `run:${runId}`);
      if (kept) return answer(call, this.shownDetail(vmId, kept));
      if (call.client.access?.level === "view") throw new Error("This run's VM is asleep, and this device can only view.");
    }
    // The page reads its open run again whenever any run changes, which would keep the VM awake as long as it is open.
    const exit = await this.ask(call, vmId, { runId }, { touch: false });
    if (exit._tag === "Success") return answer(call, this.shownDetail(vmId, exit.value as Detail));
    call.client.send({ _tag: "Exit", requestId: call.id, exit });
  }

  /** Read whenever an issue or pull request opens, so it wakes nothing: a VM that does not answer is read from its copy. */
  async about(call: ToolCall) {
    const { payload } = call;
    const answers = await Promise.all(
      this.live().map(async ([vmId, copy]) => {
        const found = await this.hub.fleet.backend(vmId)?.call<Pick<List, "runs" | "questions">>(call.tag, this.hub.into(payload, vmId), 10_000).catch(() => null);
        const runs = found?.runs ?? copy.list.runs.filter((run) => isAbout(run, payload));
        const ids = new Set(runs.map((run) => run.runId));
        const questions = found?.questions ?? copy.list.questions.filter((question) => ids.has(question.runId));
        const shown = this.hub.out({ runs, questions }, vmId) as Pick<List, "runs" | "questions">;
        return { runs: shown.runs.map(this.shownRun(vmId)), questions: shown.questions.map(this.shownQuestion(vmId)) };
      }),
    );
    const runs = answers.flatMap((found) => found.runs).sort(newestFirst).slice(0, maxAbout);
    const ids = new Set(runs.map((run) => run.runId));
    answer(call, { runs, questions: answers.flatMap((found) => found.questions).filter((question) => ids.has(question.runId)).sort(oldestFirst) });
  }

  // Files

  /** The folders in a workflow's text, which its T3 knows by the VM's paths and clients by VM Bridge's (see paths.ts). */
  private paths(text: string, vmId: string, direction: Direction) {
    const folders = this.hub.projects().flatMap((project) => {
      const checkout = project.vms.find((entry) => entry.vmId === vmId)?.checkoutPath;
      return checkout ? [[checkout, projectRoot(project)] as const] : [];
    });
    // Last, as checkouts are in it. Projects without a remote have no other folder clients know.
    folders.push([checkoutRoot, `/vms/${vmId}${checkoutRoot}`]);
    return folders.reduce((result, [onVm, forClients]) => {
      const [from, to] = direction === "out" ? [onVm, forClients] : [forClients, onVm];
      return result.replace(new RegExp(`(?<![\\w./-])${from.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w.-])`, "g"), () => to);
    }, text);
  }

  /**
   * Every file with its VM, by the name clients know it by: its own, or after its VM's where more than one VM has it. A VM
   * whose name another one has too goes by its ID there, as which of them the name means would change.
   */
  private files() {
    const found = this.live().flatMap(([vmId, copy]) => copy.files.files.map((file) => ({ vmId, file })));
    const vms = this.hub.store.vms().filter((vm) => vm.state !== "gone");
    const label = (vmId: string) => {
      const name = vms.find((vm) => vm.id === vmId)?.name;
      return vms.some((vm) => vm.id !== vmId && (vm.name === name || vm.id === name)) ? vmId : name;
    };
    return new Map(
      found.map((entry) => {
        const { name } = entry.file;
        const alone = found.filter((other) => other.file.name === name).length === 1;
        return [alone ? name : `${label(entry.vmId)}/${name}`, entry];
      }),
    );
  }

  private fileOwners() {
    return JSON.stringify([...this.files()].map(([name, { vmId }]) => [name, vmId]));
  }

  private filesChanged() {
    this.revision++;
    this.owners = this.fileOwners();
  }

  definitions() {
    const files = [...this.files()].sort(([left], [right]) => byText(left, right));
    const owners = new Set(files.map(([, { vmId }]) => vmId));
    // Every VM has a folder of its own. Clients show one: the only one with files, or the one new files go to.
    const [only] = owners;
    const home = owners.size === 1 ? only : this.hub.homeVm();
    return {
      ...(this.hub.out({ directory: workflowsDir }, home ?? "") as { directory: string }),
      single: false,
      files: files.map(([name, { vmId, file }]) => ({
        ...file,
        name,
        source: this.paths(file.source, vmId, "out"),
        problems: file.problems.map((problem) => ({ ...problem, file: name })),
      })),
      problems: this.live().flatMap(([, copy]) => copy.files.problems),
      ...this.definition(),
    };
  }

  /** The VM and name of a file clients know as `name`. Null when no VM has it. */
  private fileAt(name: string) {
    // A name with its VM's ID holds whatever other VMs and files there are by now.
    const [vmId = "", ...rest] = name.split("/");
    const named = this.copies.get(vmId)?.files.files.some((file) => file.name === rest.join("/"));
    if (named && this.live().some(([id]) => id === vmId)) return { vmId, name: rest.join("/") };
    const known = this.files().get(name);
    if (known) return { vmId: known.vmId, name: known.file.name };
    if (this.live().some(([, copy]) => copy.files.files.some((file) => file.name === name))) throw new Error(`More than one VM has ${name}. Open it from the list again.`);
    if (name.includes("/")) throw new Error(`No VM has ${name}.`);
    return null;
  }

  /**
   * The VM a new file goes to. A workflow starts agents only in projects its own VM has, so that is the VM of the first
   * project the file names, by its ID or folder, as for an automation. One that names none goes to the home VM.
   */
  private async place(source: string) {
    const folder = /\/vms\/([^/\s"'`]+)\/workspace\//.exec(source)?.[1];
    if (folder && (this.hub.store.vmState(folder) ?? "gone") !== "gone") return folder;
    const named = this.hub.projects().filter((project) => source.includes(project.id)).sort((left, right) => source.indexOf(left.id) - source.indexOf(right.id));
    if (named[0]) return this.hub.fleet.place(named[0].id);
    return this.hub.homeVm() ?? (await this.hub.fleet.any());
  }

  /** Where a file no VM is known to have goes. Its VM is asked first: T3 would replace one VM Bridge has not read yet. */
  private async newFile(name: string, source: string) {
    const vmId = await this.place(source);
    const release = this.hub.fleet.lease(vmId);
    try {
      if (!(await this.readFiles(vmId, await this.reach(vmId)))) throw new Error("T3 on the VM did not say which files it has. Try again.");
    } finally {
      release();
    }
    if (this.copies.get(vmId)?.files.files.some((file) => file.name === name)) throw new Error("A file with this name already exists.");
    return { vmId, name };
  }

  async saveFile(call: ToolCall) {
    const name = str(call.payload.name) ?? "";
    const source = str(call.payload.source) ?? "";
    await this.changeFile(call, name, async () => this.fileAt(name) ?? (await this.newFile(name, source)), (vmId) => ({ source: this.paths(source, vmId, "in") }));
  }

  async deleteFile(call: ToolCall) {
    const name = str(call.payload.name) ?? "";
    const find = async () => {
      const at = this.fileAt(name);
      if (!at) throw new Error(`No VM has ${name}.`);
      return at;
    };
    await this.changeFile(call, name, find, () => ({}));
  }

  private async changeFile(call: ToolCall, shown: string, find: () => Promise<{ vmId: string; name: string }>, more: (vmId: string) => Wire) {
    let vmId: string;
    let exit: Exit["exit"];
    try {
      const at = await find();
      vmId = at.vmId;
      exit = await this.ask(call, vmId, { name: at.name, ...more(vmId) });
    } catch (error) {
      // Nothing was sent. T3 has no error for this, only problems, which the editor shows beside the file.
      return answer(call, { changed: false, problems: [{ message: message(error) }] });
    }
    if (exit._tag === "Failure") return call.client.send({ _tag: "Exit", requestId: call.id, exit });
    const { changed, problems } = exit.value as { changed: boolean; problems: Problem[] };
    // Read now, so the editor finds the file as it just left it.
    const backend = this.hub.fleet.backend(vmId);
    if (changed && backend) await this.readFiles(vmId, backend);
    answer(call, { changed, problems: problems.map((problem) => ({ ...problem, ...(problem.file && { file: shown }) })) });
  }
}

/** Whether a run is about the issue or pull request `workflows.about` names, as T3 decides it. */
function isAbout({ subject }: Run, payload: Wire) {
  if (!subject) return false;
  if (subject.url !== null && subject.url === payload.subject) return true;
  const same = (item: unknown, keys: string[]) => Boolean(item) && keys.every((key) => folded((item as Wire)[key]) === folded(subject.address?.[key]));
  return (
    (subject.kind === "issue" && same(payload.issue, ["tracker", "host", "scope", "key"])) ||
    (subject.kind === "pullRequest" && same(payload.pullRequest, ["host", "repository", "number"]))
  );
}
