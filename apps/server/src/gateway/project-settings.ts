// Settings of one project, which T3 keeps on the server that has it (`projectSettingsOverrides`). A repository can be on
// several VMs, under the same project ID on each, so VM Bridge saves them and gives them to every VM that holds the
// project, also one that gets it later.
import { isDeepStrictEqual } from "node:util";
import { Secrets } from "../settings.ts";
import { primaryVm } from "../store.ts";
import type { Hub } from "./hub.ts";
import { refusedCleanup, safeCleanup } from "./storage-cleanup.ts";
import { str, type Wire } from "./types.ts";

type Entries = Record<string, Wire>;

/**
 * A project's own MCP servers as saved in T3, with the values of their secrets. Null is one removed. One that a VM has
 * and that is not here was set up by an agent there, and stays that VM's.
 */
interface OwnServers {
  servers: Record<string, Wire | null>;
  /** VMs that have them. T3 never reports a secret's value, so a changed one would not show. */
  sent: string[];
}

const serversSecret = "t3.projectMcpServers";
/** Maps from before `projectSettingsOverrides`, which older clients still send and read, by the setting each is about. */
const olderMaps = {
  projectScriptOverrides: "defaultProjectScripts",
  projectAutoPullOverrides: "defaultAutoPull",
  projectAgentBrowserAccessOverrides: "enableAgentBrowserAccess",
};
const patchKeys = new Set(["projectSettingsOverrides", "setProjectMcpServer", "removeProjectMcpServer", ...Object.keys(olderMaps)]);

const isStruct = (value: unknown): value is Wire => typeof value === "object" && value !== null && !Array.isArray(value);
const present = <T>(record: Record<string, T | null>) => Object.fromEntries(Object.entries(record).filter((item): item is [string, T] => item[1] !== null));

/** An entry without its MCP servers. T3 keeps an empty `providerInstances` where one was cleared, which says nothing. */
function withoutServers(entry: Wire | null | undefined): Wire {
  const { mcpServers: _, providerInstances, ...rest } = entry ?? {};
  return isStruct(providerInstances) && Object.keys(providerInstances).length ? { ...rest, providerInstances } : rest;
}

/** A server with each variable, header and OAuth client secret that `change` gives for the one it has. */
function mapSecrets(server: Wire, change: (secret: Wire, name: string) => Wire): Wire {
  const transport = server.transport as Wire | undefined;
  if (!transport) return server;
  const next = { ...transport };
  for (const key of ["env", "headers"]) {
    if (Array.isArray(transport[key])) next[key] = (transport[key] as Wire[]).map((variable) => (variable.sensitive ? change(variable, String(variable.name)) : variable));
  }
  const oauth = transport.oauth as Wire | undefined;
  const clientSecret = oauth?.clientSecret as Wire | undefined;
  if (clientSecret?.sensitive) next.oauth = { ...oauth, clientSecret: change(clientSecret, "") };
  return { ...server, transport: next };
}

/** As T3 shows a server to clients. */
const redacted = (server: Wire) =>
  mapSecrets(server, ({ storedAs: _, ...secret }) => ({ ...secret, value: "", ...(secret.value || secret.valueRedacted ? { valueRedacted: true } : {}) }));

/** A server a client sent, with the secrets it left out because it was only shown them hidden. */
function restored(server: Wire, name: string, saved: OwnServers["servers"]): Wire {
  return mapSecrets(server, (secret, variable) => {
    if (secret.value || !secret.valueRedacted) return secret;
    const from = (secret.storedAs ?? {}) as Wire;
    let value: unknown;
    mapSecrets(saved[str(from.server) ?? name] ?? {}, (old, oldName) => {
      if (oldName === (str(from.variable) ?? variable)) value = old.value;
      return old;
    });
    // Unknown here when an agent set it on its VM, whose T3 still has it.
    if (!value) return secret;
    const { valueRedacted: _, storedAs: __, ...rest } = secret;
    return { ...rest, value };
  });
}

export class ProjectSettings {
  private readonly secrets: Secrets;
  private readonly own: Record<string, OwnServers>;

  constructor(private readonly hub: Hub) {
    this.secrets = new Secrets(hub.store.db, hub.store.encryption);
    this.own = JSON.parse(this.secrets.get(serversSecret) ?? "{}") as Record<string, OwnServers>;
  }

  /** The parts of a settings patch that are about one project, and the rest. */
  split(patch: Wire): { projects: Wire; rest: Wire } {
    const parts = (own: boolean) => Object.fromEntries(Object.entries(patch).filter(([key, value]) => value !== undefined && patchKeys.has(key) === own));
    return { projects: parts(true), rest: parts(false) };
  }

  /** What clients see: what is saved, over what each project's primary VM reports, and MCP servers only another has. */
  shown(): Entries {
    const entries: Entries = {};
    /** Servers by project. One an agent set up is only on its own VM, which need not be the primary. */
    const servers: Record<string, Entries> = {};
    for (const vm of this.hub.store.vms()) {
      if (vm.state === "gone" || vm.distrustedAt !== null) continue;
      for (const [id, entry] of Object.entries((this.hub.nativeConfig(vm.id)?.settings?.projectSettingsOverrides ?? {}) as Entries)) {
        const project = this.hub.store.project(id);
        if (!entries[id] || (project && primaryVm(project)?.vmId === vm.id)) entries[id] = entry;
        if (!project?.vms.some((on) => on.vmId === vm.id)) continue;
        const added = Object.entries((entry.mcpServers ?? {}) as Entries).filter(([, server]) => server.transport);
        servers[id] = { ...Object.fromEntries(added), ...servers[id] };
      }
    }
    const saved = this.hub.settings.get("projectOverrides");
    for (const id of new Set([...Object.keys(entries), ...Object.keys(saved), ...Object.keys(this.own)])) {
      const entry = safeCleanup(withoutServers(id in saved ? saved[id] : entries[id]));
      const all = present({ ...servers[id], ...(entries[id]?.mcpServers as Entries | undefined), ...this.own[id]?.servers });
      if (Object.keys(all).length) entry.mcpServers = Object.fromEntries(Object.entries(all).map(([name, server]) => [name, redacted(server)]));
      if (Object.keys(entry).length) entries[id] = entry;
      else delete entries[id];
    }
    return entries;
  }

  /** `shown`, with the older maps T3 makes from it. */
  view(): Wire {
    const entries = this.shown();
    const older = Object.entries(olderMaps).map(([map, key]) => [map, Object.fromEntries(Object.entries(entries).flatMap(([id, entry]) => (entry[key] === undefined ? [] : [[id, entry[key]]])))]);
    return { projectSettingsOverrides: entries, ...Object.fromEntries(older) };
  }

  /** Saves the project parts of a patch, as T3 merges them. Throws the name of one it can't read, saving none. */
  save(patch: Wire) {
    const shown = this.shown();
    const sent = (patch.projectSettingsOverrides ?? {}) as Record<string, Wire | null>;
    const entries = new Map(Object.entries(sent));
    if (![...entries.values()].every((entry) => entry === null || isStruct(entry))) throw new Error("projectSettingsOverrides");
    const refused = Object.values(sent).flatMap((entry) => refusedCleanup(entry?.worktreeCleanup));
    if (refused.length) throw new Error(refused.join(", "));
    for (const [map, key] of Object.entries(olderMaps)) {
      if (patch[map] !== undefined && !isStruct(patch[map])) throw new Error(map);
      for (const [id, value] of Object.entries((patch[map] ?? {}) as Wire)) {
        if (id in sent) continue;
        const { [key]: _, ...others } = entries.get(id) ?? shown[id] ?? {};
        entries.set(id, value === null ? others : { ...others, [key]: value });
      }
    }
    const single = (patch.setProjectMcpServer ?? patch.removeProjectMcpServer) as Wire | undefined;
    if (single && (typeof single.projectId !== "string" || typeof single.name !== "string" || (patch.setProjectMcpServer && !isStruct(single.server)))) {
      throw new Error(patch.setProjectMcpServer ? "setProjectMcpServer" : "removeProjectMcpServer");
    }

    const saved = { ...this.hub.settings.get("projectOverrides") };
    for (const [id, entry] of entries) {
      const next = withoutServers(entry);
      // T3 clients from before per-project agents leave these out without meaning to clear them.
      if (entry && !("providerInstances" in entry) && shown[id]?.providerInstances) next.providerInstances = shown[id].providerInstances;
      // Also what was filled in from a VM's own.
      saved[id] = Object.keys(next).length ? safeCleanup(next) : null;
      const before = (shown[id]?.mcpServers ?? {}) as Entries;
      const after = (entry?.mcpServers ?? {}) as Entries;
      const changed = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((name) => !isDeepStrictEqual(before[name], after[name]));
      if (changed.length) this.change(id, Object.fromEntries(changed.map((name) => [name, after[name] ?? null])));
    }
    this.hub.settings.set("projectOverrides", saved);
    if (single) {
      const { projectId, name, server } = single as { projectId: string; name: string; server?: Wire };
      const eager = this.own[projectId]?.servers[name]?.eager;
      // One saved without its startup choice keeps it.
      this.change(projectId, { [name]: server?.transport && server.eager === undefined && eager !== undefined ? { ...server, eager } : (server ?? null) });
    }
  }

  private change(projectId: string, servers: OwnServers["servers"]) {
    const before = this.own[projectId]?.servers ?? {};
    const next = Object.fromEntries(Object.entries(servers).map(([name, server]) => [name, server && restored(server, name, before)]));
    this.own[projectId] = { servers: { ...before, ...next }, sent: [] };
    this.persist();
  }

  private persist() {
    this.secrets.set(serversSecret, Object.keys(this.own).length ? JSON.stringify(this.own) : null);
  }

  private holds(vmId: string, projectId: string) {
    const project = this.hub.store.project(projectId);
    return project ? project.vms.some((entry) => entry.vmId === vmId && entry.checkoutPath) : this.hub.workspaceRoot(vmId, projectId) !== undefined;
  }

  /**
   * The entries a VM lacks, for the projects it holds: T3 removes those of any other project as it starts. Those of
   * `unsure` projects are among them whatever the VM reports. Call `delivered` with the projects whose entry it took.
   */
  missing(vmId: string, unsure?: Set<string>): { entries: Record<string, Wire | null>; delivered: (projectIds: string[]) => void } | undefined {
    const reported = this.hub.nativeConfig(vmId)?.settings;
    if (!reported || !("projectSettingsOverrides" in reported)) return;
    const saved = this.hub.settings.get("projectOverrides");
    const entries: Record<string, Wire | null> = {};
    const sent: [string, OwnServers][] = [];
    for (const id of new Set([...Object.keys(saved), ...Object.keys(this.own)])) {
      if (!this.holds(vmId, id)) continue;
      const current = (reported.projectSettingsOverrides as Entries)[id];
      const own = this.own[id];
      // T3 drops a setting it does not have, which would then never match. Each is also a setting for all projects, by
      // the same name, but for the agents'. T3 leaves the thread mode out while it is unset.
      const known = ([key]: [string, unknown]) => key === "providerInstances" || key === "defaultThreadEnvMode" || key in reported;
      const entry = safeCleanup(id in saved ? Object.fromEntries(Object.entries(withoutServers(saved[id])).filter(known)) : withoutServers(current));
      // One missing although it was sent is on a VM restored from an earlier backup.
      const hasServers = !own || (own.sent.includes(vmId) && Object.keys(present(own.servers)).every((name) => name in ((current?.mcpServers ?? {}) as Entries)));
      if (!unsure?.has(id) && isDeepStrictEqual(entry, withoutServers(current)) && hasServers) continue;
      const servers = present({ ...(current?.mcpServers as Entries | undefined), ...own?.servers });
      if (Object.keys(servers).length) entry.mcpServers = servers;
      const empty = !Object.keys(entry).length;
      // Left out, T3 keeps those it has.
      if (!entry.providerInstances && withoutServers(current).providerInstances) entry.providerInstances = {};
      entries[id] = empty ? null : entry;
      if (own) sent.push([id, own]);
    }
    if (!Object.keys(entries).length) return;
    const delivered = (projectIds: string[]) => {
      // One changed meanwhile is another object, which this VM still lacks.
      const current = sent.filter(([id, own]) => projectIds.includes(id) && this.own[id] === own && !own.sent.includes(vmId));
      for (const [id, own] of current) {
        own.sent.push(vmId);
        // Removed everywhere, so an agent may set up one by that name again.
        if (this.hub.store.vms().every((vm) => vm.state === "gone" || own.sent.includes(vm.id) || !this.holds(vm.id, id))) own.servers = present(own.servers);
      }
      if (current.length) this.persist();
    };
    return { entries, delivered };
  }

  /** Whether a VM's T3 has other worktree cleanup rules for one of its projects than clients see. */
  lacksCleanup(vmId: string) {
    const current = (this.hub.nativeConfig(vmId)?.settings?.projectSettingsOverrides ?? {}) as Entries;
    return Object.entries(this.missing(vmId)?.entries ?? {}).some(([id, entry]) => !isDeepStrictEqual(entry?.worktreeCleanup, current[id]?.worktreeCleanup));
  }

  /** Drops what was saved for a project that was removed. */
  forget(projectId: string) {
    const { [projectId]: saved, ...rest } = this.hub.settings.get("projectOverrides");
    if (saved === undefined && !this.own[projectId]) return;
    this.hub.settings.set("projectOverrides", rest);
    delete this.own[projectId];
    this.persist();
  }
}
