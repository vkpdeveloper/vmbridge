import { mayHold } from "../placement.ts";
import { refusal } from "./capabilities.ts";
import type { Hub } from "./hub.ts";
import { str, type Wire } from "./types.ts";

const tag = "issues.summaries";
const hostOf = (url: string) => URL.parse(url)?.host;

/**
 * Linked issues of a project whose VM sleeps, read by another awake VM. T3 reads any repository on a host through any
 * of its projects there, with the sign-in for that repository, so each VM is asked through a project of its own. A
 * repository kept to VMs of its own is asked of no other. Undefined when the project's VM is awake, or none answers:
 * there is no saved copy to fall back on, as an issue changes while nobody reads it.
 */
export async function summariesElsewhere(hub: Hub, payload: Wire) {
  const { store, fleet } = hub;
  const project = store.project(str(payload.projectId) ?? "");
  const owner = project && hub.routeOrNull({ projectId: project.id });
  if (!project || (owner && fleet.backend(owner))) return;
  const rules = hub.settings.get("repoRules");
  for (const vmId of fleet.connected()) {
    const backend = fleet.backend(vmId);
    if (!backend || refusal(tag, payload, hub.nativeConfig(vmId)) || !mayHold(rules, project.url, store.vmOwn(vmId))) continue;
    const reader = hub
      .projects()
      .find(({ url, vms }) => hostOf(url) === hostOf(project.url) && vms.some((vm) => vm.vmId === vmId && vm.checkoutPath && !vm.distrusted));
    if (!reader) continue;
    // One at a time, as every read counts against the host's limits, and not for long, as clients wait.
    const found = await backend.call<Wire[]>(tag, hub.into({ ...payload, projectId: reader.id }, vmId), 10_000).catch(() => []);
    // T3 leaves out issues its sign-in cannot see, so finding none says nothing of the issues.
    if (found.length) return hub.out(found, vmId);
  }
}
