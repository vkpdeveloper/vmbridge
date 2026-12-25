// T3's storage cleanup, which each VM's T3 does for its own disk, shown to clients as one.
import type { Wire } from "./types.ts";

/**
 * The worktree cleanup rules VM Bridge does not offer, of those a patch switches on. VM Bridge keeps a worktree with
 * commits that are on no remote, or files never added to Git. T3 deletes such a worktree under these.
 */
export function refusedRules(rules: unknown): string[] {
  const { worktreeOnDelete, worktreeAfterDays, worktreeSettledAfterDays, worktreeKeepWhen } = (rules ?? {}) as Wire;
  return [
    ...(worktreeOnDelete === true ? ["worktreeOnDelete"] : []),
    ...(typeof worktreeAfterDays === "number" ? ["worktreeAfterDays"] : []),
    ...(typeof worktreeSettledAfterDays === "number" ? ["worktreeSettledAfterDays"] : []),
    ...(worktreeKeepWhen === "tracked-changes" ? ["worktreeKeepWhen"] : []),
  ];
}

/** The refused rules in a value of T3's `worktreeCleanup`, which only has its own when custom. */
export const refusedCleanup = (cleanup: unknown) => refusedRules((cleanup as Wire | null | undefined)?.rules);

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
