// Where new threads of one T3 project go, when the user picked a VM or a provider for it (Settings, Repositories). It wins
// over the repository's rule for those, and never over what keeps repositories apart: a VM the project may not go on now
// counts as not picked.
import type { ProjectRoute, ProjectRule } from "@vmbridge/contracts";
import type { Fleet } from "./fleet.ts";
import type { Hub } from "./gateway/hub.ts";
import { projectIcon } from "./gateway/icons.ts";
import { mayHold, ownVm } from "./placement.ts";
import { hasSize, isProvider, providers } from "./providers/index.ts";
import type { Settings } from "./settings.ts";
import type { ProjectRow, Store, VmRow } from "./store.ts";

export class ProjectRules {
  constructor(
    private readonly store: Store,
    private readonly settings: Settings,
    private readonly fleet: Fleet,
  ) {}

  private saved(projectId: string): ProjectRule | undefined {
    return this.settings.get("projectRules")[projectId];
  }

  /** The VM picked for a project, while it can take new threads of it. */
  vm(project: ProjectRow): VmRow | null {
    const rule = this.saved(project.id);
    const vm = rule && "vmId" in rule ? this.store.vm(rule.vmId) : null;
    return vm && !this.refusal(project, vm) ? vm : null;
  }

  /** The provider and size picked for a repository's project. One on a provider that was removed since counts for nothing. */
  machine(url: string) {
    const rules = this.settings.get("projectRules");
    // Most have none, and this is asked for every repository.
    if (!Object.keys(rules).length) return;
    const project = this.store.projects().find((entry) => entry.url === url);
    const rule = project && rules[project.id];
    return rule && "provider" in rule && this.settings.get("providers").includes(rule.provider) ? rule : undefined;
  }

  /** Why no project can be put on a VM. One that is moving to another provider keeps its ID, so it can. */
  private closed(vm: VmRow): string | null {
    if (vm.state === "gone") return `${vm.name} no longer exists.`;
    if (!vm.sandboxId) return `${vm.name} was not created yet.`;
    if (vm.distrustedAt !== null) return `${vm.name} is marked as not trusted.`;
    if (vm.own?.thread || this.fleet.temporary(vm.id)) return `${vm.name} was made for one thread or command.`;
    return vm.movedTo || this.store.moveWith(vm.id)?.newVmId === vm.id ? this.fleet.reserved(vm.id) : null;
  }

  /** Why new threads of a project cannot go on a VM. Null when they can. */
  private refusal(project: ProjectRow, vm: VmRow, closed = this.closed(vm), rules = this.settings.get("repoRules"), scripted?: (project: ProjectRow) => boolean): string | null {
    if (closed) return closed;
    if (!mayHold(rules, project.url, vm.own)) return ownVm(rules, project.url) ? `${project.title} needs VMs of its own.` : `${vm.name} is kept separate.`;
    if (project.vms.some((entry) => entry.vmId === vm.id)) return null;
    if (!this.fleet.mayShare(project, vm.id, scripted)) return `A setup script of ${project.title} or of a project on ${vm.name} needs a VM of its own.`;
    return vm.arch === "arm64" && this.fleet.cannotRunOnArm(project) ? notOnArm(project, vm) : null;
  }

  /** Saves where new threads of a project go, null for no rule of its own. Answers why when they cannot go there. */
  async save(project: ProjectRow, input: unknown): Promise<string | null> {
    let rule: ProjectRule | null = null;
    if (input !== null) {
      const { vmId, provider, size } = (input ?? {}) as Record<string, unknown>;
      if (typeof vmId === "string") {
        const vm = this.store.vm(vmId);
        if (!vm) return "This VM no longer exists.";
        if (vm.arch === "arm64") await this.fleet.readArm(project);
        const refused = this.refusal(project, vm) ?? (this.fleet.suitsCpu(project.url, vm) ? null : notOnArm(project, vm));
        if (refused) return refused;
        rule = { vmId };
      } else {
        if (!isProvider(provider)) return "Pick a VM or a provider.";
        if (!this.settings.get("providers").includes(provider)) return `Add ${providers[provider].label} in Accounts first.`;
        if (size !== null && !(typeof size === "string" && hasSize(provider, size))) return "Pick one of the provider's sizes.";
        const refused = this.fleet.cannotKeep(provider, ownVm(this.settings.get("repoRules"), project.url));
        if (refused) return refused;
        rule = { provider, size };
      }
    }
    const { [project.id]: _, ...others } = this.settings.get("projectRules");
    this.settings.set("projectRules", rule ? { ...others, [project.id]: rule } : others);
    this.fleet.emit("changed");
    return null;
  }

  /** For each project: its rule while it can be followed, and the VMs that could be picked for it. */
  routes(projects: readonly ProjectRow[]): Map<string, Pick<ProjectRoute, "rule" | "vmIds">> {
    // Read once for all: the dashboard asks for this many times a minute.
    const repoRules = this.settings.get("repoRules");
    const rules = this.settings.get("projectRules");
    const added = this.settings.get("providers");
    const vms = this.store.vms().map((vm) => ({ vm, closed: this.closed(vm) }));
    const scripts = new Set(this.store.projects().flatMap(({ id, url }) => (this.fleet.initScript(url) ? [id] : [])));
    return new Map(
      projects.map((project) => {
        const vmIds = vms.flatMap(({ vm, closed }) => (this.refusal(project, vm, closed, repoRules, ({ id }) => scripts.has(id)) ? [] : [vm.id]));
        const rule = rules[project.id];
        const followed = rule && ("vmId" in rule ? vmIds.includes(rule.vmId) : added.includes(rule.provider));
        return [project.id, { rule: followed ? rule : null, vmIds }];
      }),
    );
  }
}

const notOnArm = (project: ProjectRow, vm: VmRow) => `${vm.name} has an ARM CPU, which ${project.title} was not shown to run on.`;

export function forgetProjectRule(settings: Settings, projectId: string) {
  const { [projectId]: rule, ...others } = settings.get("projectRules");
  if (rule) settings.set("projectRules", others);
}

/** Every project T3 clients see, with where its new threads go. One VM Bridge has no repository for is only where it was made. */
export function projectRoutes(hub: Hub): ProjectRoute[] {
  const { store, fleet } = hub;
  const routes = fleet.projectRules.routes(store.projects());
  const vms = store.vms().filter((vm) => vm.state !== "gone");
  return (hub.shell().projects ?? []).map((row) => {
    const title = String(row.title ?? "Untitled");
    const route = routes.get(row.id) ?? { rule: null, vmIds: vms.filter((vm) => hub.workspaceRoot(vm.id, row.id) !== undefined).map((vm) => vm.id) };
    return { id: row.id, title, icon: projectIcon(row.id, title, row.projectIcon, hub.icons.get(row.id)), local: !routes.has(row.id), ...route };
  });
}
