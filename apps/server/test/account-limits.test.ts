import { EventEmitter } from "node:events";
import { afterEach, describe, expect, test } from "bun:test";
import type { DeviceAccess } from "@vmbridge/contracts";
import { AgentAuth, profileContext } from "../src/agent-auth/profiles.ts";
import { openDatabase } from "../src/bun/sqlite.ts";
import type { Fleet } from "../src/fleet.ts";
import { AccountLimits } from "../src/gateway/account-limits.ts";
import { Hub } from "../src/gateway/hub.ts";
import { Rpc, type RpcClient } from "../src/gateway/rpc.ts";
import type { Wire } from "../src/gateway/types.ts";
import { Settings } from "../src/settings.ts";
import { Store } from "../src/store.ts";
import type { Traffic } from "../src/traffic.ts";
import type { Backend } from "../src/vm/backend.ts";
import { testEncryption } from "./key.ts";

const traffic = { record: () => {} } as unknown as Traffic;
const hourMs = 60 * 60_000;
/** A time as T3 writes it, `ms` from now. */
const at = (ms: number) => new Date(Date.now() + ms).toISOString();

const session = (usedPercent: number, resetsAt = at(2 * hourMs)) => ({ id: "primary", kind: "session", label: "Session", usedPercent, resetsAt, windowDurationMins: 300 });
const weekly = (usedPercent: number, resetsAt = at(90 * hourMs)) => ({ id: "secondary", kind: "weekly", label: "Weekly", usedPercent, resetsAt, windowDurationMins: 10_080 });

/** Codex as a VM's T3 reports it. */
const codex = (usageLimits: Wire, email = "work@example.com") => ({
  instanceId: "codex", driver: "codex", enabled: true, installed: true, status: "ready", models: [],
  auth: { status: "authenticated", type: "chatgpt", label: "ChatGPT Pro", email, workspaceId: "workspace-1" },
  usageLimits,
});

const hubs: Hub[] = [];
afterEach(() => hubs.splice(0).forEach((hub) => hub.close()));

/** A VM's T3 server. It answers a reset only when told to with `settle`. */
function t3() {
  let config: ((frame: Wire) => void) | undefined;
  const resets: { payload: Wire; settle: (exit: Wire) => void }[] = [];
  const calls: { tag: string; payload: Wire }[] = [];
  const backend = {
    open: true,
    call: async (tag: string, payload: Wire) => {
      calls.push({ tag, payload });
      return tag === "server.getConfig" ? { environment: { environmentId: "env", orchestrationProtocolVersion: 2, capabilities: {} }, settings: {}, providers: [] } : { providers: [] };
    },
    request: (tag: string, payload: Wire, handler: (frame: Wire) => void) => {
      if (tag === "subscribeServerConfig") config = handler;
      if (tag === "provider.consumeResetCredit") resets.push({ payload, settle: (exit) => handler({ _tag: "Exit", exit }) });
      return () => {};
    },
  };
  return {
    backend: backend as unknown as Backend,
    resets,
    calls,
    report: (...providers: object[]) => config!({ _tag: "Chunk", values: [{ version: 1, type: "providerStatuses", payload: { providers } }] }),
    /** The socket to T3 closes, which ends its open requests. */
    drop() {
      backend.open = false;
      for (const reset of resets) reset.settle({ _tag: "Failure", cause: [{ _tag: "Die", defect: "The VM disconnected. Retry once it is back." }] });
    },
  };
}

function setup(vmIds = ["vm1", "vm2"], db = openDatabase(":memory:")) {
  const store = new Store(db, testEncryption);
  const settings = new Settings(db);
  const agents = new AgentAuth(db, settings, testEncryption);
  for (const [index, id] of vmIds.entries()) {
    if (!store.vm(id)) store.insertVm({ id, provider: "boxd", name: id, size: "2x8", state: "sleeping", createdAt: index });
  }
  /** Saves a ChatGPT sign-in, and has every VM use it. */
  const signIn = (id: string, email = "work@example.com") => {
    const profile = { id, agent: "codex", method: "chatgpt", name: id, detail: email, createdAt: 1, error: null };
    db.run("INSERT INTO agent_profiles (id, profile) VALUES (?, ?)", id, testEncryption.seal(JSON.stringify(profile), profileContext(id)));
    agents.use(id);
  };
  const vms = Object.fromEntries(vmIds.map((id) => [id, t3()]));
  const awake = new Map<string, Backend>();
  const woken: string[] = [];
  const leases: string[] = [];
  /** What a VM's T3 runs with once it wakes: the sign-in in use, unless set here. */
  const earlier = new Map<string, string>();
  /** Runs while a VM wakes. */
  const faults = { waking: async () => {} };
  const fleet = Object.assign(new EventEmitter(), {
    backend: (id: string) => awake.get(id),
    connected: () => [...awake.keys()],
    touch: () => {},
    machineAway: () => false,
    refusal: () => null,
    lease: (id: string) => (leases.push(id), () => void leases.splice(leases.indexOf(id), 1)),
    ensure: async (id: string) => {
      if (!awake.has(id)) {
        woken.push(id);
        await faults.waking();
        await wake(id);
      }
      return awake.get(id);
    },
  }) as unknown as Fleet;
  const hub = new Hub(store, settings, fleet, traffic, { get: () => null, lastDisk: () => null });
  hubs.push(hub);
  hub.accountLimits = new AccountLimits(hub, agents);
  const rpc = new Rpc(hub, {} as never, {} as never, traffic, () => false);
  async function wake(id: string, since = Date.now() - hourMs) {
    const value = agents.values().find((entry) => entry.id === (earlier.get(id) ?? settings.get("agentProfiles").codex))?.value;
    fleet.emit("signedIn", id, value ? [{ kind: "codex", name: "", method: "chatgpt", fingerprint: testEncryption.fingerprint(value) }] : [], since);
    await fleet.onConnect(id, vms[id]!.backend);
    awake.set(id, vms[id]!.backend);
    store.updateVm(id, { state: "ready" });
  }
  const sleep = (id: string) => {
    awake.delete(id);
    store.updateVm(id, { state: "sleeping" });
    fleet.emit("offline", id);
  };
  let requests = 0;
  /** A device's request, with what it was sent so far. */
  const send = (tag: string, payload: Wire = {}, access?: DeviceAccess) => {
    const sent: Wire[] = [];
    const device = { open: true };
    const client: RpcClient = { clientId: "device", cancels: new Map(), send: (frame) => void sent.push(frame as Wire), open: () => device.open, ...(access ? { access } : {}) };
    const done = rpc.handle(client, { _tag: "Request", id: ++requests, tag, payload });
    return { sent, device, done, exit: async () => (await done, sent.find((frame) => frame._tag === "Exit")?.exit as Wire) };
  };
  const providers = async (access?: DeviceAccess) => ((await send("server.getConfig", {}, access).exit()).value as { providers: Wire[] }).providers;
  const limits = async () => (await providers()).find((entry) => entry.instanceId === "codex")?.usageLimits as { checkedAt: string; windows: Wire[]; resetCredits?: Wire } | undefined;
  const used = async () => (await limits())?.windows.map((window) => window.usedPercent);
  const redeem = (access?: DeviceAccess) => send("provider.consumeResetCredit", { instanceId: "codex", creditId: "credit-1" }, access);
  return { db, store, agents, hub, fleet, vms, woken, leases, earlier, faults, signIn, wake, sleep, send, providers, limits, used, redeem };
}

const success = (value: unknown) => ({ _tag: "Success", value });
const refused = (detail: string) => ({ _tag: "Failure", cause: [{ _tag: "Fail", error: { _tag: "ProviderSetupError", instanceId: "codex", operation: "consume-reset-credit", detail } }] });
const viewOnly: DeviceAccess = { level: "view", projects: null };

describe("account limits", () => {
  test("clients get the account's newest reading from any VM, without what tells whose account it is", async () => {
    const { signIn, wake, vms, limits, providers } = setup();
    signIn("work");
    await wake("vm1");
    await wake("vm2");
    const newest = { checkedAt: at(-1_000), windows: [session(40), weekly(12)], resetCredits: { availableCount: 1 } };
    vms.vm2!.report(codex({ ...newest, credentialFingerprint: "account-digest", externalUsage: { label: "Usage", url: "https://example.com/account" } }));
    vms.vm1!.report(codex({ checkedAt: at(-60_000), windows: [session(35), weekly(11)] }));
    expect(await limits()).toEqual(newest);
    for (const access of [undefined, viewOnly]) {
      const shown = JSON.stringify(await providers(access));
      expect(shown).toContain('"usedPercent":40');
      for (const secret of ["work@example.com", "workspace-1", "account-digest", "example.com/account"]) expect(shown).not.toContain(secret);
    }
  });

  test("another account's numbers are never shown", async () => {
    const { signIn, wake, vms, used, earlier, agents } = setup();
    signIn("home", "home@example.com");
    signIn("work");
    // Still busy with the sign-in from before. Its T3 does not always say whose it is.
    earlier.set("vm2", "home");
    await wake("vm1", Date.now() - 10_000);
    await wake("vm2");
    vms.vm2!.report(codex({ checkedAt: at(0), windows: [session(90)] }, ""));
    // T3 on vm1 kept this from before it restarted with the sign-in in use.
    vms.vm1!.report(codex({ checkedAt: at(-20_000), windows: [session(91)] }));
    // Someone signed in to another account in vm1's terminal.
    vms.vm1!.report(codex({ checkedAt: at(-2_000), windows: [session(92)] }, "other@example.com"));
    expect(await used()).toBeUndefined();

    vms.vm1!.report(codex({ checkedAt: at(-1_000), windows: [session(40)] }));
    expect(await used()).toEqual([40]);
    agents.use("home");
    expect(await used()).toBeUndefined();
    agents.use("work");
    expect(await used()).toEqual([40]);
  });

  test("the last reading stays while VMs sleep, VM Bridge restarts or a check fails, but no window outlives its reset", async () => {
    const { db, signIn, wake, sleep, vms, used, send, woken } = setup();
    signIn("work");
    await wake("vm1");
    vms.vm1!.report(codex({ checkedAt: at(-1_000), windows: [session(40, at(150)), weekly(12)] }));
    vms.vm1!.report(codex({ checkedAt: at(0), windows: [], unavailable: { reason: "probeFailed" } }));
    sleep("vm1");
    expect(await used()).toEqual([40, 12]);

    const restarted = setup(["vm1", "vm2"], db);
    expect(await restarted.used()).toEqual([40, 12]);

    const { sent } = send("subscribeServerConfig");
    const shown = () => ((((sent.at(-1)!.values as Wire[])[0]!.config as Wire).providers as Wire[])[0]!.usageLimits as { windows: Wire[] }).windows.map((window) => window.usedPercent);
    expect(shown()).toEqual([40, 12]);
    // The client is told without any VM reporting anything.
    await Bun.sleep(250);
    expect(shown()).toEqual([12]);
    expect(await restarted.used()).toEqual([12]);
    expect([...woken, ...restarted.woken]).toEqual([]);
  });

  test("a refresh asks a VM that runs the account in use, and wakes none", async () => {
    const { signIn, wake, sleep, vms, send, earlier, woken } = setup();
    signIn("home", "home@example.com");
    signIn("work");
    earlier.set("vm1", "home");
    await wake("vm1");
    await wake("vm2");
    const asked = (id: string) => vms[id]!.calls.filter(({ tag, payload }) => tag === "server.refreshProviders" && payload.limitsOnly).length;
    await send("server.refreshProviders", { limitsOnly: true, fresh: true }).done;
    expect([asked("vm1"), asked("vm2")]).toEqual([0, 1]);
    sleep("vm1");
    sleep("vm2");
    await send("server.refreshProviders", { limitsOnly: true, fresh: true }).done;
    expect(woken).toEqual([]);
  });
});

describe("using a reset", () => {
  /** Two VMs asleep, and an account with one reset left. */
  async function withReset() {
    const context = setup();
    context.signIn("work");
    await context.wake("vm1");
    context.vms.vm1!.report(codex({ checkedAt: at(-1_000), windows: [session(100)], resetCredits: { availableCount: 1 } }));
    context.sleep("vm1");
    const asked = () => Object.values(context.vms).flatMap((vm) => vm.resets.map((reset) => reset.payload));
    return { ...context, asked };
  }
  const tick = () => Bun.sleep(5);

  test("wakes one VM, asks it once, holds it awake until it answers, and has the others read the limits again", async () => {
    const { redeem, vms, woken, leases, asked, wake } = await withReset();
    const press = redeem();
    await tick();
    expect(woken).toHaveLength(1);
    expect(leases).toEqual(woken);
    expect(asked()).toEqual([{ instanceId: "codex", creditId: "credit-1" }]);
    const [used, other] = woken[0] === "vm1" ? [vms.vm1!, "vm2"] : [vms.vm2!, "vm1"];
    await wake(other);
    used.resets[0]!.settle(success({ outcome: "reset" }));
    expect(await press.exit()).toEqual(success({ outcome: "reset" }));
    expect(leases).toEqual([]);
    expect(vms[other]!.calls.at(-1)).toEqual({ tag: "server.refreshProviders", payload: { instanceId: "codex", limitsOnly: true, fresh: true } });
    expect(asked()).toHaveLength(1);
  });

  test("is refused for a device that may only view or has some projects, and wakes nothing", async () => {
    const { redeem, woken, asked } = await withReset();
    for (const access of [viewOnly, { level: "full", projects: ["p1"] } satisfies DeviceAccess]) {
      expect(await redeem(access).exit()).toMatchObject({ _tag: "Failure", cause: [{ error: { _tag: "EnvironmentAuthorizationError" } }] });
    }
    expect([woken, asked()]).toEqual([[], []]);
  });

  test("a second press while one runs is refused", async () => {
    const { redeem, vms, wake, asked } = await withReset();
    await wake("vm1");
    await wake("vm2");
    const first = redeem();
    await tick();
    expect(await redeem().exit()).toEqual(refused("A reset is already being used. Wait for it to finish."));
    vms.vm1!.resets[0]!.settle(success({ outcome: "reset" }));
    expect(await first.exit()).toEqual(success({ outcome: "reset" }));
    expect(asked()).toHaveLength(1);
  });

  test("is never sent again by itself when the VM drops, and the next press goes to the same VM", async () => {
    const { redeem, vms, wake, sleep, asked } = await withReset();
    await wake("vm2");
    const press = redeem();
    await tick();
    vms.vm2!.drop();
    expect(await press.exit()).toEqual(refused("The VM did not say whether the reset was used. Check your limits before you try again."));
    sleep("vm2");
    await wake("vm1");
    (vms.vm2!.backend as { open: boolean }).open = true;
    await wake("vm2");
    await tick();
    expect(asked()).toHaveLength(1);

    const again = redeem();
    await tick();
    expect(vms.vm1!.resets).toEqual([]);
    vms.vm2!.resets[1]!.settle(success({ outcome: "alreadyRedeemed" }));
    expect(await again.exit()).toEqual(success({ outcome: "alreadyRedeemed" }));
  });

  test("nothing is spent when the device leaves, the VM keeps an earlier sign-in, or no reset is left", async () => {
    const { redeem, vms, faults, earlier, signIn, agents, wake, sleep, woken, asked } = await withReset();
    const waking = Promise.withResolvers<void>();
    faults.waking = () => waking.promise;
    const press = redeem();
    await tick();
    press.device.open = false;
    waking.resolve();
    await press.done;
    expect(asked()).toEqual([]);

    for (const id of woken.splice(0)) sleep(id);
    signIn("home", "home@example.com");
    agents.use("work");
    for (const id of ["vm1", "vm2"]) earlier.set(id, "home");
    expect(await redeem().exit()).toEqual(refused("The VM still uses an earlier Codex sign-in. Nothing was used. Try again once its agents are done."));
    expect(asked()).toEqual([]);

    for (const id of woken.splice(0)) sleep(id);
    earlier.clear();
    await wake("vm1");
    vms.vm1!.report(codex({ checkedAt: at(0), windows: [session(100)], resetCredits: { availableCount: 0 } }));
    sleep("vm1");
    expect(await redeem().exit()).toEqual(success({ outcome: "noCredit" }));
    expect([woken, asked()]).toEqual([[], []]);
  });
});
