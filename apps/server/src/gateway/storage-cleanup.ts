// T3's storage cleanup, which each VM's T3 does for its own disk, shown to clients as one.
import type { Wire } from "./types.ts";

/**
 * The worktree cleanup rules VM Bridge does not offer, each with its value when off. VM Bridge keeps a worktree with
 * commits that are on no remote, or files never added to Git. T3 deletes such a worktree under these. The start script
 * on a VM turns them off too (see `cleanupOffScript` in vm/runtime.ts).
 */
export const refusedRuleOff = { worktreeOnDelete: false, worktreeAfterDays: null, worktreeSettledAfterDays: null, worktreeKeepWhen: "uncommitted-changes" };
type RefusedRule = keyof typeof refusedRuleOff;

/**
 * Those of the refused rules that `rules` has on. "any-local-files" keeps more than VM Bridge asks for. A keep rule only
 * a newer T3 knows may keep less, so it counts as refused.
 */
export function refusedRules(rules: unknown): RefusedRule[] {
  const values = (rules ?? {}) as Wire;
  return (Object.keys(refusedRuleOff) as RefusedRule[]).filter((rule) => {
    const value = values[rule] ?? refusedRuleOff[rule];
    return value !== refusedRuleOff[rule] && value !== "any-local-files";
  });
}

const off = (rules: unknown): Wire => Object.fromEntries(refusedRules(rules).map((rule) => [rule, refusedRuleOff[rule]]));

/** The refused rules in a value of T3's `worktreeCleanup`, which only has its own when custom. */
export const refusedCleanup = (cleanup: unknown) => refusedRules((cleanup as Wire | null | undefined)?.rules);

/** T3 settings, for every project or one, with the refused rules off. The same object when none is on. */
export function safeCleanup(settings: Wire): Wire {
  const next = { ...settings };
  if (refusedRules(settings.storageCleanup).length) next.storageCleanup = { ...(settings.storageCleanup as Wire), ...off(settings.storageCleanup) };
  if (refusedCleanup(settings.worktreeCleanup).length) {
    const { rules, ...cleanup } = settings.worktreeCleanup as Wire;
    next.worktreeCleanup = { ...cleanup, rules: { ...(rules as Wire), ...off(rules) } };
  }
  return next.storageCleanup === settings.storageCleanup && next.worktreeCleanup === settings.worktreeCleanup ? settings : next;
}

/**
 * The patch that turns the refused rules off on a VM whose T3 reports `reported`, or undefined when none is on. Made
 * only of what the VM reports, so that nothing saved in VM Bridge can make its T3 refuse it. T3 also keeps the rules of
 * projects it deleted, for their worktrees, so every entry counts.
 */
export function cleanupOff(reported: Wire | undefined): Wire | undefined {
  if (!reported) return;
  const { worktreeCleanup } = safeCleanup(reported);
  const projects = Object.entries((reported.projectSettingsOverrides ?? {}) as Record<string, Wire>).flatMap(([id, entry]) => {
    const safe = safeCleanup(entry);
    return safe === entry ? [] : [[id, safe]];
  });
  const patch = {
    ...(refusedRules(reported.storageCleanup).length ? { storageCleanup: off(reported.storageCleanup) } : {}),
    ...(worktreeCleanup !== reported.worktreeCleanup ? { worktreeCleanup } : {}),
    ...(projects.length ? { projectSettingsOverrides: Object.fromEntries(projects) as Wire } : {}),
  };
  return Object.keys(patch).length ? patch : undefined;
}

/**
 * A patch for a VM whose T3 reports `reported`, with every refused rule off in it when it can change what is cleaned up.
 * T3 cleans up at each change, and something in the VM may have turned one on that it has not reported yet: together
 * with a rule in the patch, it would delete work before `cleanupOff` gets there. Comes first, for a patch sent in parts.
 */
export function withRulesOff(patch: Wire, reported: Wire = {}): Wire {
  const current = reported.storageCleanup as Wire | undefined;
  if (!current || !["storageCleanup", "worktreeCleanup", "projectSettingsOverrides"].some((key) => key in patch)) return patch;
  const strict = current.worktreeKeepWhen === "any-local-files" ? { worktreeKeepWhen: "any-local-files" } : {};
  // An older T3 may not have all of them, and would never report the one it lacks.
  const rules = Object.fromEntries(Object.entries({ ...refusedRuleOff, ...strict }).filter(([rule]) => rule in current));
  const cleanup = patch.worktreeCleanup as Wire | null | undefined;
  return {
    storageCleanup: { ...rules, ...(patch.storageCleanup as Wire | undefined) },
    ...(cleanup?.rules ? { worktreeCleanup: { ...cleanup, rules: { ...rules, ...(cleanup.rules as Wire) } } } : {}),
    ...Object.fromEntries(Object.entries(patch).filter(([key]) => key !== "storageCleanup" && !(key === "worktreeCleanup" && cleanup?.rules))),
  };
}

/** A settings patch in the parts T3 can refuse one of: each setting, and each project's. */
export const settingParts = (patch: Wire): Wire[] =>
  Object.entries(patch).flatMap(([key, value]) =>
    key === "projectSettingsOverrides" ? Object.entries(value as Wire).map(([id, entry]) => ({ [key]: { [id]: entry } })) : [{ [key]: value }],
  );

/** A line of a report about a whole VM. */
export const vmEntry = (outcome: "kept" | "failed", reason: string): Wire => ({
  kind: "worktree", outcome, reason, path: null, projectPath: null, threadId: null, threadTitle: null, bytes: null, files: null,
});

const sum = (values: unknown[]) => values.reduce<number>((total, value) => total + (typeof value === "number" ? value : 0), 0);

/** One report of what several VMs cleaned up, with `extra` lines. Null while none ever did. */
export function mergeReports(reports: Wire[], extra: Wire[] = []): Wire | null {
  if (!reports.length && !extra.length) return null;
  const now = new Date().toISOString();
  const times = (key: string) => reports.map((report) => String(report[key])).sort();
  const count = (outcome: string) => sum(reports.map((report) => (report.counts as Wire | undefined)?.[outcome])) + extra.filter((entry) => entry.outcome === outcome).length;
  return {
    trigger: reports.some((report) => report.trigger === "automatic") ? "automatic" : "manual",
    startedAt: times("startedAt")[0] ?? now,
    finishedAt: times("finishedAt").at(-1) ?? now,
    entries: [...reports.flatMap((report) => report.entries as Wire[]), ...extra],
    counts: { removed: count("removed"), kept: count("kept"), failed: count("failed") },
    omittedCount: sum(reports.map((report) => report.omittedCount)),
    bytesFreed: sum(reports.map((report) => report.bytesFreed)),
  };
}
