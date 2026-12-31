// Issue trackers with a sign-in of their own, such as Linear and Jira. T3 keeps that sign-in, and the team each project
// reads, on one server. VM Bridge saves both and gives them to the T3 on every VM, which does all the work with them.
import { isDeepStrictEqual } from "node:util";
import { message } from "../fleet.ts";
import { sleep } from "../runtime.ts";
import { Secrets } from "../settings.ts";
import type { Backend, Exit } from "../vm/backend.ts";
import type { Hub } from "./hub.ts";
import type { Direction } from "./paths.ts";
import { str, type Wire } from "./types.ts";

/** The team, or Jira project, a project's issues come from. Without `accountId` it is read with the tracker's first account. */
interface Binding {
  tracker: string;
  accountId?: string;
  scope: string;
  additionalScopes?: string[];
}

/** A tracker as T3's settings show it. Never has the key. */
interface Connection extends Wire {
  tracker: string;
  displayName: string;
  connected: boolean;
  account: string | null;
  detail: string | null;
  scopes: { key: string; name: string }[];
  fields?: Record<string, string>;
}

interface Connections {
  trackers: (Connection & { accountId?: string })[];
  accounts?: (Connection & { accountId?: string })[];
  bindings: Record<string, Binding>;
  accountBindings?: Record<string, Binding>;
}

interface Account {
  tracker: string;
  /** Null is the tracker's first account. */
  id: string | null;
  /** Changes with the key, so it tells which VMs have the current one. */
  version: string;
  token: string;
  fields: Record<string, string>;
  /** As a VM's T3 last reported it, for while none is awake. */
  status: Connection;
}

/** An account on one VM, whose T3 makes up an ID of its own for each but the first. */
interface Given {
  tracker: string;
  id: string | null;
  version: string;
}

interface Saved {
  /** Every tracker T3 offers, signed out. */
  trackers: Connection[];
  accounts: Account[];
  bindings: Record<string, Binding>;
  given: Record<string, Given[]>;
}

const secretName = "t3.issueTrackers";
const askMs = 30_000;
/** How long a request waits for its VM to be signed in. A tracker that does not answer must not hold up the others' issues. */
const waitMs = 10_000;
/** As T3's `MAX_ISSUE_TRACKER_ADDITIONAL_SCOPES`. */
const maxAdditionalScopes = 250;

/** T3's own refusal, in its words. */
class TrackerRefused extends Error {
  constructor(
    readonly reason: string,
    detail: string,
  ) {
    super(detail);
  }
}

/** T3's error for a request about trackers that failed. */
export const trackerError = ({ tracker, binding }: Wire, error: unknown): Wire => ({
  _tag: "IssueTrackerConnectionError",
  tracker: str(tracker) ?? str((binding as Wire | null | undefined)?.tracker) ?? "linear",
  reason: error instanceof TrackerRefused ? error.reason : "failed",
  detail: message(error),
});

const signedOut = ({ accountId: _, workspace: __, fields: ___, ...tracker }: Connection): Connection => ({ ...tracker, connected: false, account: null, detail: null, scopes: [] });
const scopesOf = (binding: Binding) => [binding.scope, ...(binding.additionalScopes ?? [])];
const without = <T>(record: Record<string, T>, key: string) => Object.fromEntries(Object.entries(record).filter(([name]) => name !== key));

const isText = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";

function readBinding(value: unknown): Binding {
  const { tracker, accountId, scope, additionalScopes = [] } = (value ?? {}) as Wire;
  const others = Array.isArray(additionalScopes) && additionalScopes.length <= maxAdditionalScopes && additionalScopes.every(isText) ? additionalScopes : undefined;
  if (!isText(tracker) || !isText(scope) || !others || (accountId !== undefined && !isText(accountId))) throw new Error("VM Bridge cannot read this choice.");
  return { tracker, scope, ...(accountId ? { accountId } : {}), ...(others.length ? { additionalScopes: others } : {}) };
}

/** What a device paired for some projects gets of `list`: their bindings, and of the teams only theirs. */
export function trackersOf(list: Wire, own: (projectId: string) => boolean): Wire {
  const { trackers, accounts = [], bindings, accountBindings = {} } = list as unknown as Connections;
  const mine = (record: Record<string, Binding>) => Object.fromEntries(Object.entries(record).filter(([id]) => own(id)));
  const bound = [...Object.values(mine(bindings)), ...Object.values(mine(accountBindings))];
  const narrow = ({ fields: _, ...connection }: Connections["trackers"][number]) => ({
    ...connection,
    scopes: connection.scopes.filter(({ key }) => bound.some((binding) => binding.tracker === connection.tracker && binding.accountId === connection.accountId && scopesOf(binding).includes(key))),
  });
  return { trackers: trackers.map(narrow), accounts: accounts.map(narrow), bindings: mine(bindings), accountBindings: mine(accountBindings) };
}

export class IssueTrackers {
  private readonly secrets: Secrets;
  private readonly saved: Saved;
  private stored: string;
  /** One VM's changes run one at a time. */
  private readonly running = new Map<string, Promise<unknown>>();
  /** The teams each VM's T3 has, by project and with its own IDs for the accounts, as it last said itself. */
  private readonly teams = new Map<string, Map<string, Binding>>();
  /** VMs that lack something, and why. */
  private readonly failures = new Map<string, { at: number; detail: string }>();
  /** The least time between tries for a VM that lacks something, as T3 asks for linked issues again and again. */
  retryMs = 60_000;

  constructor(private readonly hub: Hub) {
    this.secrets = new Secrets(hub.store.db, hub.store.encryption);
    this.stored = this.secrets.get(secretName) ?? "";
    this.saved = this.stored ? (JSON.parse(this.stored) as Saved) : { trackers: [], accounts: [], bindings: {}, given: {} };
  }

  private persist() {
    const next = JSON.stringify(this.saved);
    if (next === this.stored) return;
    this.stored = next;
    this.secrets.set(secretName, next);
  }

  /** Saves a change and gives it to the awake VMs. The others get it as they connect. */
  private save() {
    this.persist();
    for (const vmId of this.hub.fleet.connected()) void this.sync(vmId);
  }

  /** Whether a VM gets the sign-ins. One kept separate gets nothing of the user's, and an older T3 would keep one account in place of another. */
  private takes(vmId: string) {
    const capabilities = this.hub.nativeConfig(vmId)?.environment?.capabilities as Wire | undefined;
    return capabilities?.issueTrackerAccounts === true && !this.hub.store.vmOwn(vmId)?.separate;
  }

  /** The VM to ask about an account: an awake one, or else the one new projects go to. One with limited internet may not reach the tracker. */
  private asked() {
    const vms = this.hub.store.vms().filter((vm) => vm.state !== "gone" && vm.distrustedAt === null && !vm.own?.internet && this.takes(vm.id));
    const home = this.hub.homeVm();
    return (vms.find((vm) => this.hub.fleet.backend(vm.id)) ?? vms.find((vm) => vm.id === home) ?? vms[0])?.id;
  }

  async list(): Promise<Connections> {
    const vmId = this.asked();
    if (vmId && this.hub.fleet.backend(vmId)) await Promise.race([this.sync(vmId), sleep(waitMs)]);
    const { trackers, accounts, bindings } = this.saved;
    const split = (added: boolean) => Object.fromEntries(Object.entries(bindings).filter(([, binding]) => (binding.accountId !== undefined) === added));
    return {
      trackers: trackers.map((tracker) => this.account(tracker.tracker)?.status ?? tracker),
      accounts: accounts.flatMap(({ id, status }) => (id === null ? [] : [{ ...status, accountId: id }])),
      bindings: split(false),
      accountBindings: split(true),
    };
  }

  private account(tracker: unknown, id: unknown = null) {
    return this.saved.accounts.find((account) => account.tracker === tracker && account.id === id);
  }

  /** T3's `issueTrackers.connect`. A VM's T3 checks a new key with the tracker, so with every VM asleep this wakes one. */
  async connect(payload: Wire): Promise<Connection> {
    const { tracker, token, accountId, addAccount } = payload;
    const fields = (payload.fields ?? {}) as Record<string, string>;
    const offered = this.saved.trackers.find((entry) => entry.tracker === tracker);
    if (!offered) throw new TrackerRefused("unknown-tracker", "This server has no such issue tracker.");
    const current = this.account(tracker, accountId);
    if (accountId !== undefined && !current) throw new Error("This account is not saved on the server.");
    if (token === null) {
      const { accounts, bindings } = this.saved;
      this.saved.accounts = accounts.filter((account) => account !== current);
      this.saved.bindings = Object.fromEntries(Object.entries(bindings).filter(([, binding]) => binding.tracker !== tracker || binding.accountId !== accountId));
      this.save();
      return { ...offered, ...(accountId ? { accountId } : {}) };
    }
    if (typeof token !== "string") throw new Error("Enter a key first.");
    const replaced = addAccount === true ? undefined : current;
    const same = (account: Account) => account !== replaced && account.tracker === tracker && account.token === token && isDeepStrictEqual(account.fields, fields);
    if (this.saved.accounts.some(same)) throw new Error("This credential is already connected as another account.");

    const vmId = this.asked();
    if (!vmId) throw new Error("No VM can check this sign-in. Start a thread first, then try again.");
    const release = this.hub.fleet.lease(vmId);
    try {
      const backend = await this.hub.fleet.ensure(vmId);
      const id = addAccount === true ? crypto.randomUUID() : (replaced?.id ?? null);
      return await this.queue(vmId, async () => {
        const wanted = { tracker: offered.tracker, id, version: crypto.randomUUID(), token, fields };
        const status = await this.signIn(vmId, backend, wanted, replaced);
        if (replaced && !this.saved.accounts.includes(replaced)) {
          // Takes the key off the VM again.
          this.save();
          throw new Error("This account was changed or disconnected while its key was checked.");
        }
        // What T3 kept of the fields, which are the ones the tracker has.
        const account = { ...wanted, fields: status.fields ?? {}, status };
        const index = this.saved.accounts.findIndex((entry) => entry.tracker === tracker && entry.id === id);
        this.saved.accounts = index < 0 ? [...this.saved.accounts, account] : this.saved.accounts.with(index, account);
        this.save();
        return { ...status, ...(id ? { accountId: id } : {}) };
      });
    } finally {
      release();
    }
  }

  /** T3's `issueTrackers.bindProject`. */
  bind({ projectId, binding, accountId }: Wire) {
    if (typeof projectId !== "string") throw new Error("VM Bridge cannot read this choice.");
    const { bindings } = this.saved;
    if (binding === null) {
      // As in T3: a client that does not know of added accounts must not remove what it cannot see.
      if (!bindings[projectId] || bindings[projectId].accountId !== accountId) return;
      this.saved.bindings = without(bindings, projectId);
    } else {
      const wanted = readBinding(binding);
      if (!this.account(wanted.tracker, wanted.accountId)) throw new Error("This account is not saved on the server.");
      this.saved.bindings = { ...bindings, [projectId]: wanted };
    }
    this.save();
  }

  forgetProject(projectId: string) {
    if (!this.saved.bindings[projectId]) return;
    this.saved.bindings = without(this.saved.bindings, projectId);
    this.save();
  }

  forgetVm(vmId: string) {
    this.failures.delete(vmId);
    this.teams.delete(vmId);
    if (!this.saved.given[vmId]) return;
    this.saved.given = without(this.saved.given, vmId);
    this.persist();
  }

  private queue<T>(vmId: string, work: () => Promise<T>): Promise<T> {
    const next = (this.running.get(vmId) ?? Promise.resolve()).then(work);
    const settled = next.then(
      () => {},
      () => {},
    );
    this.running.set(vmId, settled);
    void settled.then(() => {
      if (this.running.get(vmId) === settled) this.running.delete(vmId);
    });
    return next;
  }

  /** Makes the T3 on an awake VM match what is saved. Never throws: `ready` tries again, and so does the VM's next connection. */
  sync(vmId: string): Promise<void> {
    return this.queue(vmId, () => this.send(vmId)).then(
      () => void this.failures.delete(vmId),
      (error: unknown) => {
        this.failures.set(vmId, { at: Date.now(), detail: message(error) });
        console.warn(`[hub] could not set up issue trackers on VM ${vmId}: ${message(error)}`);
      },
    );
  }

  /** Before a request for issues goes to a VM: waits for what the VM is being given, and tries again what failed a while ago. */
  async ready(vmId: string) {
    const failure = this.failures.get(vmId);
    if (failure && Date.now() - failure.at >= this.retryMs) void this.sync(vmId);
    const pending = this.running.get(vmId);
    if (pending) await Promise.race([pending, sleep(waitMs)]);
  }

  private async send(vmId: string) {
    const backend = this.hub.fleet.backend(vmId);
    if (!backend || !this.takes(vmId)) return;
    // A save meanwhile replaces these and sends again.
    const { accounts, bindings } = this.saved;
    const list = await this.ask<Connections>(backend, "issueTrackers.list", {});
    const others = this.saved.trackers.filter((tracker) => !list.trackers.some((entry) => entry.tracker === tracker.tracker));
    this.saved.trackers = [...list.trackers.map(signedOut), ...others];

    // First out with what is not wanted, a changed key included: T3 refuses a key that another of its accounts still has.
    const bound = new Map(Object.entries({ ...list.bindings, ...list.accountBindings }));
    this.teams.set(vmId, bound);
    const kept: Given[] = [];
    for (const { accountId, ...status } of [...list.trackers, ...(list.accounts ?? [])]) {
      if (!status.connected) continue;
      const given = this.saved.given[vmId]?.find((entry) => entry.tracker === status.tracker && entry.id === (accountId ?? null));
      const account = given && accounts.find((entry) => entry.version === given.version);
      if (account) {
        account.status = status;
        kept.push(given);
        continue;
      }
      await this.ask(backend, "issueTrackers.connect", { tracker: status.tracker, token: null, ...(accountId ? { accountId } : {}) });
      for (const [projectId, binding] of bound) if (binding.tracker === status.tracker && binding.accountId === accountId) bound.delete(projectId);
    }
    this.saved.given = { ...this.saved.given, [vmId]: kept };

    const failed: string[] = [];
    for (const account of accounts) {
      if (kept.some((given) => given.version === account.version) || !list.trackers.some(({ tracker }) => tracker === account.tracker)) continue;
      try {
        account.status = await this.signIn(vmId, backend, account);
      } catch (error) {
        if (!backend.open) throw error;
        // Revoked since. Any other failure can be this VM's alone.
        if (error instanceof TrackerRefused && error.reason === "rejected") account.status = { ...account.status, account: null, detail: error.message, scopes: [] };
        failed.push(message(error));
      }
    }

    // Teams to lose go first, so that one the VM cannot be given does not keep them there.
    for (const [projectId, { accountId }] of bound) {
      const binding = bindings[projectId];
      if (binding && this.onVm(vmId, binding)) continue;
      await this.ask(backend, "issueTrackers.bindProject", { projectId, binding: null, ...(accountId ? { accountId } : {}) });
      bound.delete(projectId);
    }
    for (const [projectId, binding] of Object.entries(bindings)) {
      const wanted = this.onVm(vmId, binding);
      if (!wanted || isDeepStrictEqual(bound.get(projectId), wanted)) continue;
      await this.ask(backend, "issueTrackers.bindProject", { projectId, binding: wanted });
      bound.set(projectId, wanted);
    }
    this.persist();
    if (failed.length) throw new Error(failed.join(" "));
  }

  /** Signs a VM's T3 in to an account. T3 asks the tracker first, and keeps the key it has when the tracker refuses the new one. */
  private async signIn(vmId: string, backend: Backend, { tracker, id, version, token, fields }: Omit<Account, "status">, replaced?: Account): Promise<Connection> {
    const given = this.saved.given[vmId] ?? [];
    const before = given.find((entry) => entry.version === replaced?.version);
    const target = id === null ? {} : before?.id ? { accountId: before.id } : { addAccount: true };
    const asked = this.ask<Connections["trackers"][number]>(backend, "issueTrackers.connect", { tracker, token, fields, ...target });
    const { accountId, ...status } = await asked.catch((error: unknown) => {
      // T3 may have the new key without having said so. Unknown to VM Bridge, that sign-in is replaced by the next `send`.
      if (!(error instanceof TrackerRefused)) {
        this.saved.given = { ...this.saved.given, [vmId]: given.filter((entry) => entry !== before) };
        this.persist();
      }
      throw error;
    });
    const own = accountId ?? null;
    this.saved.given = { ...this.saved.given, [vmId]: [...given.filter((entry) => entry.tracker !== tracker || entry.id !== own), { tracker, id: own, version }] };
    this.persist();
    return status;
  }

  /** `Backend.call`, but it rejects with T3's reason, which the user has to see. */
  private ask<T>(backend: Backend, tag: string, payload: Wire): Promise<T> {
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cancel = backend.request(tag, payload, (frame) => {
        if (frame._tag !== "Exit") return;
        clearTimeout(timer);
        const { exit } = frame as Exit;
        if (exit._tag === "Success") return resolve(exit.value as T);
        const error = Array.isArray(exit.cause) ? (exit.cause[0] as Wire | undefined)?.error as Wire | undefined : undefined;
        reject(error?._tag === "IssueTrackerConnectionError" ? new TrackerRefused(String(error.reason), String(error.detail)) : new Error("T3 on the VM could not do this. Try again."));
      });
      timer = setTimeout(() => {
        cancel();
        reject(new Error("The VM did not answer in time. Try again."));
      }, askMs);
    });
  }

  private givenFor(vmId: string, binding: Binding) {
    const account = this.account(binding.tracker, binding.accountId);
    return account && this.saved.given[vmId]?.find((given) => given.version === account.version);
  }

  /** A binding as a VM's T3 has it. Undefined while it is not signed in to the account. */
  private onVm(vmId: string, binding: Binding): Binding | undefined {
    const given = this.givenFor(vmId, binding);
    const { accountId: _, ...team } = binding;
    return given && { ...team, ...(given.id ? { accountId: given.id } : {}) };
  }

  /** Whether a tracker is one that every VM shares a sign-in for, rather than a git host's own. */
  shares(tracker: unknown) {
    return this.saved.trackers.some((entry) => entry.tracker === tracker);
  }

  /**
   * Says what a VM's T3 reads a project's team with, to tell whether that changed meanwhile. Undefined unless the VM
   * has said it has the project's current team and account: one that could not be told still reads with the earlier ones.
   */
  reading(vmId: string, projectId: string): string | undefined {
    const binding = this.saved.bindings[projectId];
    const wanted = binding && this.onVm(vmId, binding);
    const teams = this.teams.get(vmId);
    if (!teams || (binding && !wanted) || !isDeepStrictEqual(teams.get(projectId), wanted)) return undefined;
    return JSON.stringify([binding, binding && this.givenFor(vmId, binding)?.version]);
  }

  /** Why a VM must not get a request about an issue: it would answer it for a team or workspace that is not the project's now. */
  refusal(vmId: string, { tracker, projectId }: Wire) {
    return this.shares(tracker) ? this.problem(vmId, String(projectId)) : undefined;
  }

  /** Why the VM that reads a project cannot read its team. The project's other issues list all the same. */
  problem(vmId: string, projectId: string): string | undefined {
    const binding = this.saved.bindings[projectId];
    if (!binding || this.reading(vmId, projectId) !== undefined) return undefined;
    const name = this.saved.trackers.find(({ tracker }) => tracker === binding.tracker)?.displayName ?? binding.tracker;
    if (this.hub.store.vmOwn(vmId)?.separate) return `This repository is kept separate, so its VM does not get your ${name} sign-in.`;
    return this.failures.get(vmId)?.detail ?? (this.givenFor(vmId, binding) ? `Its VM does not have its ${name} team yet. Try again in a minute.` : `Its VM is not signed in to ${name}.`);
  }

  /** The account a project's issues in a tracker are read with. Two workspaces can both have a team ENG, with an ENG-1 each. */
  accountOf(projectId: string, tracker: unknown) {
    const binding = this.saved.bindings[projectId];
    return binding?.tracker === tracker ? binding?.accountId : undefined;
  }

  /** A record from T3's issue list whose keys can name an account, as its cursors do, with the IDs of the other side. */
  accountKeys(record: Record<string, string>, vmId: string, direction: Direction) {
    const pairs = this.saved.accounts.flatMap(({ id, version }) => {
      const own = id && this.saved.given[vmId]?.find((given) => given.version === version)?.id;
      return own ? [direction === "in" ? ([id, own] as const) : ([own, id] as const)] : [];
    });
    return Object.fromEntries(Object.entries(record).map(([key, value]) => [pairs.reduce((text, [from, to]) => text.replace(from, to), key), value]));
  }

  /**
   * Whether an issue request keeps to the teams its project is bound to. Undefined when it is about a git host's issue,
   * which has a number for a key. T3 reads any issue the sign-in can, by its key alone, whatever scope the request names.
   */
  keepsToProject({ projectId, tracker, scope, key, keys }: Wire): boolean | undefined {
    const named = [...(key === undefined ? [] : [key]), ...(Array.isArray(keys) ? keys : [])].map((item) => String(item).trim().toLowerCase());
    const team = String(scope).trim().toLowerCase();
    const binding = this.saved.bindings[String(projectId)];
    const bound = binding?.tracker === tracker && scopesOf(binding!).some((own) => own.toLowerCase() === team);
    if (bound && named.every((item) => item.startsWith(`${team}-`))) return true;
    return named.every((item) => /^\d+$/.test(item)) ? undefined : false;
  }
}
