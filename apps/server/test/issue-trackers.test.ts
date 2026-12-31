import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, test } from "bun:test";
import type { DeviceAccess } from "@vmbridge/contracts";
import { openDatabase } from "../src/bun/sqlite.ts";
import type { Fleet } from "../src/fleet.ts";
import { Hub } from "../src/gateway/hub.ts";
import { Rpc } from "../src/gateway/rpc.ts";
import type { Wire } from "../src/gateway/types.ts";
import { Settings } from "../src/settings.ts";
import { Store } from "../src/store.ts";
import { Traffic } from "../src/traffic.ts";
import type { Backend } from "../src/vm/backend.ts";
import { testEncryption } from "./key.ts";

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
const linearTracker = { tracker: "linear", displayName: "Linear", host: "linear.app", scopeNoun: "team", credential: { label: "Personal API key", helpUrl: null } };

/** Linear's side: who each API key signs in as. Every VM's T3 asks the same one. */
const linear = new Map<string, { account: string; workspace: string; teams: string[] }>();
beforeEach(() => {
  linear.clear();
  linear.set("key-acme", { account: "Robin", workspace: "acme", teams: ["ENG", "OPS"] });
  linear.set("key-acme-2", { account: "Robin", workspace: "acme", teams: ["ENG", "OPS"] });
  linear.set("key-other", { account: "Sam", workspace: "other", teams: ["ENG"] });
});

const withTrackers = { issues: true, issueTrackerAccounts: true };

/** A VM's T3 as far as issue trackers go (`IssueTrackerConnections` and `IssueService` in T3 Code). */
function trackerVm(capabilities: Wire = withTrackers) {
  /** Its API keys, by account. Null is the first account, and T3 makes up the ID of each other one. */
  const keys = new Map<string | null, string>();
  const bindings: Record<string, Wire> = {};
  const asked: { tag: string; payload: Wire }[] = [];
  let made = 0;
  const vm = {
    linearDown: false,
    projects: [] as string[],
    /** Its projects have a GitHub issue each too. */
    github: false,
    refusesTeams: false as boolean | "new",
    /** T3 takes the next key, but its answer never arrives. */
    losesAnswer: false,
    /** What checking a key waits for. */
    checking: undefined as Promise<void> | undefined,
  };
  const serial = Math.random().toString(36).slice(2, 8);

  const refuse = (reason: string, detail: string) => {
    throw { _tag: "IssueTrackerConnectionError", tracker: "linear", reason, detail };
  };
  const connection = (id: string | null): Wire => {
    const key = keys.get(id);
    const who = key && !vm.linearDown ? linear.get(key) : undefined;
    return {
      ...linearTracker,
      ...(id ? { accountId: id } : {}),
      connected: key !== undefined,
      account: who?.account ?? null,
      detail: key && !who ? "Linear rejected the API key." : null,
      ...(who ? { workspace: who.workspace } : {}),
      scopes: (who?.teams ?? []).map((team) => ({ key: team, name: team })),
      ...(key ? { fields: {} } : {}),
    };
  };
  const answers: Record<string, (payload: Wire) => unknown> = {
    "issueTrackers.list": () => {
      const split = (added: boolean) => Object.fromEntries(Object.entries(bindings).filter(([, binding]) => (binding.accountId !== undefined) === added));
      return { trackers: [connection(null)], accounts: [...keys.keys()].filter((id) => id !== null).map(connection), bindings: split(false), accountBindings: split(true) };
    },
    "issueTrackers.connect": ({ token, accountId, addAccount }) => {
      const id = (accountId as string | undefined) ?? null;
      if (id !== null && !keys.has(id)) refuse("failed", "This account is not saved on the server.");
      if (token === null) {
        keys.delete(id);
        for (const [project, binding] of Object.entries(bindings)) if ((binding.accountId ?? null) === id) delete bindings[project];
        return connection(id);
      }
      if (vm.linearDown) refuse("failed", "Linear could not be reached.");
      if (!linear.has(String(token))) refuse("rejected", "Linear rejected the API key.");
      const target = addAccount === true ? `${serial}-${++made}` : id;
      if ([...keys].some(([other, key]) => other !== target && key === token)) refuse("failed", "This credential is already connected as another account.");
      keys.set(target, String(token));
      if (vm.losesAnswer) {
        vm.losesAnswer = false;
        throw new Error("The VM disconnected.");
      }
      return connection(target);
    },
    "issueTrackers.bindProject": ({ projectId, binding, accountId }) => {
      if (vm.refusesTeams === true || (vm.refusesTeams && binding)) refuse("failed", "The project binding could not be saved.");
      const current = bindings[String(projectId)];
      if (binding) bindings[String(projectId)] = binding as Wire;
      else if (current && current.accountId === accountId) delete bindings[String(projectId)];
      return null;
    },
    "issues.list": (payload) => {
      const entries: Wire[] = [];
      const nextCursors: Record<string, string> = {};
      const scopes: Wire[] = [];
      const read = vm.projects.filter((id) => !((payload.excludeProjectIds ?? []) as string[]).includes(id));
      for (const projectId of read) {
        const at = "2026-11-01T00:00:00Z";
        if (vm.github) entries.push({ tracker: "github", host: "github.com", scope: `acme/${projectId}`, key: "1", title: "on GitHub", projectId, updatedAt: at, createdAt: at });
        const binding = bindings[projectId];
        const who = linear.get(keys.get((binding?.accountId as string | undefined) ?? null) ?? "");
        if (!binding || !who) continue;
        const cursor = `linear.app ${binding.accountId ? `${binding.accountId}/` : ""}${String(binding.scope).toLowerCase()}`;
        if (payload.cursors && !(cursor in (payload.cursors as Wire))) continue;
        const key = `${binding.scope}-${payload.cursors ? 1 : 2}`;
        entries.push({ tracker: "linear", host: "linear.app", scope: binding.scope, key, title: `${who.workspace} ${key}`, projectId, updatedAt: "2026-12-01T00:00:00Z", createdAt: "2026-12-01T00:00:00Z" });
        scopes.push({ projectId, tracker: "linear", host: "linear.app", scope: binding.scope });
        if (!payload.cursors) nextCursors[cursor] = "next";
      }
      return { viewers: {}, trackers: [], entries, errors: [], nextCursors, scopes };
    },
  };
  const backend = {
    open: true,
    call: async (tag: string) => (tag === "server.getConfig" ? { environment: { orchestrationProtocolVersion: 2, capabilities }, settings: {}, keybindings: [], providers: [] } : {}),
    json: async () => ({ projects: [] }),
    request: (tag: string, payload: Wire, handler: (frame: Wire) => void) => {
      if (/subscribe/i.test(tag)) return () => {};
      asked.push({ tag, payload: structuredClone(payload) });
      queueMicrotask(async () => {
        if (tag === "issueTrackers.connect" && payload.token !== null) await vm.checking;
        try {
          handler({ _tag: "Exit", exit: { _tag: "Success", value: structuredClone(answers[tag]?.(payload) ?? null) } });
        } catch (error) {
          handler({ _tag: "Exit", exit: { _tag: "Failure", cause: [{ _tag: "Fail", error }] } });
        }
      });
      return () => {};
    },
  } as unknown as Backend;
  // `issues.list` is asked with `call`.
  const { call } = backend;
  Object.assign(backend, {
    call: async (tag: string, payload: Wire) => {
      if (!answers[tag]) return call.call(backend, tag, payload);
      asked.push({ tag, payload: structuredClone(payload) });
      return answers[tag](payload);
    },
  });
  /** What this VM's T3 holds: its keys, first account first, and each project's team. */
  const holds = () => ({ keys: [...keys.values()].sort(), teams: Object.fromEntries(Object.entries(bindings).map(([id, binding]) => [id, `${keys.get((binding.accountId as string | undefined) ?? null)} ${binding.scope}`])) });
  return { backend, asked, vm, keys, holds, changes: () => asked.filter(({ tag }) => tag === "issueTrackers.connect" || tag === "issueTrackers.bindProject").length };
}

type Vm = ReturnType<typeof trackerVm>;

/** p1 on vm1, p2 on vm2 and p3 on vm3, which is kept separate. All asleep until woken. */
function setup(vms: Record<string, Vm>, db = openDatabase(":memory:")) {
  const store = new Store(db, testEncryption);
  if (!store.vm("vm1")) {
    for (const n of [1, 2, 3]) {
      const own = n === 3 ? { own: { repo: "acme/p3", separate: { github: false, agent: null } } } : {};
      store.insertVm({ id: `vm${n}`, provider: "instabox", name: `vm${n}`, size: "4x8", state: "ready", createdAt: n, ...own });
      store.insertProject({ id: `p${n}`, url: `https://github.com/acme/p${n}.git`, branch: "main", title: `p${n}`, createdAt: 0 });
      store.addProjectVm(`p${n}`, `vm${n}`);
      store.setCheckout(`p${n}`, `vm${n}`, `/workspace/p${n}`);
    }
  }
  for (const [id, { vm }] of Object.entries(vms)) vm.projects = [id.replace("vm", "p")];
  const awake: Record<string, Backend | undefined> = {};
  const woken: string[] = [];
  const fleet = Object.assign(new EventEmitter(), {
    backend: (id: string) => awake[id],
    connected: () => Object.keys(awake).filter((id) => awake[id]),
    ensure: async (id: string) => {
      if (!awake[id]) {
        woken.push(id);
        await wake(id);
      }
      return awake[id];
    },
    lease: () => () => {},
    any: async () => {},
  }) as unknown as Fleet;
  const settings = new Settings(db);
  settings.set("defaultProvider", "instabox");
  const traffic = new Traffic(db);
  const hub = new Hub(store, settings, fleet, traffic, { get: () => null, lastDisk: () => null });
  const rpc = new Rpc(hub, {} as never, {} as never, traffic, () => false);
  async function wake(...ids: string[]) {
    for (const id of ids) {
      await hub.fleet.onConnect(id, vms[id]!.backend);
      awake[id] = vms[id]!.backend;
      hub.fleet.emit("awake", id);
    }
    await settle();
  }
  const sleep = (id: string) => void (awake[id] = undefined);
  let serial = 0;
  /** A client's request: its answer, or T3's error. */
  const ask = async (tag: string, payload: Wire = {}, access?: DeviceAccess) => {
    const sent: Wire[] = [];
    await rpc.handle({ clientId: "c1", access, cancels: new Map(), send: (frame) => sent.push(frame as Wire), open: () => true }, { _tag: "Request", id: ++serial, tag, payload });
    const exit = sent.find((frame) => frame._tag === "Exit")!.exit as Wire;
    await settle();
    if (exit._tag === "Success") return { value: exit.value as Wire };
    const [cause] = exit.cause as Wire[];
    return { value: {} as Wire, error: (cause!.error ?? cause) as Wire };
  };
  const connect = async (token: string | null, more: Wire = {}) => (await ask("issueTrackers.connect", { tracker: "linear", token, ...more })).value;
  const bind = (projectId: string, scope: string, more: Wire = {}) => ask("issueTrackers.bindProject", { projectId, binding: { tracker: "linear", scope, ...more } });
  const list = async (access?: DeviceAccess) => (await ask("issueTrackers.list", {}, access)).value as { trackers: Wire[]; accounts: Wire[]; bindings: Wire; accountBindings: Wire };
  return { db, hub, wake, sleep, woken, ask, connect, bind, list };
}

describe("one sign-in to an issue tracker for every VM", () => {
  test("reaches the VMs that are awake, and the others as they wake, with each project's team", async () => {
    const vms = { vm1: trackerVm(), vm2: trackerVm() };
    const { hub, wake, connect, bind, list, woken } = setup(vms);
    await wake("vm1");
    expect((await list()).trackers).toMatchObject([{ tracker: "linear", connected: false, scopes: [] }]);
    expect((hub.descriptor().capabilities as Wire).issueTrackerAccounts).toBe(true);
    expect(await connect("key-acme")).toMatchObject({ connected: true, account: "Robin", workspace: "acme" });
    await bind("p2", "ENG");
    expect(vms.vm1.holds()).toEqual({ keys: ["key-acme"], teams: { p2: "key-acme ENG" } });
    expect(woken).toEqual([]);

    await wake("vm2");
    expect(vms.vm2.holds()).toEqual(vms.vm1.holds());
    // Nothing is sent again to a VM that has it all.
    const sent = vms.vm2.changes();
    await wake("vm2");
    expect(vms.vm2.changes()).toBe(sent);
    expect(await list()).toMatchObject({ trackers: [{ connected: true, account: "Robin", scopes: [{ key: "ENG" }, { key: "OPS" }] }], accounts: [], bindings: { p2: { tracker: "linear", scope: "ENG" } } });
  });

  test("a disconnect, an unbind and a changed key reach a VM that slept through them", async () => {
    const vms = { vm1: trackerVm(), vm2: trackerVm() };
    const { wake, sleep, connect, bind, list, ask } = setup(vms);
    await wake("vm1", "vm2");
    await connect("key-acme");
    const added = (await connect("key-other", { addAccount: true })).accountId;
    await bind("p1", "ENG");
    await bind("p2", "ENG", { accountId: added });
    expect(vms.vm2.holds()).toEqual({ keys: ["key-acme", "key-other"], teams: { p1: "key-acme ENG", p2: "key-other ENG" } });

    sleep("vm2");
    // The two accounts end up with each other's key, which T3 refuses one at a time while the other still has it.
    await connect("key-acme-2");
    await connect("key-acme", { accountId: added });
    await connect("key-other");
    await ask("issueTrackers.bindProject", { projectId: "p1", binding: null });
    await wake("vm2");
    expect(vms.vm1.holds()).toEqual({ keys: ["key-acme", "key-other"], teams: { p2: "key-acme ENG" } });
    expect(vms.vm2.holds()).toEqual(vms.vm1.holds());

    sleep("vm2");
    await connect(null, { accountId: added });
    await connect(null);
    expect(await list()).toMatchObject({ trackers: [{ connected: false, account: null, scopes: [] }], accounts: [], bindings: {}, accountBindings: {} });
    await wake("vm2");
    expect(vms.vm2.holds()).toEqual({ keys: [], teams: {} });
  });

  test("while every VM sleeps, the settings still show, a new key wakes one VM to check it, and a refused one changes nothing", async () => {
    const vms = { vm1: trackerVm(), vm2: trackerVm() };
    const { wake, sleep, connect, list, ask, bind, woken } = setup(vms);
    await wake("vm1");
    await connect("key-acme");
    sleep("vm1");
    expect((await list()).trackers).toMatchObject([{ connected: true, account: "Robin", scopes: [{ key: "ENG" }, { key: "OPS" }] }]);
    await bind("p1", "ENG");
    expect(woken).toEqual([]);

    const refused = await ask("issueTrackers.connect", { tracker: "linear", token: "wrong" });
    expect(refused.error).toEqual({ _tag: "IssueTrackerConnectionError", tracker: "linear", reason: "rejected", detail: "Linear rejected the API key." });
    expect(woken).toEqual(["vm1"]);
    expect(vms.vm1.holds()).toEqual({ keys: ["key-acme"], teams: { p1: "key-acme ENG" } });
    expect((await list()).trackers).toMatchObject([{ connected: true, account: "Robin" }]);
    expect((await ask("issueTrackers.connect", { tracker: "linear", token: "key-acme", addAccount: true })).error).toMatchObject({ detail: "This credential is already connected as another account." });
  });

  test("a key still being checked as its account is disconnected does not bring the account back", async () => {
    const vms = { vm1: trackerVm() };
    const { wake, connect, bind, list, ask } = setup(vms);
    await wake("vm1");
    await connect("key-acme");
    await bind("p1", "ENG");
    let checked = () => {};
    vms.vm1.vm.checking = new Promise((resolve) => (checked = resolve));
    const replacing = ask("issueTrackers.connect", { tracker: "linear", token: "key-acme-2" });
    await settle();
    await connect(null);
    checked();
    expect((await replacing).error).toMatchObject({ detail: "This account was changed or disconnected while its key was checked." });
    expect(await list()).toMatchObject({ trackers: [{ connected: false }], bindings: {} });
    expect(vms.vm1.holds()).toEqual({ keys: [], teams: {} });
  });

  test("a VM that may have taken a key without saying so goes back to the saved one", async () => {
    const vms = { vm1: trackerVm() };
    const { db, wake, connect, ask, list } = setup(vms);
    await wake("vm1");
    await connect("key-acme");
    const loseAnswer = async () => {
      vms.vm1.vm.losesAnswer = true;
      expect((await ask("issueTrackers.connect", { tracker: "linear", token: "key-other" })).error).toBeTruthy();
      expect(vms.vm1.holds().keys).toEqual(["key-other"]);
    };
    await loseAnswer();
    expect((await list()).trackers).toMatchObject([{ account: "Robin", workspace: "acme" }]);
    expect(vms.vm1.holds().keys).toEqual(["key-acme"]);
    // Also when VM Bridge restarts before it hears from the VM again.
    await loseAnswer();
    await setup(vms, db).wake("vm1");
    expect(vms.vm1.holds().keys).toEqual(["key-acme"]);
  });

  test("a team a VM cannot be given does not keep one it is to lose", async () => {
    const vms = { vm1: trackerVm(), vm2: trackerVm() };
    const { wake, sleep, connect, bind, ask } = setup(vms);
    await wake("vm1", "vm2");
    await connect("key-acme");
    await bind("p1", "ENG");
    sleep("vm2");
    await ask("issueTrackers.bindProject", { projectId: "p1", binding: null });
    await bind("p2", "OPS");
    vms.vm2.vm.refusesTeams = "new";
    await wake("vm2");
    expect(vms.vm2.holds()).toEqual({ keys: ["key-acme"], teams: {} });
  });

  test("the key is encrypted at rest, never sent back, and still there after a restart", async () => {
    const vms = { vm1: trackerVm(), vm2: trackerVm() };
    const first = setup(vms);
    await first.wake("vm1");
    const answers = [await first.connect("key-acme"), await first.connect("key-other", { addAccount: true }), await first.list()];
    expect(JSON.stringify(answers)).not.toContain("key-");
    for (const { name } of first.db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")) {
      expect(JSON.stringify(first.db.all(`SELECT * FROM "${name}"`))).not.toContain("key-acme");
    }
    const { wake, list } = setup(vms, first.db);
    expect((await list()).accounts).toMatchObject([{ account: "Sam", workspace: "other" }]);
    await wake("vm2");
    expect(vms.vm2.holds().keys).toEqual(["key-acme", "key-other"]);
  });

  test("a VM whose T3 could not reach the tracker is signed in by the next request for issues", async () => {
    const vms = { vm1: trackerVm(), vm2: trackerVm() };
    const { hub, wake, connect, bind, ask } = setup(vms);
    await wake("vm1");
    await connect("key-acme");
    await bind("p2", "ENG");
    vms.vm2.vm.linearDown = true;
    await wake("vm2");
    // The project says why its team is missing.
    expect((await ask("issues.list", { state: "open", projectId: "p2" })).value).toMatchObject({ entries: [], errors: [{ projectId: "p2", message: "Linear could not be reached." }] });
    vms.vm2.vm.linearDown = false;
    hub.issueTrackers.retryMs = 0;
    expect((await ask("issues.list", { state: "open", projectId: "p2" })).value).toMatchObject({ entries: [{ key: "ENG-2" }], errors: [] });
  });

  test("a VM kept separate and one with an older T3 get no key, and the list says so for their projects", async () => {
    const vms = { vm1: trackerVm(), vm2: trackerVm({ issues: true }), vm3: trackerVm() };
    const { wake, connect, bind, ask } = setup(vms);
    await wake("vm1", "vm2", "vm3");
    await connect("key-acme");
    for (const project of ["p1", "p2", "p3"]) await bind(project, "ENG");
    expect(vms.vm2.changes() + vms.vm3.changes()).toBe(0);
    const { value } = await ask("issues.list", { state: "open" });
    expect(value.entries).toMatchObject([{ projectId: "p1", key: "ENG-2" }]);
    expect(value.errors).toEqual([
      { projectId: "p2", projectTitle: "p2", message: "Its VM is not signed in to Linear." },
      { projectId: "p3", projectTitle: "p3", message: "This repository is kept separate, so its VM does not get your Linear sign-in." },
    ]);
  });
});

describe("tracker issues in the merged list", () => {
  test("show once for a team two VMs read, and apart for two workspaces with a team of the same name", async () => {
    const vms = { vm1: trackerVm(), vm2: trackerVm() };
    const { wake, connect, bind, ask } = setup(vms);
    await wake("vm1", "vm2");
    await connect("key-acme");
    const accountId = String((await connect("key-other", { addAccount: true })).accountId);
    await bind("p1", "ENG");
    await bind("p2", "ENG");
    const titles = async (payload: Wire = {}) => ((await ask("issues.list", { state: "open", ...payload })).value.entries as Wire[]).map(({ title }) => title);
    expect(await titles()).toEqual(["acme ENG-2"]);

    await bind("p2", "ENG", { accountId });
    expect(await titles()).toEqual(["acme ENG-2", "other ENG-2"]);
    // Each VM's T3 has an ID of its own for the account, which it also puts in the cursors.
    const { nextCursors, scopes } = (await ask("issues.list", { state: "open" })).value;
    expect(scopes).toMatchObject([{ projectId: "p1", scope: "ENG" }, { projectId: "p2", scope: "ENG" }]);
    expect(Object.keys(nextCursors as Wire)).toEqual(["linear.app eng", `linear.app ${accountId}/eng`]);
    expect(await titles({ cursors: { [`linear.app ${accountId}/eng`]: "next" } })).toEqual(["other ENG-1"]);
  });
});

describe("a VM that still has a project's earlier team", () => {
  const viewP1: DeviceAccess = { level: "view", projects: ["p1"] };
  const refused = "The project binding could not be saved.";

  test("shows and files nothing with it, and the list says why, until the VM has the new one", async () => {
    const vms = { vm1: trackerVm() };
    const { hub, wake, connect, bind, ask } = setup(vms);
    const { vm } = vms.vm1;
    vm.github = true;
    await wake("vm1");
    await connect("key-acme");
    const accountId = (await connect("key-other", { addAccount: true })).accountId;
    await bind("p1", "ENG");
    const listed = async (access?: DeviceAccess) => {
      const { entries, errors, scopes } = (await ask("issues.list", { state: "open", projectId: "p1" }, access)).value as Record<string, Wire[]>;
      return { titles: entries!.map(({ title }) => title), errors: errors!.map(({ message }) => message), scopes: scopes!.length };
    };
    const right = { titles: ["acme ENG-2", "on GitHub"], errors: [], scopes: 1 };
    expect(await listed(viewP1)).toEqual(right);

    vm.refusesTeams = true;
    // Another team, then the team of the same name in another workspace, whose issues look alike.
    for (const change of [() => bind("p1", "OPS"), () => bind("p1", "ENG", { accountId })]) {
      await change();
      for (const access of [undefined, viewP1]) expect(await listed(access)).toEqual({ titles: ["on GitHub"], errors: [refused], scopes: 0 });
    }
    const issue = { projectId: "p1", tracker: "linear", scope: "ENG" };
    expect((await ask("issues.detail", { ...issue, key: "ENG-2" }, viewP1)).error).toMatchObject({ detail: refused });
    expect((await ask("issues.create", { ...issue, title: "New" })).error).toMatchObject({ _tag: "IssueOperationError", detail: refused });
    expect((await ask("issues.detail", { projectId: "p1", tracker: "github", scope: "acme/p1", key: "1" }, viewP1)).error).toBeUndefined();
    expect(vms.vm1.asked.filter(({ tag }) => tag === "issues.create")).toEqual([]);
    // One that is to have no team any more.
    await ask("issueTrackers.bindProject", { projectId: "p1", binding: null, accountId });
    expect((await listed(viewP1)).titles).toEqual(["on GitHub"]);

    vm.refusesTeams = false;
    hub.issueTrackers.retryMs = 0;
    await bind("p1", "ENG", { accountId });
    expect(await listed(viewP1)).toEqual({ ...right, titles: ["other ENG-2", "on GitHub"] });
  });

  test("shows nothing read with the earlier team when that changes meanwhile", async () => {
    const vms = { vm1: trackerVm() };
    const { wake, connect, bind, ask } = setup(vms);
    await wake("vm1");
    await connect("key-acme");
    await bind("p1", "ENG");
    const { backend } = vms.vm1;
    const { call } = backend;
    Object.assign(backend, {
      call: async (tag: string, payload: Wire) => {
        const value = await call.call(backend, tag, payload);
        if (tag === "issues.list") await bind("p1", "OPS");
        return value;
      },
    });
    expect((await ask("issues.list", { state: "open" }, viewP1)).value.entries).toEqual([]);
  });
});

describe("limited devices and issue trackers", () => {
  const view: DeviceAccess = { level: "view", projects: null };
  const viewP1: DeviceAccess = { level: "view", projects: ["p1"] };
  const fullP1: DeviceAccess = { level: "full", projects: ["p1"] };

  test("cannot connect or bind, and see no more than their projects' teams", async () => {
    const vms = { vm1: trackerVm() };
    const { wake, connect, bind, list, ask } = setup(vms);
    await wake("vm1");
    await connect("key-acme");
    await bind("p1", "ENG");
    await bind("p2", "OPS");
    const before = vms.vm1.changes();
    for (const access of [view, viewP1, fullP1]) {
      expect((await ask("issueTrackers.connect", { tracker: "linear", token: null }, access)).error).toMatchObject({ _tag: "EnvironmentAuthorizationError" });
      expect((await ask("issueTrackers.bindProject", { projectId: "p1", binding: null }, access)).error).toMatchObject({ _tag: "EnvironmentAuthorizationError" });
    }
    expect(vms.vm1.changes()).toBe(before);
    expect(Object.keys((await list(view)).bindings)).toEqual(["p1", "p2"]);
    const own = await list(fullP1);
    expect(Object.keys(own.bindings)).toEqual(["p1"]);
    expect(own.trackers).toMatchObject([{ connected: true, scopes: [{ key: "ENG" }] }]);
    expect(own.trackers[0]).not.toHaveProperty("fields");
  });

  test("read issues of their projects' teams alone, though T3 would read any the key can", async () => {
    const vms = { vm1: trackerVm() };
    const { wake, connect, bind, ask } = setup(vms);
    await wake("vm1");
    await connect("key-acme");
    await bind("p1", "ENG");
    const read = async (scope: string, key: string) => !(await ask("issues.detail", { projectId: "p1", tracker: "linear", scope, key }, viewP1)).error;
    expect(await read("ENG", "ENG-7")).toBe(true);
    expect(await read("OPS", "OPS-7")).toBe(false);
    // T3 looks an issue up by its key, whatever team or repository the request names.
    expect(await read("ENG", "OPS-7")).toBe(false);
    expect(await read("acme/p1", "OPS-7")).toBe(false);
    expect((await ask("issues.detail", { projectId: "p1", tracker: "github", scope: "acme/p1", key: "7" }, viewP1)).error).toBeUndefined();
  });
});
