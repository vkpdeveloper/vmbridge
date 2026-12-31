import { EventEmitter } from "node:events";
import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { Clients } from "../src/auth/clients.ts";
import { openDatabase } from "../src/bun/sqlite.ts";
import type { Fleet } from "../src/fleet.ts";
import { T3Gateway } from "../src/gateway/http.ts";
import { Hub } from "../src/gateway/hub.ts";
import { Rpc, type RpcClient } from "../src/gateway/rpc.ts";
import type { RemoteBranches } from "../src/gateway/repos.ts";
import type { Wire } from "../src/gateway/types.ts";
import { Settings } from "../src/settings.ts";
import { Store } from "../src/store.ts";
import type { Traffic } from "../src/traffic.ts";
import type { Backend } from "../src/vm/backend.ts";
import { testEncryption } from "./key.ts";

const traffic = { record: () => {}, refused: () => {} } as unknown as Traffic;
const unmeasured = { get: () => null, lastDisk: () => null };

/**
 * Three VMs: p1 on vm1, p2 on vm2, p3 on vm3, one thread each. p4 is on no VM yet. The test gives the fleet
 * whichever VMs are awake, in `asleep` the backends sleeping ones wake to, and in `github` VM Bridge's GitHub token.
 */
function setup(backends: Record<string, Backend | undefined>, asleep: Record<string, Backend> = {}, shells: Record<string, Wire> = {}, github?: string) {
  const store = new Store(openDatabase(":memory:"), testEncryption);
  for (const [index, vmId] of ["vm1", "vm2", "vm3"].entries()) {
    const n = index + 1;
    store.insertVm({ id: vmId, provider: "instabox", name: vmId, size: "4x8", state: "ready", createdAt: 0 });
    store.insertProject({ id: `p${n}`, url: `https://github.com/acme/app${n}.git`, branch: null, title: `app${n}`, createdAt: 0 });
    store.addProjectVm(`p${n}`, vmId);
    store.setCheckout(`p${n}`, vmId, `/workspace/app${n}`);
    store.setThreadVm(`t${n}`, vmId);
  }
  store.insertProject({ id: "p4", url: "https://github.com/acme/app4.git", branch: null, title: "app4", createdAt: 0 });
  for (const [vmId, shell] of Object.entries(shells)) store.saveSnapshot(vmId, "shell", shell);
  const woken: string[] = [];
  const fleet = Object.assign(new EventEmitter(), {
    backend: (id: string) => backends[id],
    connected: () => Object.keys(backends).filter((id) => backends[id]),
    ensure: async (id: string) => {
      woken.push(id);
      return backends[id] ?? asleep[id];
    },
    lease: () => () => {},
    githubToken: async () => github,
  }) as unknown as Fleet;
  const hub = new Hub(store, new Settings(store.db), fleet, traffic, unmeasured);
  return { hub, fleet, woken, rpc: new Rpc(hub, {} as never, {} as never, traffic, () => false) };
}

function client() {
  const sent: Wire[] = [];
  const rpcClient: RpcClient = { clientId: "c1", cancels: new Map(), send: (frame) => sent.push(frame as Wire), open: () => true };
  return { sent, rpcClient };
}

/** A VM's T3 server: answers each tag with `answer(tag, payload)`, fails where it throws, and streams on `push`. */
function fakeVm(answer: (tag: string, payload: Wire) => unknown = (tag) => ({ from: tag })) {
  const requests: { tag: string; payload: Wire }[] = [];
  const streams = new Set<(values: unknown[]) => void>();
  const backend = {
    request: (tag: string, payload: Wire, handler: (frame: Wire) => void) => {
      requests.push({ tag, payload });
      if (/subscribe/i.test(tag) || tag === "server.getStorageCleanupReport") {
        const push = (values: unknown[]) => handler({ _tag: "Chunk", values });
        streams.add(push);
        return () => streams.delete(push);
      }
      queueMicrotask(() => {
        try {
          handler({ _tag: "Exit", exit: { _tag: "Success", value: answer(tag, payload) } });
        } catch {
          handler({ _tag: "Exit", exit: { _tag: "Failure", cause: [] } });
        }
      });
      return () => {};
    },
    call(tag: string, payload: Wire) {
      requests.push({ tag, payload });
      return Promise.resolve().then(() => answer(tag, payload));
    },
  } as unknown as Backend;
  return { backend, requests, push: (values: unknown[]) => streams.forEach((push) => push(values)) };
}

/** A pull request as GitHub's GraphQL API gives it. A higher number was updated later. */
const pull = (number: number, more: Wire = {}) => ({
  number,
  title: `Change ${number}`,
  url: `https://github.com/acme/app2/pull/${number}`,
  state: "OPEN",
  isDraft: false,
  mergeable: "MERGEABLE",
  reviewDecision: null,
  createdAt: "2026-11-01T00:00:00Z",
  updatedAt: new Date(Date.UTC(2026, 10, 1, 0, number)).toISOString(),
  headRefName: `branch-${number}`,
  baseRefName: "main",
  author: { __typename: "User", login: "octo", name: "Octo", avatarUrl: "https://avatars.test/octo" },
  labels: { nodes: [] },
  reviewRequests: { nodes: [] },
  latestOpinionatedReviews: { nodes: [] },
  statusCheckRollup: null,
  stack: null,
  stackEntry: null,
  ...more,
});

/** GitHub's GraphQL API with these repositories, read as `octo`, who may not read the field `denied`. It does not show any other. */
function fakeGitHub(repositories: Record<string, ReturnType<typeof pull>[]>, denied?: string) {
  const asked: { repository: string; states?: string[] }[] = [];
  spyOn(globalThis, "fetch").mockImplementation((async (url: string, init: RequestInit) => {
    expect(url).toBe("https://api.github.com/graphql");
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer token");
    const { query, variables } = JSON.parse(String(init.body)) as { query: string; variables: { owner: string; name: string; states?: string[]; first: number; after: string | null } };
    const repository = `${variables.owner}/${variables.name}`;
    asked.push({ repository, ...(variables.states ? { states: variables.states } : {}) });
    const pulls = repositories[repository];
    if (!pulls) return Response.json({ data: { viewer: { login: "octo" }, repository: null }, errors: [{ type: "NOT_FOUND" }] });
    if (!variables.states) {
      const counts = [...query.matchAll(/(\w+): ?pullRequest\(number: ?(\d+)\)/g)].map(([, alias, number]) => [alias, pulls.some((entry) => entry.number === Number(number)) ? { additions: Number(number), deletions: 1 } : null]);
      return Response.json({ data: { repository: Object.fromEntries(counts) } });
    }
    const found = pulls.filter((entry) => variables.states!.includes(entry.state)).sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
    // As GitHub's, a cursor is Base64 that names a row, with characters T3's cursors may not have.
    const start = variables.after ? Number(atob(variables.after).slice(3)) : 0;
    const edges = found.slice(start, start + variables.first).map((entry, index) => ({ cursor: btoa(`???${start + index + 1}`), node: denied ? { ...entry, [denied]: null } : entry }));
    const errors = denied && edges.map((_, index) => ({ type: "FORBIDDEN", path: ["repository", "pullRequests", "edges", index, "node", denied], message: "Resource not accessible by integration" }));
    const pageInfo = { hasNextPage: start + edges.length < found.length, endCursor: edges.at(-1)?.cursor ?? null };
    return Response.json({ data: { viewer: { login: "octo" }, repository: { pullRequests: { pageInfo, edges } } }, ...(errors ? { errors } : {}) });
  }) as unknown as typeof fetch);
  return asked;
}
afterEach(() => mock.restore());

const request = (id: number, tag: string, payload: Wire = {}) => ({ _tag: "Request" as const, id, tag, payload });
const exitOf = (sent: Wire[], id: number) => sent.find((frame) => frame.requestId === id && frame._tag === "Exit")?.exit as Wire;
const valueOf = (sent: Wire[], id: number) => exitOf(sent, id).value as Wire;

describe("reads VM Bridge answers for the whole fleet", () => {
  test("thread search ranks every awake VM's hits together, one per thread, keeps each VM to its own threads, and wakes none", async () => {
    const match = (threadId: string, quality: number, source = "assistant") => ({ threadId, projectId: "p", source, snippet: threadId, messageCreatedAt: null, quality });
    // vm2 also claims vm1's thread, which must be dropped.
    const vm1 = fakeVm(() => ({ matches: [match("t1", 0.3)] }));
    const vm2 = fakeVm(() => ({ matches: [match("t2", 1), match("t1", 1), match("t2", 0.3, "user")] }));
    const { hub, rpc, woken } = setup({ vm1: vm1.backend, vm2: vm2.backend });
    const { sent, rpcClient } = client();
    await rpc.handle(rpcClient, request(1, "orchestration.searchThreads", { query: "deploy", limit: 2 }));
    expect(vm1.requests[0]).toEqual({ tag: "orchestration.searchThreads", payload: { query: "deploy", limit: 2 } });
    expect((valueOf(sent, 1).matches as Wire[]).map((hit) => [hit.threadId, hit.quality, hit.source])).toEqual([
      ["t2", 1, "assistant"],
      ["t1", 0.3, "assistant"],
    ]);
    expect(woken).toEqual([]);
    hub.close();
  });

  test("thread search with every VM asleep finds nothing, and with every awake VM failing reports T3's error", async () => {
    const asleep = setup({});
    const { sent, rpcClient } = client();
    await asleep.rpc.handle(rpcClient, request(1, "orchestration.searchThreads", { query: "deploy" }));
    expect(valueOf(sent, 1)).toEqual({ matches: [] });
    asleep.hub.close();

    const failing = setup({
      vm1: fakeVm(() => {
        throw new Error("no index");
      }).backend,
    });
    await failing.rpc.handle(rpcClient, request(2, "orchestration.searchThreads", { query: "deploy" }));
    expect(exitOf(sent, 2)).toMatchObject({ _tag: "Failure", cause: [{ _tag: "Fail", error: { _tag: "OrchestrationSearchThreadsError" } }] });
    failing.hub.close();
  });

  test("pull requests are listed per primary VM and merged, with sleeping and unplaced projects as errors", async () => {
    const list = (n: number, updatedAt: string) => ({
      viewers: { "github.com": "octo" },
      providers: [{ host: "github.com", kind: "github", searchesOnHost: true, projectCount: 1, projectIds: [`p${n}`], configured: true, detail: null }],
      entries: [{ projectId: `p${n}`, number: n, updatedAt }],
      errors: [],
      truncated: n === 2,
      nextCursors: { [`repo${n}`]: `c${n}` },
    });
    const vm1 = fakeVm(() => list(1, "2026-11-01T00:00:00Z"));
    const vm2 = fakeVm(() => list(2, "2026-11-02T00:00:00Z"));
    const { hub, rpc, woken } = setup({ vm1: vm1.backend, vm2: vm2.backend });
    const { sent, rpcClient } = client();
    await rpc.handle(rpcClient, request(1, "pullRequests.list", { state: "open", limit: 20 }));

    expect(vm1.requests.map((sent) => sent.payload)).toEqual([{ state: "open", limit: 20, projectIds: ["p1"] }]);
    expect(vm2.requests.map((sent) => sent.payload)).toEqual([{ state: "open", limit: 20, projectIds: ["p2"] }]);
    const value = valueOf(sent, 1);
    expect((value.entries as Wire[]).map((entry) => entry.number)).toEqual([2, 1]);
    expect(value.providers).toEqual([
      { host: "github.com", kind: "github", searchesOnHost: true, projectCount: 2, projectIds: ["p1", "p2"], configured: true, detail: null },
    ]);
    expect(value).toMatchObject({ viewers: { "github.com": "octo" }, truncated: true, nextCursors: { repo1: "c1", repo2: "c2" } });
    expect(value.errors).toEqual([
      { projectId: "p3", projectTitle: "app3", message: "Its VM is asleep. Sending a message in one of its threads wakes it." },
      { projectId: "p4", projectTitle: "app4", message: "This project is not on a VM yet." },
    ]);
    expect(woken).toEqual([]);

    // The branch picker asks about one project, which only its VM reads.
    await rpc.handle(rpcClient, request(2, "pullRequests.list", { state: "open", projectId: "p2", limit: 5 }));
    expect(vm1.requests).toHaveLength(1);
    expect(vm2.requests.at(-1)?.payload).toEqual({ state: "open", limit: 5, projectIds: ["p2"] });
    expect(valueOf(sent, 2).errors).toEqual([]);
    hub.close();
  });

  test("a sleeping VM's pull requests are read from GitHub as T3 lists them, without waking it", async () => {
    const live = { projectId: "p1", number: 1, updatedAt: "2026-11-01T00:03:00.000Z" };
    const provider = { host: "github.com", kind: "github", searchesOnHost: true, actions: ["merge"], projectCount: 1, configured: true, detail: null };
    const vm1 = fakeVm(() => ({ viewers: { "github.com": "octo" }, providers: [provider], entries: [live], errors: [], truncated: false, nextCursors: {} }));
    const asked = fakeGitHub({
      "acme/app2": [
        pull(2, { statusCheckRollup: { state: "PENDING" }, labels: { nodes: [{ name: "bug", color: "ff0000", description: null }] } }),
        pull(4, { state: "MERGED", mergeable: "UNKNOWN" }),
        pull(5, {
          isDraft: true,
          author: { __typename: "Bot", login: "robot", avatarUrl: "" },
          reviewRequests: { nodes: [{ requestedReviewer: { __typename: "User", login: "Octo" } }] },
          latestOpinionatedReviews: { nodes: [{ state: "APPROVED", isMinimized: false }] },
          stack: { number: 9, size: 2, baseRefName: "main" },
          stackEntry: { position: 1 },
        }),
      ],
    });
    const { hub, rpc, woken } = setup({ vm1: vm1.backend }, {}, {}, "token");
    const { sent, rpcClient } = client();
    await rpc.handle(rpcClient, request(1, "pullRequests.list", { state: "open", limit: 20 }));

    const value = valueOf(sent, 1);
    expect((value.entries as Wire[]).map((entry) => [entry.projectId, entry.number])).toEqual([["p2", 5], ["p1", 1], ["p2", 2]]);
    expect((value.entries as Wire[])[2]).toEqual({
      viewer: "octo", provider: "github", host: "github.com", projectId: "p2", projectTitle: "app2", repository: "acme/app2",
      number: 2, title: "Change 2", url: "https://github.com/acme/app2/pull/2", author: { login: "octo", name: "Octo", avatarUrl: "https://avatars.test/octo" },
      headBranch: "branch-2", baseBranch: "main", state: "open", isDraft: false, mergeability: "mergeable", additions: 0, deletions: 0,
      createdAt: "2026-11-01T00:00:00Z", updatedAt: "2026-11-01T00:02:00.000Z", observedAt: expect.any(Number),
      viewerReviewRequested: false, labels: [{ name: "bug", color: "ff0000", description: null }], checksState: "pending",
    });
    expect((value.entries as Wire[])[0]).toMatchObject({
      author: { login: "robot", name: null, avatarUrl: null, isBot: true }, isDraft: true, viewerReviewRequested: true, reviewDecision: "approved",
      stack: { number: 9, size: 2, base: "main", position: 1 },
    });
    expect(value).toMatchObject({ viewers: { "github.com": "octo" }, providers: [{ ...provider, projectCount: 3 }], truncated: false, nextCursors: {} });
    // GitHub does not show VM Bridge app3, so its project stays as it was.
    expect(value.errors).toEqual([
      { projectId: "p3", projectTitle: "app3", message: "Its VM is asleep. Sending a message in one of its threads wakes it." },
      { projectId: "p4", projectTitle: "app4", message: "This project is not on a VM yet." },
    ]);
    expect(asked.map(({ repository }) => repository)).toEqual(["acme/app2", "acme/app3"]);
    expect(woken).toEqual([]);
    hub.close();
  });

  test("a sleeping VM's list is filtered as asked, and a refresh shows what was merged since", async () => {
    const pulls = [
      pull(1),
      pull(2, { author: null, labels: { nodes: [{ name: "Bug", color: null, description: null }] } }),
      pull(3, { author: { __typename: "User", login: "mona", name: null, avatarUrl: "" }, reviewRequests: { nodes: [{ requestedReviewer: { __typename: "User", login: "octo" } }] } }),
      pull(4, { isDraft: true, reviewDecision: "CHANGES_REQUESTED", statusCheckRollup: { state: "ERROR" } }),
    ];
    const asked = fakeGitHub({ "acme/app2": pulls });
    const { hub, rpc } = setup({}, {}, {}, "token");
    const { sent, rpcClient } = client();
    let id = 0;
    const list = async (payload: Wire) => {
      await rpc.handle(rpcClient, request(++id, "pullRequests.list", { state: "open", projectId: "p2", ...payload }));
      return (valueOf(sent, id).entries as Wire[]).map((entry) => entry.number);
    };
    expect(await list({})).toEqual([4, 3, 2, 1]);
    expect(await list({ involvement: "authored" })).toEqual([4, 1]);
    expect(await list({ involvement: "reviewing" })).toEqual([3]);
    expect(await list({ filters: { author: "@me", draft: "hide" } })).toEqual([1]);
    expect(await list({ filters: { labels: [["bug", "ui"]] } })).toEqual([2]);
    expect(await list({ filters: { excludedLabels: ["bug"], review: "none" } })).toEqual([3, 1]);
    expect(await list({ filters: { review: "changes-requested", checks: "failing" } })).toEqual([4]);
    expect(await list({ query: "CHANGE branch-2" })).toEqual([2]);
    expect(await list({ host: "gitlab.com" })).toEqual([]);
    // One read answers them all.
    expect(asked).toEqual([{ repository: "acme/app2", states: ["OPEN"] }]);

    pulls[3]!.state = "MERGED";
    await rpc.handle(rpcClient, request(++id, "pullRequests.invalidate"));
    expect(await list({})).toEqual([3, 2, 1]);
    expect(await list({ state: "merged" })).toEqual([4]);
    hub.close();
  });

  test("a long list on a sleeping VM goes on from the cursor T3 would give, and T3's own", async () => {
    fakeGitHub({ "acme/app2": Array.from({ length: 120 }, (_, index) => pull(index + 1)), "acme/app3": [pull(1)] });
    const { hub, rpc } = setup({}, {}, {}, "token");
    const { sent, rpcClient } = client();
    await rpc.handle(rpcClient, request(1, "pullRequests.list", { state: "open", limit: 99 }));
    const first = valueOf(sent, 1);
    const numbers = (value: Wire) => (value.entries as Wire[]).filter((entry) => entry.projectId === "p2").map((entry) => entry.number as number);
    expect(numbers(first)).toHaveLength(99);
    expect(first.truncated).toBe(true);
    // Its last part is one T3 allows but does not use for GitHub.
    expect((first.nextCursors as Record<string, string>)["github.com acme/app2"]).toMatch(/^2026-11-01T00:22:00\.000Z\|99\|22\|[\w.:~+-]{1,128}$/);

    // app3 has no more, so only app2 goes on.
    await rpc.handle(rpcClient, request(2, "pullRequests.list", { state: "open", limit: 99, cursors: first.nextCursors }));
    const second = valueOf(sent, 2);
    expect(second.entries).toHaveLength(21);
    expect(new Set([...numbers(first), ...numbers(second)]).size).toBe(120);
    expect(second).toMatchObject({ truncated: false, nextCursors: {}, errors: [{ projectId: "p4" }] });
    hub.close();
  });

  test("a sleeping VM's list goes on from a T3 cursor within a second both write differently", async () => {
    const updatedAt = "2026-11-01T00:01:00Z";
    fakeGitHub({ "acme/app2": [pull(3, { updatedAt }), pull(2, { updatedAt }), pull(1, { updatedAt: "2026-11-01T00:00:00Z" })] });
    const { rpc } = setup({}, {}, {}, "token");
    const { sent, rpcClient } = client();
    // T3 writes GitHub's times with milliseconds. It has sent number 3 of that second, and not number 2.
    await rpc.handle(rpcClient, request(1, "pullRequests.list", { state: "open", projectIds: ["p2"], cursors: { "github.com acme/app2": "2026-11-01T00:01:00.000Z|1|3" } }));
    expect((valueOf(sent, 1).entries as Wire[]).map((entry) => entry.number)).toEqual([2, 1]);
  });

  test("a sleeping VM's list asked for again within the minute misses nothing", async () => {
    fakeGitHub({ "acme/app2": Array.from({ length: 120 }, (_, index) => pull(index + 1)), "acme/app3": [] });
    const { rpc } = setup({}, {}, {}, "token");
    const { sent, rpcClient } = client();
    const list = async (id: number, payload: Wire) => {
      await rpc.handle(rpcClient, request(id, "pullRequests.list", { state: "open", projectIds: ["p2"], ...payload }));
      const value = valueOf(sent, id) as { entries: Wire[]; nextCursors: Wire };
      return { numbers: value.entries.map((entry) => entry.number as number), cursors: value.nextCursors };
    };
    const first = await list(1, { limit: 10 });
    const again = await list(2, { limit: 10 });
    expect(again).toEqual(first);
    const rest = await list(3, { limit: 500, cursors: again.cursors });
    expect(new Set([...again.numbers, ...rest.numbers]).size).toBe(120);
  });

  test("a sleeping VM's list goes on past 1,000 pull requests, a few reads at a time, also for a filter and from T3's own cursor", async () => {
    const pulls = Array.from({ length: 1_120 }, (_, index) => pull(index + 1));
    pulls[4]!.isDraft = true;
    const asked = fakeGitHub({ "acme/app2": pulls });
    const { hub, rpc } = setup({}, {}, {}, "token");
    const { sent, rpcClient } = client();
    let id = 0;
    /** Loads more until there is no more. */
    const all = async (payload: Wire, cursor?: string) => {
      const numbers: number[] = [];
      for (let cursors = cursor ? { "github.com acme/app2": cursor } : undefined, pages = 0; ; pages++) {
        const before = asked.length;
        await rpc.handle(rpcClient, request(++id, "pullRequests.list", { state: "open", projectId: "p2", limit: 99, ...payload, ...(cursors ? { cursors } : {}) }));
        expect(asked.length - before).toBeLessThanOrEqual(10);
        const value = valueOf(sent, id);
        numbers.push(...(value.entries as Wire[]).map((entry) => entry.number as number));
        cursors = value.nextCursors as { "github.com acme/app2": string };
        expect(value.truncated).toBe("github.com acme/app2" in cursors);
        if (!value.truncated || pages > 30) return numbers;
      }
    };
    expect(await all({})).toEqual(pulls.map(({ number }) => number).reverse());
    expect(await all({ filters: { draft: "only" } })).toEqual([5]);
    // What a VM's T3 gave after 1,100, before the VM fell asleep.
    expect(await all({}, `${pulls[20]!.updatedAt}|1100|21`)).toEqual(Array.from({ length: 20 }, (_, index) => 20 - index));
    hub.close();
  });

  test("what GitHub does not let VM Bridge read of a sleeping VM's pull requests is left out, and no list goes by it", async () => {
    for (const [denied, by] of [
      ["statusCheckRollup", { filters: { checks: "failing" } }],
      ["labels", { filters: { excludedLabels: ["bug"] } }],
      ["reviewRequests", { involvement: "reviewing" }],
    ] as const) {
      fakeGitHub({ "acme/app2": [pull(1, { statusCheckRollup: { state: "FAILURE" } })] }, denied);
      const { hub, rpc } = setup({}, {}, {}, "token");
      const { sent, rpcClient } = client();
      await rpc.handle(rpcClient, request(1, "pullRequests.list", { state: "open", projectId: "p2" }));
      expect(valueOf(sent, 1)).toMatchObject({ entries: [{ number: 1, labels: [], viewerReviewRequested: false }], errors: [] });
      expect("checksState" in (valueOf(sent, 1).entries as Wire[])[0]!).toBe(denied !== "statusCheckRollup");
      await rpc.handle(rpcClient, request(2, "pullRequests.list", { state: "open", projectId: "p2", ...by }));
      expect(valueOf(sent, 2)).toMatchObject({ entries: [], errors: [{ projectId: "p2" }] });
      hub.close();
      mock.restore();
    }
  });

  test("line counts for a sleeping VM's pull requests come from GitHub, only for its project's own repository", async () => {
    const asked = fakeGitHub({ "acme/app2": [pull(2), pull(5)], "acme/secret": [pull(1)] });
    const { hub, rpc, woken } = setup({}, {}, {}, "token");
    const { sent, rpcClient } = client();
    const refs = [
      { projectId: "p2", host: "github.com", repository: "Acme/app2", number: 5 },
      { projectId: "p2", repository: "acme/app2", number: 77 },
      { projectId: "p2", repository: "acme/secret", number: 1 },
      { projectId: "p3", repository: "acme/app3", number: 1 },
    ];
    await rpc.handle(rpcClient, request(1, "pullRequests.listStats", { refs }));
    expect(valueOf(sent, 1)).toEqual({ stats: [{ projectId: "p2", host: "github.com", repository: "acme/app2", number: 5, additions: 5, deletions: 1 }] });
    expect(asked.map(({ repository }) => repository)).toEqual(["acme/app2", "acme/app3"]);
    expect(woken).toEqual([]);
    hub.close();
  });

  test("a VM failing its pull request read leaves its projects as errors and the rest listed", async () => {
    const vm1 = fakeVm(() => {
      throw new Error("gh missing");
    });
    const { hub, rpc } = setup({ vm1: vm1.backend });
    const { sent, rpcClient } = client();
    await rpc.handle(rpcClient, request(1, "pullRequests.list", { state: "open", projectIds: ["p1"] }));
    expect(valueOf(sent, 1)).toMatchObject({ entries: [], errors: [{ projectId: "p1", projectTitle: "app1", message: "Its pull requests could not be read." }] });
    hub.close();
  });

  test("pull request refreshes from any awake VM, or one that wakes later, move one fleet count", async () => {
    const vm1 = fakeVm();
    const vm2 = fakeVm();
    const backends: Record<string, Backend | undefined> = { vm1: vm1.backend };
    const { hub, rpc, fleet } = setup(backends);
    const { sent, rpcClient } = client();
    await rpc.handle(rpcClient, request(1, "pullRequests.subscribeRefreshes"));
    vm1.push([4]);
    backends.vm2 = vm2.backend;
    fleet.emit("awake", "vm2");
    vm2.push([1]);
    expect(sent.map((frame) => frame.values)).toEqual([[1], [2]]);

    await rpc.handle(rpcClient, { _tag: "Interrupt", requestId: 1 });
    vm1.push([5]);
    expect(sent).toHaveLength(2);
    hub.close();
  });

  test("a pull request's page is read from its project's VM, waking a sleeping one, and other reads do not wake it", async () => {
    const vm1 = fakeVm();
    const vm2 = fakeVm();
    const { hub, rpc, woken } = setup({ vm1: vm1.backend }, { vm2: vm2.backend });
    const { sent, rpcClient } = client();
    const ref = { repository: "acme/app", number: 7 };
    await rpc.handle(rpcClient, request(1, "pullRequests.detail", { ...ref, projectId: "p1" }));
    await rpc.handle(rpcClient, request(2, "pullRequests.activity", { ...ref, projectId: "p2" }));
    await Bun.sleep(0);
    expect(valueOf(sent, 1)).toEqual({ from: "pullRequests.detail" });
    expect(valueOf(sent, 2)).toEqual({ from: "pullRequests.activity" });

    await rpc.handle(rpcClient, request(3, "pullRequests.summary", { ...ref, projectId: "p3" }));
    expect(JSON.stringify(exitOf(sent, 3))).toContain("This VM is asleep.");
    expect(woken).toEqual(["vm1", "vm2"]);
    hub.close();
  });

  test("a pull request refresh reaches the awake VMs it names, and none needs to be awake", async () => {
    const vm1 = fakeVm(() => undefined);
    const vm2 = fakeVm(() => undefined);
    const { hub, rpc, woken } = setup({ vm1: vm1.backend, vm2: vm2.backend });
    const { sent, rpcClient } = client();
    const reference = { projectId: "p2", repository: "acme/app2", number: 7 };
    await rpc.handle(rpcClient, request(1, "pullRequests.invalidate", { reference }));
    expect(vm1.requests).toEqual([]);
    expect(vm2.requests).toEqual([{ tag: "pullRequests.invalidate", payload: { reference } }]);
    await rpc.handle(rpcClient, request(2, "pullRequests.invalidate", {}));
    expect(vm1.requests).toHaveLength(1);
    expect(vm2.requests).toHaveLength(2);
    // p3's VM sleeps and p4 is on none: nothing to drop.
    await rpc.handle(rpcClient, request(3, "pullRequests.invalidate", { reference: { ...reference, projectId: "p3" } }));
    await rpc.handle(rpcClient, request(4, "pullRequests.invalidate", { reference: { ...reference, projectId: "p4" } }));
    expect(vm2.requests).toHaveLength(2);
    for (const id of [1, 2, 3, 4]) expect(exitOf(sent, id)._tag).toBe("Success");
    expect(woken).toEqual([]);
    hub.close();
  });

  test("a pull request's diff is read over HTTP from its project's VM, woken for it", async () => {
    const asked: { path: string; body: unknown }[] = [];
    const vm2 = {
      http: async (path: string, init: RequestInit) => {
        asked.push({ path, body: JSON.parse(String(init.body)) });
        return Response.json({ files: [] });
      },
    } as unknown as Backend;
    const { hub, rpc, woken } = setup({}, { vm2 });
    const clients = new Clients(hub.store.db);
    const gateway = new T3Gateway(hub, rpc, clients);
    const bearer = clients.exchange(clients.createLink("Laptop").token)!;
    const input = { projectId: "p2", repository: "acme/app2", number: 7 };
    const response = (await gateway.fetch(
      new Request("http://bridge/api/pull-requests/diff", { method: "POST", headers: { authorization: `Bearer ${bearer}` }, body: JSON.stringify(input) }),
      () => null,
      () => null,
    ))!;
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ files: [] });
    expect(asked).toEqual([{ path: "/api/pull-requests/diff", body: input }]);
    expect(woken).toEqual(["vm2"]);
    gateway.close();
    hub.close();
  });

  test("a diff preview of a project on no VM is empty, one whose VM sleeps says so, and one on an awake VM is the VM's", async () => {
    const vm1 = fakeVm();
    const { hub, rpc, woken } = setup({ vm1: vm1.backend });
    const { sent, rpcClient } = client();
    await rpc.handle(rpcClient, request(1, "review.getDiffPreview", { cwd: "/projects/p2/app2", sourceKind: "branch-range" }));
    await rpc.handle(rpcClient, request(2, "review.getDiffPreview", { cwd: "/projects/p4/app4" }));
    expect(exitOf(sent, 1)).toMatchObject({ _tag: "Failure", cause: [{ defect: { message: expect.stringContaining("This VM is asleep") } }] });
    expect(valueOf(sent, 2)).toMatchObject({ cwd: "/projects/p4/app4", sources: [] });
    expect(Date.parse(String(valueOf(sent, 2).generatedAt))).not.toBeNaN();

    await rpc.handle(rpcClient, request(3, "review.getDiffPreview", { cwd: "/projects/p1/app1" }));
    await Bun.sleep(0);
    expect(vm1.requests.at(-1)).toEqual({ tag: "review.getDiffPreview", payload: { cwd: "/workspace/app1" } });
    expect(valueOf(sent, 3)).toEqual({ from: "review.getDiffPreview" });
    expect(woken).toEqual(["vm1"]);
    hub.close();
  });

  test("a thread's worktree on a sleeping VM reads as its thread's branch, without waking the VM", async () => {
    const worktree = "/workspace/.vmbridge/t3/worktrees/app3/t3-abc";
    const shell = { projects: [{ id: "p3" }], threads: [{ id: "t3", projectId: "p3", branch: "feat/x", worktreePath: worktree }] };
    const { hub, woken } = setup({}, {}, { vm3: shell });
    const remote = {
      status: async (_project: unknown, cwd: string, branch: string | null) => ({ refName: branch, workingTree: { rootPath: cwd } }),
      refs: async (_project: unknown, _input: Wire, branch: string | null) => ({ refs: [{ name: branch, current: true }] }),
    } as unknown as RemoteBranches;
    const rpc = new Rpc(hub, {} as never, remote, traffic, () => false);
    const { sent, rpcClient } = client();
    const cwd = `/vms/vm3${worktree}`;
    await rpc.handle(rpcClient, request(1, "vcs.refreshBranch", { cwd }));
    await rpc.handle(rpcClient, request(2, "vcs.refreshStatus", { cwd }));
    await rpc.handle(rpcClient, request(3, "vcs.listRefs", { cwd }));
    await rpc.handle(rpcClient, request(4, "subscribeVcsBranch", { cwd }));
    expect(exitOf(sent, 1)).toMatchObject({ _tag: "Success", value: null });
    expect(valueOf(sent, 2)).toMatchObject({ refName: "feat/x", workingTree: { rootPath: cwd }, pr: null });
    expect(valueOf(sent, 3)).toEqual({ refs: [{ name: "feat/x", current: true }] });
    expect(sent.find((frame) => frame.requestId === 4)?.values).toEqual([{ isRepo: undefined, refName: "feat/x" }]);
    expect(woken).toEqual([]);
    hub.close();
  });

  test("a thread no VM has reported has no preview tabs, answered at once", async () => {
    const { hub, rpc } = setup({});
    const { sent, rpcClient } = client();
    const started = performance.now();
    await rpc.handle(rpcClient, request(1, "preview.list", { threadId: "draft" }));
    await rpc.handle(rpcClient, request(2, "preview.close", { threadId: "draft", tabId: "tab1" }));
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(valueOf(sent, 1)).toMatchObject({ sessions: [], revision: 0 });
    expect(exitOf(sent, 2)).toEqual({ _tag: "Success", value: null });
    hub.close();
  });

  test("void answers keep their value on the wire, and local servers are an empty list", async () => {
    const { hub, rpc } = setup({});
    const { sent, rpcClient } = client();
    await rpc.handle(rpcClient, request(1, "server.reportClientActivity", { activeThreadId: null }));
    await rpc.handle(rpcClient, request(2, "preview.reportProfiles", { profiles: [] }));
    for (const id of [1, 2]) expect(JSON.parse(JSON.stringify(exitOf(sent, id)))).toEqual({ _tag: "Success", value: null });

    await rpc.handle(rpcClient, request(3, "subscribeDiscoveredLocalServers", {}));
    expect(sent.at(-1)).toMatchObject({ _tag: "Chunk", requestId: 3, values: [{ servers: [] }] });
    expect(rpcClient.cancels.has("3")).toBe(true);
    hub.close();
  });
});

describe("client activity", () => {
  const report = { environmentId: "bridge", clientId: "web", clientKind: "web", visible: true, focused: true, recentlyInteracted: true, observedAt: "2026-12-25T00:00:00Z" };

  test("each awake VM hears that someone is looking, and at which of its own folders and threads", async () => {
    const vm1 = fakeVm();
    const vm2 = fakeVm(() => {
      throw new Error("busy");
    });
    const { rpc, woken } = setup({ vm1: vm1.backend, vm2: vm2.backend });
    const { sent, rpcClient } = client();
    const scopes = [
      { type: "provider-status" },
      { type: "vcs-status", cwd: "/projects/p1/app1" },
      { type: "vcs-status", cwd: "/vms/vm2/workspace/wt" },
      { type: "vcs-status", cwd: "/projects/p3/app3" },
      { type: "thread", threadId: "t2" },
    ];
    await rpc.handle(rpcClient, { _tag: "Request", id: 1, tag: "server.reportClientActivity", payload: { ...report, scopes } });
    const { environmentId: _, ...native } = report;
    expect(sent).toEqual([{ _tag: "Exit", requestId: 1, exit: { _tag: "Success", value: null } }]);
    expect(vm1.requests).toEqual([{ tag: "server.reportClientActivity", payload: { ...native, scopes: [scopes[0], { type: "vcs-status", cwd: "/workspace/app1" }] } }]);
    expect(vm2.requests[0]!.payload.scopes).toEqual([scopes[0], { type: "vcs-status", cwd: "/workspace/wt" }, scopes[4]]);
    expect(woken).toEqual([]);
  });

  test("a device for some projects says nothing about the others", async () => {
    const vm1 = fakeVm();
    const { rpc } = setup({ vm1: vm1.backend });
    const { rpcClient } = client();
    const limited = { ...rpcClient, access: { level: "full" as const, projects: ["p2"] } };
    const scopes = [{ type: "provider-status" }, { type: "vcs-status", cwd: "/projects/p1/app1" }, { type: "thread", threadId: "t1" }];
    await rpc.handle(limited, { _tag: "Request", id: 1, tag: "server.reportClientActivity", payload: { ...report, scopes } });
    expect(vm1.requests[0]!.payload.scopes).toEqual([scopes[0]]);
  });
});

describe("storage cleanup", () => {
  const entry = (path: string | null, outcome = "removed", reason = "Merged") => ({ kind: "worktree", outcome, reason, path, projectPath: null, threadId: null, threadTitle: null, bytes: 10, files: null });
  const report = (finishedAt: string, entries: Wire[], bytesFreed: number) => ({
    trigger: "manual", startedAt: "2026-12-25T00:00:00Z", finishedAt, entries, omittedCount: 1, bytesFreed,
    counts: { removed: entries.filter(({ outcome }) => outcome === "removed").length, kept: 0, failed: 0 },
  });

  test("a run cleans the awake VMs, adds up what they did, and says which VMs it left out", async () => {
    const vm1 = fakeVm(() => report("2026-12-25T00:00:05Z", [entry("/workspace/wt/a")], 100));
    const vm2 = fakeVm(() => {
      throw new Error("busy");
    });
    const { rpc, woken, hub } = setup({ vm1: vm1.backend, vm2: vm2.backend });
    const { sent, rpcClient } = client();
    await rpc.handle(rpcClient, request(1, "server.runStorageCleanup"));
    const result = valueOf(sent, 1);
    expect(result).toMatchObject({ trigger: "manual", finishedAt: "2026-12-25T00:00:05Z", counts: { removed: 1, kept: 1, failed: 1 }, omittedCount: 1, bytesFreed: 100 });
    expect((result.entries as Wire[]).map(({ path, outcome, reason }) => [path, outcome, reason])).toEqual([
      ["/vms/vm1/workspace/wt/a", "removed", "Merged"],
      [null, "failed", "The cleanup on vm2 did not finish."],
      [null, "kept", "vm3 is asleep, so nothing was cleaned up there. T3 on it checks every hour while it is awake."],
    ]);
    expect(woken).toEqual([]);
    hub.close();
  });

  test("a run leaves out a VM whose T3 would still delete unpushed work", async () => {
    const vm1 = fakeVm((tag) => {
      if (tag === "server.updateSettings") throw new Error("timed out");
      return report("2026-12-25T00:00:05Z", [entry("/workspace/wt/a")], 100);
    });
    const vm2 = fakeVm(() => report("2026-12-25T00:00:05Z", [entry("/workspace/wt/b")], 20));
    const { rpc, hub } = setup({ vm1: vm1.backend, vm2: vm2.backend });
    hub.store.updateVm("vm3", { state: "gone" });
    const cleanup = { worktreeKeepWhen: "uncommitted-changes", worktreeOnDelete: false };
    await hub.fleet.onConnect("vm1", { ...vm1.backend, call: async () => ({ environment: { orchestrationProtocolVersion: 2 }, settings: { storageCleanup: cleanup } }) } as never);
    hub.nativeConfig("vm1")!.settings = { storageCleanup: { ...cleanup, worktreeOnDelete: true } };
    const { sent, rpcClient } = client();
    vm1.requests.length = 0;
    await rpc.handle(rpcClient, request(1, "server.runStorageCleanup"));
    expect(vm1.requests.map(({ tag }) => tag)).not.toContain("server.runStorageCleanup");
    expect(valueOf(sent, 1)).toMatchObject({ counts: { removed: 1, kept: 0, failed: 1 } });
    expect((valueOf(sent, 1).entries as Wire[]).at(-1)!.reason).toBe("vm1 did not take VM Bridge's cleanup settings, so nothing was cleaned up there.");
    hub.close();
  });

  test("the last run shown is every awake VM's last one, and moves on with each", async () => {
    const vm1 = fakeVm();
    const vm2 = fakeVm();
    const { rpc, hub } = setup({ vm1: vm1.backend, vm2: vm2.backend });
    const { sent, rpcClient } = client();
    await rpc.handle(rpcClient, request(1, "server.getStorageCleanupReport"));
    vm1.push([null]);
    vm1.push([report("2026-12-25T01:00:00Z", [entry("/workspace/wt/a")], 100)]);
    vm2.push([report("2026-12-25T02:00:00Z", [entry("/workspace/wt/b")], 20)]);
    const values = sent.map((frame) => (frame.values as (Wire | null)[])[0]);
    expect(values[0]).toBeNull();
    expect(values.at(-1)).toMatchObject({ finishedAt: "2026-12-25T02:00:00Z", bytesFreed: 120, counts: { removed: 2, kept: 0, failed: 0 } });
    // With no VM awake, T3's page would wait for an answer for good.
    const asleep = client();
    await setup({}).rpc.handle(asleep.rpcClient, request(1, "server.getStorageCleanupReport"));
    expect(asleep.sent).toEqual([{ _tag: "Chunk", requestId: 1, values: [null] }]);
    hub.close();
  });
});

describe("diagnostics", () => {
  const processes = (pid: number) => ({
    serverPid: 1, processCount: 2,
    processes: [{ pid, startTimeMs: 5, depth: 0, command: "/usr/bin/codex app-server", name: "codex" }, { pid: pid + 1, startTimeMs: 6, depth: 1, command: "bash" }],
  });
  const names = (value: Wire) => (value.processes as Wire[]).map(({ name, command }) => [name, command]);
  const vm = (pid: number) => fakeVm((tag) => (tag === "server.signalProcess" ? { pid, signaled: true } : processes(pid)));

  test("the page describes the VM of the thread this device last opened, and says so", async () => {
    const [vm1, vm2] = [vm(10), vm(20)];
    const { rpc, hub } = setup({ vm1: vm1.backend, vm2: vm2.backend });
    hub.store.updateVm("vm1", { lastActivityAt: 1 });
    hub.store.updateVm("vm2", { lastActivityAt: 2 });
    const { sent, rpcClient } = client();
    const ask = async (id: number, tag: string, payload: Wire = {}) => {
      await rpc.handle(rpcClient, request(id, tag, payload));
      return valueOf(sent, id);
    };
    // No thread opened yet: the VM used last, and still that one when another is used while the page is open.
    expect(names(await ask(1, "server.getProcessDiagnostics"))).toEqual([["vm2: codex", "vm2: /usr/bin/codex app-server"], [undefined, "bash"]]);
    hub.store.updateVm("vm1", { lastActivityAt: 3 });
    expect(names(await ask(2, "server.getProcessDiagnostics"))[0]).toEqual(["vm2: codex", "vm2: /usr/bin/codex app-server"]);
    await rpc.handle(rpcClient, request(3, "subscribeResourceTelemetry"));

    await rpc.handle(rpcClient, request(4, "orchestration.dispatchCommand", { type: "thread.visit", commandId: "v1", threadId: "t1", visitedAt: "2026-12-25T00:00:00Z" }));
    expect(names(await ask(5, "server.getProcessDiagnostics"))[0]).toEqual(["vm1: codex", "vm1: /usr/bin/codex app-server"]);
    // The live part of the page moves with it, rather than showing two VMs at once.
    vm2.push([processes(20)]);
    vm1.push([processes(10)]);
    const live = sent.filter((frame) => frame.requestId === 3).map((frame) => names((frame.values as Wire[])[0]!)[0]);
    expect(live).toEqual([["vm1: codex", "vm1: /usr/bin/codex app-server"]]);

    await ask(6, "server.signalProcess", { pid: 10, startTimeMs: 5, signal: "SIGINT" });
    expect(vm1.requests.at(-1)).toEqual({ tag: "server.signalProcess", payload: { pid: 10, startTimeMs: 5, signal: "SIGINT" } });
    expect(vm2.requests.some(({ tag }) => tag === "server.signalProcess")).toBe(false);
    hub.close();
  });

  test("wakes no VM, and never signals a process nobody was shown", async () => {
    const vm1 = vm(10);
    const { rpc, woken, hub } = setup({ vm1: vm1.backend });
    const { sent, rpcClient } = client();
    await rpc.handle(rpcClient, request(1, "server.signalProcess", { pid: 10, startTimeMs: 5, signal: "SIGKILL" }));
    expect(exitOf(sent, 1)._tag).toBe("Failure");
    expect(vm1.requests).toEqual([]);
    const asleep = setup({});
    await asleep.rpc.handle(rpcClient, request(2, "server.getProcessDiagnostics"));
    expect(JSON.stringify(exitOf(sent, 2))).toContain("No VM is awake");
    expect([...woken, ...asleep.woken]).toEqual([]);
    hub.close();
  });
});
