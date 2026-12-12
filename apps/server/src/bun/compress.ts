/**
 * Gzips a JSON answer for a client that accepts it. Thread reads run to megabytes of JSON, which compresses to a
 * fraction, and devices reach VM Bridge over the internet or Tailscale.
 */
export function gzipJson(request: Request, response: Response | undefined) {
  if (!response?.body || !compressible(request, response, /^application\/json/)) return response;
  return gzipped(response, response.body.pipeThrough(new CompressionStream("gzip")));
}

/** The dashboard's text files, gzipped once each: they change only with a new release, which names them anew. */
export class GzippedFiles {
  private readonly files = new Map<string, { etag: string | null; body: Uint8Array<ArrayBuffer> }>();

  async answer(request: Request, response: Response) {
    // A HEAD answer has no body to keep.
    if (request.method !== "GET" || response.status !== 200 || !compressible(request, response, /^(text\/|application\/(javascript|json)|image\/svg)/)) return response;
    const { pathname } = new URL(request.url);
    const etag = response.headers.get("etag");
    let file = this.files.get(pathname);
    if (!file || file.etag !== etag) {
      file = { etag, body: Bun.gzipSync(new Uint8Array(await response.arrayBuffer())) };
      this.files.set(pathname, file);
    } else await response.body?.cancel();
    return gzipped(response, file.body);
  }
}

function compressible(request: Request, response: Response, types: RegExp) {
  return !response.headers.has("content-encoding") && types.test(response.headers.get("content-type") ?? "") && /\bgzip\b/.test(request.headers.get("accept-encoding") ?? "");
}

function gzipped(response: Response, body: ReadableStream | Uint8Array<ArrayBuffer>) {
  const headers = new Headers(response.headers);
  headers.set("content-encoding", "gzip");
  headers.delete("content-length");
  headers.append("vary", "accept-encoding");
  return new Response(body, { status: response.status, statusText: response.statusText, headers });
}
