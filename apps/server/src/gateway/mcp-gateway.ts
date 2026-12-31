import { hashToken } from "../auth/tokens.ts";
import type { Backend, Exit } from "../vm/backend.ts";
import type { ToolCall } from "./agent-tools.ts";
import { mcpGatewayOn } from "./fleet-settings.ts";
import type { Hub } from "./hub.ts";
import { discoverMcp, mcpRoutes, projectRoutes, settingsTarget, type McpConfig, type McpSettings } from "./mcp-routing.ts";
import { str, type Wire } from "./types.ts";

export { mcpServers } from "./mcp-routing.ts";

interface Discovery {
  projectId?: string;
  servers?: (Wire & { name: string })[];
  icons?: Record<string, string>;
}

interface Attempt {
  client: string;
  expires: number;
  server: string;
  stateHash?: string;
}

// Keep only a fingerprint. An old pasted callback must never go to a newer login on another VM.
function stateHash(address: string) {
  const url = URL.parse(address) ?? URL.parse(`http://${address.trim()}`);
  const state = url?.searchParams.get("state");
  return state ? hashToken(state) : undefined;
}

function offline(config: McpConfig, enabled: boolean) {
  const transport = config.transport;
  if (transport.type === "stdio") {
    return { summary: [transport.command, ...(transport.args ?? [])].join(" "), unavailable: "runs-locally", signIn: "no-sign-in" };
  }
  // A saved config says nothing about a grant. Never infer a sign-in from a URL or header.
  const unavailable = config.enabled === false ? "turned-off" : !enabled ? "labs-off" : undefined;
  return { summary: transport.url, signIn: "unreachable", ...(unavailable ? { unavailable } : {}) };
}

/** The project whose own server a request is about. T3 goes by `removingFrom` where a request has both. */
const projectOf = (payload: Wire) => (payload.removingFrom === undefined ? str(payload.projectId) : undefined);

const settingsError = (operation: string) => ({ _tag: "ServerSettingsError", settingsPath: "vmbridge", operation });
const reply = (call: ToolCall, exit: Wire) => call.client.send({ _tag: "Exit", requestId: call.id, exit });
const fail = (call: ToolCall, error: Wire) => reply(call, { _tag: "Failure", cause: [{ _tag: "Fail", error }] });

/** The VM's T3 owns the OAuth exchange and its secrets. Never retry a callback on another connection. */
export class McpGateway {
  private readonly attempts = new WeakMap<Backend, Map<string, Attempt>>();
  // T3 replaces its settings snapshot on change. Don't carry an icon or a grant across definitions.
  private readonly last = new WeakMap<Partial<McpConfig>, { status?: Wire; icon?: string }>();

  constructor(private readonly hub: Hub) {}

  handlers() {
    return {
      "mcpGateway.servers": (call: ToolCall) => this.discover(call),
      "mcpGateway.serverIcons": (call: ToolCall) => this.discover(call),
      "mcpGateway.signIn.start": (call: ToolCall) => this.change(call),
      "mcpGateway.signIn.complete": (call: ToolCall) => this.change(call),
      "mcpGateway.signOut": (call: ToolCall) => this.change(call),
      "provider.mcpSignIn.start": (call: ToolCall) => this.change(call),
      "provider.mcpSignIn.complete": (call: ToolCall) => this.change(call),
    };
  }

  private async discover(call: ToolCall) {
    const { client, tag } = call;
    // T3 has icons only for the environment's servers. A project's come with their status.
    const projectId = tag === "mcpGateway.servers" ? str(call.payload.projectId) : undefined;
    try {
      const answers = await discoverMcp<Discovery>(this.hub, call, projectId);
      if (!answers) return;
      // T3 before v0.1.17 ignores the project and lists the environment's servers.
      if (projectId) for (const [vmId, answer] of answers) if (answer.projectId !== projectId) answers.delete(vmId);
      const routes = projectId ? projectRoutes(this.hub, projectId) : mcpRoutes(this.hub);
      const saved = this.hub.settings.get("t3Settings");
      const isOn = (vmId: string) => {
        const config = this.hub.nativeConfig(vmId);
        // A T3 that has the setting gets a saved `true` as it wakes, so its servers don't show as off until then.
        const pending = saved.mcpGatewayEnabled === true && config?.settings?.mcpGatewayEnabled === false;
        return pending || mcpGatewayOn(config, saved);
      };
      // VMs can differ while T3 updates reach them. The gateway shows as on while any VM has it, and each server below
      // says whether its own VM does.
      const enabled = this.hub.store.vms().some((vm) => vm.state !== "gone" && isOn(vm.id));
      const servers = [];
      const icons = new Map<string, string>();
      for (const [name, route] of routes) {
        if (!route) continue;
        const { config, vmId } = route;
        const result = route.behind ? undefined : answers.get(vmId);
        const cached = this.last.get(config) ?? {};
        if (tag === "mcpGateway.serverIcons") {
          if (result) cached.icon = result.icons?.[route.name];
          if (typeof cached.icon === "string") icons.set(name, cached.icon);
        } else {
          if (result) {
            cached.status = result.servers?.find((row) => row.name === route.name);
            cached.icon = str(cached.status?.icon) ?? cached.icon;
          }
          servers.push({ ...(cached.status ?? offline(config, isOn(vmId))), name });
        }
        this.last.set(config, cached);
      }
      servers.sort((a, b) => a.name.localeCompare(b.name));
      const value = tag === "mcpGateway.serverIcons" ? { icons: Object.fromEntries(icons) } : { enabled, servers, ...(projectId ? { projectId } : {}) };
      reply(call, { _tag: "Success", value });
    } catch {
      if (client.open()) fail(call, settingsError("read-file"));
    }
  }

  /** T3 shares one sign-in between the environment's and projects' servers of the same name and address. */
  private forget(vmId: string, name: string) {
    const settings = (this.hub.nativeConfig(vmId)?.settings ?? {}) as McpSettings;
    for (const { mcpServers } of [settings, ...Object.values(settings.projectSettingsOverrides ?? {})]) {
      const config = mcpServers?.[name];
      if (config) this.last.delete(config);
    }
  }

  private target({ tag, payload }: ToolCall): { vmId: string; payload: Wire } | undefined {
    if (tag === "server.updateSettings") {
      const target = settingsTarget(this.hub, payload.patch as Wire);
      if (target) return { vmId: target.vmId, payload: { patch: target.patch } };
      return;
    }
    const server = str(payload.server);
    if (!server) return;
    // Thread cards and project removals use the owning VM's native names.
    if (tag.startsWith("provider.")) {
      const thread = str(payload.threadId);
      const vmId = thread && str(payload.providerThreadId) && this.hub.store.threadVm(thread);
      if (vmId) return { vmId, payload };
      return;
    }
    if (tag === "mcpGateway.signOut" && payload.removingFrom != null) {
      const projectId = str(payload.removingFrom);
      const vmId = projectId && (projectRoutes(this.hub, projectId).get(server)?.vmId ?? this.hub.routeOrNull({ projectId }));
      if (vmId) return { vmId, payload };
      return;
    }
    const projectId = projectOf(payload);
    const route = (projectId ? projectRoutes(this.hub, projectId) : mcpRoutes(this.hub)).get(server);
    if (route) return { vmId: route.vmId, payload: { ...payload, server: route.name } };
  }

  async change(call: ToolCall) {
    const { client, payload, tag } = call;
    if (tag === "provider.mcpSignIn.start" || tag === "provider.mcpSignIn.complete") {
      const pending = this.hub.antigravity.matchPendingCard(payload);
      if (pending) return this.hub.antigravity.handleCardSignIn(call, pending);
    }
    const settings = tag === "server.updateSettings";
    const thread = tag.startsWith("provider.");
    const server = str(payload.server) ?? "";
    const projectId = settings || thread ? undefined : projectOf(payload);
    const start = tag.endsWith(".start");
    const complete = tag.endsWith(".complete");
    const refuse = (detail = "Couldn't reach the VM for this server. Check the server name and start again.") =>
      fail(
        call,
        settings
          ? settingsError("write-file")
          : {
              _tag: "ProviderMcpSignInError",
              server,
              detail,
            },
      );
    const id = String(call.id);
    let release = () => {};
    let stop: (() => void) | undefined;
    const finish = () => {
      if (client.cancels.get(id) === interrupt) client.cancels.delete(id);
      release();
    };
    const interrupt = () => {
      finish();
      stop?.();
    };
    client.cancels.set(id, interrupt);
    try {
      if (projectId) {
        // A saved change is answered before the VM has it, which would sign in to the address before it.
        await this.hub.settingsSent();
        if (client.cancels.get(id) !== interrupt) return;
      }
      const target = this.target(call);
      if (!target || !client.open()) throw new Error();
      const { vmId, payload: routed } = target;
      const state = this.hub.store.vmState(vmId);
      if (!state || state === "gone") throw new Error();
      let backend = this.hub.fleet.backend(vmId);
      // OAuth attempts live in T3's process. A wake cannot recover a lost callback.
      if (!backend && complete) throw new Error();
      release = this.hub.fleet.lease(vmId);
      if (!backend) {
        const environmentId = this.hub.nativeConfig(vmId)?.environment?.environmentId;
        backend = await this.hub.fleet.ensure(vmId);
        if (client.cancels.get(id) !== interrupt || !client.open()) return finish();
        if (
          !backend ||
          this.hub.fleet.backend(vmId) !== backend ||
          environmentId !== this.hub.nativeConfig(vmId)?.environment?.environmentId ||
          JSON.stringify(this.target(call)) !== JSON.stringify(target)
        )
          throw new Error();
      }
      // An older T3 would ignore the project, also one a server is removed from, and take the environment's server of the same name.
      const forProject = projectId ?? (tag === "mcpGateway.signOut" ? payload.removingFrom : undefined);
      if (forProject && (this.hub.nativeConfig(vmId)?.environment?.capabilities as Wire | undefined)?.projectMcpServerEdits !== true) {
        finish();
        return refuse("This project's VM runs a T3 release without sign-in for a project's own MCP servers. It updates the next time the VM wakes.");
      }
      if (projectId && projectRoutes(this.hub, projectId).get(server)?.behind) throw new Error();
      let attempts = this.attempts.get(backend);
      if (!attempts) {
        attempts = new Map<string, Attempt>();
        this.attempts.set(backend, attempts);
      }
      for (const [key, pending] of attempts) if (pending.expires <= Date.now()) attempts.delete(key);
      const native = str(routed.server) ?? "";
      const attemptKey = JSON.stringify(thread ? [native, payload.threadId, payload.providerThreadId] : projectId ? [native, projectId] : [native]);
      const attempt = attempts.get(attemptKey);
      if (complete) {
        if (!attempt || attempt.client !== client.clientId || attempt.server !== server) throw new Error();
        if (attempt.stateHash && attempt.stateHash !== stateHash(str(payload.callbackUrl) ?? "")) throw new Error();
      }
      if (!settings) attempts.delete(attemptKey);
      stop = backend.request(tag, routed, (frame) => {
        if (frame._tag !== "Exit" || client.cancels.get(id) !== interrupt) return;
        finish();
        if (!client.open()) return;
        if (this.hub.fleet.backend(vmId) !== backend) return refuse();
        const { exit } = frame as Exit;
        if (exit._tag === "Failure") {
          const error = (exit.cause as { error?: Wire }[])?.[0]?.error;
          return error?._tag === "ProviderMcpSignInError" ? fail(call, { ...error, server }) : refuse();
        }
        const address = start && str((exit.value as Wire)?.authorizationUrl);
        if (address) {
          const state = stateHash(address);
          // T3 always supplies OAuth state. A provider's native adapter may instead validate its own format.
          if (!thread && !state) return refuse();
          attempts.set(attemptKey, { client: client.clientId, server, expires: Date.now() + 10 * 60_000, stateHash: state });
        }
        if (settings) {
          const config = this.hub.nativeConfig(vmId);
          if (!config) return refuse();
          config.settings = exit.value as Wire;
          this.hub.store.saveSnapshot(vmId, "config", config);
          this.hub.emit("config");
          return reply(call, { _tag: "Success", value: this.hub.config().settings });
        }
        if (!address) this.forget(vmId, native);
        reply(call, exit);
      });
    } catch {
      const active = client.cancels.get(id) === interrupt;
      finish();
      if (active && client.open()) refuse();
    }
  }
}
