import { webhookToken } from "./search.ts";
import { isSettled, isWorking, pendingTasks, str, type Projection, type Row, type Wire } from "./types.ts";

/**
 * T3's answers about threads, from what VM Bridge keeps of every VM, so reading them wakes none. They follow T3's
 * `listThreads` and `readThread` (t3code apps/server/src/mcp/OrchestratorMcpService.ts) at 0.1.17. The rows are as clients
 * see them, with VM Bridge's paths and environment ID.
 */

/** T3's own limit on an answer. Claude Code writes a larger one to a file instead of showing it. */
const answerBytes = 30_000;
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

/** A number a tool was called with, within its limits. A VM sent it, so it can be anything. */
export const between = (value: unknown, fallback: number, least: number, most: number) =>
  typeof value === "number" && Number.isSafeInteger(value) ? Math.min(most, Math.max(least, value)) : fallback;

export const threadLink = (bridgeId: string, threadId: string) => `<t3-thread://v2/${bridgeId}/${encodeURIComponent(threadId)}>`;

const time = (value: unknown) => (typeof value === "string" ? Date.parse(value) : null);

function status(row: Row) {
  if (row.activityRunStatus != null) return row.activityRunStatus;
  return row.status !== "failed" && !isWorking(row) && !isSettled(row) ? "waiting" : row.status;
}

function isSnoozed(row: Row, now: number) {
  const until = time(row.snoozedUntil);
  if (until === null || until <= now || Number(row.pendingGuestMessageCount ?? 0) > 0) return false;
  const at = time(row.snoozedAt);
  const request = row.pendingRuntimeRequest as Wire | null | undefined;
  if (request && (request.kind !== "user_input" || at === null || time(request.createdAt)! > at)) return false;
  const completed = time(row.latestRunCompletedAt);
  return !(row.status === "failed" && (at === null || (completed !== null && completed > at)));
}

function listed(row: Row, bridgeId: string, now: number) {
  const model = (row.modelSelection ?? {}) as Wire;
  const lineage = (row.lineage ?? {}) as Wire;
  const settled = row.settledOverride === "settled";
  const snoozed = isSnoozed(row, now);
  return {
    threadId: row.id,
    projectId: row.projectId,
    title: row.title,
    link: threadLink(bridgeId, row.id),
    createdBy: row.createdBy,
    creationSource: row.creationSource,
    status: status(row),
    latestRunId: row.latestRunId ?? null,
    providerInstanceId: model.instanceId,
    model: model.model,
    runtimeMode: row.runtimeMode,
    interactionMode: row.interactionMode,
    linkedPullRequest: row.linkedPullRequest ?? null,
    settled,
    settledAt: settled ? (row.settledAt ?? null) : null,
    snoozed,
    snoozedUntil: snoozed ? row.snoozedUntil : null,
    pinned: row.pinnedAt != null,
    blockedOnThreadWait: row.blockedOnThreadWait === true,
    pendingBackgroundTasks: pendingTasks(row),
    waitingForInput: row.pendingRuntimeRequest != null,
    parentThreadId: lineage.parentThreadId ?? null,
    relationshipToParent: lineage.relationshipToParent ?? null,
    ...(lineage.relationshipToParent === "subagent" && row.creationSource === "provider" && { readOnly: true }),
    ...(row.archivedAt != null && { archivedAt: row.archivedAt }),
    itemCount: row.visibleItemCount ?? 0,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** `t3_thread_list`: the newest first, by the filters T3 has. */
export function listThreads(rows: Row[], args: Wire, bridgeId: string) {
  const now = Date.now();
  const title = str(args.titleContains)?.normalize("NFC").toLocaleLowerCase();
  const statuses = Array.isArray(args.statuses) && args.statuses.length ? args.statuses : null;
  const found = rows
    .map((row) => listed(row, bridgeId, now))
    .filter(
      (row) =>
        (!statuses || statuses.includes(row.status)) &&
        (typeof args.settled !== "boolean" || row.settled === args.settled) &&
        (typeof args.snoozed !== "boolean" || row.snoozed === args.snoozed) &&
        (args.includeSubagents !== false || row.relationshipToParent !== "subagent") &&
        (!title || String(row.title).normalize("NFC").toLocaleLowerCase().includes(title)),
    )
    .sort((left, right) => String(right.updatedAt).localeCompare(String(left.updatedAt)));
  const cursor = between(args.cursor, 0, 0, Number.MAX_SAFE_INTEGER);
  const threads: typeof found = [];
  let size = 0;
  for (const row of found.slice(cursor, cursor + between(args.limit, 10, 1, 100))) {
    size += bytes(row);
    if (threads.length && size > answerBytes) break;
    threads.push(row);
  }
  const next = cursor + threads.length;
  return { projectId: str(args.projectId) ?? null, currentThreadId: null, threads, nextCursor: next < found.length ? next : null, total: found.length };
}

const conversation = new Set(["user_message", "assistant_message", "proposed_plan"]);
const lines = (...parts: unknown[]) => parts.filter((part) => typeof part === "string" && part).join("\n");

/** An item's text as T3 gives it to agents. Null for the kinds only a VM's T3 can put in words. */
function itemText(item: Wire, message: Wire | undefined): string | null {
  switch (item.type) {
    case "user_message":
    case "assistant_message":
      return str(item.text) || (str(message?.text) ?? "");
    case "reasoning":
      return str(item.text) ?? null;
    case "proposed_plan":
      return str(item.markdown) ?? null;
    case "command_execution":
      return lines(`$ ${str(item.input) ?? ""}`, item.output);
    case "file_change":
      return lines(item.fileName, item.diffStr ?? item.newStr);
    case "system_notice":
      return str(item.message) ?? null;
    case "error":
      return str((item.failure as Wire | undefined)?.message) ?? null;
    case "subagent":
      return str(item.result) ?? str(item.progress) ?? str(item.prompt) ?? null;
    default:
      return null;
  }
}

/** `t3_thread_read` of a thread whose VM is asleep, from its saved copy. */
export function readSaved(projection: Projection, row: Row, args: Wire, bridgeId: string) {
  const after = typeof args.afterPosition === "number" ? args.afterPosition : undefined;
  const before = typeof args.beforePosition === "number" ? args.beforePosition : undefined;
  const itemId = str(args.itemId);
  const newestFirst = before !== undefined || after === undefined;
  const limit = between(args.limit, 10, 1, 100);
  const visible = ((projection.visibleTurnItems ?? []) as Wire[])
    .map((entry, position) => ({ entry, position, item: (entry.item ?? {}) as Wire }))
    .filter(({ entry, item }) => (itemId ? entry.sourceItemId === itemId : args.view === "activity" || conversation.has(String(item.type))));
  const within = visible.filter(({ position }) => position > (after ?? -1) && position < (before ?? Infinity));
  const page = newestFirst ? within.slice(-limit) : within.slice(0, limit);

  const messages = new Map(((projection.messages ?? []) as Wire[]).map((message) => [message.id, message]));
  const offset = itemId ? between(args.textOffset, 0, 0, Number.MAX_SAFE_INTEGER) : 0;
  const shown = ({ entry, position, item }: (typeof page)[number], most: number) => {
    const message = messages.get(item.messageId);
    const text = itemText(item, message)?.replace(webhookToken, "$1[withheld]") ?? null;
    const end = offset + most;
    const textTruncated = text !== null && text.length > end;
    return {
      position,
      visibility: entry.visibility,
      sourceThreadId: entry.sourceThreadId,
      itemId: entry.sourceItemId,
      runId: item.runId ?? null,
      messageId: conversation.has(String(item.type)) ? (item.messageId ?? null) : null,
      createdBy: message?.createdBy ?? null,
      creationSource: message?.creationSource ?? null,
      type: item.type,
      status: item.status,
      title: item.title ?? null,
      text: text === null ? null : text.slice(offset, end),
      textTruncated,
      ...(textTruncated && { nextTextOffset: end }),
      updatedAt: item.updatedAt,
    };
  };
  const most = between(args.maxCharsPerItem, 500, 1, 20_000);
  const items: ReturnType<typeof shown>[] = [];
  let left = answerBytes;
  for (const entry of newestFirst ? page.toReversed() : page) {
    let item = shown(entry, most);
    // The first always goes, cut down to fit: without one, reading on would never get past it.
    for (let cut = most; !items.length && cut > 1 && bytes(item) > answerBytes; ) item = shown(entry, (cut = Math.floor(cut / 2)));
    left -= bytes(item);
    if (items.length && left < 0) break;
    items.push(item);
  }
  if (newestFirst) items.reverse();
  const first = items[0]?.position;
  const last = items.at(-1)?.position;
  const earlier = first !== undefined && visible.some(({ position }) => position < first);

  const runs = ((projection.runs ?? []) as Wire[]).toSorted((left, right) => Number(right.ordinal) - Number(left.ordinal));
  const opening = after === undefined && before === undefined && !itemId;
  const thread = projection.thread ?? row;
  return {
    thread: {
      ...listed(row, bridgeId, Date.now()),
      activeRunId: row.activeRunId ?? null,
      titleRegeneration: null,
      branch: thread.branch ?? null,
      worktreePath: thread.worktreePath ?? null,
      runCount: runs.length,
      itemCount: projection.visibleTurnItems?.length ?? 0,
      pendingRequestCount: row.pendingRuntimeRequest == null ? 0 : 1,
      archived: row.archivedAt != null,
    },
    recentRuns: runs.slice(0, between(args.runLimit, opening ? 1 : 0, 0, 50)).map((run) => {
      const model = (run.modelSelection ?? {}) as Wire;
      return {
        runId: run.id,
        ordinal: run.ordinal,
        status: run.status,
        providerInstanceId: model.instanceId,
        model: model.model,
        requestedAt: run.requestedAt,
        startedAt: run.startedAt ?? null,
        completedAt: run.completedAt ?? null,
      };
    }),
    items,
    nextPosition: last ?? null,
    hasMore: last !== undefined && visible.some(({ position }) => position > last),
    ...(earlier && { earlierPosition: first }),
    ...(items.some((item) => item.textTruncated) && {
      note: "Some items are cut off (`textTruncated`). For the rest, raise `maxCharsPerItem`, or read again with that `itemId` and `textOffset=nextTextOffset`.",
    }),
  };
}

/** `t3_thread_wait` for a thread whose VM is asleep, so nothing runs in it. */
export function savedOutcome(projection: Projection | null, row: Row, runId: string | undefined) {
  const runs = ((projection?.runs ?? []) as Wire[]).toSorted((left, right) => Number(left.ordinal) - Number(right.ordinal));
  const waited = runId ? runs.findIndex((run) => run.id === runId) : runs.length - 1;
  const run = runs[waited];
  if (!run) return { threadId: row.id, runId: row.latestRunId ?? null, status: status(row), timedOut: false };
  // The thread's own background work wakes it with a message of T3's, and the run that starts holds the answer. A message
  // of an agent or a person asked for something else.
  const messages = new Map(((projection?.messages ?? []) as Wire[]).map((message) => [message.id, message]));
  let answer = run;
  for (const later of runs.slice(waited + 1)) {
    if (messages.get(later.userMessageId)?.createdBy !== "system") break;
    answer = later;
  }
  return { threadId: row.id, runId: run.id, status: run.status, timedOut: false, resultRun: { runId: answer.id, status: answer.status } };
}
