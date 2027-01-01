import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Overview, ProjectRule } from "@vmbridge/contracts";
import { openBridge, type Bridge } from "../src/bridge.ts";
import { openSocket } from "../src/bun/socket.ts";
import { openDatabase } from "../src/bun/sqlite.ts";
import { dashboardKey, databasePath, start } from "../src/index.ts";
import { Settings } from "../src/settings.ts";
import { Store } from "../src/store.ts";
import type { Backend } from "../src/vm/backend.ts";
import { testEncryption } from "./key.ts";
import { localVms } from "./local-vms.ts";
import { cleanUp, git, movingVm } from "./move-rig.ts";

const ends: (() => unknown)[] = [];
afterEach(async () => {
  for (const end of ends.splice(0).reverse()) await end();
  cleanUp();
});

const route = ({ fleet, store }: Pick<Bridge, "fleet" | "store">, projectId: string) => fleet.projectRules.routes(store.projects()).get(projectId);

const temporary = () => {
  const dir = mkdtempSync(join(tmpdir(), "vmbridge-project-rules-"));
  ends.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

/** Two VMs, "a" and "b", that really clone acme/app and acme/web, and a project for each repository. */
async function setup() {
  const dir = temporary();
  const repos = ["app", "web"].map((name) => {
    const path = join(dir, "github", name);
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "readme.md"), `${name}\n`);
    git(path, "init", "-q", "-b", "main");
    git(path, "add", ".");
    git(path, "commit", "-qm", "first");
    return [`https://github.com/acme/${name}.git`, path] as const;
  });
  const vms = localVms(join(dir, "vms"), Object.fromEntries(repos));
  const bridge = openBridge({
    db: openDatabase(":memory:"),
    key: () => ({ key: new Uint8Array(32).fill(7), location: "the test", created: false }),
    passwords: {} as never,
    openSocket,
    prepare: ({ migrated, markMigrated }) => void (migrated || markMigrated()),
  });
  const { fleet, hub, settings, store } = bridge;
  ends.push(() => (fleet.close(), vms.stop()));
  fleet.driver = () => vms.driver;
  fleet.readInitFile = async () => null;
  settings.set("providers", ["boxd", "daytona"]);
  settings.set("defaultProvider", "boxd");
  settings.set("t3Version", "1.0.0");
  for (const [index, name] of ["app", "web"].entries()) store.insertProject({ id: name, url: repos[index]![0], branch: "main", title: name, createdAt: index });
  const a = (await fleet.create()).id;
  const b = (await fleet.create()).id;
  await fleet.ensure(a);
  await fleet.ensure(b);

  let launches = 0;
  /** Starts a thread as a T3 client does. Answers its VM and the notice it carries. */
  const launch = async (projectId: string, more: object = {}) => {
    const threadId = `t${++launches}`;
    const { vmId } = await hub.prepare("orchestration.launchThread", { commandId: `c${launches}`, projectId, threadId, ...more }, true);
    const notice = hub.withBusyNotice(threadId, { stages: [{ id: "agent", detail: null }] }).stages as { detail: string | null }[];
    return { vmId, threadId, notice: notice[0]!.detail };
  };
  const pick = (rules: Record<string, ProjectRule>) => settings.set("projectRules", rules);
  const cloned = (vmId: string, name: string) => existsSync(join(vms.home(store.vm(vmId)!.sandboxId!), "workspace", name, "readme.md"));
  return { bridge, fleet, hub, settings, store, vms, a, b, launch, pick, cloned };
}

describe("the VM picked for a project", () => {
  test("gets its new threads: it wakes and clones the repository, and older threads and automations stay", async () => {
    const { fleet, hub, store, vms, a, b, launch, pick, cloned } = await setup();
    const first = await launch("app");
    expect(first.vmId).toBe(a);
    await fleet.sleep(b);
    vms.events.length = 0;

    pick({ app: { vmId: b } });
    expect(fleet.nextThreadVm("app")).toBe(b);
    expect(cloned(b, "app")).toBe(false);
    const second = await launch("app");
    expect(second).toMatchObject({ vmId: b, notice: null });
    expect(vms.events.filter((event) => !event.startsWith("keep alive"))).toEqual([`wake ${store.vm(b)!.sandboxId}`]);
    expect(cloned(b, "app")).toBe(true);
    expect(store.threadVm(first.threadId)).toBe(a);

    // One that works in the checkout itself, and a new automation, go there too.
    expect((await launch("app", { workspaceStrategy: { type: "root" } })).vmId).toBe(b);
    expect(await hub.scheduleTarget("scheduledTasks.upsert", { projectId: "app" })).toBe(b);
    // Another project is not moved along.
    expect((await launch("web")).vmId).toBe(a);
  });

  describe("gets the settings the project has in T3", () => {
    const scripts = [{ id: "s", name: "Test", command: "bun test" }];
    const edited = [{ id: "s", name: "Test", command: "bun test --bail" }];
    const settle = () => Bun.sleep(1);

    /** app is on both VMs, "a" its primary and with scripts, "b" without. `sent` has the scripts each T3 was sent, `refuse` those that take none. */
    async function shared() {
      const rig = await setup();
      const { fleet, hub, a, b, launch, pick } = rig;
      const sent: [vmId: string, scripts: unknown][] = [];
      const refuse = new Set<string>();
      const watch = (vmId: string) => {
        const backend = fleet.backend(vmId) ?? connecting.get(vmId)!;
        const call = backend.call.bind(backend);
        backend.call = (async (tag: string, payload: Record<string, unknown>, ...rest: []) => {
          if (tag !== "projects.mutate") return call(tag, payload, ...rest);
          sent.push([vmId, payload.scripts]);
          if (refuse.has(vmId)) throw new Error("T3 refused.");
        }) as typeof backend.call;
      };
      const connecting = new Map<string, Backend>();
      while (![a, b].every((vmId) => hub["reported"].has(vmId))) await settle();
      const apply = hub["applyShell"].bind(hub);
      // The stand-in T3 lists no projects as it connects. `report` says what it has.
      hub["applyShell"] = (vmId, item) => item.kind !== "snapshot" && apply(vmId, item);
      const report = (vmId: string, scripts: object[]) => apply(vmId, { kind: "project.updated", project: { id: "app", title: "app", workspaceRoot: "/workspace/app", scripts } });
      const { onConnect } = fleet;
      fleet.onConnect = async (vmId, backend) => {
        connecting.set(vmId, backend);
        watch(vmId);
        await onConnect(vmId, backend);
      };
      pick({ app: { vmId: b } });
      await launch("app");
      pick({ app: { vmId: a } });
      await launch("app");
      report(b, []);
      report(a, scripts);
      await settle();
      watch(a);
      watch(b);
      sent.length = 0;
      pick({ app: { vmId: b } });
      return { ...rig, sent, refuse, report };
    }

    test("rather than giving its own to the others, and gives them what changes there later", async () => {
      const { a, b, sent, report, launch } = await shared();
      await launch("app");
      await settle();
      expect(sent).toEqual([[b, scripts]]);
      report(b, scripts);
      report(b, edited);
      expect(sent.slice(1)).toEqual([[a, edited]]);
    });

    test("as it wakes, also when its T3 lists the project before it counts as awake", async () => {
      const { fleet, vms, a, b, sent, report, launch } = await shared();
      await fleet.sleep(b);
      vms.faults.wake = new Error("The provider is down.");
      await expect(launch("app")).rejects.toThrow("The provider is down.");
      // The good ones are on "a" alone until then.
      report(a, scripts);
      expect(sent).toEqual([]);

      vms.faults.wake = null;
      const { onConnect } = fleet;
      fleet.onConnect = async (vmId, backend) => (await onConnect(vmId, backend), report(vmId, []));
      await launch("app");
      await settle();
      expect(sent).toEqual([[b, scripts]]);
      report(b, edited);
      expect(sent.slice(1)).toEqual([[a, edited]]);
    });

    test("again when it refused them, without undoing what was changed there since", async () => {
      const { a, b, sent, refuse, report, launch } = await shared();
      refuse.add(b);
      await launch("app");
      await settle();
      report(b, []);
      await settle();
      expect(sent).toEqual([[b, scripts], [b, scripts]]);
      refuse.clear();
      report(b, edited);
      await settle();
      expect(sent.slice(2)).toEqual([[a, edited]]);
    });
  });

  test("is not joined once the repository has a setup script and another project is there", async () => {
    const { fleet, store, a, b, launch, pick } = await setup();
    expect((await launch("web")).vmId).toBe(a);
    pick({ app: { vmId: b } });
    expect((await launch("app")).vmId).toBe(b);
    pick({ app: { vmId: a } });
    // Added since it was last read.
    store.saveInitFile("acme/app", null, 0);
    fleet.readInitFile = async (repo) => (repo === "acme/app" ? "true" : null);
    expect((await launch("app")).vmId).toBe(b);
    expect(store.project("app")!.vms.map((entry) => entry.vmId)).toEqual([b]);
    expect(store.vms().map((vm) => vm.id)).toEqual([a, b]);
  });

  test("gets them without room too, with a notice, rather than another VM", async () => {
    const { fleet, store, a, b, launch, pick } = await setup();
    await launch("app");
    pick({ app: { vmId: b } });
    fleet.load = (vm) => ({ vmId: vm.id, awake: true, turns: vm.id === b ? 9 : 0, vcpus: 2, memory: null, disk: null });
    expect(await launch("app")).toMatchObject({ vmId: b, notice: "This VM is running 9 threads on 2 vCPUs, so this one may be slow." });
    expect(store.vms().map((vm) => vm.id)).toEqual([a, b]);
  });

  test("a wake that fails is reported, and the thread goes nowhere else", async () => {
    const { fleet, vms, b, launch, pick } = await setup();
    await launch("app");
    await fleet.sleep(b);
    pick({ app: { vmId: b } });
    vms.faults.wake = new Error("The provider is down.");
    await expect(launch("app")).rejects.toThrow("The provider is down.");
  });

  test("picked while a thread is being placed, and failing to wake, leaves the thread where it was going", async () => {
    const { fleet, vms, a, b, launch, pick } = await setup();
    await fleet.sleep(b);
    vms.faults.wake = new Error("The provider is down.");
    const { load } = fleet;
    fleet.load = (vm) => (pick({ app: { vmId: b } }), load(vm));
    expect((await launch("app")).vmId).toBe(a);
  });

  test("a spent budget still refuses its wake", async () => {
    const { fleet, b, launch, pick } = await setup();
    await launch("app");
    await fleet.sleep(b);
    pick({ app: { vmId: b } });
    fleet.refusal = () => "VM Bridge reached this month's budget of $1.00.";
    await expect(launch("app")).rejects.toThrow("reached this month's budget");
  });

  test("once deleted, marked as not trusted, or closed to the project by its repository's rule, the default applies", async () => {
    const { fleet, settings, store, a, b, launch, pick } = await setup();
    await launch("app");
    pick({ app: { vmId: b } });
    expect((await launch("app")).vmId).toBe(b);

    settings.set("repoRules", [{ repo: "acme/app", provider: null, size: null, separate: { github: false, agent: null } }]);
    const separate = (await launch("app")).vmId;
    expect([a, b]).not.toContain(separate);
    settings.set("repoRules", []);

    pick({ web: { vmId: b } });
    await fleet.distrust(b);
    expect((await launch("web")).vmId).toBe(a);
    pick({ app: { vmId: a } });
    await fleet.destroy(a);
    expect(store.vm((await launch("app")).vmId)?.id).not.toBe(a);
  });

  test("is followed to the provider it moves to, and the old copy is not offered", async () => {
    const { bridge, vmId } = await movingVm();
    bridge.settings.set("projectRules", { p1: { vmId } });
    await bridge.moves.start(vmId, { provider: "daytona" });
    await bridge.moves.settled();
    const old = bridge.store.vms().find((vm) => vm.movedTo === vmId)!;
    expect(bridge.store.vm(vmId)?.provider).toBe("daytona");
    const { vmId: placed } = await bridge.hub.prepare("orchestration.launchThread", { commandId: "c1", projectId: "p1", threadId: "t9" }, true);
    expect(placed).toBe(vmId);
    expect(route(bridge, "p1")).toEqual({ rule: { vmId }, vmIds: [vmId] });
    await expect(bridge.fleet.projectRules.save(bridge.store.project("p1")!, { vmId: old.id })).resolves.toContain("This old VM");
  });
});

test("a project's provider and size win over its repository's, whose other options stay, and over the defaults", async () => {
  const { fleet, settings, store, launch, pick } = await setup();
  settings.set("repoRules", [{ repo: "Acme/App", provider: "boxd", size: "8x32", vmPerThread: true }]);
  pick({ app: { provider: "daytona", size: "4x8" } });
  const url = store.project("app")!.url;
  expect(fleet.placement(url)).toEqual({ provider: "daytona", size: "4x8" });
  expect(fleet.placement("https://github.com/acme/web.git").provider).toBe("boxd");
  const [first, second] = [await launch("app"), await launch("app")];
  expect(store.vm(first.vmId)).toMatchObject({ provider: "daytona", size: "4x8", own: { thread: true } });
  expect(second.vmId).not.toBe(first.vmId);

  // Its size left open is the provider's own, not the one the repository's rule has for another provider.
  pick({ app: { provider: "daytona", size: null } });
  expect(fleet.placement(url)).toEqual({ provider: "daytona", size: "2x4" });
  // A provider removed since counts for nothing.
  settings.set("providers", ["boxd"]);
  expect(fleet.placement(url)).toEqual({ provider: "boxd", size: "8x32" });
});

describe("the VMs offered for a project", () => {
  test("leave out those it may not go on, which are refused with the reason", async () => {
    const { bridge, fleet, settings, store, a, b, launch } = await setup();
    const { projectRules } = fleet;
    const app = () => store.project("app")!;
    const offered = () => route(bridge, "app")?.vmIds;
    expect(offered()).toEqual([a, b]);

    // Kept for another repository, made for one thread or one command, or on a CPU its repository was not shown to run on.
    const kept = (await fleet.create({ url: "https://github.com/acme/other.git", own: { repo: "acme/other", separate: { github: false, agent: null } } })).id;
    const single = (await fleet.create({ url: app().url, thread: true })).id;
    const command = (await fleet.create({ deleteAt: Date.now() + 60_000 })).id;
    const arm = (await fleet.create()).id;
    store.updateVm(arm, { arch: "arm64" });
    fleet.readWorkflow = async () => null;
    fleet.paths = async () => ["readme.md"];
    const refusals = await Promise.all([kept, single, command, arm].map((vmId) => projectRules.save(app(), { vmId })));
    const name = (vmId: string) => store.vm(vmId)!.name;
    expect(refusals).toEqual([
      `${name(kept)} is kept separate.`,
      `${name(single)} was made for one thread or command.`,
      `${name(command)} was made for one thread or command.`,
      `${name(arm)} has an ARM CPU, which app was not shown to run on.`,
    ]);
    expect(offered()).toEqual([a, b]);
    expect(settings.get("projectRules")).toEqual({});

    // Two repositories whose tools a script installs do not share a VM.
    expect((await launch("web")).vmId).toBe(a);
    settings.set("repoRules", [{ repo: "acme/web", provider: null, size: null, setupScript: "true" }]);
    expect(offered()).toEqual([b]);
    expect(await projectRules.save(app(), { vmId: a })).toBe(`A setup script of app or of a project on ${name(a)} needs a VM of its own.`);

    expect(await projectRules.save(app(), { vmId: b })).toBeNull();
    expect(route(bridge, "app")?.rule).toEqual({ vmId: b });
    // Kept separate since, it needs VMs of its own.
    settings.set("repoRules", [{ repo: "acme/app", provider: null, size: null, separate: { github: false, agent: null } }]);
    expect(route(bridge, "app")).toEqual({ rule: null, vmIds: [] });
    expect(await projectRules.save(app(), { vmId: b })).toBe("app needs VMs of its own.");
  });

  test("a rule goes with its project", async () => {
    const { fleet, hub, settings, store, b, launch } = await setup();
    await launch("app");
    expect(await fleet.projectRules.save(store.project("app")!, { vmId: b })).toBeNull();
    expect(await fleet.projectRules.save(store.project("web")!, { provider: "daytona", size: null })).toBeNull();
    await hub.removeProject(store.project("app")!, { type: "project.delete", commandId: "d1", projectId: "app", force: true });
    expect(settings.get("projectRules")).toEqual({ web: { provider: "daytona", size: null } });
  });
});

test("the dashboard lists every T3 project, saves a rule that outlives a restart, and shows where one without a repository is", async () => {
  const dir = temporary();
  const password = "correct horse battery";
  const key = dashboardKey(dir);
  await key.set(password);
  key.close();
  const db = openDatabase(databasePath(dir));
  const settings = new Settings(db);
  settings.set("providers", ["boxd"]);
  settings.set("defaultProvider", "boxd");
  const store = new Store(db, testEncryption);
  for (const id of ["vm1", "vm2"]) {
    store.insertVm({ id, provider: "boxd", name: id, size: "2x8", state: "sleeping", createdAt: 1 });
    store.updateVm(id, { sandboxId: `sandbox-${id}` });
  }
  store.insertProject({ id: "app", url: "https://github.com/acme/app.git", branch: null, title: "app", createdAt: 1 });
  store.addProjectVm("app", "vm1");
  // What T3 on vm2 last listed: the repository's project, one made there, and its scratch project.
  const projects = [{ id: "app", title: "app", workspaceRoot: "/workspace/app" }, { id: "notes", title: "Notes", workspaceRoot: "/workspace/notes" }, { id: "scratch", title: "No project", workspaceRoot: "/workspace/.vmbridge/t3/scratch" }];
  store.saveSnapshot("vm2", "shell", { projects, threads: [], archivedThreads: [], snapshotSequence: 1 });
  db.close();

  const open = async () => {
    const bridge = await start({ dir, host: "127.0.0.1", port: 0 });
    const origin = `http://127.0.0.1:${bridge.port}`;
    let cookie = "";
    const send = (path: string, method: string, body?: unknown) =>
      fetch(`${origin}/admin/api${path}`, { method, headers: { origin, cookie, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    cookie = (await send("/login", "POST", { key: password })).headers.get("set-cookie")!.split(";")[0]!;
    const put = async (id: string, rule: unknown) => {
      const response = await send(`/projects/${id}/rule`, "PUT", { rule });
      return { status: response.status, body: await response.json() };
    };
    return { bridge, put, routes: async () => ((await (await send("/overview", "GET")).json()) as Overview).projectRoutes.map(({ icon: _, ...route }) => route) };
  };
  const local = [{ id: "notes", title: "Notes", local: true, rule: null, vmIds: ["vm2"] }, { id: "scratch", title: "No project", local: true, rule: null, vmIds: ["vm2"] }];
  const app = (rule: ProjectRule | null) => ({ id: "app", title: "app", local: false, rule, vmIds: ["vm1", "vm2"] });

  const first = await open();
  try {
    expect(await first.routes()).toEqual([app(null), ...local]);
    expect(await first.put("app", { vmId: "vm9" })).toEqual({ status: 400, body: { error: "This VM no longer exists." } });
    expect((await first.put("app", { provider: "daytona", size: null })).status).toBe(400);
    expect((await first.put("app", { provider: "boxd", size: "3x7" })).status).toBe(400);
    expect((await first.put("app", { provider: 1 })).status).toBe(400);
    expect(await first.put("notes", { provider: "boxd", size: null })).toEqual({ status: 400, body: { error: "This project is only on the VM it was made on." } });
    expect((await first.put("app", { vmId: "vm2" })).status).toBe(200);
  } finally {
    await first.bridge.stop();
  }
  const second = await open();
  try {
    expect((await second.routes())[0]).toEqual(app({ vmId: "vm2" }));
    expect((await second.put("app", null)).status).toBe(200);
    expect((await second.routes())[0]).toEqual(app(null));
  } finally {
    await second.bridge.stop();
  }
});
