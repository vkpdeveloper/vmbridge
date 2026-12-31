import { EventEmitter } from "node:events";
import { describe, expect, test } from "bun:test";
import { openDatabase } from "../src/bun/sqlite.ts";
import type { DeviceAccess } from "@vmbridge/contracts";
import type { Fleet } from "../src/fleet.ts";
import { Hub } from "../src/gateway/hub.ts";
import { Rpc, type RpcClient } from "../src/gateway/rpc.ts";
import type { ServerConfig, Wire } from "../src/gateway/types.ts";
import { Settings } from "../src/settings.ts";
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
  /** Awake VMs whose sign-in does not see the issues, which T3 leaves out of its answer. */
  blind?: VmName[];
  configs?: Partial<Record<VmName, ServerConfig>>;
}

/** The VMs that are not `awake` sleep. */
function setup(awake: VmName[], { failing = [], blind = [], configs = {} }: Options = {}) {
  const store = new Store(openDatabase(":memory:"), testEncryption);
  const asked: { vmId: string; projectId: unknown }[] = [];
  const woken: string[] = [];
  const backend = (vmId: string) => {
    const read = (payload: Wire) => {
      asked.push({ vmId, projectId: payload.projectId });
      if (failing.includes(vmId as VmName)) throw new Error("not signed in");
      if (blind.includes(vmId as VmName)) return [];
      return (payload.keys as string[]).map((key) => ({ key, scope: payload.scope, title: `Issue ${key} from ${vmId}`, state: { category: "closed" } }));
    };
    return {
      open: true,
      call: async (_: string, payload: Wire) => read(payload),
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
  const hub = new Hub(store, settings, fleet, traffic, { get: () => null, lastDisk: () => null });
  const rpc = new Rpc(hub, {} as never, {} as never, traffic, () => false);
  const read = async (payload: Wire = {}, access?: DeviceAccess) => {
    const sent: Wire[] = [];
    const client: RpcClient = { clientId: "c1", cancels: new Map(), send: (frame) => sent.push(frame as Wire), open: () => true, ...(access && { access }) };
    const issue = { projectId: "p-asleep", tracker: "github", host: "github.com", scope: "acme/shop", keys: ["7"], ...payload };
    await rpc.handle(client, { _tag: "Request", id: 1, tag: "issues.summaries", payload: issue });
    await Bun.sleep(0);
    const exit = sent.find((frame) => frame._tag === "Exit")!.exit as Wire;
    if (exit._tag === "Success") return { titles: (exit.value as Wire[]).map((item) => item.title) };
    return { error: ((exit.cause as Wire[])[0] as Wire).error as Wire };
  };
  return { hub, settings, asked, woken, read };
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
    expect(asked).toEqual([{ vmId: "asleep", projectId: "p-asleep" }]);
  });

  test("comes from another awake VM that reads the same host while the project's VM sleeps", async () => {
    const { asked, woken, read } = setup(["gitlab", "old", "broken", "other"], { failing: ["broken"], configs: { old: older } });
    expect(await read()).toEqual({ titles: ["Issue 7 from other"] });
    // Each is asked through a project of its own, as its T3 does not have the sleeping VM's.
    expect(asked).toEqual([
      { vmId: "broken", projectId: "p-broken" },
      { vmId: "other", projectId: "p-other" },
    ]);
    expect(woken).toEqual([]);
  });

  test("is an error, not an empty answer, when no awake VM can read it, and wakes none", async () => {
    // Clients keep a missing issue as one the host does not have. After an error they show the link's saved title.
    const error = { _tag: "IssueOperationError", operation: "summaries", detail: "This VM is asleep. Sending a message wakes it." };
    for (const { woken, read } of [setup([]), setup(["gitlab"]), setup(["broken", "other"], { failing: ["broken"], blind: ["other"] })]) {
      expect(await read()).toEqual({ error });
      expect(woken).toEqual([]);
    }
  });

  test("is not read through other VMs for a repository kept on its own", async () => {
    const { settings, asked, read } = setup(["other"]);
    settings.set("repoRules", [{ repo: "acme/shop", provider: null, size: null, separate: { github: true, agent: null } }]);
    expect(await read()).toHaveProperty("error");
    expect(asked).toEqual([]);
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
