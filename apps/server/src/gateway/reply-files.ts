import { markdownLink } from "./search.ts";
import { str, type Projection, type Wire } from "./types.ts";

/** A Markdown destination as T3 reads it, on the VM. Never follow a network link or leave a folder via "..". */
function localFile(destination: string, cwd: string | undefined) {
  const href = destination.replace(/^<|>$/g, "").split(/[?#]/, 1)[0]!;
  let path: string;
  try {
    path = decodeURIComponent(href.replace(/^(?:file:\/\/|sandbox:)\//i, "/"));
  } catch {
    return;
  }
  if (!path || path.startsWith("//") || /^[a-z][\w+.-]*:|[\\\0\r\n\t]/i.test(path)) return;
  path = path.replace(/(^|\/)\.\//g, "$1");
  const local = cwd && path.startsWith(cwd + "/") ? path.slice(cwd.length + 1) : path;
  if (local.split("/").some((part) => part.startsWith("."))) return;
  if (!path.startsWith("/")) {
    if (!cwd || path.startsWith("~")) return;
    path = `${cwd}/${path}`;
  }
  // The reply is untrusted. Only collect links in the workspace or folders agents use for output.
  if (!path.startsWith("/workspace/") && !path.startsWith("/tmp/") && !path.startsWith("/mnt/data/") && !(cwd && path.startsWith(`${cwd}/`))) return;
  return path;
}

/** The latest run's finished replies, not prompts, tool arguments, or earlier turns in the saved history. */
export function replyFiles(projection: Projection, threadId: string, cwd: string | undefined, runId: string | undefined) {
  const messages = Array.isArray(projection.messages) ? (projection.messages as Wire[]) : [];
  const items = messages.length
    ? messages
    : projection.turnItems?.length
      ? projection.turnItems
      : (projection.visibleTurnItems ?? []).flatMap((row) => (row.item && (!row.sourceThreadId || row.sourceThreadId === threadId) ? [row.item as Wire] : []));
  const files = new Map<string, Wire>();
  // A reply cannot schedule an unbounded number of downloads. Start with the final answer.
  const limit = 32;
  for (let i = items.length - 1; i >= 0 && files.size < limit; i--) {
    const item = items[i]!;
    if (item.threadId && item.threadId !== threadId) continue;
    if (item.role === "user" || item.type === "user_message") break;
    if (item.role !== "assistant" && item.type !== "assistant_message") continue;
    if (item.streaming || (item.status && item.status !== "completed")) continue;
    if (runId && item.runId && item.runId !== runId) continue;
    if (Array.isArray(item.attachments)) {
      for (const attachment of item.attachments as Wire[]) {
        if (files.size >= limit) break;
        const attachmentId = str(attachment.id);
        if (!attachmentId) continue;
        const resource: Wire = { _tag: "attachment", attachmentId };
        if (attachment.type === "file") {
          resource.fileName = attachment.name;
          resource.mimeType = attachment.mimeType;
          resource.disposition = "inline";
        }
        files.set(attachmentId, resource);
      }
    }
    const text = (str(item.text) ?? "").replace(/```[\s\S]*?(?:```|$)|`[^`\n]*`/g, "");
    for (const destination of links(text)) {
      if (files.size >= limit) break;
      const path = localFile(destination, cwd);
      if (!path) continue;
      const html = /\.html?$/i.test(path) && cwd && path.startsWith(`${cwd}/`);
      const resource: Wire = { _tag: html ? "workspace-file" : "media-file", path, threadId };
      if (/\.(?:csv|tsv|txt|md|json|jsonl|xml|ya?ml|log)$/i.test(path)) resource.disposition = "attachment";
      files.set(path, resource);
    }
  }
  return [...files.values()];
}

function* links(text: string) {
  for (const match of text.matchAll(markdownLink)) yield match[2]!;
  for (const match of text.matchAll(/<(?:video|audio|source|img)\b[^>]*?\ssrc\s*=\s*(["'])(.*?)\1/gi)) yield match[2]!;
}
