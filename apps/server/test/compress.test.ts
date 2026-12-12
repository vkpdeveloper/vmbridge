import { describe, expect, test } from "bun:test";
import { GzippedFiles, gzipJson } from "../src/bun/compress.ts";

const thread = { projection: { turnItems: Array.from({ length: 500 }, (_, index) => ({ id: `i${index}`, text: "same text ".repeat(20) })) } };
const request = (acceptEncoding?: string) => new Request("http://bridge/api/orchestration/threads/t1", { headers: acceptEncoding ? { "accept-encoding": acceptEncoding } : {} });

describe("gzipJson", () => {
  test("compresses a JSON answer for a client that accepts gzip, keeping its status", async () => {
    const response = gzipJson(request("gzip, deflate, br"), Response.json(thread, { status: 201 }))!;
    expect(response.status).toBe(201);
    expect(response.headers.get("content-encoding")).toBe("gzip");
    expect(response.headers.get("vary")).toContain("accept-encoding");
    const body = new Uint8Array(await response.arrayBuffer());
    expect(body.length).toBeLessThan(JSON.stringify(thread).length / 10);
    expect(JSON.parse(new TextDecoder().decode(Bun.gunzipSync(body)))).toEqual(thread);
  });

  test("leaves alone a client without gzip, an answer that is not JSON, and one already encoded", async () => {
    const plain = Response.json(thread);
    expect(gzipJson(request(), plain)).toBe(plain);
    const text = new Response("hello");
    expect(gzipJson(request("gzip"), text)).toBe(text);
    const encoded = new Response("x", { headers: { "content-type": "application/json", "content-encoding": "br" } });
    expect(gzipJson(request("gzip"), encoded)).toBe(encoded);
    expect(gzipJson(request("gzip"), undefined)).toBeUndefined();
  });
});

describe("GzippedFiles", () => {
  const script = "console.log('dashboard');\n".repeat(400);
  const file = (etag: string) => new Response(script, { headers: { "content-type": "text/javascript;charset=utf-8", etag } });
  const unzipped = async (response: Response) => new TextDecoder().decode(Bun.gunzipSync(await response.arrayBuffer()));
  const get = (method = "GET") => new Request("http://bridge/chunk-1.js", { method, headers: { "accept-encoding": "gzip" } });

  test("gzips a file once, and again only when its ETag changes", async () => {
    const files = new GzippedFiles();
    const first = await files.answer(get(), file('"a"'));
    expect(first.headers.get("content-encoding")).toBe("gzip");
    expect(first.headers.get("etag")).toBe('"a"');
    expect(await unzipped(first)).toBe(script);
    // Same ETag: the kept copy, not what the files server sent this time.
    const again = await files.answer(get(), new Response("ignored", { headers: { "content-type": "text/javascript", etag: '"a"' } }));
    expect(await unzipped(again)).toBe(script);

    const changed = await files.answer(get(), new Response("next release", { headers: { "content-type": "text/javascript", etag: '"b"' } }));
    expect(await unzipped(changed)).toBe("next release");
  });

  test("passes on a HEAD answer and a 304 untouched, so neither is kept as the file", async () => {
    const files = new GzippedFiles();
    const head = file('"a"');
    expect(await files.answer(get("HEAD"), head)).toBe(head);
    const unchanged = new Response(null, { status: 304, headers: { "content-type": "text/javascript", etag: '"a"' } });
    expect(await files.answer(get(), unchanged)).toBe(unchanged);
  });
});
