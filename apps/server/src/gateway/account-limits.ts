import type { AgentKind, VmState } from "@vmbridge/contracts";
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

/** States a VM's T3 can be reached from. */
const reachable = new Set<VmState | null>(["starting", "ready", "busy", "sleeping"]);

/**
 * What of a VM's reading clients get. The account's fingerprint stays here, and a reading that failed or waits for an
 * answer inside the VM has no numbers, so the last good one is kept instead.
 */
function readLimits(reported: unknown): Limits | undefined {
  const { checkedAt, windows, zeroSpendCap, resetCredits, unavailable, needsUsageAccess } = (reported ?? {}) as Partial<Limits>;
  if (unavailable || needsUsageAccess || !Array.isArray(windows) || !windows.length || !Number.isFinite(Date.parse(checkedAt ?? ""))) return undefined;
  return { checkedAt: checkedAt!, windows, ...(zeroSpendCap ? { zeroSpendCap } : {}), ...(resetCredits ? { resetCredits } : {}) };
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
  /**
   * The VM that was asked to use a reset and did not say what came of it, by sign-in. Its T3 asks again under the same
   * key, which spends nothing twice, so another press has to go to the same VM.
   */
  private readonly unsettled = new Map<string, string>();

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
    for (const { instanceId, usageLimits, auth } of providers) {
      const limits = readLimits(usageLimits);
      if (!limits || Date.parse(limits.checkedAt) < since) continue;
      const signIn = this.signIn(instanceId);
      if (!signIn || !this.runs(vmId, signIn)) continue;
      // Someone can sign in to another account inside the VM.
      const email = str((auth as Wire | undefined)?.email);
      if (email && signIn.detail?.includes("@") && email.toLowerCase() !== signIn.detail.toLowerCase()) continue;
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

  /** Whether a VM's T3 can read the limits of an account in use. */
  reads(vmId: string) {
    return Object.keys(kinds).some((instanceId) => {
      const signIn = this.signIn(instanceId);
      return signIn !== undefined && this.runs(vmId, signIn);
    });
  }

  /**
   * T3's `provider.consumeResetCredit`, which spends something real. It goes to one VM, once, and only while the device
   * that asked is there to see what came of it. One at a time for an account: VMs do not know of each other's.
   */
  async redeem(call: ToolCall) {
    const { payload, client } = call;
    const instanceId = str(payload.instanceId) ?? "";
    const signIn = this.signIn(instanceId);
    const reply = (exit: Wire) => client.send({ _tag: "Exit", requestId: call.id, exit });
    // Clients offer only what they were shown, so this wakes no VM to find there is none.
    if (!signIn || !this.shown(instanceId)?.resetCredits?.availableCount) return reply({ _tag: "Success", value: { outcome: "noCredit" } });
    const { fingerprint } = signIn;
    if (this.spending.has(fingerprint)) throw new Error("A reset is already being used. Wait for it to finish.");
    const vmId = this.vmFor(signIn);
    if (!vmId) throw new Error(`No VM can use this ${agentName(instanceId)} account now. Nothing was used.`);

    const requestId = String(call.id);
    let left = false;
    client.cancels.set(requestId, () => void (left = true));
    this.spending.add(fingerprint);
    const release = this.hub.fleet.lease(vmId);
    try {
      const backend = await this.hub.fleet.ensure(vmId);
      if (left || !client.open()) throw new Error("The device disconnected. Nothing was used.");
      if (!this.runs(vmId, signIn) || this.signIn(instanceId)?.fingerprint !== fingerprint) {
        throw new Error(`The VM still uses an earlier ${agentName(instanceId)} sign-in. Nothing was used. Try again once its agents are done.`);
      }
      this.unsettled.set(fingerprint, vmId);
      const exit = await this.ask(backend, { instanceId, ...(typeof payload.creditId === "string" ? { creditId: payload.creditId } : {}) });
      if (!exit) throw new Error("The VM did not say whether the reset was used. Check your limits before you try again.");
      if (exit._tag === "Success") {
        this.unsettled.delete(fingerprint);
        if ((exit.value as Wire | null)?.outcome === "reset") this.readAgain(instanceId, signIn, vmId);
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

  /** The other VMs' T3 would go on reporting the limits from before the reset with each turn, until their next check. */
  private readAgain(instanceId: string, signIn: SignIn, except: string) {
    for (const vmId of this.hub.fleet.connected()) {
      if (vmId === except || !this.runs(vmId, signIn)) continue;
      void this.hub.fleet.backend(vmId)?.call("server.refreshProviders", { instanceId, limitsOnly: true, fresh: true }).catch(() => {});
    }
  }

  /** The VM to use a reset on: one that is awake, or else the last used of those asleep, which it wakes. */
  private vmFor(signIn: SignIn): string | undefined {
    const { fleet, store } = this.hub;
    const asked = this.unsettled.get(signIn.fingerprint);
    const vms = store.vms().filter((vm) => vm.distrustedAt === null);
    if (vms.some((vm) => vm.id === asked && reachable.has(vm.state))) return asked;
    const awake = fleet.connected().find((vmId) => this.runs(vmId, signIn));
    if (awake) return awake;
    const asleep = vms.filter(({ state, own }) => state === "sleeping" && (!own?.separate?.agent || own.separate.agent === signIn.kind));
    return asleep.sort((a, b) => Number(a.own !== null) - Number(b.own !== null) || (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0))[0]?.id;
  }

  private runs(vmId: string, { kind, fingerprint }: SignIn) {
    return this.running.get(vmId)?.given.some((given) => given.kind === kind && given.fingerprint === fingerprint) ?? false;
  }

  private signIn(instanceId: string): SignIn | undefined {
    const kind = kinds[instanceId];
    const profile = kind && this.agents.inUse(kind);
    return profile && { kind, profileId: profile.id, detail: profile.detail, fingerprint: this.hub.store.encryption.fingerprint(profile.value) };
  }
}
