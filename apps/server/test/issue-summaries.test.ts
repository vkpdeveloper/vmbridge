import { EventEmitter } from "node:events";
import { describe, expect, test } from "bun:test";
import { openDatabase } from "../src/bun/sqlite.ts";
import type { DeviceAccess } from "@vmbridge/contracts";
import type { Fleet } from "../src/fleet.ts";
import { Hub } from "../src/gateway/hub.ts";
import { Rpc, type RpcClient } from "../src/gateway/rpc.ts";
import type { ServerConfig, Wire } from "../src/gateway/types.ts";
import { Secrets, Settings } from "../src/settings.ts";
import { Store } from "../src/store.ts";
import type { Traffic } from "../src/traffic.ts";
import type { Backend } from "../src/vm/backend.ts";
import { testEncryption } from "./key.ts";

const traffic = { record: () => {}, refused: () => {} } as unknown as Traffic;
const running = (capabilities: Wire): ServerConfig => ({ environment: { orchestrationProtocolVersion: 2, capabilities: { issues: true, ...capabilities } }, providers: [] });
/** A T3 that reads linked issues together, and 0.1.18, which does so for GitLab only. */
const newer = running({ gitHubIssueSummaries: true, gitLabIssueSummaries: true });
const older = running({ gitLabIssueSummaries: true });

/** Each VM holds one project, named after it. */
const projects = {
  asleep: "https://github.com/acme/shop.git",
  gitlab: "https://gitlab.com/acme/api.git",
  old: "https://github.com/acme/old.git",
  broken: "https://github.com/acme/broken.git",
  other: "https://github.com/acme/other.git",
};
type VmName = keyof typeof projects;

interface Options {
  /** Awake VMs whose T3 cannot read the host now. */
  failing?: VmName[];
  /** The only issues an awake VM's sign-in sees. T3 leaves the others out of its answer. */
  sees?: Partial<Record<VmName, string[]>>;
  /** Awake VMs that take a while to answer, unless the request is cancelled. */
  slow?: VmName[];
  /** Trackers with a sign-in of their own that VM Bridge shares with every VM. */
  trackers?: string[];
  configs?: Partial<Record<VmName, ServerConfig>>;
}

/** The VMs that are not `awake` sleep. */
function setup(awake: VmName[], { failing = [], sees = {}, slow = [], trackers = [], configs = {} }: Options = {}) {
  const store = new Store(openDatabase(":memory:"), testEncryption);
  const asked: { vmId: string; projectId: unknown; keys: unknown }[] = [];
  const woken: string[] = [];
  const backend = (vmId: string) => {
    const read = (payload: Wire) => {
      asked.push({ vmId, projectId: payload.projectId, keys: payload.keys });
      if (failing.includes(vmId as VmName)) throw new Error("not signed in");
      const seen = sees[vmId as VmName];
      return (payload.keys as string[]).filter((key) => !seen || seen.includes(key)).map((key) => ({ key, scope: payload.scope, title: `Issue ${key} from ${vmId}`, state: { category: "closed" } }));
    };
    return {
      open: true,
      call: async (_: string, payload: Wire, _timeoutMs?: number, signal?: AbortSignal) => {
        const value = read(payload);
        if (slow.includes(vmId as VmName)) await Promise.race([Bun.sleep(50), new Promise((resolve) => signal?.addEventListener("abort", resolve))]);
        return value;
      },
      request: (_: string, payload: Wire, handler: (frame: Wire) => void) => {
        const value = read(payload);
        queueMicrotask(() => handler({ _tag: "Exit", exit: { _tag: "Success", value } }));
        return () => {};
      },
    } as unknown as Backend;
  };
  const backends = Object.fromEntries(awake.map((vmId) => [vmId, backend(vmId)]));
  for (const [vmId, url] of Object.entries(projects)) {
    store.insertVm({ id: vmId, provider: "instabox", name: vmId, size: "4x8", state: backends[vmId] ? "ready" : "sleeping", createdAt: 0 });
    store.insertProject({ id: `p-${vmId}`, url, branch: null, title: vmId, createdAt: 0 });
    store.addProjectVm(`p-${vmId}`, vmId);
    store.setCheckout(`p-${vmId}`, vmId, `/workspace/${vmId}`);
    store.saveSnapshot(vmId, "config", configs[vmId as VmName] ?? newer);
  }
  const fleet = Object.assign(new EventEmitter(), {
    backend: (id: string) => backends[id],
    connected: () => Object.keys(backends),
    ensure: async (id: string) => {
      if (!backends[id]) woken.push(id);
      return backends[id] ?? backend(id);
    },
    lease: () => () => {},
    join: () => undefined,
    machineAway: () => false,
    refusal: () => null,
  }) as unknown as Fleet;
  const settings = new Settings(store.db);
  if (trackers.length) new Secrets(store.db, testEncryption).set("t3.issueTrackers", JSON.stringify({ trackers: trackers.map((tracker) => ({ tracker })), accounts: [], bindings: {}, given: {} }));
  const hub = new Hub(store, settings, fleet, traffic, { get: () => null, lastDisk: () => null });
  const rpc = new Rpc(hub, {} as never, {} as never, traffic, () => false);
  const start = (payload: Wire = {}, access?: DeviceAccess) => {
    const sent: Wire[] = [];
    const client: RpcClient = { clientId: "c1", cancels: new Map(), send: (frame) => sent.push(frame as Wire), open: () => true, ...(access && { access }) };
    const issue = { projectId: "p-asleep", tracker: "github", host: "github.com", scope: "acme/shop", keys: ["7"], ...payload };
    return { client, sent, handled: rpc.handle(client, { _tag: "Request", id: 1, tag: "issues.summaries", payload: issue }) };
  };
  const read = async (payload?: Wire, access?: DeviceAccess) => {
    const { sent, handled } = start(payload, access);
    await handled;
    await Bun.sleep(0);
    const exit = sent.find((frame) => frame._tag === "Exit")!.exit as Wire;
    if (exit._tag === "Success") return { titles: (exit.value as Wire[]).map((item) => item.title) };
    return { error: ((exit.cause as Wire[])[0] as Wire).error as Wire };
  };
  return { hub, rpc, settings, asked, woken, start, read };
}

describe("the live state of linked issues", () => {
  test("is offered only while every VM's T3 reads issues together, as clients read them one by one otherwise", () => {
    const offered = (configs: Partial<Record<VmName, ServerConfig>>) => setup([], { configs }).hub.descriptor().capabilities;
    expect(offered({})).toMatchObject({ gitHubIssueSummaries: true, gitLabIssueSummaries: true });
    const mixed = offered({ old: older });
    expect(mixed).toMatchObject({ issues: true, gitLabIssueSummaries: true });
    expect(mixed).not.toHaveProperty("gitHubIssueSummaries");
    expect(offered({ old: running({}) })).not.toHaveProperty("gitLabIssueSummaries");
  });

  test("comes from the project's own VM while it is awake", async () => {
    const { asked, read } = setup(["other", "asleep"]);
    expect(await read()).toEqual({ titles: ["Issue 7 from asleep"] });
    expect(asked).toEqual([{ vmId: "asleep", projectId: "p-asleep", keys: ["7"] }]);
  });

  test("a Linear issue is never read through another project, whose team can be in another workspace", async () => {
    const { asked, woken, read } = setup(["old", "other"], { trackers: ["linear"] });
    expect(await read({ tracker: "linear", host: "linear.app", scope: "ENG", keys: ["ENG-7"] })).toHaveProperty("error");
    expect([asked, woken]).toEqual([[], []]);
  });

  test("comes from another awake VM that reads the same host while the project's VM sleeps", async () => {
    const { asked, woken, read } = setup(["gitlab", "old", "broken", "other"], { failing: ["broken"], configs: { old: older } });
    expect(await read()).toEqual({ titles: ["Issue 7 from other"] });
    // Each is asked through a project of its own, as its T3 does not have the sleeping VM's.
    expect(asked).toEqual([
      { vmId: "broken", projectId: "p-broken", keys: ["7"] },
      { vmId: "other", projectId: "p-other", keys: ["7"] },
    ]);
    expect(woken).toEqual([]);
  });

  test("asks the next VM only for the issues the ones before it did not see", async () => {
    const { asked, read } = setup(["broken", "other", "old"], { sees: { broken: ["7"], other: ["8"] } });
    expect(await read({ keys: ["7", "8"] })).toEqual({ titles: ["Issue 7 from broken", "Issue 8 from other"] });
    expect(asked.map(({ vmId, keys }) => [vmId, keys])).toEqual([["broken", ["7", "8"]], ["other", ["8"]]]);
    // One that no VM sees is left out, as T3 does.
    expect(await setup(["other"], { sees: { other: ["8"] } }).read({ keys: ["8", "9"] })).toEqual({ titles: ["Issue 8 from other"] });
  });

  test("a cancelled read asks no further VM and sends no answer", async () => {
    const { rpc, asked, start } = setup(["broken", "other"], { slow: ["broken"], sees: { broken: [] } });
    const { client, sent, handled } = start();
    await Bun.sleep(5);
    await rpc.handle(client, { _tag: "Interrupt", requestId: 1 });
    await handled;
    expect(asked.map(({ vmId }) => vmId)).toEqual(["broken"]);
    expect(sent).toEqual([]);
    expect(client.cancels.size).toBe(0);
  });

  test("is an error, not an empty answer, when no awake VM can read it, and wakes none", async () => {
    // Clients keep a missing issue as one the host does not have. After an error they show the link's saved title.
    const error = { _tag: "IssueOperationError", operation: "summaries", detail: "This VM is asleep. Sending a message wakes it." };
    for (const { woken, read } of [setup([]), setup(["gitlab"]), setup(["broken", "other"], { failing: ["broken"], sees: { other: [] } })]) {
      expect(await read()).toEqual({ error });
      expect(woken).toEqual([]);
    }
  });

  test("is not read through other VMs for a repository kept on its own", async () => {
    const { settings, asked, read } = setup(["other"]);
    settings.set("repoRules", [{ repo: "acme/shop", provider: null, size: null, separate: { github: true, agent: null } }]);
    expect(await read()).toHaveProperty("error");
    // Nor when a thread of another project links its issue.
    settings.set("repoRules", [{ repo: "acme/secret", provider: null, size: null, separate: { github: true, agent: null } }]);
    expect(await read({ scope: "Acme/Secret" })).toHaveProperty("error");
    expect(await read({ host: undefined, scope: "acme/secret" })).toHaveProperty("error");
    expect(asked).toEqual([]);
    expect(await read()).toEqual({ titles: ["Issue 7 from other"] });
  });

  test("a device for some projects reads the issues of those only", async () => {
    const { asked, woken, read } = setup(["other"]);
    const access: DeviceAccess = { level: "view", projects: ["p-asleep"] };
    expect(await read({}, access)).toEqual({ titles: ["Issue 7 from other"] });
    asked.length = 0;
    expect(await read({ projectId: "p-other", scope: "acme/other" }, access)).toHaveProperty("error");
    expect(await read({ scope: "acme/other" }, access)).toHaveProperty("error");
    expect(asked).toEqual([]);
    expect(woken).toEqual([]);
  });
});
