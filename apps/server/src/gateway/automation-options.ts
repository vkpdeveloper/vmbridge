import type { Relayed } from "./capabilities.ts";
import type { Wire } from "./types.ts";

/**
 * The capabilities saving an automation needs its VM's T3 to have. A client that sees them on offer sends every option
 * with each save, so only what an older T3 would not do anyway counts: that one starts a new thread for every run, or
 * goes on in the one it is given and keeps it, always queues, and runs without a gate script.
 */
export function automationOptions({ schedule, threadId, threadMode, unbindThread, sendMode, gateScript }: Wire) {
  const needs: Relayed[] = [];
  if ((schedule as Wire | undefined)?.type === "once") needs.push("oneTimeSchedules");
  if (threadMode === "fresh_session" || (threadMode === "continue" && !threadId) || (threadMode === "new_thread" && (threadId || unbindThread === true))) needs.push("scheduledTaskThreadModes");
  if (sendMode === "auto") needs.push("scheduledTaskSendMode");
  if (gateScript) needs.push("scheduledTaskGateScripts");
  return needs;
}
