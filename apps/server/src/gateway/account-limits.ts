import type { AgentKind } from "@vmbridge/contracts";
import type { AgentAuth } from "../agent-auth/profiles.ts";
import type { GivenCredential } from "../store.ts";
import type { Backend, Exit } from "../vm/backend.ts";
import type { ToolCall } from "./agent-tools.ts";
import { agentName } from "./agents.ts";
import type { Hub } from "./hub.ts";
import { str, type ProviderEntry, type Wire } from "./types.ts";

interface Window extends Wire {
  usedPercent: number;
  resetsAt?: string;
  windowDurationMins?: number;
}

/** T3's `ServerProviderUsageLimits`, as far as it works through VM Bridge. */
interface Limits extends Wire {
  checkedAt: string;
  windows: Window[];
  resetCredits?: Wire & { availableCount: number; nextExpiresAt?: string };
}

/** The sign-in an agent uses now. Signing in again to the same profile makes another one: its account can differ. */
interface SignIn {
  instanceId: string;
  kind: AgentKind;
  profileId: string;
  detail: string | null;
  fingerprint: string;
}

/** The agents with limits whose account VM Bridge holds, by T3's ID for them. */
const kinds: Record<string, AgentKind | undefined> = { codex: "codex", claudeAgent: "claude" };

/** T3 gives Codex and Claude up to 25 seconds, then reads the new limits up to four times. */
const redeemMs = 3 * 60_000;
const dayMs = 24 * 60 * 60_000;

/**
 * What of a VM's reading clients get. The account's fingerprint stays here, and a reading that failed or waits for an
 * answer inside the VM has no numbers, so the last good one is kept instead.
 */
function readLimits(reported: unknown): Limits | undefined {
  const { checkedAt, windows, zeroSpendCap, resetCredits, unavailable, needsUsageAccess } = (reported ?? {}) as Partial<Limits>;
  if (unavailable || needsUsageAccess || !Array.isArray(windows) || !windows.length || !Number.isFinite(Date.parse(checkedAt ?? ""))) return undefined;
  return { checkedAt: checkedAt!, windows, ...(zeroSpendCap ? { zeroSpendCap } : {}), ...(resetCredits ? { resetCredits } : {}) };
}

/** Whether a VM's T3 names another account than the sign-in's: someone can sign in to one inside the VM. */
function otherAccount({ detail }: SignIn, provider: ProviderEntry | undefined) {
  const email = str((provider?.auth as Wire | undefined)?.email);
  return email !== undefined && detail !== null && detail.includes("@") && email.toLowerCase() !== detail.toLowerCase();
}

/** When a window starts over, from when its numbers say nothing. T3 gives no time for one nobody used yet. */
const endsAt = ({ resetsAt, windowDurationMins }: Window, checkedAt: string) =>
  resetsAt ? Date.parse(resetsAt) : windowDurationMins ? Date.parse(checkedAt) + windowDurationMins * 60_000 : Infinity;

/**
 * The 5 hour and weekly limits of the Codex and Claude accounts VM Bridge signs VMs in to. Every VM's T3 reads the limits
 * of the account it runs with. Those are the same for all VMs, but for ones that still run an earlier sign-in or do not
 * get it, so a reading counts only from a VM known to run the sign-in in use. The newest is kept for while VMs sleep.
 */
export class AccountLimits {
  /** What each connected VM's T3 runs with, and since when. A reading from before can be another account's. */
  private readonly running = new Map<string, { given: GivenCredential[]; since: number }>();
  /** Tells clients once a window they were shown starts over, by agent. */
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Sign-ins with a reset being used now. */
  private readonly spending = new Set<string>();
  /** How long a VM that did not say what came of a reset may still be using it: T3 gives up well before. Tests shorten it. */
  settleMs = 60_000;

  constructor(
    private readonly hub: Hub,
    private readonly agents: Pick<AgentAuth, "inUse">,
  ) {
    hub.fleet.on("signedIn", (vmId, given, since) => this.running.set(vmId, { given, since }));
    hub.fleet.on("offline", (vmId) => this.running.delete(vmId));
    hub.on("close", () => this.timers.forEach((timer) => clearTimeout(timer)));
  }

  /** Keeps the limits a VM's T3 just reported, unless a newer reading of the account is known. */
  learn(vmId: string, providers: ProviderEntry[] = []) {
    const since = this.running.get(vmId)?.since;
    if (since === undefined) return;
    for (const provider of providers) {
      const limits = readLimits(provider.usageLimits);
      if (!limits || Date.parse(limits.checkedAt) < since) continue;
      const signIn = this.signIn(provider.instanceId);
      if (!signIn || !this.runs(vmId, signIn) || otherAccount(signIn, provider)) continue;
      // A VM's clock that runs ahead must not keep newer readings out.
      const at = Math.min(Date.parse(limits.checkedAt), Date.now());
      const { db } = this.hub.store;
      db.unsynced(() =>
        db.run(
          `INSERT INTO account_limits (profile_id, sign_in, checked_at, limits) VALUES (?, ?, ?, ?)
          ON CONFLICT (profile_id) DO UPDATE SET sign_in = excluded.sign_in, checked_at = excluded.checked_at, limits = excluded.limits
          WHERE excluded.sign_in <> sign_in OR excluded.checked_at > checked_at`,
          signIn.profileId, signIn.fingerprint, at, JSON.stringify({ ...limits, checkedAt: new Date(at).toISOString() }),
        ),
      );
    }
  }

  /** The limits to show for one of T3's agents: the account's newest reading, without the windows that started over since. */
  shown(instanceId: string): Limits | undefined {
    const signIn = this.signIn(instanceId);
    const row = signIn && this.hub.store.db.one<{ limits: string }>("SELECT limits FROM account_limits WHERE profile_id = ? AND sign_in = ?", signIn.profileId, signIn.fingerprint);
    if (!row) return undefined;
    const { resetCredits, ...limits } = JSON.parse(row.limits) as Limits;
    const now = Date.now();
    const windows = limits.windows.filter((window) => endsAt(window, limits.checkedAt) > now);
    if (!windows.length) return undefined;
    clearTimeout(this.timers.get(instanceId));
    // Timers cannot run for a month, as a window can.
    const wait = Math.min(dayMs, ...windows.map((window) => endsAt(window, limits.checkedAt) - now));
    const timer = setTimeout(() => this.hub.emit("config"), wait);
    timer.unref?.();
    this.timers.set(instanceId, timer);
    const expired = resetCredits?.nextExpiresAt !== undefined && Date.parse(resetCredits.nextExpiresAt) <= now;
    return { ...limits, windows, ...(resetCredits && !expired ? { resetCredits } : {}) };
  }

  /** T3's refresh of the limits alone: has one awake VM read each account in use, or the one named. Wakes none. */
  async refresh({ instanceId: only, fresh }: Wire) {
    await Promise.all(
      Object.keys(kinds).map(async (instanceId) => {
        const signIn = only === undefined || only === instanceId ? this.signIn(instanceId) : undefined;
        const vmId = signIn && this.awake(signIn)[0];
        if (vmId) await this.readAgain(vmId, instanceId, fresh === true);
      }),
    );
  }

  /**
   * T3's `provider.consumeResetCredit`, which spends something real. It goes to one VM, once, and only while the device
   * that asked is there to see what came of it. One at a time for an account: VMs do not know of each other's.
   *
   * T3 asks again under the same key only until it has an answer, which VM Bridge may not have heard. So the VM first
   * reads how many resets are left, and none is used when that is fewer than were shown.
   */
  async redeem(call: ToolCall) {
    const { payload, client } = call;
    const instanceId = str(payload.instanceId) ?? "";
    const signIn = this.signIn(instanceId);
    const reply = (exit: Wire) => client.send({ _tag: "Exit", requestId: call.id, exit });
    const offered = this.shown(instanceId)?.resetCredits?.availableCount;
    // Clients offer only what they were shown, so this wakes no VM to find there is none.
    if (!signIn || !offered) return reply({ _tag: "Success", value: { outcome: "noCredit" } });
    const { fingerprint } = signIn;
    if (this.spending.has(fingerprint)) throw new Error("A reset is already being used. Wait for it to finish.");
    if (this.unsettled(signIn)) throw new Error("The VM did not say whether the last reset was used. Wait a minute, then check your limits before you try again.");
    const vmId = this.vmFor(signIn);
    if (!vmId) throw new Error(`No VM can use this ${agentName(instanceId)} account now. Nothing was used.`);

    const requestId = String(call.id);
    let left = false;
    client.cancels.set(requestId, () => void (left = true));
    this.spending.add(fingerprint);
    const release = this.hub.fleet.lease(vmId);
    try {
      const backend = await this.hub.fleet.ensure(vmId);
      if (!this.runs(vmId, signIn)) throw new Error(`The VM still uses an earlier ${agentName(instanceId)} sign-in. Nothing was used. Try again once its agents are done.`);
      const read = await backend.call<{ providers?: ProviderEntry[] }>("server.refreshProviders", { instanceId, omitProviders: false, providerCatalogsOnDemand: false }).catch(() => null);
      const provider = read?.providers?.find((entry) => entry.instanceId === instanceId);
      const limits = readLimits(provider?.usageLimits);
      // After a failed read T3 repeats the one before.
      if (!provider || !limits || !(Date.parse(limits.checkedAt) >= Date.parse(String(provider.checkedAt)))) throw new Error("The VM could not read how many resets are left. Nothing was used.");
      if (otherAccount(signIn, provider) || this.signIn(instanceId)?.fingerprint !== fingerprint) {
        throw new Error(`The VM is signed in to another ${agentName(instanceId)} account. Nothing was used.`);
      }
      this.learn(vmId, [provider]);
      if ((limits.resetCredits?.availableCount ?? 0) < offered) {
        this.othersReadAgain(signIn, vmId);
        throw new Error("Fewer resets are left than you were shown. Nothing was used. Check your limits before you try again.");
      }
      if (left || !client.open()) throw new Error("The device disconnected. Nothing was used.");
      this.asked(signIn, Date.now());
      const exit = await this.ask(backend, { instanceId, ...(typeof payload.creditId === "string" ? { creditId: payload.creditId } : {}) });
      if (!exit) throw new Error("The VM did not say whether the reset was used. Check your limits before you try again.");
      if (exit._tag === "Success") {
        this.asked(signIn, null);
        const outcome = (exit.value as Wire | null)?.outcome;
        if (outcome === "reset" || outcome === "alreadyRedeemed") this.othersReadAgain(signIn, vmId);
      }
      reply(exit);
    } finally {
      release();
      this.spending.delete(fingerprint);
      client.cancels.delete(requestId);
    }
  }

  /** Asks a VM's T3 once. Null when it did not answer, which says nothing of whether the reset was used. */
  private ask(backend: Backend, payload: Wire) {
    return new Promise<Exit["exit"] | null>((resolve, reject) => {
      // Not interrupted then: T3 may be in the middle of it.
      const timer = setTimeout(() => resolve(null), redeemMs);
      try {
        backend.request("provider.consumeResetCredit", payload, (frame) => {
          if (frame._tag !== "Exit") return;
          clearTimeout(timer);
          // A closed socket ends its open requests too.
          resolve(backend.open ? (frame as Exit).exit : null);
        });
      } catch (error) {
        clearTimeout(timer);
        reject(error);
      }
    });
  }

  /** Notes when a VM was asked to use a reset, until it says what came of it. Saved, as VM Bridge can restart meanwhile. */
  private asked({ profileId }: SignIn, at: number | null) {
    this.hub.store.db.run("UPDATE account_limits SET asked_at = ? WHERE profile_id = ?", at, profileId);
  }

  private unsettled({ profileId }: SignIn) {
    const row = this.hub.store.db.one<{ at: number | null }>("SELECT asked_at AS at FROM account_limits WHERE profile_id = ?", profileId);
    return Date.now() - (row?.at ?? 0) < this.settleMs;
  }

  private async readAgain(vmId: string, instanceId: string, fresh: boolean) {
    await this.hub.fleet.backend(vmId)?.call("server.refreshProviders", { instanceId, limitsOnly: true, fresh }).catch(() => {});
  }

  /** After a reset, the other VMs' T3 would go on reporting the limits from before it with each turn, until their next check. */
  private othersReadAgain(signIn: SignIn, except: string) {
    for (const vmId of this.awake(signIn)) if (vmId !== except) void this.readAgain(vmId, signIn.instanceId, true);
  }

  /** The awake VMs that use an account, by what their T3 last said. */
  private awake(signIn: SignIn) {
    const reported = (vmId: string) => this.hub.nativeConfig(vmId)?.providers?.find((provider) => provider.instanceId === signIn.instanceId);
    return this.hub.fleet.connected().filter((vmId) => this.runs(vmId, signIn) && !otherAccount(signIn, reported(vmId)));
  }

  /** The VM to use a reset on: one that is awake, or else the last used of those asleep, which it wakes. */
  private vmFor(signIn: SignIn): string | undefined {
    const asleep = () =>
      this.hub.store
        .vms()
        .filter(({ state, own, distrustedAt }) => state === "sleeping" && distrustedAt === null && (!own?.separate?.agent || own.separate.agent === signIn.kind))
        .sort((a, b) => Number(a.own !== null) - Number(b.own !== null) || (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0));
    return this.awake(signIn)[0] ?? asleep()[0]?.id;
  }

  private runs(vmId: string, { kind, fingerprint }: SignIn) {
    return this.running.get(vmId)?.given.some((given) => given.kind === kind && given.fingerprint === fingerprint) ?? false;
  }

  private signIn(instanceId: string): SignIn | undefined {
    const kind = kinds[instanceId];
    const profile = kind && this.agents.inUse(kind);
    return profile && { instanceId, kind, profileId: profile.id, detail: profile.detail, fingerprint: this.hub.store.encryption.fingerprint(profile.value) };
  }
}
