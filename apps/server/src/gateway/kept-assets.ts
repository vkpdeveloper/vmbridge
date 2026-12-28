import { timingSafeEqual } from "node:crypto";
import type { Encryption } from "../encryption.ts";
import type { Sql } from "../sql.ts";
import type { Backend } from "../vm/backend.ts";
import { assetPrefix, maxUploadBytes, relayedAsset } from "./attachments.ts";
import { keptIconHeaders } from "./icons.ts";
import type { SmallerImages } from "./smaller-images.ts";
import { str, type Wire } from "./types.ts";

/** Stands where a VM ID goes in an asset URL. The random ID after it names one immutable copy. */
export const keptOwner = "kept";
const downloadPrefix = "download.";
// The original image route accepts only [\w.-] in a token. Even on rollback, it cannot serve a document by bare ID.
const filePrefix = "file:";
const documentSuffix = ":file";
const keepMs = 24 * 60 * 60_000;
const maxImageBytes = 10 * 1024 * 1024;
/** Durable Object SQL takes at most 2 MB in one value. */
const chunkBytes = 1024 * 1024;
const fixed = new Set(["attachment", "tool-output-image"]);
const changing = new Set(["workspace-file", "media-file", "draft-workspace-file"]);
const t3AssetUrl = /^\/api\/assets\/[\w.-]+\/([^/\\?#\s]+)$/;

interface Kept {
  id: string;
  name: string;
  contentType: string;
  disposition: string | null;
  policy: string | null;
  size: number;
  revision: string | null;
  answer: string;
}

/**
 * Keep files from completed replies and client URL requests. Playback can start after the VM sleeps.
 * The original image tables already store arbitrary bytes in ordered chunks, so old image links keep working.
 */
export class KeptAssets {
  private readonly fetching = new Map<string, { revision: string | null; result: Promise<Wire | undefined> }>();

  constructor(
    private readonly db: Sql,
    private readonly smaller: SmallerImages,
    private readonly encryption: Encryption,
    private readonly stopping: AbortSignal,
  ) {}

  private static workspace(vmId: string, projectId: unknown, root: unknown) {
    return JSON.stringify([vmId, projectId, root]);
  }

  static key(resource: Wire, vmId: string | null) {
    const tag = resource._tag;
    if (typeof tag !== "string" || (!fixed.has(tag) && !changing.has(tag))) return undefined;
    // A live app document carries a proof signed for its original URL.
    if (resource.renderIntent === "mcp-app") return undefined;
    // T3 marks links written relative to the workspace hostOnly. The file viewer omits that hint for the same path.
    if (tag === "media-file" && resource.hostOnly === true) {
      const { hostOnly: _, ...file } = resource;
      resource = file;
    }
    const key = JSON.stringify(resource, Object.keys(resource).sort());
    // A moved thread or a second checkout can have different bytes at the same path.
    return fixed.has(tag) ? key : vmId ? `${KeptAssets.workspace(vmId, resource.projectId, resource.workspaceRoot)}:${key}` : undefined;
  }

  static fixed(resource: Wire) {
    return fixed.has(String(resource._tag));
  }

  /** Saving a preview requests the same bytes with a download disposition. Never make a download render inline. */
  download(resource: Wire, vmId: string | null) {
    const { disposition, ...preview } = resource;
    if (disposition === "attachment") {
      const key = KeptAssets.key(preview, vmId);
      const saved = key && this.answer(key, true);
      if (saved) return saved;
    } else if (disposition || !resource.fileName) return undefined;
    if (resource._tag !== "attachment") return undefined;
    const inline = KeptAssets.key({ ...preview, disposition: "inline" }, vmId);
    return inline ? this.answer(inline, true) : undefined;
  }

  answer(key: string, download = false): Wire | undefined {
    const kept = this.db.one<Kept>("SELECT id, name, answer, content_type AS contentType FROM kept_images WHERE key IN (?, ?)", key, key + documentSuffix);
    if (!kept) return undefined;
    this.db.run("UPDATE kept_images SET used_at = ? WHERE id = ?", Date.now(), kept.id);
    // Only PNGs need a smaller copy. In particular, minting a video URL must not read the video back into memory.
    if (!download && kept.contentType === "image/png") void this.smaller.of(kept.id, () => this.bytes(kept.id, kept.contentType));
    const expiresAt = Date.now() + 60 * 60_000;
    const publicId = kept.id.startsWith(filePrefix) ? kept.id.slice(filePrefix.length) : kept.id;
    let token = download ? downloadPrefix + publicId : publicId;
    // Existing image URLs are immutable. Other files get short-lived links independent of the saved copy.
    if (!kept.contentType.startsWith("image/")) {
      const payload = `${token}.${expiresAt}`;
      token = `${payload}.${this.encryption.fingerprint("kept:" + payload)}`;
    }
    return { ...(JSON.parse(kept.answer) as Wire), relativeUrl: `${assetPrefix}${keptOwner}.${token}/${kept.name}`, expiresAt };
  }

  hasReply(threadId: string, vmId: string, projectId: string | undefined, root: string | undefined) {
    // Fixed attachments follow their thread. Workspace files only count in the checkout that supplied them.
    const prefix = KeptAssets.workspace(vmId, projectId, root) + ":";
    return !!this.db.one("SELECT 1 FROM kept_images WHERE thread_id = ? AND (substr(key, 1, 1) = '{' OR instr(key, ?) = 1) LIMIT 1", threadId, prefix);
  }

  /** Retire the lookup key but let readers keep using the immutable URL until the usual sweep. */
  forget(key: string, exceptRevision: string | null = null) {
    const pending = this.fetching.get(key);
    if (pending && (exceptRevision === null || pending.revision !== exceptRevision)) this.fetching.delete(key);
    this.db.run("UPDATE kept_images SET key = id, thread_id = NULL WHERE key = ? AND (? IS NULL OR revision IS NOT ?)", key, exceptRevision, exceptRevision);
  }

  async keep(vmId: string, resource: Wire, answer: Wire, backend: Pick<Backend, "http">, threadId?: string): Promise<Wire | undefined> {
    const key = KeptAssets.key(resource, vmId);
    if (!key) return undefined;
    const revision = typeof answer.fileRevision === "string" ? answer.fileRevision : null;
    // A download and a preview can have different headers, but must agree on the revision.
    if (!KeptAssets.fixed(resource)) {
      const { disposition, ...preview } = resource;
      const other = KeptAssets.key(disposition ? preview : { ...preview, disposition: "attachment" }, vmId);
      if (other) this.forget(other, revision);
    }
    const kept = this.db.one<Kept>("SELECT revision FROM kept_images WHERE key IN (?, ?)", key, key + documentSuffix);
    if (kept && kept.revision === revision && (revision !== null || KeptAssets.fixed(resource))) {
      if (threadId) this.associate(key, threadId);
      return this.answer(key);
    }
    // A changed file that is now too large or unreadable must not bring back an older version during sleep.
    if (kept) this.forget(key);
    const pending = this.fetching.get(key);
    if (pending?.revision === revision) {
      const saved = await pending.result;
      if (saved && threadId) this.associate(key, threadId);
      return saved;
    }
    const current = () => this.fetching.get(key)?.result === result;
    const result: Promise<Wire | undefined> = this.fetch(key, revision, answer, backend, current, threadId ?? str(resource.threadId)).finally(() => {
      if (current()) this.fetching.delete(key);
    });
    this.fetching.set(key, { revision, result });
    return result;
  }

  /** A device can start an attachment download before the reply identifies its thread. */
  private associate(key: string, threadId: string) {
    this.db.run("UPDATE kept_images SET thread_id = ? WHERE key IN (?, ?) AND thread_id IS NULL", threadId, key, key + documentSuffix);
  }

  private async fetch(key: string, revision: string | null, answer: Wire, backend: Pick<Backend, "http">, current: () => boolean, threadId?: string) {
    const relativeUrl = typeof answer.relativeUrl === "string" ? answer.relativeUrl : "";
    const name = t3AssetUrl.exec(relativeUrl)?.[1];
    if (!name || new URL(relativeUrl, "http://vm").pathname !== relativeUrl) return undefined;
    const response = await backend.http(relativeUrl, { signal: AbortSignal.any([this.stopping, AbortSignal.timeout(60_000)]) });
    const type = response.headers.get("content-type") || "application/octet-stream";
    const mime = type.split(";")[0]!.trim().toLowerCase();
    const image = mime.startsWith("image/");
    const file = await readFile(response, image ? maxImageBytes : maxUploadBytes);
    if (this.stopping.aborted || !file || !current()) return undefined;
    const { relativeUrl: _, expiresAt: __, ...rest } = answer;
    const id = (image ? "" : filePrefix) + crypto.randomUUID();
    this.db.transaction(() => {
      this.db.run(
        "INSERT INTO kept_images (key, id, name, content_type, disposition, revision, answer, used_at, size_bytes, policy, thread_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        // On rollback the image-only reader must miss fixed documents and ask the live VM.
        !image && key.startsWith("{") ? key + documentSuffix : key,
        id,
        name,
        image ? mime : type,
        response.headers.get("content-disposition"),
        revision,
        JSON.stringify(rest),
        Date.now(),
        file.size,
        response.headers.get("content-security-policy"),
        threadId ?? null,
      );
      file.chunks.forEach((chunk, seq) => this.db.run("INSERT INTO kept_image_chunks (image_id, seq, data) VALUES (?, ?, ?)", id, seq, chunk));
    });
    return this.answer(key);
  }

  private bytes(id: string, type: string, start = 0, end = maxUploadBytes) {
    const chunks = this.db.all<{ data: Uint8Array<ArrayBuffer> | ArrayBuffer }>(
      "SELECT data FROM kept_image_chunks WHERE image_id = ? AND seq BETWEEN ? AND ? ORDER BY seq",
      id,
      Math.floor(start / chunkBytes),
      Math.floor(end / chunkBytes),
    );
    const blob = new Blob(
      chunks.map((chunk) => chunk.data),
      { type },
    );
    const offset = start % chunkBytes;
    return blob.slice(offset, offset + end - start + 1, type);
  }

  /** Read only the chunks a player needs. HEAD and unsatisfiable ranges need no bytes at all. */
  file(token: string, request: Request) {
    const download = token.startsWith(downloadPrefix);
    const [publicId, expiry, signature, extra] = (download ? token.slice(downloadPrefix.length) : token).split(".");
    if (!publicId || extra !== undefined) return undefined;
    const now = Date.now();
    if (expiry !== undefined) {
      if (!(Number(expiry) > now) || !signature || !/^[a-f0-9]{64}$/.test(signature)) return undefined;
      const payload = token.slice(0, token.lastIndexOf("."));
      const expected = this.encryption.fingerprint("kept:" + payload);
      if (!timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return undefined;
    }
    const id = expiry === undefined ? publicId : filePrefix + publicId;
    const kept = this.db.one<Kept>(
      `SELECT content_type AS contentType, disposition, policy,
        COALESCE(size_bytes, (SELECT SUM(length(data)) FROM kept_image_chunks WHERE image_id = kept_images.id), 0) AS size
       FROM kept_images WHERE id = ?`,
      id,
    );
    if (!kept || (expiry === undefined && !kept.contentType.startsWith("image/"))) return undefined;
    const { contentType, size } = kept;
    const headers = new Headers(
      contentType.startsWith("image/")
        ? keptIconHeaders(contentType)
        : {
            "content-type": contentType,
            "cache-control": `private, max-age=${Math.floor((Number(expiry) - now) / 1000)}, immutable`,
          },
    );
    if (kept.policy) headers.append("content-security-policy", kept.policy);
    if (download) headers.set("content-disposition", "attachment");
    else if (kept.disposition) headers.set("content-disposition", kept.disposition);
    this.db.run("UPDATE kept_images SET used_at = ? WHERE id = ?", Date.now(), id);
    if (!download && contentType === "image/png") return { body: this.bytes(id, contentType), headers };

    const etag = `"${token}"`;
    headers.set("etag", etag);
    headers.set("accept-ranges", "bytes");
    const validator = request.headers.get("if-range");
    const range = request.method === "GET" && (!validator || validator === etag) ? /^bytes=(\d*)-(\d*)$/i.exec(request.headers.get("range") ?? "") : null;
    let start = 0,
      end = size - 1;
    if (range && (range[1] || range[2])) {
      start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
      if (range[1] && range[2]) end = Math.min(end, Number(range[2]));
      if (start > end) {
        headers.set("content-range", `bytes */${size}`);
        return new Response(null, { status: 416, headers });
      }
      headers.set("content-range", `bytes ${start}-${end}/${size}`);
    }
    headers.set("content-length", String(end - start + 1));
    const body = request.method === "HEAD" ? null : this.bytes(id, contentType, start, end);
    return relayedAsset(new Response(body, { status: headers.has("content-range") ? 206 : 200, headers }));
  }

  previewKey(input: Wire, projectId: string | undefined) {
    if (input.allowMissing || input.encoding || typeof input.relativePath !== "string") return undefined;
    const cwd = str(input.cwd);
    const path = input.relativePath;
    return JSON.stringify([projectId, cwd, cwd && path.startsWith(cwd + "/") ? path.slice(cwd.length + 1) : path]);
  }

  /** A spreadsheet read can populate the cache. Only a link in a saved reply justifies starting a VM. */
  previewRequest(vmId: string, input: Wire, projectId: string | undefined, ownsLink: (threadId: string) => boolean) {
    const key = this.previewKey(input, projectId);
    if (!key) return;
    const links = this.db.all<{ threadId: string }>("SELECT thread_id AS threadId FROM linked_previews WHERE vm_id = ? AND key = ?", vmId, key);
    const linked = links.some(({ threadId }) => ownsLink(threadId));
    if (!linked && !/\.[ct]sv$/i.test(String(input.relativePath)) && !this.db.one("SELECT 1 FROM file_previews WHERE vm_id = ? AND key = ?", vmId, key)) return;
    return { key, linked };
  }

  linkPreview(vmId: string, key: string, threadId: string) {
    this.db.run("INSERT OR IGNORE INTO linked_previews (vm_id, key, thread_id) VALUES (?, ?, ?)", vmId, key, threadId);
  }

  preview(vmId: string, key: string) {
    const row = this.db.one<{ data: string }>("SELECT data FROM file_previews WHERE vm_id = ? AND key = ?", vmId, key);
    if (!row) return undefined;
    this.db.run("UPDATE file_previews SET used_at = ? WHERE vm_id = ? AND key = ?", Date.now(), vmId, key);
    try {
      return JSON.parse(this.encryption.open(row.data, `preview:${vmId}:${key}`)) as Wire;
    } catch {
      this.db.run("DELETE FROM file_previews WHERE vm_id = ? AND key = ?", vmId, key);
      return undefined;
    }
  }

  keepPreview(vmId: string, key: string, value: Wire | undefined) {
    // A timeout or failed RPC says nothing about whether the last good copy is still usable.
    if (!value) return;
    // Leave room for sealing the text under Durable Object SQL's 2 MB limit.
    const text = typeof value.contents === "string" && value.exists !== false ? JSON.stringify(value) : undefined;
    if (!text || Buffer.byteLength(text) > 1_400_000) {
      this.db.run("DELETE FROM file_previews WHERE vm_id = ? AND key = ?", vmId, key);
      return;
    }
    const data = this.encryption.seal(text, `preview:${vmId}:${key}`);
    this.db.run("INSERT OR REPLACE INTO file_previews (vm_id, key, data, used_at) VALUES (?, ?, ?, ?)", vmId, key, data, Date.now());
  }

  sweep(now = Date.now()) {
    const previews = this.db.run("DELETE FROM file_previews WHERE used_at < ?", now - keepMs);
    const files = this.db.run("DELETE FROM kept_images WHERE used_at < ?", now - keepMs);
    // A reader may still be looking at the transcript after every cached file has expired.
    this.db.run(
      "DELETE FROM linked_previews WHERE NOT EXISTS (SELECT 1 FROM projections WHERE thread_id = linked_previews.thread_id AND vm_id = linked_previews.vm_id)",
    );
    return previews + files;
  }
}

/** Build SQL-sized chunks directly so a large video never needs a second contiguous buffer. */
async function readFile(response: Response, max: number) {
  const length = response.headers.get("content-length");
  if (response.status !== 200 || response.headers.has("content-range") || Number(length) > max) {
    await response.body?.cancel();
    if (response.status >= 500 || [206, 408, 429].includes(response.status) || (response.status === 200 && response.headers.has("content-range")))
      throw new Error("The asset transfer did not complete.");
    return undefined;
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (response.body) {
    for await (const part of response.body) {
      if (size + part.length > max) return undefined;
      let offset = 0;
      while (offset < part.length) {
        const start = size % chunkBytes;
        if (start === 0) chunks.push(new Uint8Array(chunkBytes));
        const count = Math.min(chunkBytes - start, part.length - offset);
        chunks.at(-1)!.set(part.subarray(offset, offset + count), start);
        offset += count;
        size += count;
      }
    }
  }
  if (length !== null && Number(length) !== size) throw new Error("The asset transfer ended early.");
  if (size % chunkBytes) chunks[chunks.length - 1] = chunks.at(-1)!.subarray(0, size % chunkBytes);
  return { size, chunks };
}
