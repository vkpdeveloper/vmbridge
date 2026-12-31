import { mayHold, ownVm } from "../placement.ts";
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
export async function summariesElsewhere(hub: Hub, payload: Wire, signal: AbortSignal) {
  // Linear and Jira have a team for each project, which can be in another workspace than another project's of that name.
  if (hub.issueTrackers.shares(payload.tracker)) return;
  const { store, fleet } = hub;
  const project = store.project(str(payload.projectId) ?? "");
  const owner = project && hub.routeOrNull({ projectId: project.id });
  if (!project || (owner && fleet.backend(owner))) return;
  const rules = hub.settings.get("repoRules");
  // A thread can link an issue of another repository than its project's, which has a rule of its own.
  const linked = `https://${str(payload.host) ?? hostOf(project.url)}/${str(payload.scope)}`;
  const repositories = ownVm(rules, linked) ? [project.url, linked] : [project.url];
  const keys = Array.isArray(payload.keys) ? payload.keys : [];
  const found = new Map<unknown, Wire>();
  for (const vmId of fleet.connected()) {
    // T3 leaves out issues its sign-in cannot see, which another VM's may.
    const missing = keys.filter((key) => !found.has(key));
    if (!missing.length || signal.aborted) break;
    const backend = fleet.backend(vmId);
    const own = store.vmOwn(vmId);
    if (!backend || refusal(tag, payload, hub.nativeConfig(vmId)) || !repositories.every((url) => mayHold(rules, url, own))) continue;
    const reader = hub
      .projects()
      .find(({ url, vms }) => hostOf(url) === hostOf(project.url) && vms.some((vm) => vm.vmId === vmId && vm.checkoutPath && !vm.distrusted));
    if (!reader) continue;
    // One at a time, as every read counts against the host's limits, and not for long, as clients wait.
    const request = hub.into({ ...payload, projectId: reader.id, keys: missing }, vmId);
    const issues = await backend.call<Wire[]>(tag, request, 10_000, signal).catch(() => []);
    for (const issue of hub.out(issues, vmId) as Wire[]) found.set(issue.key, issue);
  }
  return found.size ? [...found.values()] : undefined;
}
