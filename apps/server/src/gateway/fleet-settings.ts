import { isDeepStrictEqual } from "node:util";
import { refusedCleanup, refusedRules } from "./storage-cleanup.ts";
import type { ServerConfig, Wire } from "./types.ts";

/**
 * T3 settings that VM Bridge saves from T3's settings screen and sets on every VM, so they apply whichever VM runs a
 * thread. T3 deep-merges each (`applyServerSettingsPatch` in T3 Code) but those in `replacedKeys` and `entryKeys`, so
 * merging and resending them is exact. Left out: credentials and providers, paths and lifecycle VM Bridge manages,
 * settings for the machine's own devices and speech, and access.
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
  "disabledSkills",
  "favorites",
  "providerModelPreferences",
  // Agent updates. VM Bridge installs them itself: see `ownSettings`.
  "enableProviderUpdateChecks",
  "autoUpdateProviders",
  // Disk space on each VM. VM Bridge refuses some rules: see `refusedRules`.
  "storageCleanup",
  "worktreeCleanup",
  // Background work on each VM, and the usage page.
  "backgroundActivity",
  "usagePriceOverrides",
  "usageModelAliases",
  "githubStarPromptDismissed",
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

/** Structs T3 replaces whole: what the new value leaves out is gone, such as the last model's options. */
const replacedKeys = new Set([
  "defaultModelSelection",
  "fallbackModelSelection",
  "textGenerationModelSelection",
  "sourceControlWriterModelSelection",
  "reviewGuideModelSelection",
  "providerModelPreferences",
  "backgroundActivity",
  "worktreeCleanup",
]);

/** Settings T3 stores in another form than it was sent, which `Hub.sendFleetSettings` then saves. */
export const reshapedKeys = ["backgroundActivity", "worktreeCleanup"];

/** Records T3 merges by entry: one sent replaces the entry whole, and null removes it. Saved with their nulls, to resend. */
const entryKeys = new Set(["usagePriceOverrides", "usageModelAliases"]);

/** Settings that are on or off, none of which every T3 release has. */
const switches = ["mcpGatewayEnabled", "backgroundCompactionEnabled", "deleteOldToolCalls", "threadGroupsEnabled"];

/**
 * Saved settings that not every T3 release a VM may run has: T3 can be set to an older version, T3 after v0.1.17 has no
 * `mcpGatewayEnabled`, and `deleteOldToolCalls` is newer than v0.1.17. Listed by name because T3 leaves out some
 * settings it does have while they are unset, such as `idleCompaction`.
 */
const unevenSettings = new Set([
  ...switches,
  "disabledSkills",
  "favorites",
  "providerModelPreferences",
  "backgroundActivity",
  "usagePriceOverrides",
  "usageModelAliases",
  "githubStarPromptDismissed",
  "enableProviderUpdateChecks",
  "storageCleanup",
  "worktreeCleanup",
]);

/**
 * Saved settings VM Bridge acts on itself, so no VM gets them. T3 installs agent updates while no agent works, which is
 * when VM Bridge puts the VM to sleep and would cut the install off: see `Hub.updateIdleAgents`.
 */
const ownSettings = new Set(["autoUpdateProviders"]);

/** Saved settings kept under `t3SettingsApart`, as a VM Bridge from before them would send or show them wrong. */
export const apartKeys = new Set([...entryKeys, ...ownSettings]);

/**
 * The saved settings to send a VM whose T3 reports `reported`. T3 always reports the uneven ones it has. One without
 * them would drop them, never match what is saved, and be sent them again each time it wakes.
 */
export function settingsFor(saved: Wire, reported: Wire = {}): Wire {
  return Object.fromEntries(Object.entries(saved).filter(([key]) => !ownSettings.has(key) && (!unevenSettings.has(key) || key in reported)));
}

const isStruct = (value: unknown): value is Wire => typeof value === "object" && value !== null && !Array.isArray(value);

/** Structs merge key by key, anything else replaces, and `undefined` leaves a key alone. */
function deepMerge(current: Wire, patch: Wire): Wire {
  const next = { ...current };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    const existing = next[key];
    next[key] = isStruct(existing) && isStruct(value) ? deepMerge(existing, value) : value;
  }
  return next;
}

/** T3's merge of a settings patch, but keeping the nulls that remove an entry. */
export function mergeSettings(current: Wire, patch: Wire): Wire {
  const next = { ...current };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (replacedKeys.has(key)) next[key] = value;
    else if (entryKeys.has(key) && isStruct(value)) next[key] = { ...(isStruct(next[key]) ? next[key] : {}), ...value };
    else next[key] = deepMerge({ [key]: next[key] }, { [key]: value })[key];
  }
  return next;
}

/** A VM's settings with the saved ones laid over them, as T3 reports them. */
export function shownSettings(settings: Wire, saved: Wire): Wire {
  const shown = mergeSettings(settings, saved);
  for (const key of entryKeys) {
    if (isStruct(shown[key])) shown[key] = Object.fromEntries(Object.entries(shown[key]).filter(([, entry]) => entry !== null));
  }
  if (saved.backgroundActivity) {
    // T3's older form of the same setting, which clients take over a default new one. It follows once a VM has the new one.
    for (const key of ["automaticGitFetchInterval", "providerHealthRefreshInterval", "backgroundActivityProfile"]) delete shown[key];
  }
  return shown;
}

const holds = (current: unknown, value: unknown): boolean =>
  isStruct(value) && isStruct(current) ? Object.entries(value).every(([key, entry]) => holds(current[key], entry)) : isDeepStrictEqual(current ?? null, value);

/** Whether `settings` already has every value in `patch`, so sending it would change nothing. */
export function hasSettings(settings: unknown, patch: Wire): boolean {
  if (!isStruct(settings)) return false;
  return Object.entries(patch).every(([key, value]) => {
    const current = settings[key];
    if (replacedKeys.has(key)) return isDeepStrictEqual(current ?? null, value);
    if (entryKeys.has(key) && isStruct(value)) return Object.entries(value).every(([id, entry]) => isDeepStrictEqual((isStruct(current) ? current[id] : null) ?? null, entry));
    return holds(current, value);
  });
}

/**
 * A patch with the values that may be sent in part made whole from the settings clients see now, as T3 does. Clients
 * can't read half of one, and get what was saved before any VM's T3 answers.
 */
export function completed(patch: Wire, shown: Wire): Wire {
  const next = { ...patch };
  const model = patch.textGenerationModelSelection;
  if (isStruct(model)) {
    const { instanceId, model: name } = (shown.textGenerationModelSelection ?? {}) as Wire;
    next.textGenerationModelSelection = { instanceId, model: name, ...model };
  }
  const cleanup = patch.worktreeCleanup;
  if (isStruct(cleanup) && cleanup.mode === "custom") {
    const everywhere = Object.entries({ ...(shown.storageCleanup as Wire | undefined), ...(patch.storageCleanup as Wire | undefined) }).filter(([key]) => key.startsWith("worktree"));
    const current = isStruct(shown.worktreeCleanup) ? (shown.worktreeCleanup.rules as Wire | undefined) : undefined;
    next.worktreeCleanup = { mode: "custom", rules: { ...Object.fromEntries(everywhere), ...current, ...(cleanup.rules as Wire | undefined) } };
  }
  return next;
}

interface ModelChoice extends Wire {
  provider: string;
  model: string;
}
type ModelPreferences = Record<string, { hiddenModels: string[]; modelOrder: string[] }>;

/**
 * Clients star, hide and order models by single edits, so two of them do not undo each other. Gives the patch with the
 * values its edits leave, from the settings clients see now. Throws the name of an edit it can't read.
 */
export function applyModelEdits(patch: Wire, shown: Wire): Wire {
  const { setModelFavorites, setModelsHidden, setProviderModelOrder: order, migrateModelPreferences, ...rest } = patch;
  const choices = (value: unknown, name: string, flag: string) => {
    const valid = (item: unknown): item is ModelChoice =>
      isStruct(item) && typeof item.provider === "string" && typeof item.model === "string" && typeof item[flag] === "boolean";
    if (value === undefined) return [];
    if (!Array.isArray(value) || !value.every(valid)) throw new Error(name);
    return value;
  };
  const stars = choices(setModelFavorites, "setModelFavorites", "favorite");
  const hidden = choices(setModelsHidden, "setModelsHidden", "hidden");
  // What one client kept itself before T3 kept it on the server: only for as long as nothing is saved here.
  const moved = isStruct(migrateModelPreferences) ? migrateModelPreferences : {};

  let favorites = (rest.favorites ?? shown.favorites ?? moved.favorites ?? null) as ModelChoice[] | null;
  for (const { provider, model, favorite } of stars) {
    const others = (favorites ?? []).filter((entry) => entry.provider !== provider || entry.model !== model);
    if (!favorite) favorites = others;
    else if (others.length === (favorites ?? []).length) favorites = [...others, { provider, model }];
  }
  let preferences = (rest.providerModelPreferences ?? shown.providerModelPreferences ?? moved.providerModelPreferences ?? null) as ModelPreferences | null;
  const change = (provider: string, update: Partial<ModelPreferences[string]>) => {
    preferences = { ...preferences, [provider]: { ...(preferences?.[provider] ?? { hiddenModels: [], modelOrder: [] }), ...update } };
  };
  for (const { provider, model, hidden: hide } of hidden) {
    const others = (preferences?.[provider]?.hiddenModels ?? []).filter((entry) => entry !== model);
    change(provider, { hiddenModels: hide ? [...others, model] : others });
  }
  if (order !== undefined) {
    if (!isStruct(order) || typeof order.provider !== "string" || !Array.isArray(order.modelOrder)) throw new Error("setProviderModelOrder");
    change(order.provider, { modelOrder: order.modelOrder });
  }
  return {
    ...rest,
    ...(favorites && favorites !== shown.favorites ? { favorites } : {}),
    ...(preferences && preferences !== shown.providerModelPreferences ? { providerModelPreferences: preferences } : {}),
  };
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
    if (switches.includes(key) && typeof value !== "boolean") return [key];
    if (key === "disabledAgentMcpServers" || key === "dismissedMcpSignIns") {
      return Array.isArray(value) && value.every((name) => typeof name === "string") ? [] : [key];
    }
    if (key === "storageCleanup" || key === "worktreeCleanup") {
      const refused = key === "storageCleanup" ? refusedRules(value) : refusedCleanup(value);
      if (refused.length) return refused;
    }
    if ((key === "favorites" && !Array.isArray(value)) || (key === "providerModelPreferences" && !isStruct(value))) return [key];
    const held = current[key];
    const fits = held === undefined || held === null || value === null || kind(held) === kind(value);
    return fleetSettingKeys.has(key) && fits ? [] : [key];
  });
}
