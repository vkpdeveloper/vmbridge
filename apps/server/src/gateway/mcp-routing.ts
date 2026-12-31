import { isDeepStrictEqual } from "node:util";
import { hashToken } from "../auth/tokens.ts";
import type { ToolCall } from "./agent-tools.ts";
import type { Hub } from "./hub.ts";
import { str, type Wire } from "./types.ts";

/**
 * Discovery never wakes a VM. Drop stale replies even if another VM took longer to answer. With `projectId`, it asks
 * only the VMs that answer for that project's own servers.
 */
export async function discoverMcp<T>(hub: Hub, { id, client, tag }: ToolCall, projectId?: string) {
  const key = String(id);
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  client.cancels.set(key, interrupt);
  try {
    // A client reads a server's status once as it is added, when that server may still be on its way to the VM.
    if (projectId) await hub.settingsSent();
    const owners = projectId && new Set([...projectRoutes(hub, projectId).values()].map((route) => route.vmId));
    const replies = await Promise.all(
      hub.fleet.connected().filter((vmId) => !owners || owners.has(vmId)).map(async (vmId) => {
        const backend = hub.fleet.backend(vmId);
        const settings = hub.nativeConfig(vmId)?.settings;
        const result = await backend?.call<T>(tag, projectId ? { projectId } : {}, 60_000, controller.signal).catch(() => undefined);
        return { vmId, backend, settings, result };
      }),
    );
    if (controller.signal.aborted || !client.open()) return;
    const answers = new Map<string, T>();
    for (const { vmId, backend, settings, result } of replies) {
      const current = hub.nativeConfig(vmId)?.settings;
      // T3 reports settings it was just sent a second time, on its config stream.
      const unchanged = settings === current || (projectId && isDeepStrictEqual(settings, current));
      if (result && hub.fleet.backend(vmId) === backend && unchanged) answers.set(vmId, result);
    }
    return answers;
  } finally {
    if (client.cancels.get(key) === interrupt) client.cancels.delete(key);
  }
}

export interface McpConfig {
  enabled?: boolean;
  transport: { type: "http"; url: string; oauth?: { clientId: string } } | { type: "stdio"; command: string; args?: string[] };
}

export interface McpSettings {
  mcpServers?: Record<string, McpConfig>;
  /** Command servers that start with every session. Absent before T3 v0.1.18, where all of them do. */
  eagerMcpServers?: string[];
  projectSettingsOverrides?: Record<string, { mcpServers?: Record<string, Partial<McpConfig>> }>;
}

interface Route {
  vmId: string;
  name: string;
  config: McpConfig;
  /** The VM lacks this server, or has another definition of it, so nothing its T3 says of that name is about this one. */
  behind?: boolean;
}

/** Settings and the gateway address servers by name alone. Qualify *both* copies so an
 * old, unqualified request can never choose between accounts. Reserve real names first. */
export function mcpRoutes(hub: Hub, includeProjects = false) {
  const routes = new Map<string, Route | null>();
  const copies: Route[] = [];
  const reserved = new Set<string>();
  for (const vm of hub.store.vms()) {
    if (vm.state === "gone") continue;
    const settings = hub.nativeConfig(vm.id)?.settings as McpSettings | undefined;
    if (!settings) continue;
    const servers = new Map(Object.entries(settings.mcpServers ?? {}));
    for (const project of Object.values(settings.projectSettingsOverrides ?? {})) {
      for (const [name, server] of Object.entries(project.mcpServers ?? {})) {
        if (!server.transport) continue;
        reserved.add(name);
        if (includeProjects && !servers.has(name)) servers.set(name, { transport: server.transport });
      }
    }
    for (const [name, config] of servers) {
      const route = { vmId: vm.id, name, config };
      copies.push(route);
      routes.set(name, routes.has(name) ? null : route);
    }
  }
  for (const route of copies) {
    const { name, vmId } = route;
    if (routes.get(name) !== null) continue;
    // T3 accepts at most 48 characters. Include the full name in the hash when truncating.
    let alias = name + "--" + vmId;
    for (let i = 0; alias.length > 48 || routes.has(alias) || reserved.has(alias); i++) {
      alias = name.slice(0, 34) + "--" + hashToken(JSON.stringify([vmId, name, i])).slice(0, 12);
    }
    routes.set(alias, route);
  }
  return routes;
}

/** What a sign-in or status belongs to. T3 and VM Bridge can write the rest of the same server differently. */
const identity = ({ enabled, transport }: McpConfig) =>
  JSON.stringify([enabled !== false, transport.type === "http" ? [transport.url, transport.oauth?.clientId] : [transport.command, transport.args ?? []]]);

/**
 * A project's own servers, by the one name each has on every VM of the project. Every VM's T3 keeps its own sign-ins, so
 * one VM answers for a server: the project's primary VM, as for its other requests, or while only another has it, such
 * as one an agent set up there, that VM.
 */
export function projectRoutes(hub: Hub, projectId: string) {
  const routes = new Map<string, Route>();
  const primary = hub.routeOrNull({ projectId });
  const project = hub.store.project(projectId);
  const reported = new Map(
    hub.store.vms().flatMap((vm) => {
      if (vm.state === "gone" || vm.distrustedAt !== null || (project && !project.vms.some((entry) => entry.vmId === vm.id))) return [];
      const settings = hub.nativeConfig(vm.id)?.settings as McpSettings | undefined;
      return [[vm.id, settings?.projectSettingsOverrides?.[projectId]?.mcpServers ?? {}] as const];
    }),
  );
  const shown = (hub.projectSettings.shown()[projectId]?.mcpServers ?? {}) as Record<string, Partial<McpConfig>>;
  for (const [name, { transport, enabled }] of Object.entries(shown)) {
    // Without one it only switches the environment's server on or off for the project.
    if (!transport) continue;
    const vmId = [primary, ...reported.keys()].find((id) => id && reported.get(id)?.[name]?.transport) ?? primary;
    if (!vmId) continue;
    const config = { enabled, transport };
    const native = reported.get(vmId)?.[name] as McpConfig | undefined;
    // The VM's own, which its last status is kept by.
    const same = native?.transport && identity(native) === identity(config);
    routes.set(name, same ? { vmId, name, config: native } : { vmId, name, config, behind: true });
  }
  return routes;
}

export function mcpServers(hub: Hub) {
  return Object.fromEntries([...mcpRoutes(hub)].flatMap(([name, route]) => (route ? [[name, route.config]] : [])));
}

/** The servers of `mcpServers` that their own VM starts with every session. */
export function eagerMcpServers(hub: Hub) {
  return [...mcpRoutes(hub)].flatMap(([name, route]) => (route && (hub.nativeConfig(route.vmId)?.settings as McpSettings).eagerMcpServers?.includes(route.name) ? [name] : []));
}

/** A rename can carry references to T3's secret store in headers, env and OAuth settings.
 * Only translate storedAs.server, never user-supplied values or a reference on another VM. */
function nativeConfig(value: unknown, routes: ReturnType<typeof mcpRoutes>, vmId: string): unknown {
  if (Array.isArray(value)) return value.map((item) => nativeConfig(item, routes, vmId));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Wire).map(([key, item]) => {
      if (key !== "storedAs") return [key, nativeConfig(item, routes, vmId)];
      const reference = item as Wire | null;
      const name = str(reference?.server);
      const route = name && routes.get(name);
      if (!route || route.vmId !== vmId) throw new Error("Unknown MCP secret owner.");
      return [key, { ...reference, server: route.name }];
    }),
  );
}

export function settingsTarget(hub: Hub, patch: Wire): { vmId: string; patch: Wire } | undefined {
  const { setMcpServerEager, ...rest } = patch;
  if (setMcpServerEager) {
    // Saved with the server it is for, or alone.
    const { name, eager } = setMcpServerEager as { name: string; eager: boolean };
    const route = mcpRoutes(hub).get(name);
    const target: { vmId: string; patch: Wire } | undefined = Object.keys(rest).length ? settingsTarget(hub, rest) : route ? { vmId: route.vmId, patch: {} } : undefined;
    if (!target || (hub.nativeConfig(target.vmId)?.settings as McpSettings | undefined)?.eagerMcpServers === undefined) return;
    return { ...target, patch: { ...target.patch, setMcpServerEager: { name: route?.name ?? name, eager } } };
  }
  if (Object.keys(patch).length !== 1) return;
  if (!patch.mcpServers || typeof patch.mcpServers !== "object" || Array.isArray(patch.mcpServers)) return;
  const routes = mcpRoutes(hub);
  const entries = Object.entries(patch.mcpServers);
  let vmId: string | undefined;
  for (const [name, config] of entries) {
    const route = routes.get(name);
    // A stale qualified name must never create a new server (and send its secrets) on the home VM.
    if (route === null || (!route && (config === null || /--[a-f0-9]{12}$/.test(name)))) return;
    if (!route) continue;
    if (vmId && route.vmId !== vmId) return;
    vmId = route.vmId;
  }
  const owner = vmId ?? hub.homeVm();
  if (!owner || !entries.length) return;
  const servers = entries.map(([name, config]) => [routes.get(name)?.name ?? name, nativeConfig(config, routes, owner)]);
  return { vmId: owner, patch: { mcpServers: Object.fromEntries(servers) } };
}
