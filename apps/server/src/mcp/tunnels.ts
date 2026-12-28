import { hashToken } from "../auth/tokens.ts";
import type { Fleet } from "../fleet.ts";
import { openLoopback } from "../gateway/loopback.ts";
import type { Box } from "../providers/types.ts";
import type { Store } from "../store.ts";
import type { Backend } from "../vm/backend.ts";
import type { VmMcpServer } from "../vm/skills.ts";
import type { McpProxy } from "./proxy.ts";
import type { McpServers } from "./servers.ts";

/** How long a VM's connect waits for its tunnel, so a turn that starts at once finds the servers. */
const openMs = 10_000;

/**
 * The port on a VM's loopback where its agents reach MCP servers. Always the same for a VM, as it is in the agents'
 * settings. Below the ports of linked environments (see bun/peer-routes.ts).
 */
export const mcpPort = (vmId: string) => 21_000 + (parseInt(hashToken(vmId).slice(0, 8), 16) % 1_000);

/**
 * A port on every awake VM's loopback that leads back to VM Bridge, over a connection VM Bridge opens. So it works with
 * every provider, and when VM Bridge has no address a VM could reach.
 */
export class McpTunnels {
  private readonly open = new Map<string, { backend: Backend; lifetime: AbortController }>();
  /** The next try for a VM whose tunnel did not open or dropped. */
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private closed = false;

  constructor(
    private readonly fleet: Fleet,
    private readonly servers: McpServers,
    private readonly proxy: McpProxy,
    private readonly store: Store,
  ) {
    // Nothing to do when the wake opened it already. A try that failed before the VM counted as awake was the only one.
    fleet.on("awake", (vmId) => this.reconnect(vmId));
    fleet.on("offline", (vmId) => this.stop(vmId));
    fleet.on("distrusted", (vmId) => this.stop(vmId));
  }

  /** What the agents' settings on a VM name. Other users of a machine reach its loopback too, but not without the token. */
  entries(vmId: string): VmMcpServer[] {
    // A repository kept separate gets nothing of the user's, and one with limited internet must not get out this way.
    const own = this.store.vm(vmId)?.own;
    if (own?.separate || own?.internet) return [];
    const token = this.token(vmId);
    return this.servers.names().map((name) => ({ name, url: `http://127.0.0.1:${mcpPort(vmId)}/mcp/${name}`, token }));
  }

  private token(vmId: string) {
    return this.store.encryption.fingerprint(`mcp ${vmId}`);
  }

  /** Opens or closes the tunnels of awake VMs as the first server is added and the last removed. */
  sync() {
    if (!this.servers.names().length) for (const vmId of [...this.open.keys()]) this.stop(vmId);
    for (const vmId of this.fleet.connected()) this.reconnect(vmId);
  }

  private reconnect(vmId: string, tries = 0) {
    const backend = this.fleet.backend(vmId);
    const box = this.fleet.box(vmId);
    if (backend && box) void this.connect(vmId, backend, box, tries);
  }

  /** Never fails: a VM works without its MCP servers, and this goes on trying. */
  async connect(vmId: string, backend: Backend, box: Box, tries = 0): Promise<void> {
    if (this.closed || !this.entries(vmId).length || this.open.get(vmId)?.backend === backend) return;
    this.stop(vmId);
    const lifetime = new AbortController();
    this.open.set(vmId, { backend, lifetime });
    let since = 0;
    lifetime.signal.addEventListener("abort", () => {
      if (this.open.get(vmId)?.lifetime !== lifetime) return;
      this.open.delete(vmId);
      this.proxy.end({ vmId });
      // The connection can drop on its own while the VM stays awake.
      const next = since && Date.now() - since > 60_000 ? 0 : tries + 1;
      const timer = setTimeout(() => this.reconnect(vmId, next), Math.min(1_000 * 2 ** next, 300_000));
      timer.unref?.();
      this.timers.set(vmId, timer);
    }, { once: true });
    const opening = this.listen(vmId, backend, box, lifetime).then(
      () => void (since = Date.now()),
      () => lifetime.abort(),
    );
    await Promise.race([opening, new Promise((resolve) => setTimeout(resolve, openMs))]);
  }

  private async listen(vmId: string, backend: Backend, box: Box, lifetime: AbortController) {
    const vm = this.store.vm(vmId);
    const reverse = vm && this.fleet.driver(vm.provider).reverse;
    const host = vm?.sandboxId && reverse ? { sandboxId: vm.sandboxId, reverse } : { box, backend };
    await openLoopback(host, mcpPort(vmId), (request) => this.receive(vmId, request), lifetime);
  }

  private async receive(vmId: string, request: Request) {
    if (request.headers.has("origin")) return new Response(null, { status: 403 });
    const sent = request.headers.get("authorization") ?? "";
    // Hashed, so comparing tells nothing about how much of it was right.
    if (hashToken(sent) !== hashToken(`Bearer ${this.token(vmId)}`)) return new Response(null, { status: 403 });
    const name = /^\/mcp\/([A-Za-z0-9_-]+)$/.exec(new URL(request.url).pathname)?.[1];
    if (!name) return new Response(null, { status: 404 });
    return this.proxy.handle(vmId, name, request);
  }

  private stop(vmId: string) {
    clearTimeout(this.timers.get(vmId));
    this.timers.delete(vmId);
    const tunnel = this.open.get(vmId);
    this.open.delete(vmId);
    tunnel?.lifetime.abort();
    this.proxy.end({ vmId });
  }

  /** Done once the programs ended, which takes a few seconds for one that has to be made to. */
  close(): Promise<void> {
    this.closed = true;
    for (const vmId of [...this.open.keys(), ...this.timers.keys()]) this.stop(vmId);
    return this.proxy.close();
  }
}
