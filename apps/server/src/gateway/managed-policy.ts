import { fleetSettingKeys } from "./fleet-settings.ts";
import type { ServerConfig } from "./types.ts";

/** Settings VM Bridge saves in ways of their own, and the older forms T3 reports some in beside the ones clients write. */
const savedElsewhere = new Set([
  "providerInstances",
  "mcpServers",
  "eagerMcpServers",
  "codexMcpToolApprovals",
  "agentFeedback",
  "environmentName",
  "projectSettingsOverrides",
  "projectScriptOverrides",
  "projectAutoPullOverrides",
  "projectAgentBrowserAccessOverrides",
  "compactIdleThreads",
  "automaticGitFetchInterval",
  "providerHealthRefreshInterval",
  "backgroundActivityProfile",
]);

/**
 * T3's way of saying who manages an environment. Its clients show each locked setting switched off, with "Managed by
 * VM Bridge", rather than let someone change it and refuse to save. Locked is every setting a VM's T3 has that VM
 * Bridge does not save, and the parts of the cleanup it refuses (see `refusedRules`).
 */
export function managedPolicy(configs: ServerConfig[]) {
  const reported = new Set(configs.flatMap((config) => Object.keys(config.settings ?? {})));
  const locked = [...reported].filter((key) => !fleetSettingKeys.has(key) && !savedElsewhere.has(key));
  if (reported.has("storageCleanup")) locked.push("storageCleanup.worktreeOnDelete", "storageCleanup.worktreeAfterDays", "storageCleanup.worktreeSettledAfterDays");
  if (!configs.every((config) => config.settings && "eagerMcpServers" in config.settings)) locked.push("eagerMcpServers");
  return { organization: "VM Bridge", lockedSettings: locked };
}
