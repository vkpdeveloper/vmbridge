import { createHash } from "node:crypto";
import { SandboxError } from "@opencoredev/sandbox-sdk";
import type { CapyInfo, CapySandbox, ProviderId, TrafficEvent, VmShape, VmSize } from "@vmbridge/contracts";
import { message, type Fleet } from "./fleet.ts";
import { providers, sizeOf } from "./providers/index.ts";
import { notFound } from "./providers/sdk.ts";
import { type Box, type CreateVm, failureText } from "./providers/types.ts";
import type { Secrets, Settings } from "./settings.ts";
import type { Sql } from "./sql.ts";
import type { Traffic } from "./traffic.ts";

/**
 * Providers Capy sandboxes can run on: each gives a VM that runs Docker and keeps its disk asleep, and none takes a
 * running machine back.
 */
export const capyProviders: ProviderId[] = ["instabox", "daytona", "boxd", "agent37"];

export const dockTokenSecret = "capy.dockToken";
export const isDockToken = (text: string) => /^capyk_[0-9A-Za-z]{43}\.[A-Za-z0-9_-]{59}$/.test(text);

/** Capy's connector as the dashboard controls it. Only Bun can run it (bun/capy-connector.ts). */
export interface CapyControl {
  status(): Pick<CapyInfo, "state" | "error"> & { sandboxes: Omit<CapySandbox, "cost">[] };
  /** Saves the token and connects to its dock. */
  connect(token: string): void;
  /** Forgets the token and deletes every sandbox. */
  disconnect(): Promise<void>;
}

/** What Capy's connector gets back from one call of its script: the exit code and what the script prints. */
export interface DispatchResult {
  code: 0 | 1 | 2 | 3;
  text: string;
}

/** The exit codes of Capy's script contract (https://docs.capy.ai/docks/custom). 2 makes Capy treat the files as lost. */
const gone: DispatchResult = { code: 2, text: '{"exists":false,"running":false}' };
const unsupported: DispatchResult = { code: 3, text: '{"unsupported":true}' };
const answer = (value: Record<string, unknown>): DispatchResult => ({ code: 0, text: JSON.stringify(value) });

/** Capy's operations on a sandbox, as the logs name them. */
const operationNames = { spawn: "start Capy sandbox", status: "check Capy sandbox", pause: "sleep Capy sandbox", delete: "delete Capy sandbox" };
const isOperation = (name: string | undefined): name is keyof typeof operationNames => name !== undefined && Object.hasOwn(operationNames, name);

/** What Capy's agent needs to start, new for every start. */
const agentVariables = ["CAPY_GATEWAY", "CAPY_SANDBOX_TOKEN", "CAPY_DOCK_AUTHORITY_KEY", "CAPY_DOCK_DESKTOP", "CAPY_GIT_PROXY_HOST"];

/**
 * What a provider's VM needs before Docker answers in it. Daytona's come without Docker, and nothing in them starts it
 * again after a sleep. The group makes it answer without sudo.
 */
const startDocker: Partial<Record<ProviderId, string>> = {
  daytona: `command -v docker >/dev/null || sudo sh -c 'apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq docker.io' >/dev/null 2>&1
if ! docker info >/dev/null 2>&1; then
  sudo rm -f /var/run/docker.pid
  sudo sh -c "setsid dockerd -G $(id -gn) >/var/log/dockerd.log 2>&1 </dev/null &"
fi
`,
};

const pull = `for _ in $(seq 60); do docker info >/dev/null 2>&1 && break; sleep 1; done
docker image inspect "$CAPY_DOCK_IMAGE" >/dev/null 2>&1 || docker pull -q "$CAPY_DOCK_IMAGE" >/dev/null`;

/**
 * Starts Capy's agent in its container, making the container first in a new VM. In one that already runs, such as after
 * a wake that kept the memory, only the old agent ends: its credentials are spent, but what it left running stays.
 * Seccomp is off because Chrome's own sandbox needs calls Docker's default blocks, and the VM holds nothing else.
 */
const startAgent = `${pull}
running=$(docker container inspect -f '{{.State.Running}}' "$CAPY_SANDBOX_NAME" 2>/dev/null || true)
if [ -z "$running" ]; then
  docker run -d --init --shm-size=2g --security-opt seccomp=unconfined --name "$CAPY_SANDBOX_NAME" --entrypoint sleep "$CAPY_DOCK_IMAGE" infinity >/dev/null
elif [ "$running" = true ]; then
  docker exec -u 0 "$CAPY_SANDBOX_NAME" sh -c '
    pkill -u 0 -f "^node /opt/capy/capy-dock-agent.mjs"
    [ $? -le 1 ] || exit 1
    for _ in $(seq 50); do
      pgrep -u 0 -f "^node /opt/capy/capy-dock-agent.mjs" >/dev/null || exit 0
      sleep 0.2
    done
    exit 1' || docker restart -t 5 "$CAPY_SANDBOX_NAME" >/dev/null
else
  docker start "$CAPY_SANDBOX_NAME" >/dev/null
fi
docker exec -d -u 0 ${agentVariables.map((name) => `-e ${name}`).join(" ")} "$CAPY_SANDBOX_NAME" sh -c 'rm -f /etc/capy-dock/sandbox-token && exec node /opt/capy/capy-dock-agent.mjs'`;

/** Pulling Capy's image, 1.7 GB, can outlast the 5 minutes Capy waits. The work goes on, and Capy's next try finds it done. */
const startTimeoutMs = 10 * 60_000;
/** How long after a snapshot failed to build, such as on a full plan, another is tried. */
const imageRetryMs = 6 * 60 * 60_000;

interface Row {
  id: string;
  provider: ProviderId;
  /** The provider's ID. Null while it is created, or when VM Bridge stopped meanwhile. */
  sandboxId: string | null;
  size: VmSize;
  state: CapySandbox["state"];
  createdAt: number;
  changedAt: number;
  /** Capy's ID of the dock it came through. */
  dock: string | null;
  /** Its machine's own price. Null where the published one holds, or until it could be read. */
  runningHourly: number | null;
}

interface ImageRow {
  provider: ProviderId;
  size: VmSize;
  image: string;
  snapshot: string | null;
  builder: string | null;
  /** The provider's region it was made in, where every VM from it starts. Null: the provider's default. */
  region: string | null;
}

const columns = "id, provider, sandbox_id AS sandboxId, size, state, created_at AS createdAt, changed_at AS changedAt, dock, running_hourly AS runningHourly";
const imageColumns = "provider, size, image, snapshot, builder, region";

/** The name a sandbox has in the dashboard. Capy does not say which thread it belongs to. */
export const capyName = (id: string) => `Capy ${id.slice(-6)}`;

/** The size asked for, or the next larger one, then every smaller one, largest first, for plans that refuse it. */
export function capySizes(provider: ProviderId, cpus: number, memoryMb: number): VmShape[] {
  const { sizes } = providers[provider];
  const fits = sizes.findIndex((size) => size.vcpus >= cpus && size.memoryGb * 1024 >= memoryMb);
  return sizes.slice(0, fits === -1 ? sizes.length : fits + 1).reverse();
}

/**
 * The VMs that Capy (https://capy.ai) runs its cloud threads in, one for each. Capy decides when each starts, sleeps and
 * goes, through its connector (bun/capy-connector.ts), so they are not VMs of the fleet: they have labels and a table
 * of their own, and hold nothing of the user's but what Capy puts there.
 */
export class CapySandboxes {
  private readonly locks = new Map<string, Promise<unknown>>();
  /** Sandboxes with an operation that ended since `maintain` last asked a provider for its VMs. */
  private readonly operated = new Set<string>();
  private readonly boxes = new Map<string, Box>();
  private readonly imageFailures = new Map<string, number>();
  private readonly building = new Set<string>();

  constructor(
    private readonly db: Sql,
    private readonly settings: Settings,
    private readonly secrets: Pick<Secrets, "has">,
    private readonly fleet: Pick<Fleet, "driver" | "refusal" | "emit">,
    private readonly traffic: Pick<Traffic, "record">,
  ) {}

  private get connected() {
    return this.secrets.has(dockTokenSecret);
  }

  /** Runs one call of Capy's script. `variables` are the CAPY_ ones its connector set. */
  async dispatch(variables: Record<string, string>): Promise<DispatchResult> {
    const operation = variables.CAPY_DOCK_OPERATION;
    const id = variables.CAPY_SANDBOX_ID;
    if (operation === "commit" || operation === "image_list" || operation === "image_delete") return unsupported;
    const started = performance.now();
    // A delete takes the row away.
    const before = id && this.row(id)?.provider;
    const record = (result: Pick<TrafficEvent, "status" | "reason">, provider: ProviderId | undefined) =>
      this.traffic.record({
        kind: "provider",
        operation: isOperation(operation) ? operationNames[operation] : `Capy's "${operation}"`,
        ...(id && { capyId: id, vmName: capyName(id) }),
        ...(provider && { provider }),
        ...result,
        durationMs: Math.round(performance.now() - started),
      });
    try {
      if (operation === "list") return await this.listing();
      if (!id) throw new Error("Capy named no sandbox.");
      if (!isOperation(operation)) throw new Error(`VM Bridge does not know Capy's "${operation}" operation.`);
      if (variables.CAPY_DOCK_ID) this.setDock(id, variables.CAPY_DOCK_ID);
      const run = { spawn: () => this.spawn(id, variables), status: () => this.status(id), pause: () => this.pause(id), delete: () => this.remove(id) }[operation];
      const result = await this.exclusive(id, run);
      record({ status: "ok" }, this.row(id)?.provider ?? (before || undefined));
      return result;
    } catch (error) {
      const provider = (id && this.row(id)?.provider) || before || undefined;
      const reason = provider ? failureText(error, providers[provider].label) : message(error);
      record({ status: "error", reason }, provider);
      return { code: 1, text: reason };
    }
  }

  list(): Omit<CapySandbox, "cost">[] {
    return this.rows().map((row) => ({
      id: row.id,
      name: capyName(row.id),
      provider: row.provider,
      providerLabel: providers[row.provider].label,
      sizeLabel: sizeOf(row.provider, row.size).label,
      state: row.state,
      dock: row.dock,
      createdAt: row.createdAt,
    }));
  }

  /**
   * Notices VMs the provider put to sleep by itself, tries failed deletes again, and with `keepAwake` stops the provider
   * from suspending ones Capy still uses. Without it, as with the connector off, nobody would tell VM Bridge when they
   * are done, so the provider's own idle timer decides.
   */
  async maintain(keepAwake: boolean) {
    for (const provider of new Set(this.rows().map((row) => row.provider))) {
      try {
        const driver = this.fleet.driver(provider);
        const ours = () => this.rows().filter((row) => row.provider === provider);
        for (const { id } of ours()) {
          // Read again, since each delete takes a while, in which Capy can start the next one.
          const row = this.row(id);
          if (row?.state === "deleting") await this.discard(row);
        }
        this.operated.clear();
        const states = await driver.states(this.labels());
        for (const row of ours()) {
          // One an operation works on, or did since the provider was asked, has its state set by that.
          if (!row.sandboxId || this.locks.has(row.id) || this.operated.has(row.id)) continue;
          const state = states.get(row.sandboxId);
          if (state) this.setState(row.id, state === "running" ? "running" : "asleep");
        }
        // Only now, since these take a while, in which Capy can wake, sleep or delete any of them.
        for (const { id } of ours()) {
          const row = this.row(id);
          if (!row?.sandboxId || row.state === "deleting" || this.locks.has(id)) continue;
          const { sandboxId } = row;
          if (keepAwake && row.state === "running" && states.get(sandboxId) === "running") {
            // Capy's own operations wait for it, since it would wake one that Capy just put to sleep.
            await this.exclusive(id, async () => {
              const box = await this.box(provider, sandboxId);
              await driver.keepAlive(box);
              // Agent37 suspends a VM that no request reaches, even one at work. A command counts as one, and unlike the
              // fleet's VMs, whose T3 connection counts, a Capy sandbox has nothing else.
              if (provider === "agent37") await box.run("true", { timeoutMs: 30_000 });
            }).catch((error) => this.failed("keep Capy sandbox awake", provider, error));
          }
          if (row.runningHourly === null) await this.savePrice(id, provider, sandboxId);
        }
      } catch (error) {
        this.traffic.record({ kind: "provider", operation: "check Capy sandboxes", provider, status: "error", reason: message(error) });
      }
    }
  }

  /** Deletes what VM Bridge was still making when it stopped. Call it before Capy can ask for anything. */
  async clearUnfinished() {
    for (const { provider, builder } of this.images()) if (builder) await this.deleteBuilder(provider, builder);
    for (const row of this.rows()) if (!row.sandboxId) await this.discard(row);
    if (!this.connected) await this.removeAll();
  }

  /** Puts every VM to sleep, for ones Capy no longer uses but may still delete later. */
  async sleepAll() {
    await Promise.all(this.rows().map((row) => row.state === "running" && this.exclusive(row.id, () => this.pause(row.id)).catch((error) => this.failed("sleep Capy sandbox", row.provider, error))));
  }

  /** Deletes every VM and snapshot. VMs that fail stay on record, and `maintain` tries them again. */
  async removeAll() {
    await Promise.all(this.rows().map((row) => this.discard(row, true)));
    for (const entry of this.images()) if (entry.snapshot) await this.deleteImage(entry);
  }

  /** Deletes a VM that nothing needs, and leaves one that fails to `maintain`. Capy starting it first keeps it, unless `always`. */
  private async discard({ id, provider }: Pick<Row, "id" | "provider">, always = false) {
    this.setState(id, "deleting");
    await this.exclusive(id, async () => {
      if (always) this.setState(id, "deleting");
      if (this.row(id)?.state === "deleting") await this.remove(id);
    }).catch((error) => this.failed("delete Capy sandbox", provider, error));
  }

  private async spawn(id: string, variables: Record<string, string>): Promise<DispatchResult> {
    const image = variables.CAPY_DOCK_IMAGE;
    if (!image || !variables.CAPY_SANDBOX_NAME) throw new Error("Capy did not say what to start.");
    const known = await this.recover(this.row(id));
    const refusal = known && known.state !== "running" && this.fleet.refusal(known.provider);
    if (refusal) throw new Error(refusal);

    const woken = known && (await this.wake(known));
    const box = woken ?? (await this.create(id, variables, image));
    const { provider } = this.row(id)!;
    const started = await box.run(`set -eu\n${startDocker[provider] ?? ""}${startAgent}`, {
      env: Object.fromEntries(["CAPY_SANDBOX_NAME", "CAPY_DOCK_IMAGE", ...agentVariables].flatMap((name) => (variables[name] ? [[name, variables[name]]] : []))),
      timeoutMs: startTimeoutMs,
    });
    if (!started.ok) {
      // It holds nothing yet, and Capy may never ask for it again. Not awaited: it waits for this operation to end.
      if (!woken || known.state === "deleting") void this.discard({ id, provider });
      throw new Error(`Capy's agent did not start: ${started.stderr.trim().slice(-400) || (started.exitCode === null ? "it took too long." : `exit code ${started.exitCode}.`)}`);
    }
    return answer({ exists: true, running: true, created: !woken, isolated: true });
  }

  /** Null when the provider no longer has it. */
  private async wake(row: Row): Promise<Box | null> {
    if (!row.sandboxId) return null;
    try {
      const box = await this.fleet.driver(row.provider).wake({ ...this.request(row.id, sizeOf(row.provider, row.size)), sandboxId: row.sandboxId, checkpoint: null });
      this.boxes.set(box.id, box);
      this.setState(row.id, "running", true);
      return box;
    } catch (error) {
      if (!notFound(error)) throw error;
      this.forget(row);
      return null;
    }
  }

  /** The provider new sandboxes go to. Null while none is chosen, or when it was removed from VM Bridge since. */
  private get provider(): ProviderId | null {
    const provider = this.settings.get("capyProvider");
    return provider && this.settings.get("providers").includes(provider) ? provider : null;
  }

  private async create(id: string, variables: Record<string, string>, image: string): Promise<Box> {
    const { provider } = this;
    if (!provider) throw new Error("Choose a provider for Capy in the VM Bridge dashboard, under Accounts.");
    const refusal = this.fleet.refusal(provider);
    if (refusal) throw new Error(refusal);
    const sizes = capySizes(provider, Number(variables.CAPY_DOCK_CPUS) || 4, Number(variables.CAPY_DOCK_MEMORY_MB) || 16_384);
    const now = Date.now();
    this.db.run(
      "INSERT OR REPLACE INTO capy_sandboxes (id, provider, size, state, created_at, changed_at, dock) VALUES (?, ?, ?, 'running', ?, ?, ?)",
      id, provider, sizes[0]!.id, now, now, variables.CAPY_DOCK_ID ?? null,
    );
    this.fleet.emit("changed");
    for (const [index, size] of sizes.entries()) {
      try {
        const { box, prepared } = await this.createAt(id, provider, size, image);
        this.db.run("UPDATE capy_sandboxes SET sandbox_id = ?, size = ? WHERE id = ?", box.id, size.id, id);
        this.boxes.set(box.id, box);
        this.fleet.emit("changed");
        // Before anything can put it to sleep, so that its first time awake counts at this price.
        await this.savePrice(id, provider, box.id);
        if (!prepared) void this.prepare(provider, size, image);
        return box;
      } catch (error) {
        // The plan does not offer this size, and the next smaller one may do.
        const refused = error instanceof SandboxError && error.code === "unsupported";
        if (refused && index < sizes.length - 1) continue;
        // The provider may have made it after all, which `recover` finds. Not awaited: it waits for this operation to end.
        void this.discard({ id, provider });
        throw error;
      }
    }
    throw new Error(`${providers[provider].label} has no size for Capy.`);
  }

  /** For providers whose published price is not the one of every VM (Agent37). `maintain` tries one that fails again. */
  private async savePrice(id: string, provider: ProviderId, sandboxId: string) {
    try {
      const machine = await this.fleet.driver(provider).machine?.(sandboxId);
      if (!machine) return;
      this.db.run("UPDATE capy_sandboxes SET running_hourly = ?, asleep_hourly = ? WHERE id = ? AND sandbox_id = ?", machine.runningHourly, machine.asleepHourly, id, sandboxId);
      this.fleet.emit("changed");
    } catch (error) {
      this.failed("read a Capy sandbox's price", provider, error);
    }
  }

  /** `prepared`: it came with Capy's image, from a snapshot. */
  private async createAt(id: string, provider: ProviderId, size: VmShape, image: string): Promise<{ box: Box; prepared: boolean }> {
    const driver = this.fleet.driver(provider);
    const request = this.request(id, size);
    const saved = this.images().find((entry) => entry.provider === provider && entry.size === size.id && entry.image === image && entry.region === this.region(provider) && entry.snapshot);
    if (saved?.snapshot) {
      try {
        return { box: await driver.create(request, saved.snapshot), prepared: true };
      } catch (error) {
        if (!notFound(error)) throw error;
        // Deleted at the provider.
        this.db.run("DELETE FROM capy_images WHERE provider = ? AND size = ? AND image = ?", provider, size.id, image);
      }
    }
    return { box: await driver.create(request), prepared: false };
  }

  private async status(id: string): Promise<DispatchResult> {
    const row = await this.recover(this.row(id));
    if (!row?.sandboxId) return gone;
    const driver = this.fleet.driver(row.provider);
    const state = (await driver.states(this.labels())).get(row.sandboxId);
    if (!state) {
      // Capy gives up on the files of a sandbox reported gone, so a list that left it out is not enough.
      try {
        await driver.connect(row.sandboxId);
      } catch (error) {
        if (!notFound(error)) throw error;
        this.forget(row);
        return gone;
      }
      return answer({ exists: true, running: row.state === "running", isolated: true });
    }
    this.setState(id, state === "running" ? "running" : "asleep");
    const { changedAt } = this.row(id)!;
    return answer({ exists: true, running: state === "running", isolated: true, ...(state !== "running" && { finishedAt: new Date(changedAt).toISOString() }) });
  }

  private async pause(id: string): Promise<DispatchResult> {
    const row = await this.recover(this.row(id));
    if (!row?.sandboxId) return gone;
    const driver = this.fleet.driver(row.provider);
    const state = (await driver.states(this.labels())).get(row.sandboxId);
    if (state === undefined || state === "running") {
      try {
        await driver.sleep(await this.box(row.provider, row.sandboxId));
      } catch (error) {
        if (!notFound(error)) throw error;
        this.forget(row);
        return gone;
      }
    }
    this.setState(id, "asleep");
    return answer({ exists: true, running: false, isolated: true });
  }

  private async remove(id: string): Promise<DispatchResult> {
    const row = await this.recover(this.row(id));
    if (row?.sandboxId) {
      await this.fleet.driver(row.provider).destroy(row.sandboxId);
      this.forget(row);
    }
    return answer({ exists: false, running: false });
  }

  private async listing(): Promise<DispatchResult> {
    const sandboxes: Record<string, unknown>[] = [];
    for (const [provider, rows] of Map.groupBy(this.rows(), (row) => row.provider)) {
      const states = await this.fleet.driver(provider).states(this.labels());
      for (const row of rows) {
        const state = row.sandboxId ? states.get(row.sandboxId) : undefined;
        sandboxes.push({ sandbox: row.id, exists: true, running: state ? state === "running" : row.state === "running", isolated: true });
      }
    }
    return answer({ sandboxes });
  }

  /** Finds the VM of a create that VM Bridge did not see finish. Undefined when none was made. */
  private async recover(row: Row | undefined): Promise<Row | undefined> {
    if (!row || row.sandboxId) return row;
    const labels = this.request(row.id, sizeOf(row.provider, row.size)).labels;
    const [found] = await this.fleet.driver(row.provider).list(labels);
    if (!found) {
      this.forget(row);
      return undefined;
    }
    this.db.run("UPDATE capy_sandboxes SET sandbox_id = ? WHERE id = ?", found.id, row.id);
    return this.row(row.id);
  }

  /**
   * Saves a snapshot with Capy's image in it, so that the next sandboxes of this size start in seconds instead of
   * pulling it. Needs a VM of its own for a few minutes, which a full plan refuses: sandboxes then keep pulling it.
   */
  private async prepare(provider: ProviderId, size: VmShape, image: string) {
    const slot = `${provider} ${size.id}`;
    if (this.building.has(slot) || Date.now() - (this.imageFailures.get(slot) ?? 0) < imageRetryMs) return;
    this.building.add(slot);
    const driver = this.fleet.driver(provider);
    const region = this.region(provider);
    let builder: Box | undefined;
    try {
      if (!driver.snapshot) return;
      const saved = () => this.images().find((entry) => entry.provider === provider && entry.size === size.id && entry.image === image && entry.snapshot);
      const old = saved();
      if (old && old.region !== region) await this.deleteImage(old);
      if (saved()) return;
      builder = await driver.create({ key: `capy-image-${crypto.randomUUID()}`, size, labels: this.labels(), ports: [], docker: true });
      this.db.run("INSERT OR REPLACE INTO capy_images (provider, size, image, snapshot, builder, region) VALUES (?, ?, ?, NULL, ?, ?)", provider, size.id, image, builder.id, region);
      const pulled = await builder.run(`set -eu\n${startDocker[provider] ?? ""}${pull}\nsync`, { env: { CAPY_DOCK_IMAGE: image }, timeoutMs: startTimeoutMs });
      if (!pulled.ok) throw new Error(pulled.stderr.trim().slice(-400) || "Capy's image did not download.");
      const snapshot = await driver.snapshot(builder);
      this.db.run("UPDATE capy_images SET snapshot = ? WHERE provider = ? AND size = ? AND image = ?", snapshot, provider, size.id, image);
      // Disconnected meanwhile, so nothing would use it.
      for (const entry of this.images()) if (entry.provider === provider && entry.size === size.id && entry.snapshot && (!this.connected || entry.image !== image)) await this.deleteImage(entry);
    } catch (error) {
      this.imageFailures.set(slot, Date.now());
      this.failed("prepare Capy's image", provider, error);
    } finally {
      if (builder) await this.deleteBuilder(provider, builder.id);
      this.building.delete(slot);
    }
  }

  private async deleteBuilder(provider: ProviderId, builder: string) {
    try {
      await this.fleet.driver(provider).destroy(builder);
      this.db.run("UPDATE capy_images SET builder = NULL WHERE builder = ?", builder);
      this.db.run("DELETE FROM capy_images WHERE snapshot IS NULL AND builder IS NULL");
    } catch (error) {
      this.failed("delete the VM that prepared Capy's image", provider, error);
    }
  }

  private async deleteImage({ provider, size, image, snapshot }: ImageRow) {
    try {
      await this.fleet.driver(provider).deleteCheckpoint(snapshot!);
      this.db.run("DELETE FROM capy_images WHERE provider = ? AND size = ? AND image = ?", provider, size, image);
    } catch (error) {
      this.failed("delete Capy's image", provider, error);
    }
  }

  private async box(provider: ProviderId, sandboxId: string) {
    const box = this.boxes.get(sandboxId) ?? (await this.fleet.driver(provider).connect(sandboxId));
    this.boxes.set(sandboxId, box);
    return box;
  }

  private request(id: string, size: VmShape): CreateVm {
    // Hashed, since keys and labels take fewer characters on some providers than Capy's IDs may have.
    const key = createHash("sha256").update(id).digest("hex").slice(0, 24);
    return { key: `capy-${key}`, size, labels: { ...this.labels(), "capy-sandbox": key }, ports: [], docker: true };
  }

  private region(provider: ProviderId) {
    return this.settings.get("providerOptions")[provider]?.region ?? null;
  }

  /** Not the fleet's `vmbridge` label, so its cleanup never sees these. */
  private labels() {
    return { "vmbridge-capy": this.settings.get("bridgeId").slice(0, 12) };
  }

  private row(id: string) {
    return this.db.one<Row>(`SELECT ${columns} FROM capy_sandboxes WHERE id = ?`, id);
  }

  private rows() {
    return this.db.all<Row>(`SELECT ${columns} FROM capy_sandboxes ORDER BY created_at DESC, id`);
  }

  private images() {
    return this.db.all<ImageRow>(`SELECT ${imageColumns} FROM capy_images`);
  }

  private setDock(id: string, dock: string) {
    if (this.db.run("UPDATE capy_sandboxes SET dock = ? WHERE id = ? AND dock IS NOT ?", dock, id, dock)) this.fleet.emit("changed");
  }

  /** One being deleted stays so, unless `started`: Capy uses it again. */
  private setState(id: string, state: Row["state"], started = false) {
    const from = started ? "" : " AND state != 'deleting'";
    if (this.db.run(`UPDATE capy_sandboxes SET state = ?, changed_at = ? WHERE id = ? AND state != ?${from}`, state, Date.now(), id, state)) this.fleet.emit("changed");
  }

  private forget(row: Row) {
    if (row.sandboxId) this.boxes.delete(row.sandboxId);
    this.db.run("DELETE FROM capy_sandboxes WHERE id = ?", row.id);
    this.fleet.emit("changed");
  }

  private failed(operation: string, provider: ProviderId, error: unknown) {
    this.traffic.record({ kind: "provider", operation, provider, status: "error", reason: message(error) });
  }

  /** One operation at a time for each sandbox: Capy can try again while the last one still runs. */
  private async exclusive<T>(id: string, action: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(id) ?? Promise.resolve();
    const task = previous.catch(() => {}).then(action);
    this.locks.set(id, task);
    try {
      return await task;
    } finally {
      if (this.locks.get(id) === task) this.locks.delete(id);
      this.operated.add(id);
    }
  }
}
