import type { ServerConfig, Wire } from "./types.ts";

/**
 * T3 settings that VM Bridge saves from T3's settings screen and sets on every VM, so they apply whichever VM runs a
 * thread. Each is a plain value or struct that T3 deep-merges (`applyServerSettingsPatch` in T3 Code), so merging and
 * resending them is exact. Left out: credentials and providers, paths and lifecycle VM Bridge manages, per-project
 * overrides (each project's live on the VM that owns it), settings for the machine's own devices and speech, access,
 * and settings T3 merges in its own way.
 */
export const fleetSettingKeys = new Set([
  // Settings T3 clients copy to every connected environment as they change on one.
  "continueThreadsAfterServerUpdate",
  "sidebarAutoSettleAfterDays",
  "sidebarAutoSettleOnMerge",
  "autoResumeLimitedThreads",
  "snoozeLimitedThreads",
  "snoozePresets",
  "newWorktreesStartFromOrigin",
  "sourceControlWritingStyle",
  "textGenerationModelSelection",
  // Threads and models.
  "defaultModelSelection",
  "fallbackModelSelection",
  "defaultRuntimeMode",
  "defaultThreadEnvMode",
  "responseStreamingMode",
  "promptSuggestionsEnabled",
  "threadTitleInstructions",
  "sidebarAutoSettleKeepPullRequests",
  "idleCompaction",
  "backgroundCompactionEnabled",
  "hiddenThreadTags",
  "hideTaggedThreads",
  "threadGroupsEnabled",
  "workflowsEnabled",
  "workflowSkippedRunsKept",
  "enableAgentBrowserAccess",
  "mcpGatewayEnabled",
  "disabledAgentMcpServers",
  "dismissedMcpSignIns",
  // Source control.
  "worktreeSubmodules",
  "defaultAutoPull",
  "defaultProjectScripts",
  "branchNamingMode",
  "branchNamePrefix",
  "branchNameInstructions",
  "removeAgentCreditsOnMerge",
  "sourceControlWriterModelSelection",
  "reviewGuidesEnabled",
  "reviewGuideModelSelection",
  "reviewGuideInstructions",
  "pullRequestMergeMethod",
  // VM Bridge's own icon in T3's environment list.
  "environmentIcon",
  // Labs. On for every VM or for none: see `Hub.deletesOldToolCalls`.
  "deleteOldToolCalls",
]);

/**
 * Saved settings that not every T3 release a VM may run has: T3 can be set to an older version, T3 after v0.1.17 has no
 * `mcpGatewayEnabled`, and `deleteOldToolCalls` is newer than v0.1.17. Listed by name because T3 leaves out some
 * settings it does have while they are unset, such as `idleCompaction`. All are on or off.
 */
const unevenSettings = new Set(["mcpGatewayEnabled", "backgroundCompactionEnabled", "deleteOldToolCalls", "threadGroupsEnabled"]);

/**
 * The saved settings to send a VM whose T3 reports `reported`. T3 always reports the uneven ones it has. One without
 * them would drop them, never match what is saved, and be sent them again each time it wakes.
 */
export function settingsFor(saved: Wire, reported: Wire = {}): Wire {
  return Object.fromEntries(Object.entries(saved).filter(([key]) => !unevenSettings.has(key) || key in reported));
}

const isStruct = (value: unknown): value is Wire => typeof value === "object" && value !== null && !Array.isArray(value);

/** T3's merge: structs merge key by key, anything else replaces, and `undefined` leaves a key alone. */
export function mergeSettings(current: Wire, patch: Wire): Wire {
  const next = { ...current };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    const existing = next[key];
    next[key] = isStruct(existing) && isStruct(value) ? mergeSettings(existing, value) : value;
  }
  return next;
}

/** Whether `settings` already has every value in `patch`, so sending it would change nothing. */
export function hasSettings(settings: unknown, patch: Wire): boolean {
  if (!isStruct(settings)) return false;
  return Object.entries(patch).every(([key, value]) =>
    isStruct(value) ? hasSettings(settings[key], value) : JSON.stringify(settings[key]) === JSON.stringify(value),
  );
}

/**
 * Whether the MCP gateway is on in the T3 that reported `config`, given the T3 settings saved for the fleet. T3 v0.1.14
 * to v0.1.17, and nightlies until 23 December 2026, have the `mcpGatewayEnabled` setting and always report it. Later
 * ones removed it: their gateway is on unless a managed policy turns it off. T3 before v0.1.14 has no gateway, and
 * reports neither that setting nor `mcpServers`. Some v0.1.14 nightlies report only `mcpServers` and count as on, which
 * is harmless: their T3 answers a relayed request with 404.
 */
export function mcpGatewayOn(config: ServerConfig | undefined, saved: Wire): boolean {
  const settings = config?.settings;
  if (!settings) return false;
  if ("mcpGatewayEnabled" in settings) return settings.mcpGatewayEnabled === true && saved.mcpGatewayEnabled !== false;
  const policy = config.managedPolicy as { limits?: { mcpGateway?: boolean } } | undefined;
  return "mcpServers" in settings && policy?.limits?.mcpGateway !== false;
}

const kind = (value: unknown) => (value === null ? "null" : Array.isArray(value) ? "array" : typeof value);

/**
 * Keys in `patch` VM Bridge can't save: outside `fleetSettingKeys`, or a value of a different kind than the setting
 * holds now (`current`), which would leave clients a config they can't read. A null setting takes any value.
 */
export function refusedSettings(patch: Wire, current: Wire): string[] {
  return Object.entries(patch).flatMap(([key, value]) => {
    if (value === undefined) return [];
    // The VM `current` is from can have a T3 without them, which would let any value through.
    if (unevenSettings.has(key) && typeof value !== "boolean") return [key];
    if (key === "disabledAgentMcpServers" || key === "dismissedMcpSignIns") {
      return Array.isArray(value) && value.every((name) => typeof name === "string") ? [] : [key];
    }
    const held = current[key];
    const fits = held === undefined || held === null || value === null || kind(held) === kind(value);
    return fleetSettingKeys.has(key) && fits ? [] : [key];
  });
}
