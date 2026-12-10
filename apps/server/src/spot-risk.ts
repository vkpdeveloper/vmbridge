import type { SpotCapacity, SpotRisk } from "@vmbridge/contracts";

/** How far back VM Bridge looks at what the provider did to a spot VM. */
export const spotRiskWindowMs = 7 * 24 * 3_600_000;
const hourMs = 3_600_000;

export interface SpotHistory {
  /** When the provider took the VM's machine back, or warned it would, within the window. */
  reclaims: number[];
  /** When the provider had no machine to start the VM, within the window. */
  noCapacity: number[];
  /** How long the VM was awake within the window. */
  awakeMs: number;
}

const times = (count: number) => (count === 1 ? "once" : count === 2 ? "twice" : `${count} times`);

function every(ms: number) {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  return minutes < 90 ? `${minutes} min` : `${Math.round(minutes / 60)} h`;
}

/**
 * How likely the provider is to take a spot VM back, from what VM Bridge saw it do in the last week and how AWS rates its
 * spot capacity for the machine. Taken back at least once every 4 hours awake, or twice in a day, is high, as is
 * failing to start three times. Any reclaim or failed start, or a zone with less capacity than another, is medium.
 * Null when there is nothing to go on: not a spot VM, or one VM Bridge knows nothing about yet.
 */
export function spotRisk(history: SpotHistory, capacity: SpotCapacity | null, now = Date.now()): SpotRisk | null {
  const { reclaims, noCapacity, awakeMs } = history;
  if (!capacity && !reclaims.length && !noCapacity.length) return null;
  const reasons: string[] = [];
  const lastDay = reclaims.filter((at) => at > now - 24 * hourMs).length;
  // An hour at least, so reclaims minutes after a start do not read as one a minute.
  const perAwakeMs = reclaims.length ? Math.max(awakeMs / reclaims.length, hourMs) : null;
  if (perAwakeMs !== null) reasons.push(`AWS took it back ${times(reclaims.length)} in the last 7 days, about once every ${every(perAwakeMs)} awake.`);
  if (noCapacity.length) reasons.push(`AWS had no capacity to start it ${times(noCapacity.length)} in the last 7 days.`);
  const crowded = capacity !== null && capacity.best.score > capacity.score;
  if (crowded) {
    reasons.push(`AWS rates its spot capacity for this instance type lower in ${capacity.zone} (${capacity.score} of 10) than in ${capacity.best.zone} (${capacity.best.score} of 10).`);
  }
  const high = (perAwakeMs !== null && perAwakeMs <= 4 * hourMs) || lastDay >= 2 || noCapacity.length >= 3;
  const medium = reclaims.length > 0 || noCapacity.length > 0 || crowded;
  return { level: high ? "high" : medium ? "medium" : "low", reasons };
}
