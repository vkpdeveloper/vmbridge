import { refusal } from "./capabilities.ts";
import type { Hub } from "./hub.ts";
import { str, type Wire } from "./types.ts";

/**
 * Why a thread's group cannot change, or undefined when it can. T3 has no list of groups: each thread carries its own
 * copy of its group's ID, name and icon, and clients send one `thread.group.set` per thread, so a group's threads can
 * be on any VMs. VM Bridge holds the command (see `isHeldCommand`) and answers before the VM does, so it checks here
 * what T3 would refuse, against the group clients were shown.
 */
export function refusedGroupChange(hub: Hub, command: Wire): string | undefined {
  const vmId = hub.store.threadVm(String(command.threadId));
  if (!vmId) return undefined;
  const unsupported = refusal("orchestration.dispatchCommand", command, hub.nativeConfig(vmId));
  if (unsupported) return unsupported;
  const enabled = hub.settings.get("t3Settings").threadGroupsEnabled ?? hub.nativeConfig(vmId)?.settings?.threadGroupsEnabled;
  if (enabled !== true) return "Thread groups is off on this machine. Turn it on in its Settings → Labs.";
  const thread = hub.vmThreads(vmId).find((row) => row.id === command.threadId);
  if (!thread || command.expectedGroup === undefined) return undefined;
  const expected = command.expectedGroup as Wire | null;
  const group = thread.group as Wire | null | undefined;
  // By ID and name only, as T3 does: older clients drop the icon. T3's web client looks for the first sentence.
  if (str(expected?.id) === str(group?.id) && str(expected?.name) === str(group?.name)) return undefined;
  return "The thread group changed. Review its membership and try again.";
}
