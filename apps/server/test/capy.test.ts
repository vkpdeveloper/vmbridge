import { beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SandboxError } from "@opencoredev/sandbox-sdk";
import type { ProviderId, TrafficEvent } from "@vmbridge/contracts";
import { Admin, type AdminDeps } from "../src/admin.ts";
import { openDatabase } from "../src/bun/sqlite.ts";
import { capySizes, CapySandboxes, dockTokenSecret } from "../src/capy.ts";
import type { Box, CreateVm, Driver } from "../src/providers/types.ts";
import { Secrets, Settings } from "../src/settings.ts";
import type { Sql } from "../src/sql.ts";
import { Store } from "../src/store.ts";
import { Usage } from "../src/usage.ts";
import { testEncryption } from "./key.ts";

interface Vm {
  input: CreateVm;
  from?: string;
  state: "running" | "paused";
}

const missing = () => new SandboxError("It does not exist.", { code: "not_found", provider: "instabox" });

/** A provider in memory, with only what Capy sandboxes use. */
class FakeProvider {
  readonly vms = new Map<string, Vm>();
  readonly snapshots = new Set<string>();
  readonly runs: { id: string; command: string; env: Record<string, string> }[] = [];
  readonly kept: string[] = [];
  /** Where each VM is. */
  readonly at = new Map<string, ProviderId>();
  /** Sizes the plan refuses. */
  refused: string[] = [];
  startFails = false;
  destroyFails = false;
  private next = 0;

  /** The driver of one provider. All of them share `vms`. */
  as(name: ProviderId): Driver {
    const create = async (input: CreateVm, from?: string) => {
      const box = await this.driver.create(input, from);
      this.at.set(box.id, name);
      return box;
    };
    return { ...this.driver, create, states: async (labels) => new Map([...(await this.driver.states(labels))].filter(([id]) => (this.at.get(id) ?? name) === name)) };
  }

  readonly driver = {
    create: async (input: CreateVm, from?: string) => {
      if (this.refused.includes(input.size.id)) throw new SandboxError("Not on your plan.", { code: "unsupported", provider: "instabox" });
      if (from && !this.snapshots.has(from)) throw missing();
      const id = `vm-${++this.next}`;
      this.vms.set(id, { input, from, state: "running" });
      return this.box(id);
    },
    connect: async (id: string) => this.box(id),
    list: async (labels: Record<string, string>) =>
      [...this.vms].filter(([, vm]) => Object.entries(labels).every(([name, value]) => vm.input.labels[name] === value)).map(([id, vm]) => ({ id, state: vm.state })),
    states: async () => new Map([...this.vms].map(([id, vm]) => [id, vm.state])),
    sleep: async ({ id }: Box) => {
      this.find(id).state = "paused";
      return {};
    },
    wake: async ({ sandboxId }: { sandboxId: string }) => {
      this.find(sandboxId).state = "running";
      return this.box(sandboxId);
    },
    keepAlive: async ({ id }: Box) => void this.kept.push(id),
    destroy: async (id: string) => {
      if (this.destroyFails) throw new Error("The provider is down.");
      this.vms.delete(id);
    },
    snapshot: async ({ id }: Box) => {
      this.snapshots.add(`snapshot-of-${id}`);
      return `snapshot-of-${id}`;
    },
    deleteCheckpoint: async (id: string) => void this.snapshots.delete(id),
  } as unknown as Driver;

  private find(id: string) {
    const vm = this.vms.get(id);
    if (!vm) throw missing();
    return vm;
  }

  private box(id: string) {
    this.find(id);
    return {
      id,
      run: async (command: string, { env = {} }: { env?: Record<string, string> } = {}) => {
        this.runs.push({ id, command, env });
        const fails = this.startFails && command.includes("capy-dock-agent");
        return { ok: !fails, exitCode: fails ? 1 : 0, stdout: "", stderr: fails ? "no space left on device" : "" };
      },
    } as unknown as Box;
  }
}

let provider: FakeProvider;
let db: Sql;
let settings: Settings;
let secrets: Secrets;
let problems: string[];
let recorded: Partial<TrafficEvent>[];
let refusal: string | null;
let capy: CapySandboxes;

const open = () =>
  new CapySandboxes(db, settings, secrets, { driver: (name) => provider.as(name), refusal: () => refusal, emit: () => true }, {
    record: (event: Partial<TrafficEvent>) => {
      recorded.push(event);
      if (event.reason) problems.push(event.reason);
    },
  } as never);

beforeEach(() => {
  provider = new FakeProvider();
  db = openDatabase(":memory:");
  settings = new Settings(db);
  settings.set("providers", ["instabox"]);
  settings.set("capyProvider", "instabox");
  secrets = new Secrets(db, testEncryption);
  secrets.set(dockTokenSecret, "token");
  problems = [];
  recorded = [];
  refusal = null;
  capy = open();
});

const id = "sandbox-123456";
const spawn = (sandbox = id, more: Record<string, string> = {}) =>
  capy.dispatch({
    CAPY_DOCK_OPERATION: "spawn",
    CAPY_SANDBOX_ID: sandbox,
    CAPY_SANDBOX_NAME: `capy-dock-${sandbox}`,
    CAPY_DOCK_IMAGE: "ghcr.io/scrapybara/capy-dock:1",
    CAPY_DOCK_CPUS: "4",
    CAPY_DOCK_MEMORY_MB: "8192",
    CAPY_GATEWAY: "wss://gateway.example",
    CAPY_SANDBOX_TOKEN: "s3cret",
    ...more,
  });
const call = (operation: string, sandbox = id) => capy.dispatch({ CAPY_DOCK_OPERATION: operation, CAPY_SANDBOX_ID: sandbox });
const parsed = async (result: ReturnType<typeof call>): Promise<Record<string, unknown>> => {
  const { code, text } = await result;
  return { code, ...(JSON.parse(text) as Record<string, unknown>) };
};
/** The VMs that hold a sandbox, without the one that prepares Capy's image. */
const held = () => [...provider.vms].filter(([, vm]) => vm.input.labels["capy-sandbox"]);
/** Work nobody awaits, such as preparing the image, has ended. */
const settled = () => Bun.sleep(5);

describe("a sandbox's life", () => {
  test("starts, sleeps, wakes in the same VM and is deleted", async () => {
    expect(await parsed(spawn())).toEqual({ code: 0, exists: true, running: true, created: true, isolated: true });
    const [[vm] = []] = held();
    expect(provider.runs.find((run) => run.id === vm)?.env).toMatchObject({ CAPY_SANDBOX_TOKEN: "s3cret", CAPY_GATEWAY: "wss://gateway.example" });

    expect(await parsed(call("pause"))).toMatchObject({ code: 0, exists: true, running: false });
    expect(await parsed(call("status"))).toMatchObject({ code: 0, exists: true, running: false, finishedAt: expect.any(String) });
    expect(capy.list()).toMatchObject([{ id, name: "Capy 123456", provider: "instabox", state: "asleep" }]);

    // `created: true` here would make Capy delete the sandbox with its files.
    expect(await parsed(spawn())).toMatchObject({ code: 0, created: false, running: true });
    expect(held().map(([id]) => id)).toEqual([vm!]);

    expect((await call("delete")).code).toBe(0);
    expect(held()).toEqual([]);
    expect(capy.list()).toEqual([]);
    expect(await parsed(call("status"))).toEqual({ code: 2, exists: false, running: false });
    expect((await call("delete")).code).toBe(0);
  });

  test("says which dock it came through, also one from before Capy said so", async () => {
    await spawn();
    expect(capy.list()[0]?.dock).toBeNull();
    await capy.dispatch({ CAPY_DOCK_OPERATION: "status", CAPY_SANDBOX_ID: id, CAPY_DOCK_ID: "dock_1" });
    await spawn("sandbox-other1", { CAPY_DOCK_ID: "dock_2" });
    expect(Object.fromEntries(capy.list().map((sandbox) => [sandbox.id, sandbox.dock]))).toEqual({ [id]: "dock_1", "sandbox-other1": "dock_2" });
  });

  test("every request Capy makes is recorded for its sandbox, also the one that deletes it", async () => {
    await spawn();
    await call("pause");
    await call("delete");
    provider.startFails = true;
    await spawn("sandbox-other1");
    const of = (sandbox: string, name: string) => ({ capyId: sandbox, vmName: name, provider: "instabox" });
    expect(recorded.filter((event) => event.capyId)).toMatchObject([
      { operation: "start Capy sandbox", status: "ok", ...of(id, "Capy 123456") },
      { operation: "sleep Capy sandbox", status: "ok", ...of(id, "Capy 123456") },
      { operation: "delete Capy sandbox", status: "ok", ...of(id, "Capy 123456") },
      { operation: "start Capy sandbox", status: "error", ...of("sandbox-other1", "Capy other1") },
    ]);
  });

  test("two starts at once make one VM", async () => {
    const results = await Promise.all([parsed(spawn()), parsed(spawn())]);
    expect(results.map((result) => result.created)).toEqual([true, false]);
    expect(held()).toHaveLength(1);
  });

  test("a secret Capy sends never ends up in the command", async () => {
    await spawn();
    expect(provider.runs.some((run) => run.command.includes("s3cret"))).toBe(false);
  });
});

describe("the provider", () => {
  const placed = () => Object.fromEntries(capy.list().map((sandbox) => [sandbox.id, provider.at.get(held().find(([, vm]) => vm.input.key === `capy-${key(sandbox.id)}`)![0])]));
  const key = (sandbox: string) => new Bun.CryptoHasher("sha256").update(sandbox).digest("hex").slice(0, 24);
  beforeEach(() => settings.set("providers", ["aws", "daytona", "instabox"]));

  test("is the chosen one, and a change leaves sandboxes where they are", async () => {
    await spawn("sandbox-a");
    settings.set("capyProvider", "daytona");
    await spawn("sandbox-b");
    await call("pause", "sandbox-a");
    await spawn("sandbox-a");
    expect(placed()).toEqual({ "sandbox-a": "instabox", "sandbox-b": "daytona" });
  });

  test("is asked for a VM that runs Docker, and its own price for it counts", async () => {
    provider.driver.machine = async () => ({ name: null, machine: null, runningHourly: 0.03, asleepHourly: 0.002, spotCapacity: null });
    settings.set("providers", ["agent37"]);
    settings.set("capyProvider", "agent37");
    await spawn("sandbox-a");
    await settled();
    expect(held()[0]![1].input.docker).toBe(true);
    const usage = new Usage(new Store(db, testEncryption), () => []);
    expect(usage.hourly().get("sandbox-a")?.hourly).toBeCloseTo(0.03, 6);
    await call("pause", "sandbox-a");
    expect(usage.hourly().get("sandbox-a")?.hourly).toBeCloseTo(0.002, 6);
  });

  test("is asked for the price again when it did not answer, and the sandbox starts all the same", async () => {
    let answers = false;
    provider.driver.machine = async () => {
      if (!answers) throw new Error("The provider is down.");
      return { name: null, machine: null, runningHourly: 0.03, asleepHourly: 0.002, spotCapacity: null };
    };
    settings.set("providers", ["agent37"]);
    settings.set("capyProvider", "agent37");
    expect((await spawn("sandbox-a")).code).toBe(0);
    await settled();
    answers = true;
    await capy.maintain(true);
    const usage = new Usage(new Store(db, testEncryption), () => []);
    expect(usage.hourly().get("sandbox-a")?.hourly).toBeCloseTo(0.03, 6);
  });

  test("has to be chosen, and still be added", async () => {
    const choose = { code: 1 as const, text: "Choose a provider for Capy in the VM Bridge dashboard, under Accounts." };
    settings.set("capyProvider", null);
    expect(await spawn()).toEqual(choose);
    settings.set("capyProvider", "boxd");
    expect(await spawn()).toEqual(choose);
    expect(provider.vms.size).toBe(0);
  });
});

test("the start script makes the container once, and later only replaces the agent in it", async () => {
  await spawn();
  const { command, env } = provider.runs.find((run) => run.command.includes("docker run"))!;
  const dir = mkdtempSync(join(tmpdir(), "vmbridge-capy-docker-"));
  try {
    // A stand-in Docker that keeps the container's state in a file, and notes every other call.
    writeFileSync(
      join(dir, "docker"),
      `#!/bin/sh
cd ${dir}
case "$1 $2" in
  "info ") exit 0 ;;
  "image inspect") test -f image; exit ;;
  "container inspect") cat running 2>/dev/null; exit ;;
esac
echo "$*" | head -n 1 >> calls
case "$1" in
  pull) touch image ;;
  run|start|restart) echo true > running ;;
  exec) case "$*" in *pkill*) test ! -f stuck; exit ;; *) env | grep ^CAPY_SANDBOX_TOKEN >> agent ;; esac ;;
esac
`,
    );
    chmodSync(join(dir, "docker"), 0o755);
    const start = async () => {
      rmSync(join(dir, "calls"), { force: true });
      const child = Bun.spawn(["sh", "-c", command], { env: { PATH: `${dir}:${process.env.PATH}`, ...env }, stderr: "pipe" });
      expect(await new Response(child.stderr).text()).toBe("");
      expect(await child.exited).toBe(0);
      return readFileSync(join(dir, "calls"), "utf8").trim().split("\n").map((line) => line.split(" ").slice(0, 2).join(" "));
    };
    expect(await start()).toEqual(["pull -q", "run -d", "exec -d"]);
    expect(readFileSync(join(dir, "agent"), "utf8")).toBe("CAPY_SANDBOX_TOKEN=s3cret\n");
    // After a sleep that kept the memory.
    expect(await start()).toEqual(["exec -u", "exec -d"]);
    // An agent that does not end.
    writeFileSync(join(dir, "stuck"), "");
    expect(await start()).toEqual(["exec -u", "restart -t", "exec -d"]);
    // After one that did not.
    writeFileSync(join(dir, "running"), "false");
    expect(await start()).toEqual(["start capy-dock-sandbox-123456", "exec -d"]);
    expect(existsSync(join(dir, "image"))).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("never tells Capy the files are gone unless they are", () => {
  test("when the provider fails", async () => {
    await spawn();
    provider.driver.states = async () => {
      throw new Error("The provider is down.");
    };
    expect((await call("status")).code).toBe(1);
    expect((await call("pause")).code).toBe(1);
    expect(problems).toContain("The provider is down.");
  });

  test("when a list leaves out a VM that exists", async () => {
    await spawn();
    provider.driver.states = async () => new Map();
    expect(await parsed(call("status"))).toMatchObject({ code: 0, exists: true });
  });

  test("but does when someone deleted it at the provider", async () => {
    await spawn();
    provider.vms.clear();
    expect((await call("status")).code).toBe(2);
    expect(await parsed(spawn())).toMatchObject({ code: 0, created: true });
  });
});

describe("a start that fails", () => {
  test("leaves no VM behind", async () => {
    provider.startFails = true;
    const result = await spawn();
    expect(result).toMatchObject({ code: 1, text: expect.stringContaining("no space left on device") });
    await settled();
    expect(held()).toEqual([]);
    expect(capy.list()).toEqual([]);
  });

  test("keeps the VM when Capy's next try, already waiting, starts it", async () => {
    provider.startFails = true;
    const first = spawn();
    const second = spawn();
    expect((await first).code).toBe(1);
    provider.startFails = false;
    expect((await second).code).toBe(0);
    await settled();
    expect(held()).toHaveLength(1);
    expect(capy.list()[0]?.state).toBe("running");
  });

  test("leaves no VM behind when Capy asks about it meanwhile, or its next try fails too", async () => {
    for (const next of [() => call("status"), () => spawn()]) {
      provider.startFails = true;
      await Promise.all([spawn(), next()]);
      await settled();
      expect(held()).toEqual([]);
      expect(capy.list()).toEqual([]);
    }
  });

  test("keeps the VM of a sandbox that has files", async () => {
    await spawn();
    await call("pause");
    provider.startFails = true;
    expect((await spawn()).code).toBe(1);
    await settled();
    expect(held()).toHaveLength(1);
  });

  test("is tried at smaller sizes when the plan has no larger one", async () => {
    provider.refused = ["8x16"];
    expect((await spawn(id, { CAPY_DOCK_MEMORY_MB: "16384" })).code).toBe(0);
    expect(held()[0]?.[1].input.size.id).toBe("4x8");
  });

  test("is refused over the budget, while one that runs goes on", async () => {
    await spawn();
    refusal = "Over your budget.";
    expect((await spawn()).code).toBe(0);
    await call("pause");
    expect(await spawn()).toEqual({ code: 1, text: "Over your budget." });
    expect(await spawn("sandbox-other1")).toEqual({ code: 1, text: "Over your budget." });
  });
});

test("picks the smallest size that fits, then smaller ones", () => {
  expect(capySizes("boxd", 4, 16_384).map((size) => size.id)).toEqual(["4x16", "2x8", "1x4"]);
  expect(capySizes("boxd", 64, 16_384)[0]?.id).toBe("8x32");
});

test("later sandboxes start from a snapshot with Capy's image, and a new image replaces it", async () => {
  await spawn();
  await settled();
  const [first] = provider.snapshots;
  expect(first).toBeDefined();
  // The VM that made it is gone.
  expect(provider.vms.size).toBe(1);

  await spawn("sandbox-other1");
  expect(held()[1]?.[1].from).toBe(first);

  await spawn("sandbox-other2", { CAPY_DOCK_IMAGE: "ghcr.io/scrapybara/capy-dock:2" });
  await settled();
  expect(provider.snapshots.size).toBe(1);
  expect(provider.snapshots.has(first!)).toBe(false);
});

test("a snapshot from another region is replaced, not used", async () => {
  settings.set("providers", ["agent37"]);
  settings.set("capyProvider", "agent37");
  await spawn();
  await settled();
  const [us] = provider.snapshots;
  settings.set("providerOptions", { ...settings.get("providerOptions"), agent37: { region: "eu" } });
  await spawn("sandbox-other1");
  expect(held()[1]?.[1].from).toBeUndefined();
  await settled();
  expect(provider.snapshots.size).toBe(1);
  expect(provider.snapshots.has(us!)).toBe(false);
  await spawn("sandbox-other2");
  expect(held()[2]?.[1].from).toBe([...provider.snapshots][0]!);
});

describe("maintenance", () => {
  test("keeps running ones awake only while Capy is connected", async () => {
    await spawn();
    await spawn("sandbox-other1");
    await call("pause", "sandbox-other1");
    const [[running] = []] = held();
    await capy.maintain(false);
    expect(provider.kept).toEqual([]);
    await capy.maintain(true);
    expect(provider.kept).toEqual([running!]);
  });

  test("one that cannot be kept awake does not stop the others", async () => {
    await spawn();
    await spawn("sandbox-other1");
    const { keepAlive } = provider.driver;
    let first = true;
    provider.driver.keepAlive = async (box) => {
      if (first) {
        first = false;
        throw new Error("The VM does not answer.");
      }
      await keepAlive(box);
    };
    await capy.maintain(true);
    expect(provider.kept).toHaveLength(1);
    expect(problems).toEqual(["The VM does not answer."]);
  });

  test("a wake or a failed delete while it reads a price is not undone", async () => {
    let during = async () => {};
    provider.driver.machine = async () => {
      await during();
      throw new Error("The provider is down.");
    };
    await spawn();
    await settled();
    await call("pause");
    during = async () => void (await spawn());
    await capy.maintain(true);
    expect(capy.list()[0]?.state).toBe("running");

    provider.destroyFails = true;
    during = () => capy.removeAll();
    await capy.maintain(true);
    expect(capy.list()[0]?.state).toBe("deleting");
  });

  test("one Capy puts to sleep while the provider is asked stays asleep", async () => {
    await spawn();
    const { states } = provider.driver;
    let asked = false;
    provider.driver.states = async (labels) => {
      const before = await states(labels);
      if (!asked) {
        asked = true;
        await call("pause");
      }
      return before;
    };
    await capy.maintain(true);
    expect(capy.list()[0]?.state).toBe("asleep");
    expect(provider.kept).toEqual([]);
  });

  test("Capy's sleep waits for the command that keeps one awake", async () => {
    await spawn();
    const order: string[] = [];
    const { sleep } = provider.driver;
    provider.driver.sleep = async (box) => {
      order.push("sleep");
      return sleep(box);
    };
    let pause: ReturnType<typeof call> | undefined;
    provider.driver.keepAlive = async () => {
      pause = call("pause");
      await Bun.sleep(5);
      order.push("kept awake");
    };
    await capy.maintain(true);
    await pause;
    expect(order).toEqual(["kept awake", "sleep"]);
    expect(capy.list()[0]?.state).toBe("asleep");
  });

  test("only Agent37's get a command, which its idle timer counts", async () => {
    settings.set("providers", ["instabox", "agent37"]);
    await spawn();
    settings.set("capyProvider", "agent37");
    await spawn("sandbox-other1");
    await settled();
    provider.runs.length = 0;
    await capy.maintain(true);
    expect(provider.runs.map(({ id: vm, command }) => [provider.at.get(vm), command])).toEqual([["agent37", "true"]]);
  });

  test("one Capy starts again before its failed delete is tried again stays", async () => {
    await spawn();
    await spawn("sandbox-other1");
    await settled();
    provider.destroyFails = true;
    await capy.removeAll();
    provider.destroyFails = false;
    const { destroy } = provider.driver;
    const [first, second] = capy.list();
    provider.driver.destroy = async (vm) => {
      provider.driver.destroy = destroy;
      expect((await spawn(second!.id)).code).toBe(0);
      await destroy(vm);
    };
    await capy.maintain(true);
    expect(capy.list().map((sandbox) => [sandbox.id, sandbox.state])).toEqual([[second!.id, "running"]]);
    expect(first!.id).not.toBe(second!.id);
    expect(held()).toHaveLength(1);
  });

  test("notices one the provider suspended", async () => {
    await spawn();
    held()[0]![1].state = "paused";
    await capy.maintain(true);
    expect(capy.list()[0]?.state).toBe("asleep");
  });

  test("a disconnect deletes everything, and what fails is tried again", async () => {
    await spawn();
    await settled();
    provider.destroyFails = true;
    secrets.set(dockTokenSecret, null);
    await capy.removeAll();
    expect(capy.list()[0]?.state).toBe("deleting");
    expect(provider.snapshots.size).toBe(0);
    provider.destroyFails = false;
    await capy.maintain(false);
    expect(provider.vms.size).toBe(0);
    expect(capy.list()).toEqual([]);
  });

  test("a start deletes what the last run was still making", async () => {
    await spawn();
    await settled();
    const [[vm] = []] = held();
    // VM Bridge stopped after the provider made it, but before it noted the VM's ID.
    db.run("UPDATE capy_sandboxes SET sandbox_id = NULL");
    const builder = await provider.driver.create({ ...provider.vms.get(vm!)!.input, labels: {} });
    db.run("UPDATE capy_images SET snapshot = NULL, builder = ?", builder.id);
    capy = open();
    await capy.clearUnfinished();
    expect(provider.vms.size).toBe(0);
    expect(capy.list()).toEqual([]);
  });
});

test("the dashboard connects only with a real token and an added provider", async () => {
  const connects: string[] = [];
  const admin = new Admin({
    network: { allows: async () => true },
    auth: { authenticated: () => true },
    secrets,
    settings,
    store: { db },
    fleet: { emit: () => true },
    usage: { hourly: () => new Map() },
    budget: { vms: () => new Map() },
    capy: { status: () => ({ state: "off", error: null, sandboxes: [] }), connect: (token: string) => void connects.push(token), disconnect: async () => {} },
  } as unknown as AdminDeps);
  const send = async (body: unknown) => {
    const response = await admin.fetch(
      new Request("http://bridge/admin/api/capy", { method: "POST", headers: { host: "bridge", origin: "http://bridge", "content-type": "application/json" }, body: JSON.stringify(body) }),
      { address: "127.0.0.1", secure: false },
    );
    return { status: response.status, text: await response.text() };
  };
  const token = `capyk_${"a".repeat(43)}.${"b".repeat(59)}`;
  settings.set("providers", ["aws", "instabox", "daytona"]);
  settings.set("capyProvider", null);
  secrets.set(dockTokenSecret, null);
  for (const body of [{}, { token }, { provider: "instabox" }, { token: "capyk_wrong", provider: "instabox" }, { token, provider: "aws" }, { token, provider: "boxd" }]) {
    expect((await send(body)).status).toBe(400);
  }
  expect(connects).toEqual([]);
  expect(settings.get("capyProvider")).toBeNull();
  const saved = await send({ token: ` ${token}\n`, provider: "instabox" });
  expect(saved.status).toBe(200);
  expect(saved.text).not.toContain(token);
  expect(connects).toEqual([token]);

  // Once connected, the provider changes without the token.
  secrets.set(dockTokenSecret, token);
  expect((await send({ token: "", provider: "daytona" })).status).toBe(200);
  expect(settings.get("capyProvider")).toBe("daytona");
  expect(connects).toEqual([token]);
});

test("costs count them by name", async () => {
  const store = new Store(db, testEncryption);
  const usage = new Usage(store, () => []);
  await spawn();
  const now = Date.now();
  usage.sync(now);
  usage.sync(now + 60_000, true);
  expect(usage.hourly().get(id)?.hourly).toBeGreaterThan(0);
  const [entry] = usage.report(now, now + 60_000, now + 60_000).vms;
  expect(entry).toMatchObject({ provider: "instabox", deleted: false });
  expect(JSON.stringify(entry)).toContain("Capy 123456");
});

test("one asleep costs only its disk while its delete fails", async () => {
  provider.driver.machine = async () => ({ name: null, machine: null, runningHourly: 0.03, asleepHourly: 0.002, spotCapacity: null });
  const usage = new Usage(new Store(db, testEncryption), () => []);
  await spawn();
  usage.sync();
  await call("pause");
  usage.sync();
  provider.destroyFails = true;
  await capy.removeAll();
  expect(capy.list()[0]?.state).toBe("deleting");
  usage.sync();
  expect(usage.hourly().get(id)?.hourly).toBeCloseTo(0.002, 6);
  expect(db.all<{ state: string }>("SELECT state FROM vm_usage WHERE open = 1")).toEqual([{ state: "asleep" }]);
});
