import type { Sql } from "../sql.ts";
import type { Backend } from "../vm/backend.ts";
import { assetPrefix } from "./attachments.ts";
import { keptIconHeaders } from "./icons.ts";
import type { Wire } from "./types.ts";

/** Stands where a VM ID goes in an asset URL, for a thread image VM Bridge keeps (see `KeptImages`). */
export const keptOwner = "kept";
/** A kept image no device has asked for in this long is deleted. */
export const keepImagesMs = 24 * 60 * 60_000;
/** T3's largest image (`PROVIDER_SEND_TURN_MAX_IMAGE_BYTES`). A larger file is only relayed. */
const maxImageBytes = 10 * 1024 * 1024;
/** Durable Object SQL takes at most 2 MB in one value. */
const chunkBytes = 1024 * 1024;
/** What a thread shows. Their bytes never change, or change with T3's `fileRevision`. */
const threadAssets = new Set(["attachment", "tool-output-image", "workspace-file", "media-file"]);
/** These name a file whose bytes can change under the same name, which only `fileRevision` tells. */
const changing = new Set(["workspace-file", "media-file"]);
const t3AssetUrl = /^\/api\/assets\/[\w.-]+\/([^/\\?#\s]+)$/;

interface Kept {
  id: string;
  name: string;
  contentType: string;
  disposition: string | null;
  revision: string | null;
  answer: string;
}

/**
 * The images a thread shows, kept from when its VM was awake. A T3 client reuses an asset URL for up to half an hour,
 * and one pointing at a VM stops working when the VM goes to sleep. So a thread image's URL points at the copy here
 * instead, whether the VM is awake or not, and the VM is asked for the bytes once. A copy no device asked for in a day
 * is deleted (see `sweep`).
 */
export class KeptImages {
  private readonly fetching = new Map<string, Promise<Wire | undefined>>();

  constructor(private readonly db: Sql) {}

  /** The key a resource is kept under, or undefined for one that is not a thread's. */
  static key(resource: Wire) {
    if (typeof resource._tag !== "string" || !threadAssets.has(resource._tag)) return undefined;
    return JSON.stringify(resource, Object.keys(resource).sort());
  }

  /** What T3 answered for the resource, pointing at the kept copy. Asking counts as a use. */
  answer(key: string): Wire | undefined {
    const kept = this.db.one<Kept>("SELECT id, name, answer FROM kept_images WHERE key = ?", key);
    if (!kept) return undefined;
    this.db.run("UPDATE kept_images SET used_at = ? WHERE key = ?", Date.now(), key);
    return { ...(JSON.parse(kept.answer) as Wire), relativeUrl: `${assetPrefix}${keptOwner}.${kept.id}/${kept.name}`, expiresAt: Date.now() + 60 * 60_000 };
  }

  /**
   * Keeps the image T3 answered for a resource, fetching it from the VM unless the copy here is current, and returns
   * the answer pointing at the copy. Undefined for anything that is not an image of at most 10 MB, or when the VM
   * fails to send it: that one is relayed as before.
   */
  keep(key: string, resource: Wire, answer: Wire, backend: Pick<Backend, "http">): Promise<Wire | undefined> {
    const revision = typeof answer.fileRevision === "string" ? answer.fileRevision : null;
    const kept = this.db.one<Kept>("SELECT revision FROM kept_images WHERE key = ?", key);
    if (kept && kept.revision === revision && (revision !== null || !changing.has(String(resource._tag)))) return Promise.resolve(this.answer(key));
    let pending = this.fetching.get(key);
    if (!pending) {
      pending = this.fetch(key, revision, answer, backend).finally(() => this.fetching.delete(key));
      this.fetching.set(key, pending);
    }
    return pending;
  }

  private async fetch(key: string, revision: string | null, answer: Wire, backend: Pick<Backend, "http">) {
    const relativeUrl = typeof answer.relativeUrl === "string" ? answer.relativeUrl : "";
    const name = t3AssetUrl.exec(relativeUrl)?.[1];
    if (!name) return undefined;
    try {
      const response = await backend.http(relativeUrl, { signal: AbortSignal.timeout(60_000) });
      const contentType = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? "";
      if (!response.ok || !contentType.startsWith("image/")) {
        await response.body?.cancel();
        return undefined;
      }
      const bytes = await capped(response, maxImageBytes);
      if (!bytes?.byteLength) return undefined;
      const { relativeUrl: _, expiresAt: __, ...rest } = answer;
      const id = crypto.randomUUID();
      this.db.transaction(() => {
        // A new ID for new bytes: clients may cache a kept URL for good.
        this.db.run("DELETE FROM kept_images WHERE key = ?", key);
        this.db.run(
          "INSERT INTO kept_images (key, id, name, content_type, disposition, revision, answer, used_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          key, id, name, contentType, response.headers.get("content-disposition"), revision, JSON.stringify(rest), Date.now(),
        );
        for (let offset = 0; offset < bytes.byteLength; offset += chunkBytes) {
          this.db.run("INSERT INTO kept_image_chunks (image_id, seq, data) VALUES (?, ?, ?)", id, offset / chunkBytes, bytes.slice(offset, offset + chunkBytes));
        }
      });
      return this.answer(key);
    } catch {
      // The VM went to sleep or did not answer in time.
      return undefined;
    }
  }

  /** A kept image as a response. The ID is a random UUID, so only a device given its URL can load it. */
  response(id: string, head: boolean) {
    const kept = this.db.one<Kept>("SELECT content_type AS contentType, disposition FROM kept_images WHERE id = ?", id);
    if (!kept) return undefined;
    const chunks = this.db.all<{ data: Uint8Array<ArrayBuffer> | ArrayBuffer }>("SELECT data FROM kept_image_chunks WHERE image_id = ? ORDER BY seq", id);
    const headers = new Headers(keptIconHeaders(kept.contentType));
    if (kept.disposition) headers.set("content-disposition", kept.disposition);
    return new Response(head ? null : new Blob(chunks.map((chunk) => chunk.data), { type: kept.contentType }), { headers });
  }

  /** Deletes the images no device has asked for in a day. Returns how many. */
  sweep(now = Date.now()) {
    return this.db.run("DELETE FROM kept_images WHERE used_at < ?", now - keepImagesMs);
  }
}

/** A response's body, or undefined when it is larger than `max` bytes. */
async function capped(response: Response, max: number) {
  if (Number(response.headers.get("content-length") ?? 0) > max) {
    await response.body?.cancel();
    return undefined;
  }
  if (!response.body) return undefined;
  const parts: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  // Leaving the loop early cancels the rest of the body.
  for await (const part of response.body) {
    size += part.byteLength;
    if (size > max) return undefined;
    parts.push(part);
  }
  return new Uint8Array(await new Blob(parts).arrayBuffer());
}
