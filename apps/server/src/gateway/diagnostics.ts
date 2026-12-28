// T3's diagnostics page, which shows the processes, resource use and traces of one server. Numbers of several VMs added
// up would describe none of them, so it shows one: the VM of the thread this device last opened.
import type { ToolCall } from "./agent-tools.ts";
import type { Hub } from "./hub.ts";
import type { Wire } from "./types.ts";

/** What the page reads. The first are about processes, whose rows say which VM they are on. */
const reads = ["server.getProcessDiagnostics", "server.getProcessResourceHistory", "server.getResourceTelemetryHistory", "server.getTraceDiagnostics", "server.retryResourceTelemetry"];

/** An answer with the VM's name on each process at the top of its tree. The page has no other place that every client shows. */
function named(value: Wire, vm: string): Wire {
  const rows = (list: unknown) =>
    (list as Wire[]).map((row) => (row.depth === 0 ? { ...row, ...(row.name ? { name: `${vm}: ${String(row.name)}` } : {}), command: `${vm}: ${String(row.command)}` } : row));
  return {
    ...value,
    ...(value.processes ? { processes: rows(value.processes) } : {}),
    ...(value.topProcesses ? { topProcesses: rows(value.topProcesses) } : {}),
    ...(value.snapshot ? { snapshot: named(value.snapshot as Wire, vm) } : {}),
  };
}

export class Diagnostics {
  /** The VM each device's page shows. */
  private readonly shown = new Map<string, string>();
  /** Moves a device's live streams to the VM its page now shows. */
  private readonly streams = new Map<string, Set<() => void>>();

  constructor(
    private readonly hub: Hub,
    private readonly lastThread: (clientId: string) => string | undefined,
  ) {}

  handlers() {
    return {
      ...Object.fromEntries(reads.map((tag) => [tag, (call: ToolCall) => this.read(call)])),
      subscribeResourceTelemetry: (call: ToolCall) => this.follow(call),
      "server.signalProcess": (call: ToolCall) => this.signal(call),
    };
  }

  /** Stays with a VM while it is awake, so the page does not jump between VMs that work at the same time. */
  private pick(clientId: string) {
    const { fleet, store } = this.hub;
    const threadId = this.lastThread(clientId);
    const latest = store.vms().filter((vm) => fleet.backend(vm.id)).sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0))[0]?.id;
    const before = this.shown.get(clientId);
    const vmId = [threadId ? store.threadVm(threadId) : null, before, latest].find((id) => id && fleet.backend(id));
    if (!vmId) throw new Error("No VM is awake. Open a thread to wake its VM.");
    this.shown.set(clientId, vmId);
    if (vmId !== before) for (const move of this.streams.get(clientId) ?? []) move();
    return vmId;
  }

  private answer(value: unknown, vmId: string) {
    return named(this.hub.out(value, vmId) as Wire, this.hub.store.vm(vmId)?.name ?? vmId);
  }

  private async read({ id, client, tag, payload }: ToolCall) {
    const vmId = this.pick(client.clientId);
    const value = await this.hub.fleet.backend(vmId)!.call(tag, payload);
    client.send({ _tag: "Exit", requestId: id, exit: { _tag: "Success", value: this.answer(value, vmId) } });
  }

  private follow({ id, client, tag, payload }: ToolCall) {
    const { clientId, cancels } = client;
    let from: string | undefined;
    let stop = () => {};
    const attach = () => {
      const vmId = this.shown.get(clientId);
      const backend = vmId && this.hub.fleet.backend(vmId);
      if (!backend || vmId === from) return;
      stop();
      from = vmId;
      stop = backend.request(tag, payload, (frame) => {
        if (frame._tag === "Chunk" && from === vmId) client.send({ _tag: "Chunk", requestId: id, values: (frame.values as unknown[]).map((value) => this.answer(value, vmId)) });
      });
    };
    const lost = (vmId: string) => {
      if (vmId === from) from = undefined;
    };
    /** Its VM went to sleep and another is awake, or it is back. */
    const again = () => {
      if (!from) this.pick(clientId);
      attach();
    };
    this.pick(clientId);
    const streams = this.streams.get(clientId) ?? new Set();
    this.streams.set(clientId, streams.add(attach));
    this.hub.on("offline", lost);
    this.hub.on("awake", again);
    cancels.set(String(id), () => {
      streams.delete(attach);
      if (!streams.size) this.streams.delete(clientId);
      this.hub.off("offline", lost);
      this.hub.off("awake", again);
      stop();
    });
    attach();
  }

  /** To the VM whose processes the page shows. T3 there also checks that the process started when the page says. */
  private async signal({ id, client, tag, payload }: ToolCall) {
    const vmId = this.shown.get(client.clientId);
    const backend = vmId && this.hub.fleet.backend(vmId);
    if (!backend) throw new Error("The VM this process ran on is asleep.");
    client.send({ _tag: "Exit", requestId: id, exit: { _tag: "Success", value: this.hub.out(await backend.call(tag, payload), vmId) } });
  }
}
