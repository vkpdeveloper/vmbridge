import { EventEmitter } from "node:events";
import { describe, expect, test } from "bun:test";
import type { DeviceAccess } from "@vmbridge/contracts";
import { openDatabase } from "../src/bun/sqlite.ts";
import type { Fleet } from "../src/fleet.ts";
import { Hub } from "../src/gateway/hub.ts";
import type { RemoteBranches } from "../src/gateway/repos.ts";
import { Rpc, type RpcClient } from "../src/gateway/rpc.ts";
import type { Wire } from "../src/gateway/types.ts";
import { Settings } from "../src/settings.ts";
import { Store } from "../src/store.ts";
import type { Traffic } from "../src/traffic.ts";
import type { Backend } from "../src/vm/backend.ts";
import { testEncryption } from "./key.ts";

const worktree = "/workspace/.t3/worktrees/app/login";
const other = "/workspace/.t3/worktrees/shop/cart";
const asleep = "This VM is asleep, so its changes cannot be shown now. Sending a message wakes it.";

const notes = "diff --git a/notes.md b/notes.md\nnew file mode 100644\nindex 0000000..4e6b6a6\n--- /dev/null\n+++ b/notes.md\n@@ -0,0 +1 @@\n+my plan\n";
const code = "diff --git a/src/app.ts b/src/app.ts\nindex 4cb29ea..f04eb26 100644\n--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1,3 +1,3 @@\n one\n-two\n+2\n three\n";
const files = [
  { path: "notes.md", previousPath: null, changeType: "new", additions: 1, deletions: 0 },
  { path: "src/app.ts", previousPath: null, changeType: "change", additions: 1, deletions: 1 },
];

/** What T3 0.1.18 answers for a worktree with one edited and one new file. */
const local = (cwd: string) => ({
  isRepo: true,
  hasPrimaryRemote: true,
  isDefaultRef: false,
  refName: "feat/login",
  hasWorkingTreeChanges: true,
  workingTree: { rootPath: cwd, files: [{ path: "notes.md", insertions: 0, deletions: 0 }, { path: "src/app.ts", insertions: 1, deletions: 1 }], insertions: 1, deletions: 1 },
  branchChanges: { baseRef: "origin/main", insertions: 2, deletions: 1 },
});
const remote = { hasUpstream: true, aheadCount: 2, behindCount: 0, aheadOfDefaultCount: 2, pr: null };
const sources = (diff = notes + code, truncated = false) => [
  { id: "working-tree", kind: "working-tree", title: "Uncommitted", baseRef: "HEAD", headRef: null, diff, diffHash: "h1", truncated, files },
  { id: "branch-range", kind: "branch-range", title: "Changes vs origin/main", baseRef: "origin/main", headRef: "feat/login", mergeBase: "7f6b", diff, diffHash: "h2", truncated, files },
];

/** The app and shop projects on one VM, each with a thread in a worktree of its own. */
function setup() {
  const store = new Store(openDatabase(":memory:"), testEncryption);
  store.insertVm({ id: "vm1", provider: "boxd", name: "vm1", size: "2x8", state: "ready", createdAt: 0 });
  for (const id of ["app", "shop"]) {
    store.insertProject({ id, url: `https://github.com/acme/${id}.git`, branch: null, title: id, createdAt: 0 });
    store.addProjectVm(id, "vm1");
    store.setCheckout(id, "vm1", `/workspace/${id}`);
  }
  for (const id of ["t1", "t2"]) store.setThreadVm(id, "vm1");
  store.saveSnapshot("vm1", "shell", {
    threads: [
      { id: "t1", projectId: "app", branch: "feat/login", worktreePath: worktree },
      { id: "t2", projectId: "shop", branch: "feat/cart", worktreePath: other },
    ],
  });
  /** What the VM's T3 answers. A test replaces parts of it. */
  const t3 = {
    status: (cwd: string): unknown => ({ ...local(cwd), headSha: "7f6b", refsDigest: "d1", ...remote }),
    diff: (cwd: string): unknown => ({ cwd, generatedAt: "2026-12-01T00:00:00.000Z", sources: sources() }),
  };
  const answer = (tag: string, { cwd }: Wire) => (tag === "vcs.refreshStatus" ? t3.status(String(cwd)) : tag === "review.getDiffPreview" ? t3.diff(String(cwd)) : null);
  const backend = {
    call: async (tag: string, payload: Wire) => answer(tag, payload),
    request: (tag: string, payload: Wire, handler: (frame: Wire) => void) => {
      if (tag === "subscribeVcsStatus") handler({ _tag: "Chunk", values: [{ _tag: "snapshot", local: { ...local(String(payload.cwd)), refName: "live" }, remote: null }] });
      else queueMicrotask(() => handler({ _tag: "Exit", exit: { _tag: "Success", value: answer(tag, payload) } }));
      return () => {};
    },
  } as unknown as Backend;
  let awake = true;
  const woken: string[] = [];
  const fleet = Object.assign(new EventEmitter(), {
    backend: () => (awake ? backend : undefined),
    box: () => undefined,
    connected: () => (awake ? ["vm1"] : []),
    ensure: async (id: string) => (woken.push(id), backend),
    lease: () => () => {},
    join: () => undefined,
  }) as unknown as Fleet;
  const traffic = { record: () => {}, refused: () => {} } as unknown as Traffic;
  const hub = new Hub(store, new Settings(store.db), fleet, traffic, { get: () => null, lastDisk: () => null });
  const remoteOnly = { status: async (_project: unknown, cwd: string, branch: string | null) => ({ isRepo: true, refName: branch, hasWorkingTreeChanges: false, workingTree: { rootPath: cwd, files: [] } }) };
  const rpc = new Rpc(hub, {} as never, remoteOnly as unknown as RemoteBranches, traffic, () => false);
  let id = 0;
  const open = (access?: DeviceAccess) => {
    const sent: Wire[] = [];
    const client: RpcClient = { clientId: "c1", access, cancels: new Map(), send: (frame) => sent.push(frame as Wire), open: () => true };
    const ask = async (tag: string, payload: Wire) => {
      const request = ++id;
      await rpc.handle(client, { _tag: "Request", id: request, tag, payload });
      await Bun.sleep(0);
      return sent.find((frame) => frame.requestId === request && frame._tag === "Exit")?.exit as { value?: Wire & { sources: Wire[] }; cause?: { defect?: unknown; error?: Wire }[] };
    };
    return { sent, ask };
  };
  return {
    store, hub, t3, woken, open, ...open(),
    /** As every sleep does: what the VM has is kept, then its connection goes. */
    async sleep() {
      await hub.keepFiles("vm1");
      awake = false;
      store.updateVm("vm1", { state: "sleeping" });
      fleet.emit("offline", "vm1");
      await Bun.sleep(0);
    },
    async wake() {
      awake = true;
      store.updateVm("vm1", { state: "ready" });
      fleet.emit("awake", "vm1");
      await Bun.sleep(0);
    },
  };
}

const cwd = `/vms/vm1${worktree}`;

describe("uncommitted changes while a VM sleeps", () => {
  test("a sleeping VM shows the status and diff it had, without waking, and the live ones as soon as it is up", async () => {
    const { ask, sent, sleep, wake, woken } = setup();
    await ask("subscribeVcsStatus", { cwd });
    const shown = () => (sent.filter((frame) => frame._tag === "Chunk").at(-1)!.values as Wire[])[0] as { local: Wire; remote: Wire | null };
    expect(shown().local.refName).toBe("live");
    await sleep();

    // Without `headSha`, so that clients see the status change once the VM answers and read the diff again.
    expect(shown()).toEqual({ _tag: "snapshot", local: local(cwd), remote } as never);
    expect((await ask("vcs.refreshStatus", { cwd })).value).toEqual({ ...local(cwd), ...remote } as never);
    // As T3's web client asks, and as its mobile client does.
    const uncommitted = await ask("review.getDiffPreview", { cwd, metadataOnly: true, sourceKind: "working-tree", ignoreWhitespace: false, trackedOnly: true });
    expect(uncommitted.value).toEqual({ cwd, generatedAt: "2026-12-01T00:00:00.000Z", sources: [sources()[0]!] });
    expect((await ask("review.getDiffPreview", { cwd })).value?.sources).toEqual(sources());
    // Each file of the comparison it is asked for.
    const mixed = await ask("review.getDiffPreview", { cwd, files: [{ path: "notes.md", sourceKind: "working-tree" }, { path: "src/app.ts", sourceKind: "branch-range" }] });
    expect(mixed.value?.sources.map(({ id, diff }) => [id, diff])).toEqual([["working-tree", notes], ["branch-range", code]]);
    // The project's own folder, which another path leads to.
    expect((await ask("vcs.refreshStatus", { cwd: "/projects/app/app" })).value).toMatchObject({ hasWorkingTreeChanges: true, workingTree: { rootPath: "/projects/app/app" } });
    expect(woken).toEqual([]);

    await wake();
    expect(shown().local.refName).toBe("live");
  });

  test("a diff T3 cut lists every file and says which are not whole", async () => {
    const { ask, t3, sleep } = setup();
    const cut = notes + code.slice(0, code.indexOf("-two"));
    const all = [...files, { path: "src/late.ts", previousPath: null, changeType: "new", additions: 900, deletions: 0 }];
    t3.diff = (cwd) => ({ cwd, generatedAt: "2026-12-01T00:00:00.000Z", sources: sources(cut, true).map((source) => ({ ...source, files: all })) });
    await sleep();

    const [listed] = (await ask("review.getDiffPreview", { cwd, metadataOnly: true, sourceKind: "working-tree" })).value!.sources;
    expect(listed).toMatchObject({ truncated: true, files: all });
    // Clients then read each file of a cut diff on its own, some in one go.
    const file = (path: string) => ({ path, previousPath: null, sourceKind: "working-tree", changeType: "change" });
    const read = await ask("review.getDiffPreview", { cwd, files: ["notes.md", "src/app.ts", "src/late.ts"].map(file) });
    expect(read.value!.sources.map((source) => [source.diff, source.truncated, (source.files as Wire[]).map(({ path }) => path)])).toEqual([
      [notes, false, ["notes.md"]],
      [code.slice(0, code.indexOf("-two")), true, ["src/app.ts"]],
      ["diff --git a/src/late.ts b/src/late.ts\nnew file mode 100644\n", true, ["src/late.ts"]],
    ]);
    expect((await ask("review.getDiffPreview", { cwd, sourceKind: "working-tree", file: file("notes.md") })).value!.sources).toMatchObject([{ diff: notes, truncated: false }]);
  });

  test("a file of a cut diff is found by its name as Git quotes it, and after a rename", async () => {
    const { ask, t3, sleep } = setup();
    const umlaut = 'diff --git "a/\\303\\274ber.md" "b/\\303\\274ber.md"\n--- "a/\\303\\274ber.md"\n+++ "b/\\303\\274ber.md"\n@@ -1 +1 @@\n-a\n+b\n';
    const renamed = "diff --git a/old.ts b/new.ts\nsimilarity index 100%\nrename from old.ts\nrename to new.ts\n";
    const all = [{ path: "über.md", previousPath: null }, { path: "new.ts", previousPath: "old.ts" }, files[1]!];
    t3.diff = (cwd) => ({ cwd, generatedAt: "2026-12-01T00:00:00.000Z", sources: sources(umlaut + renamed + code, true).map((source) => ({ ...source, files: all })) });
    await sleep();
    const read = await ask("review.getDiffPreview", { cwd, files: all.map((file) => ({ ...file, sourceKind: "working-tree" })) });
    expect(read.value!.sources.map((source) => [source.diff, source.truncated])).toEqual([[umlaut, false], [renamed, false], [code, true]]);
  });

  test("a file is found by a name with a tab in it, and keeps lines that look like the start of another", async () => {
    const { ask, t3, sleep } = setup();
    const tab = 'diff --git "a/tab\\tname.txt" "b/tab\\tname.txt"\n--- "a/tab\\tname.txt"\n+++ "b/tab\\tname.txt"\n@@ -1 +1 @@\n-a\n+b\n';
    const lines = "diff --git a/log.txt b/log.txt\n--- a/log.txt\n+++ b/log.txt\n@@ -1 +1,2 @@\n-a\n+b\rdiff --git a/x b/x\n+c\u2028diff --git a/y b/y\n";
    const all = [{ path: "tab\tname.txt", previousPath: null }, { path: "log.txt", previousPath: null }];
    t3.diff = (cwd) => ({ cwd, generatedAt: "2026-12-01T00:00:00.000Z", sources: sources(tab + lines).map((source) => ({ ...source, files: all })) });
    await sleep();
    const read = await ask("review.getDiffPreview", { cwd, files: all.map((file) => ({ ...file, sourceKind: "working-tree" })) });
    expect(read.value!.sources.map((source) => [source.diff, source.truncated])).toEqual([[tab, false], [lines, false]]);
  });

  test("two sleeps asked for at once never save the status of one with the diff of the other", async () => {
    const { ask, hub, t3, sleep } = setup();
    let branch = "first";
    let answer = () => {};
    const slow = new Promise<void>((resolve) => (answer = resolve));
    t3.status = (cwd) => ({ ...local(cwd), refName: branch, ...remote });
    t3.diff = async (cwd) => {
      const headRef = branch;
      if (headRef === "first") await slow;
      return { cwd, generatedAt: "2026-12-01T00:00:00.000Z", sources: [{ ...sources()[1]!, headRef }] };
    };
    const saving = [hub.keepFiles("vm1")];
    await Bun.sleep(0);
    branch = "second";
    saving.push(hub.keepFiles("vm1"));
    await Bun.sleep(0);
    answer();
    await Promise.all(saving);
    hub.keepFiles = async () => {};
    await sleep();
    const { refName } = (await ask("vcs.refreshStatus", { cwd })).value!;
    expect((await ask("review.getDiffPreview", { cwd })).value?.sources).toMatchObject([{ headRef: refName }]);
  });

  test("a list of files too long to keep is left out, as T3 does, and the rest still shows", async () => {
    const { ask, t3, sleep } = setup();
    const many = Array.from({ length: 12_000 }, (_, index) => ({ path: `generated/${"x".repeat(150)}/${index}.ts`, previousPath: null, additions: 1, deletions: 0, insertions: 1 }));
    t3.status = (cwd) => ({ ...local(cwd), workingTree: { ...local(cwd).workingTree, files: many, insertions: 12_000 }, ...remote });
    t3.diff = (cwd) => ({ cwd, generatedAt: "2026-12-01T00:00:00.000Z", sources: sources().map((source) => ({ ...source, files: many })) });
    await sleep();
    expect((await ask("vcs.refreshStatus", { cwd })).value).toMatchObject({ hasWorkingTreeChanges: true, workingTree: { files: [], filesOmitted: true, fileCount: 12_000, insertions: 12_000 } });
    const [source] = (await ask("review.getDiffPreview", { cwd, sourceKind: "working-tree" })).value!.sources;
    expect(source).toMatchObject({ diff: notes + code, truncated: true });
    expect(source).not.toHaveProperty("files");
  });

  test("what was not saved says that the VM is asleep, in words T3's clients show", async () => {
    const { ask, t3, sleep, wake, woken } = setup();
    await sleep();
    for (const payload of [{ commitSha: "7f6b" }, { sourceKind: "branch-range", baseRef: "release" }]) {
      expect((await ask("review.getDiffPreview", { cwd, ...payload })).cause).toEqual([{ _tag: "Die", defect: { message: asleep } }] as never);
    }
    // A folder in the checkout can be a repository of its own.
    expect((await ask("review.getDiffPreview", { cwd: `${cwd}/packages/api` })).cause?.[0]?.defect).toEqual({ message: asleep });

    // Saved for a sleep that was called off, long before the VM went away.
    const { store, ask: askOther, hub, sleep: sleepOther } = setup();
    await hub.keepFiles("vm1");
    store.db.run("UPDATE saved_changes SET saved_at = saved_at - 3600000");
    hub.keepFiles = async () => {};
    await sleepOther();
    expect((await askOther("review.getDiffPreview", { cwd })).cause?.[0]?.defect).toEqual({ message: asleep });

    // Whatever was saved before, a VM that slept again without an answer from T3 may have other changes by now.
    await wake();
    t3.status = () => {
      throw new Error("git is busy");
    };
    await sleep();
    expect((await ask("review.getDiffPreview", { cwd })).cause?.[0]?.defect).toEqual({ message: asleep });
    expect(woken).toEqual([]);
  });

  test("saved changes are encrypted, and go with their thread, project and VM", async () => {
    const { store, hub, sleep } = setup();
    await sleep();
    const rows = () => store.db.all<{ path: string; status: string; diff: string }>("SELECT path, status, diff FROM saved_changes ORDER BY path");
    expect(rows().map((row) => row.path)).toEqual([worktree, other, "/workspace/app", "/workspace/shop"]);
    for (const row of rows()) expect(row.status + row.diff).not.toMatch(/notes\.md|my plan/);

    // Deleted while the VM sleeps, which it hears of only once it is up.
    hub.replayHeld = async () => {};
    hub.holdCommand({ type: "thread.delete", commandId: "c1", threadId: "t1" });
    expect(rows().map((row) => row.path)).toEqual([other, "/workspace/app", "/workspace/shop"]);
    store.deleteProject("shop");
    expect(rows().map((row) => row.path)).toEqual(["/workspace/app"]);
    store.deleteVm("vm1");
    expect(rows()).toEqual([]);
  });

  test("a device paired for one project sees only that project's changes", async () => {
    const { open, sleep } = setup();
    await sleep();
    const { ask } = open({ level: "view", projects: ["app"] });
    expect((await ask("review.getDiffPreview", { cwd })).value?.sources).toHaveLength(2);
    for (const tag of ["review.getDiffPreview", "vcs.refreshStatus", "subscribeVcsStatus"]) {
      expect((await ask(tag, { cwd: `/vms/vm1${other}` })).cause?.[0]?.error?.message).toBe("This device was not paired for that project.");
    }
  });
});
