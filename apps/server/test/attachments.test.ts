import { EventEmitter } from "node:events";
import { crc32, deflateSync } from "node:zlib";
import { describe, expect, setSystemTime, test } from "bun:test";
import { Clients } from "../src/auth/clients.ts";
import { openDatabase } from "../src/bun/sqlite.ts";
import type { Fleet } from "../src/fleet.ts";
import { bridgeAssetUrl } from "../src/gateway/attachments.ts";
import { T3Gateway } from "../src/gateway/http.ts";
import { Hub } from "../src/gateway/hub.ts";
import { Rpc, type RpcClient } from "../src/gateway/rpc.ts";
import type { Wire } from "../src/gateway/types.ts";
import { Settings } from "../src/settings.ts";
import { Store } from "../src/store.ts";
import type { Traffic } from "../src/traffic.ts";
import { T3Rejected, type Backend } from "../src/vm/backend.ts";
import { testEncryption } from "./key.ts";

const unmeasured = { get: () => null, lastDisk: () => null };
const threadUuid = "0f8b6d1e-2c3a-4b5d-8e9f-0a1b2c3d4e5f";

/** A VM's T3 server: answers attachment and asset calls the way T3 does, and records what reaches it. */
function fakeVm() {
  const requests: { tag: string; payload: Wire }[] = [];
  const uploads: { path: string; bytes: Uint8Array; type: string | null }[] = [];
  const assets: { path: string; range: string | null }[] = [];
  let report = (_item: Wire) => {};
  let minted = 0;
  let assetResponse = () => new Response("png", { headers: { "content-type": "image/png", "cache-control": "private, max-age=3600" } });
  let assetAnswer: Wire = {};
  const answer = (tag: string, payload: Wire): Wire => {
    if (tag === "attachments.createUploadUrl") {
      minted++;
      return { attachmentId: `pending-00000000-0000-4000-8000-00000000000${minted}`, relativeUrl: `/api/attachments/upload/vmtoken${minted}`, expiresAt: 1 };
    }
    if (tag === "server.getConfig") return { environment: { environmentId: "env1", orchestrationProtocolVersion: 2 } };
    if (tag === "projects.readFile") return { relativePath: payload.relativePath, contents: "a,b\n1,2\n", byteLength: 8, truncated: false };
    if (tag === "assets.createUrl") return { relativeUrl: "/api/assets/payload.signature/image.png", expiresAt: 2, sourcePath: "/workspace/a.png", ...assetAnswer };
    return { from: tag, payload };
  };
  const backend = {
    request: (tag: string, payload: Wire, handler: (frame: Wire) => void) => {
      requests.push({ tag, payload });
      if (tag === "orchestration.subscribeShell") report = (item) => handler({ _tag: "Chunk", values: [item] });
      queueMicrotask(() => handler({ _tag: "Exit", exit: { _tag: "Success", value: answer(tag, payload) } }));
      return () => {};
    },
    call: async (tag: string, payload: Wire) => {
      requests.push({ tag, payload });
      return answer(tag, payload);
    },
    http: async (path: string, init: RequestInit = {}) => {
      if (path.startsWith("/api/attachments/upload/")) {
        uploads.push({ path, bytes: new Uint8Array(await new Response(init.body).arrayBuffer()), type: new Headers(init.headers).get("content-type") });
        return new Response(null, { status: 204 });
      }
      assets.push({ path, range: new Headers(init.headers).get("range") });
      return assetResponse();
    },
  } as unknown as Backend;
  return {
    backend,
    report: (item: Wire) => report(item),
    requests,
    uploads,
    assets,
    serve: (response: () => Response) => (assetResponse = response),
    answerAssets: (extra: Wire) => (assetAnswer = extra),
  };
}

function setup(backends: Record<string, Backend | undefined>, capabilities?: Wire) {
  const store = new Store(openDatabase(":memory:"), testEncryption);
  for (const id of ["vm1", "vm2"]) store.insertVm({ id, provider: "instabox", name: id, size: "4x8", state: "ready", createdAt: 0 });
  if (capabilities) store.saveSnapshot("vm1", "config", { environment: { environmentId: "env1", orchestrationProtocolVersion: 2, capabilities } });
  store.setThreadVm(threadUuid, "vm1");
  store.setThreadVm("Thread One", "vm2");
  const woken: string[] = [];
  const fleet = Object.assign(new EventEmitter(), {
    backend: (id: string) => backends[id],
    connected: () => Object.keys(backends).filter((id) => backends[id]),
    join: () => undefined,
    stoppingWake: () => false,
    ensure: async (id: string) => {
      woken.push(id);
      return backends[id];
    },
    lease: () => () => {},
    machineAway: () => false,
    refusal: () => null,
  }) as unknown as Fleet;
  const recorded: Wire[] = [];
  const traffic = { record: (entry: Wire) => recorded.push(entry), refused: () => {} } as unknown as Traffic;
  const hub = new Hub(store, new Settings(store.db), fleet, traffic, unmeasured);
  const rpc = new Rpc(hub, {} as never, {} as never, traffic, () => false);
  const gateway = new T3Gateway(hub, rpc, new Clients(store.db));
  const sent: Wire[] = [];
  let open = true;
  const client: RpcClient = { clientId: "c1", cancels: new Map(), send: (frame) => sent.push(frame as Wire), open: () => open };
  let id = 0;
  const call = async (tag: string, payload: Wire, caller = client) => {
    const requestId = ++id;
    await rpc.handle(caller, { _tag: "Request", id: requestId, tag, payload });
    for (let tries = 0; tries < 20 && !sent.some((frame) => frame.requestId === requestId); tries++) await Bun.sleep(0);
    return sent.find((frame) => frame.requestId === requestId)!.exit as Wire;
  };
  const fetch = (path: string, init?: RequestInit) =>
    gateway.fetch(new Request(`http://bridge${path}`, init), () => null, () => null) as Promise<Response>;
  const close = () => {
    gateway.close();
    hub.close();
  };
  const leave = () => (open = false);
  return { store, hub, rpc, client, call, fetch, close, woken, recorded, leave };
}

const bytes = (size: number) => Uint8Array.from({ length: size }, (_, index) => index % 251);
/** A PNG of colored blocks with some noise, stored barely compressed. */
function screenshot() {
  const width = 200, height = 150, row = width * 4 + 1;
  const raw = new Uint8Array(row * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const noise = (x * 7919 + y * 104729) % 13 === 0 ? 40 : 0;
      raw.set([(x >> 4) * 16 + noise, (y >> 4) * 20, 120 + noise, 255], y * row + 1 + x * 4);
    }
  }
  return pngFile(width, height, [8, 6], raw);
}
function pngFile(width: number, height: number, format: [depth: number, color: number], raw: Uint8Array) {
  const chunk = (type: string, data: Uint8Array) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const length = Buffer.alloc(4), crc = Buffer.alloc(4);
    length.writeUInt32BE(data.byteLength);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set(format, 8);
  return new Uint8Array(Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header), chunk("IDAT", deflateSync(raw, { level: 0 })), chunk("IEND", new Uint8Array()),
  ]));
}
/** The same PNG encoding for either format, so two images compare by their pixels. */
const pixels = (image: Uint8Array) => new Bun.Image(image).png().bytes();
const value = (exit: Wire) => (exit as { value: Wire }).value;
const failure = (exit: Wire) => JSON.stringify(exit.cause);

describe("attachments through VM Bridge", () => {
  test("draft cleanup after a queued send preserves the screenshot until the VM receives it", async () => {
    const backends: Record<string, Backend | undefined> = {};
    const { store, hub, call, fetch, woken, close } = setup(backends);
    store.updateVm("vm1", { state: "sleeping" });
    const file = bytes(42168);
    const image = { type: "image", name: "image.png", mimeType: "image/png", sizeBytes: file.byteLength };
    const { attachmentId, relativeUrl } = value(await call("attachments.createUploadUrl", image));
    expect((await fetch(String(relativeUrl), { method: "POST", body: file })).status).toBe(204);
    const payload = {
      type: "message.dispatch", commandId: "cmd", threadId: threadUuid, messageId: "msg",
      text: "Check the screenshot", attachments: [{ ...image, id: attachmentId }],
    };
    expect((await call("orchestration.dispatchCommand", payload))._tag).toBe("Success");
    expect(woken).toEqual(["vm1"]);
    // T3 releases the draft immediately after the acknowledgement, before the wake completes.
    expect((await call("attachments.delete", { attachmentId }))._tag).toBe("Success");
    const vm = fakeVm();
    backends.vm1 = vm.backend;
    hub.fleet.emit("awake", "vm1");
    await hub.afterHeld("vm1", {});
    expect(vm.uploads).toHaveLength(1);
    expect(vm.uploads[0]!.bytes).toEqual(file);
    const sends = vm.requests.filter(({ tag }) => tag === "orchestration.dispatchCommand");
    expect(sends.map(({ payload }) => payload.attachments)).toEqual([[{ ...image, id: "pending-00000000-0000-4000-8000-000000000001" }]]);
    expect(store.heldCommands("vm1")).toHaveLength(0);
    expect(store.db.one("SELECT 1 FROM attachment_chunks")).toBeUndefined();
    close();
  });

  test("a missing pending upload fails before the bridge acknowledges a sleeping send", async () => {
    const { store, call, woken, close } = setup({});
    store.updateVm("vm1", { state: "sleeping" });
    const exit = await call("orchestration.dispatchCommand", {
      type: "message.dispatch", commandId: "cmd", threadId: threadUuid, messageId: "msg",
      text: "Check the screenshot", attachments: [{ type: "image", id: "pending-00000000-0000-4000-8000-000000000000" }],
    });
    expect(failure(exit)).toContain("Attach it again");
    expect(store.heldCommands("vm1")).toHaveLength(0);
    expect(woken).toEqual([]);
    close();
  });

  test("an upload is held until a message sends it, then handed to the thread's VM under the VM's ID", async () => {
    const vm1 = fakeVm();
    const { call, fetch, close, recorded } = setup({ vm1: vm1.backend });
    const file = bytes(2 * 1024 * 1024 + 123);
    const minted = value(await call("attachments.createUploadUrl", { type: "file", name: "notes.TXT", mimeType: "text/plain", sizeBytes: file.byteLength }));
    expect(minted.attachmentId).toMatch(/^pending-[0-9a-f-]{36}-txt$/);
    expect(minted.relativeUrl).toMatch(/^\/api\/attachments\/upload\/[\w-]+$/);
    // Nothing reaches a VM before the message names its thread.
    expect(vm1.requests).toEqual([]);

    const url = String(minted.relativeUrl);
    expect((await fetch(url, { method: "POST", body: file, headers: { "content-type": "text/plain" } })).status).toBe(204);
    // A used URL is spent.
    expect((await fetch(url, { method: "POST", body: file })).status).toBe(404);
    // The token never reaches the log.
    expect(recorded.map((entry) => entry.operation)).toContain("POST /api/attachments/upload/:token");
    expect(JSON.stringify(recorded)).not.toContain(url.split("/").at(-1));

    const attachment = { type: "file", id: minted.attachmentId, name: "notes.TXT", mimeType: "text/plain", sizeBytes: file.byteLength };
    const dispatch = (commandId: string) =>
      call("orchestration.dispatchCommand", { type: "message.dispatch", commandId, threadId: threadUuid, message: { text: "hi", attachments: [attachment] } });
    expect((await dispatch("cmd1"))._tag).toBe("Success");
    expect(vm1.requests[0]).toEqual({ tag: "attachments.createUploadUrl", payload: { type: "file", name: "notes.TXT", mimeType: "text/plain", sizeBytes: file.byteLength } });
    expect(vm1.uploads).toHaveLength(1);
    expect(vm1.uploads[0]!.path).toBe("/api/attachments/upload/vmtoken1");
    expect(vm1.uploads[0]!.type).toBe("text/plain");
    expect(vm1.uploads[0]!.bytes).toEqual(file);
    const sentMessage = vm1.requests[1]!.payload.message as { attachments: Wire[] };
    expect(sentMessage.attachments[0]!.id).toBe("pending-00000000-0000-4000-8000-000000000001");

    // A message sent again with the same file reuses what the VM has.
    expect((await dispatch("cmd2"))._tag).toBe("Success");
    expect(vm1.uploads).toHaveLength(1);
    expect((vm1.requests.at(-1)!.payload.message as { attachments: Wire[] }).attachments[0]!.id).toBe("pending-00000000-0000-4000-8000-000000000001");
    close();
  });

  test("an interrupt while getting an upload URL stops the upload and preserves the file for retry", async () => {
    const vm = fakeVm();
    const { rpc, client, call, fetch, close } = setup({ vm1: vm.backend });
    const minted = value(await call("attachments.createUploadUrl", { name: "a.png", mimeType: "image/png", sizeBytes: 3 }));
    await fetch(String(minted.relativeUrl), { method: "POST", body: bytes(3) });
    const payload = { type: "message.dispatch", commandId: "cmd1", threadId: threadUuid, message: { attachments: [{ id: minted.attachmentId }] } };
    const mint = vm.backend.call.bind(vm.backend);
    vm.backend.call = async <T>(tag: string, input: unknown) => {
      const result = await mint<T>(tag, input);
      await rpc.handle(client, { _tag: "Interrupt", requestId: 99 });
      return result;
    };
    await rpc.handle(client, { _tag: "Request", id: 99, tag: "orchestration.dispatchCommand", payload });
    expect(vm.uploads).toHaveLength(0);
    expect(vm.requests.map((entry) => entry.tag)).toEqual(["attachments.createUploadUrl"]);
    vm.backend.call = mint;
    expect((await call("orchestration.dispatchCommand", payload))._tag).toBe("Success");
    expect(vm.uploads).toHaveLength(1);
    close();
  });

  test("a device that leaves while its files are handed over gets nothing run", async () => {
    const vm1 = fakeVm();
    const { rpc, client, call, fetch, close, leave } = setup({ vm1: vm1.backend });
    const minted = value(await call("attachments.createUploadUrl", { name: "a.png", mimeType: "image/png", sizeBytes: 3 }));
    expect((await fetch(String(minted.relativeUrl), { method: "POST", body: bytes(3) })).status).toBe(204);
    const upload = vm1.backend.http.bind(vm1.backend);
    vm1.backend.http = async (path, init) => {
      leave();
      return upload(path, init);
    };
    const attachment = { type: "image", id: minted.attachmentId, name: "a.png", mimeType: "image/png", sizeBytes: 3 };
    await rpc.handle(client, {
      _tag: "Request",
      id: 99,
      tag: "orchestration.dispatchCommand",
      payload: { type: "message.dispatch", commandId: "cmd1", threadId: threadUuid, message: { text: "hi", attachments: [attachment] } },
    });
    await Bun.sleep(0);
    expect(vm1.uploads).toHaveLength(1);
    expect(vm1.requests.map((request) => request.tag)).toEqual(["attachments.createUploadUrl"]);
    close();
  });

  test("an upload of the wrong size is refused and gone, and a message naming it fails without reaching the VM", async () => {
    const vm1 = fakeVm();
    const { call, fetch, close } = setup({ vm1: vm1.backend });
    const minted = value(await call("attachments.createUploadUrl", { name: "a.png", mimeType: "image/png", sizeBytes: 10 }));
    expect((await fetch(String(minted.relativeUrl), { method: "POST", body: bytes(11) })).status).toBe(400);
    const exit = await call("orchestration.dispatchCommand", {
      type: "message.dispatch",
      commandId: "cmd1",
      threadId: threadUuid,
      message: { text: "", attachments: [{ type: "image", id: minted.attachmentId, name: "a.png", mimeType: "image/png", sizeBytes: 10 }] },
    });
    // Unknown to VM Bridge now, so the VM answers for it as for any missing upload.
    expect(exit._tag).toBe("Success");
    expect(vm1.uploads).toEqual([]);

    // One not uploaded yet fails the command with a reason the client shows.
    const waiting = value(await call("attachments.createUploadUrl", { name: "b.png", mimeType: "image/png", sizeBytes: 10 }));
    const refused = await call("orchestration.dispatchCommand", {
      type: "message.dispatch",
      commandId: "cmd2",
      threadId: threadUuid,
      message: { text: "", attachments: [{ type: "image", id: waiting.attachmentId, name: "b.png", mimeType: "image/png", sizeBytes: 10 }] },
    });
    expect(failure(refused)).toContain("has not finished uploading");
    expect(vm1.requests.map((request) => request.tag)).toEqual(["orchestration.dispatchCommand"]);
    close();
  });

  test("asset URLs come from the attachment's VM and point at VM Bridge, which relays them", async () => {
    const vm1 = fakeVm();
    const vm2 = fakeVm();
    // Too large to keep. Only the client's range needs to come through.
    vm1.serve(() => new Response(null, { headers: { "content-type": "application/pdf", "content-length": String(51 * 1024 * 1024) } }));
    vm2.serve(() => new Response("pdf", { headers: { "content-type": "application/pdf" } }));
    const { call, fetch, close } = setup({ vm1: vm1.backend, vm2: vm2.backend });
    const minted = value(await call("assets.createUrl", { resource: { _tag: "attachment", attachmentId: `${threadUuid}-11111111-2222-4333-8444-555555555555` } }));
    expect(minted).toMatchObject({ relativeUrl: "/api/assets/vm1.payload.signature/image.png", expiresAt: 2 });
    expect(vm2.requests).toEqual([]);
    // T3 makes a thread ID safe for the file name; the attachment still finds its thread.
    await call("assets.createUrl", { resource: { _tag: "attachment", attachmentId: "thread-one-11111111-2222-4333-8444-555555555555-pdf" } });
    expect(vm2.requests.map((request) => request.tag)).toEqual(["assets.createUrl"]);

    vm1.serve(() => new Response("pd", { status: 206, headers: { "content-type": "application/pdf", "cache-control": "private, max-age=3600" } }));
    const file = await fetch(String(minted.relativeUrl), { headers: { range: "bytes=0-1" } });
    expect(await file.text()).toBe("pd");
    // Looked at once for the length, then relayed with the client's range.
    expect(vm1.assets).toEqual([
      { path: "/api/assets/payload.signature/image.png", range: null },
      { path: "/api/assets/payload.signature/image.png", range: "bytes=0-1" },
    ]);
    expect(file.headers.get("cache-control")).toBe("private, max-age=3600");
    expect(file.headers.get("content-security-policy")).toBeNull();

    // A page the VM sends is sandboxed here whatever its own policy says: VM Bridge's origin also serves the dashboard.
    const bridgePolicy = "sandbox allow-scripts allow-forms allow-popups allow-downloads";
    for (const policy of ["sandbox allow-scripts allow-same-origin", "sandbox-invalid", "default-src 'self'"]) {
      vm1.serve(() => new Response("<script>", { headers: { "content-type": "text/html", "content-security-policy": policy } }));
      const page = await fetch("/api/assets/vm1.other.signature/page.html");
      // Two policies, both enforced: the VM's can only narrow VM Bridge's.
      expect(page.headers.get("content-security-policy")).toBe(`${policy}, ${bridgePolicy}`);
    }
    // Only one plain media type is left out.
    for (const [type, policy] of [
      ["image/png", null],
      ["video/mp4; codecs=avc1", null],
      ["application/pdf", null],
      ["image/png, text/html", bridgePolicy],
      ["image/png; a=b, text/html", bridgePolicy],
      ["image/svg+xml", bridgePolicy],
      ["image/x+xml", bridgePolicy],
      ["application/pdfx", bridgePolicy],
    ] as const) {
      vm1.serve(() => new Response("bytes", { headers: { "content-type": type } }));
      const file = await fetch("/api/assets/vm1.other.signature/file");
      expect({ type, policy: file.headers.get("content-security-policy") }).toEqual({ type, policy });
    }
    expect((await fetch("/api/assets/nope.payload.signature/image.png")).status).toBe(404);
    close();
  });

  test("a file link that climbs out of /api/assets/ is refused without asking the VM", async () => {
    const vm1 = fakeVm();
    const { fetch, close } = setup({ vm1: vm1.backend });
    // Unauthenticated links, relayed with VM Bridge's own token: `..` would reach /api/projects or /. One the URL
    // parser already collapsed no longer looks like a file link and needs a bearer like any other route.
    for (const path of ["/api/assets/vm1.../projects", "/api/assets/vm1.payload.signature/%2e%2e", "/api/assets/vm1.../%2E%2E"]) {
      expect([401, 404]).toContain((await fetch(path)).status);
    }
    expect(vm1.assets).toEqual([]);
    close();
  });

  test("a missing file wakes only its VM on an authorized request, never on a public URL or a view-only device", async () => {
    const vm = fakeVm();
    const { store, hub, client, call, fetch, close, woken } = setup({});
    store.updateVm("vm1", { state: "sleeping" });
    hub.fleet.ensure = async (id) => {
      woken.push(id);
      return vm.backend;
    };
    const resource = { _tag: "attachment", attachmentId: `${threadUuid}-11111111-2222-4333-8444-555555555555` };
    expect((await fetch("/api/assets/vm1.payload.signature/image.png")).status).toBe(404);
    const viewer = { ...client, access: { level: "view" as const, projects: null } };
    expect(failure(await call("assets.createUrl", { resource }, viewer))).toContain("asleep");
    expect(woken).toEqual([]);

    const missing = await call("assets.createUrl", { resource: { _tag: "attachment", attachmentId: "pending-11111111-2222-4333-8444-555555555555" } });
    expect(missing.cause).toEqual([{ _tag: "Fail", error: expect.objectContaining({ _tag: "AssetAttachmentNotFoundError" }) }]);
    expect(woken).toEqual([]);
    const url = value(await call("assets.createUrl", { resource })).relativeUrl;
    expect(await (await fetch(String(url))).text()).toBe("png");
    expect(value(await call("assets.createUrl", { resource }, viewer)).relativeUrl).toBe(url);
    expect(woken).toEqual(["vm1"]);
    close();
  });

  test("leaving during a file wake releases the VM without requesting the file", async () => {
    const vm = fakeVm();
    const { rpc, hub, client, close } = setup({});
    let released = false;
    hub.fleet.lease = () => () => { released = true; };
    const wake = Promise.withResolvers<Backend>();
    hub.fleet.ensure = () => wake.promise;
    const resource = { _tag: "media-file", threadId: threadUuid, path: "clip.mp4" };
    const pending = rpc.handle(client, { _tag: "Request", id: 1, tag: "assets.createUrl", payload: { resource } });
    await rpc.handle(client, { _tag: "Interrupt", requestId: 1 });
    expect(released).toBe(true);
    await pending;
    wake.resolve(vm.backend);
    expect(vm.requests).toEqual([]);
    close();
  });

  test("a reply nobody opened saves its files before sleep and plays two hours later without a wake", async () => {
    const vm = fakeVm();
    const backends: Record<string, Backend | undefined> = { vm1: vm.backend };
    const { hub, store, call, fetch, woken, close } = setup(backends);
    const attachmentId = `${threadUuid}-11111111-2222-4333-8444-555555555555-pdf`;
    const videoId = `${threadUuid}-11111111-2222-4333-8444-555555555556-mp4`;
    const thread = { id: threadUuid, worktreePath: "/workspace/wt", latestRunId: "r2", status: "completed" };
    const projection = {
      thread,
      messages: [
        { role: "assistant", runId: "r1", text: "[old](old.mp4)" },
        { role: "user", runId: "r2", text: "[input](input.mp4)" },
        { role: "assistant", runId: "r2", streaming: true, text: "[partial](unfinished.mp4)" },
        {
          role: "assistant",
          runId: "r2",
          streaming: false,
          text: [
            "![Movie](./my%20film.mp4) [Watch](/workspace/wt/my%20film.mp4) [Broken](missing.pdf)",
            "[Report](sandbox:/workspace/wt/results.xlsx) [Data](results.csv)",
            "[Web](https://example.com/file.mp4) [Skip](../outside.pdf)",
          ].join(" "),
          attachments: [
            { id: attachmentId, type: "file", name: "doc.pdf", mimeType: "application/pdf" },
            { id: videoId, type: "file", name: "clip.mp4", mimeType: "video/mp4" },
          ],
        },
      ],
    };
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    let leases = 0;
    hub.fleet.lease = () => {
      leases++;
      return () => { leases--; };
    };
    vm.backend.json = async <T>() => ({ projection }) as T;
    vm.backend.http = async (path) => {
      const name = decodeURIComponent(path.split("/").at(-1)!);
      if (name === "my film.mp4") {
        started.resolve();
        await resume.promise;
      }
      if (name === "missing.pdf") return new Response(null, { status: 404 });
      return new Response(name, { headers: { "content-type": name.endsWith(".mp4") ? "video/mp4" : "application/octet-stream" } });
    };
    const invoke = vm.backend.call.bind(vm.backend);
    vm.backend.call = async <T>(tag: string, input: unknown) => {
      const result = await invoke<T>(tag, input);
      if (tag !== "assets.createUrl") return result;
      const resource = (input as { resource: Wire }).resource;
      const name = String(resource.path ?? resource.fileName).split("/").at(-1)!;
      return { relativeUrl: `/api/assets/signed.token/${encodeURIComponent(name)}`, fileRevision: "1" } as T;
    };
    await hub.fleet.onConnect("vm1", vm.backend);
    vm.report({ kind: "snapshot", snapshot: { projects: [], threads: [] } });
    vm.report({ kind: "thread.updated", thread, location: "active" });
    // The shell is always subscribed, even when no device is watching this thread.
    await started.promise;
    expect(store.projection(thread.id, "vm1")).toBeDefined();
    expect(leases).toBe(1);
    const saving = hub.saveBeforeSleep("vm1");
    resume.resolve();
    await saving;
    expect(leases).toBe(0);
    expect(vm.requests.filter(({ tag }) => tag === "assets.createUrl")).toHaveLength(6);
    backends.vm1 = undefined;
    store.updateVm("vm1", { state: "sleeping" });
    expect(hub.assets.sweep(Date.now() + 2 * 60 * 60_000)).toBe(0);
    const visit = { type: "thread.visit", commandId: "visit", threadId: thread.id, visitedAt: new Date().toISOString(), opened: true };
    expect((await call("orchestration.dispatchCommand", visit))._tag).toBe("Success");
    const media = { _tag: "media-file", threadId: thread.id };
    for (const [resource, name] of [
      [{ ...media, path: "/vms/vm1/workspace/wt/./my film.mp4", hostOnly: true }, "my film.mp4"],
      [{ ...media, path: "/workspace/wt/my film.mp4" }, "my film.mp4"],
      [{ ...media, path: "/vms/vm1/workspace/wt/results.xlsx" }, "results.xlsx"],
      [{ ...media, path: "/vms/vm1/workspace/wt/results.csv", disposition: "attachment" }, "results.csv"],
      [{ _tag: "attachment", attachmentId: videoId, fileName: "clip.mp4", mimeType: "video/mp4", disposition: "inline" }, "clip.mp4"],
      [{ _tag: "attachment", attachmentId: videoId, fileName: "clip.mp4", mimeType: "video/mp4" }, "clip.mp4"],
      [{ _tag: "attachment", attachmentId, fileName: "doc.pdf", mimeType: "application/pdf", disposition: "inline" }, "doc.pdf"],
    ] as const) {
      const url = value(await call("assets.createUrl", { resource })).relativeUrl;
      expect(await (await fetch(String(url))).text()).toBe(name);
    }
    const sheet = value(await call("projects.readFile", { cwd: "/vms/vm1/workspace/wt", relativePath: "results.csv" }));
    expect(sheet.contents).toBe("a,b\n1,2\n");
    expect(woken).toEqual([]);
    hub.fleet.ensure = async (id) => {
      woken.push(id);
      return vm.backend;
    };
    await call("assets.createUrl", { resource: { ...media, path: "/workspace/wt/missing.pdf" } });
    expect(woken).toEqual(["vm1"]);
    close();
  });

  test("a video still plays and seeks across chunks while asleep", async () => {
    const vm = fakeVm();
    const backends: Record<string, Backend | undefined> = { vm1: vm.backend };
    const { call, fetch, close, woken } = setup(backends);
    const resource = { _tag: "media-file", threadId: threadUuid, path: "/workspace/movie.mp4" };
    const boundary = 1024 * 1024;
    const video = new Uint8Array(11 * boundary + 20);
    video.set([1, 2, 3, 4], boundary - 2);
    video.set([5, 6], video.length - 2);
    vm.answerAssets({ relativeUrl: "/api/assets/payload.signature/movie.mp4", fileRevision: "v1" });
    vm.serve(() => new Response(video, { headers: { "content-type": "video/mp4" } }));
    const url = String(value(await call("assets.createUrl", { resource })).relativeUrl);
    backends.vm1 = undefined;
    const head = await fetch(url, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("content-type")).toBe("video/mp4");
    expect(head.headers.get("content-length")).toBe(String(video.length));
    expect(head.headers.get("accept-ranges")).toBe("bytes");
    expect(await head.text()).toBe("");
    const part = await fetch(url, { headers: { range: `bytes=${boundary - 2}-${boundary + 1}` } });
    expect(part.status).toBe(206);
    expect(part.headers.get("content-range")).toBe(`bytes ${boundary - 2}-${boundary + 1}/${video.length}`);
    expect(part.headers.get("content-length")).toBe("4");
    expect([...await part.bytes()]).toEqual([1, 2, 3, 4]);
    for (const range of ["bytes=-2", `bytes=${video.length - 2}-`]) {
      expect([...await (await fetch(url, { headers: { range } })).bytes()]).toEqual([5, 6]);
    }
    const invalid = await fetch(url, { headers: { range: `bytes=${video.length}-` } });
    expect(invalid.status).toBe(416);
    expect(invalid.headers.get("content-range")).toBe(`bytes */${video.length}`);
    expect(value(await call("assets.createUrl", { resource })).fileRevision).toBe("v1");
    const save = value(await call("assets.createUrl", { resource: { ...resource, disposition: "attachment" } }));
    const download = await fetch(String(save.relativeUrl));
    expect(download.headers.get("content-disposition")).toBe("attachment");
    expect(Buffer.compare(await download.bytes(), video)).toBe(0);
    expect(woken).toEqual([]);
    expect(vm.assets).toHaveLength(1);
    close();
  });

  test("a spreadsheet, a CSV download and an HTML preview keep their bytes and headers while asleep", async () => {
    const vm = fakeVm();
    const backends: Record<string, Backend | undefined> = { vm1: vm.backend };
    const { call, fetch, close, woken } = setup(backends);
    for (const [name, type] of [
      ["results.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
      ["data.csv", "text/csv; charset=utf-8"],
      ["page.html", "text/html"],
    ] as const) {
      backends.vm1 = vm.backend;
      const resource = { _tag: "draft-workspace-file", cwd: "/vms/vm1/workspace", path: name };
      const disposition = name === "page.html" ? "inline" : `attachment; filename="${name}"`;
      const data = bytes(1027);
      vm.answerAssets({ relativeUrl: `/api/assets/payload.signature/${name}`, fileRevision: "v1" });
      vm.serve(() => new Response(data, { headers: { "content-type": type, "content-disposition": disposition } }));
      const minted = value(await call("assets.createUrl", { resource }));
      backends.vm1 = undefined;
      expect(value(await call("assets.createUrl", { resource })).fileRevision).toBe("v1");
      const file = await fetch(String(minted.relativeUrl));
      expect(await file.bytes()).toEqual(data);
      expect(file.headers.get("content-type")).toBe(type);
      expect(file.headers.get("content-disposition")).toBe(disposition);
      expect(file.headers.get("x-content-type-options")).toBe("nosniff");
      expect(file.headers.get("content-security-policy")).toContain("sandbox");
    }
    expect(woken).toEqual([]);
    close();
  });

  test("a download follows the latest preview revision and a moved thread cannot use its previous VM's file", async () => {
    const vm = fakeVm();
    const backends: Record<string, Backend | undefined> = { vm1: vm.backend };
    const { call, fetch, close, store, hub, woken } = setup(backends);
    const resource = { _tag: "media-file", threadId: threadUuid, path: "/workspace/result.mp4" };
    const download = { ...resource, disposition: "attachment" };
    vm.answerAssets({ fileRevision: "v1" });
    await call("assets.createUrl", { resource: download });
    vm.answerAssets({ fileRevision: "v2" });
    vm.serve(() => new Response("v2", { headers: { "content-type": "video/mp4" } }));
    await call("assets.createUrl", { resource });
    backends.vm1 = undefined;
    const saved = value(await call("assets.createUrl", { resource: download }));
    expect(saved.fileRevision).toBe("v2");
    expect(await (await fetch(String(saved.relativeUrl))).text()).toBe("v2");
    store.setThreadVm(threadUuid, "vm2");
    const moved = fakeVm();
    moved.serve(() => new Response("other VM", { headers: { "content-type": "video/mp4" } }));
    hub.fleet.ensure = async (id) => {
      woken.push(id);
      return moved.backend;
    };
    const next = value(await call("assets.createUrl", { resource }));
    expect(woken).toEqual(["vm2"]);
    expect(await (await fetch(String(next.relativeUrl))).text()).toBe("other VM");
    close();
  });

  test("moving a thread on the same VM cannot give the new project a pending file from the old project", async () => {
    const vm = fakeVm();
    const backends: Record<string, Backend | undefined> = { vm1: vm.backend };
    const { hub, call, client, close, woken } = setup(backends);
    const started = Promise.withResolvers<void>();
    const file = Promise.withResolvers<Response>();
    vm.backend.http = () => {
      started.resolve();
      return file.promise;
    };
    await hub.fleet.onConnect("vm1", vm.backend);
    const thread = { id: threadUuid, projectId: "old", worktreePath: "/workspace/wt", status: "completed" };
    vm.report({ kind: "snapshot", snapshot: { projects: [], threads: [thread] } });
    const resource = { _tag: "media-file", threadId: threadUuid, path: "report.pdf" };
    const pending = call("assets.createUrl", { resource });
    await started.promise;
    vm.report({ kind: "thread.updated", thread: { ...thread, projectId: "new" }, location: "active" });
    file.resolve(new Response("old project", { headers: { "content-type": "application/pdf" } }));
    expect(value(await pending).relativeUrl).toContain("/kept.");
    expect(hub.hasSavedReply(threadUuid)).toBe(false);
    backends.vm1 = undefined;
    const viewer = { ...client, access: { level: "view" as const, projects: ["new"] } };
    expect(failure(await call("assets.createUrl", { resource }, viewer))).toContain("asleep");
    expect(woken).toEqual([]);
    close();
  });

  test("a pending CSV read belongs to the project before a worktree changes hands", async () => {
    const vm = fakeVm();
    const backends: Record<string, Backend | undefined> = { vm1: vm.backend };
    const { hub, store, call, client, close, woken } = setup(backends);
    for (const id of ["old", "new"]) {
      store.insertProject({ id, url: `https://github.com/acme/${id}.git`, branch: "main", title: id, createdAt: 0 });
      store.addProjectVm(id, "vm1");
      store.setCheckout(id, "vm1", `/workspace/${id}`);
    }
    await hub.fleet.onConnect("vm1", vm.backend);
    const thread = { id: threadUuid, projectId: "old", worktreePath: "/workspace/wt" };
    vm.report({ kind: "snapshot", snapshot: { projects: [], threads: [thread] } });
    const input = { cwd: "/vms/vm1/workspace/wt", relativePath: "results.csv" };
    const viewer = { ...client, access: { level: "view" as const, projects: ["new"] } };
    expect(failure(await call("projects.readFile", input, viewer))).toContain("EnvironmentAuthorizationError");
    const request = vm.backend.request.bind(vm.backend);
    vm.backend.request = (tag, payload, receive) => {
      if (tag === "projects.readFile") vm.report({ kind: "thread.updated", thread: { ...thread, projectId: "new" }, location: "active" });
      return request(tag, payload, receive);
    };
    expect(value(await call("projects.readFile", input)).contents).toBe("a,b\n1,2\n");
    backends.vm1 = undefined;
    woken.length = 0;
    expect(failure(await call("projects.readFile", input, viewer))).toContain("asleep");
    expect(woken).toEqual([]);
    close();
  });

  test("reply retention associates a client's cached or in-flight attachment without downloading it again", async () => {
    const vm = fakeVm();
    const { hub, close } = setup({ vm1: vm.backend });
    const file = Promise.withResolvers<Response>();
    vm.backend.http = () => file.promise;
    const resource = { _tag: "attachment", attachmentId: `${threadUuid}-11111111-2222-4333-8444-555555555555` };
    const answer = { relativeUrl: "/api/assets/signed.token/file.pdf" };
    const first = hub.assets.keep("vm1", resource, answer, vm.backend);
    const pending = hub.assets.keep("vm1", resource, answer, vm.backend, threadUuid);
    file.resolve(new Response("pdf"));
    expect((await pending)?.relativeUrl).toBe((await first)?.relativeUrl);
    expect(hub.hasSavedReply(threadUuid)).toBe(true);
    const other = { ...resource, attachmentId: "thread-one-11111111-2222-4333-8444-555555555556" };
    vm.backend.http = async () => new Response("pdf");
    const saved = await hub.assets.keep("vm2", other, answer, vm.backend);
    expect(saved?.relativeUrl).toBeDefined();
    vm.backend.http = async () => {
      throw new Error("unexpected download");
    };
    expect((await hub.assets.keep("vm2", other, answer, vm.backend, "Thread One"))?.relativeUrl).toBeDefined();
    expect(hub.hasSavedReply("Thread One")).toBe(true);
    close();
  });

  test("a failed refresh from either the VM or a device leaves a readable CSV while asleep", async () => {
    const vm = fakeVm();
    const backends: Record<string, Backend | undefined> = { vm1: vm.backend };
    const { hub, store, call, client, close, woken } = setup(backends);
    store.insertProject({ id: "app", url: "https://github.com/acme/app.git", branch: "main", title: "App", createdAt: 0 });
    store.addProjectVm("app", "vm1");
    store.setCheckout("app", "vm1", "/workspace/wt");
    const thread = { id: threadUuid, projectId: "app", worktreePath: "/workspace/wt" };
    const projection = { thread, messages: [{ role: "assistant", text: "[Sheet](results.csv)" }] };
    vm.backend.json = async <T>() => ({ projection }) as T;
    await hub.fleet.onConnect("vm1", vm.backend);
    vm.report({ kind: "snapshot", snapshot: { projects: [], threads: [thread] } });
    await hub.saveBeforeSleep("vm1");
    const input = { cwd: "/vms/vm1/workspace/wt", relativePath: "results.csv" };
    const first = value(await call("projects.readFile", input));
    expect(first.contents).toContain("1,2");
    const invoke = vm.backend.call.bind(vm.backend);
    vm.backend.call = async <T>(tag: string, input: unknown) => {
      if (tag === "projects.readFile") throw new Error("timed out");
      return invoke<T>(tag, input);
    };
    hub.cacheProjection(threadUuid, "vm1", projection, thread);
    await hub.saveBeforeSleep("vm1");
    const viewer = { ...client, access: { level: "view" as const, projects: null } };
    woken.length = 0;
    backends.vm1 = undefined;
    expect(value(await call("projects.readFile", input, viewer))).toEqual(first);
    backends.vm1 = vm.backend;
    vm.backend.request = (_tag, _input, receive) => {
      queueMicrotask(() => receive({ _tag: "Exit", exit: { _tag: "Failure", cause: [{ _tag: "Fail", error: { _tag: "ProjectReadFileError" } }] } }));
      return () => {};
    };
    expect(failure(await call("projects.readFile", input))).toContain("ProjectReadFileError");
    woken.length = 0;
    backends.vm1 = undefined;
    expect(value(await call("projects.readFile", input, viewer))).toEqual(first);
    expect(woken).toEqual([]);
    // An explicit missing result is different from a timeout.
    backends.vm1 = vm.backend;
    vm.backend.call = async <T>(tag: string, input: unknown) => {
      if (tag === "projects.readFile") return { exists: false, contents: "" } as T;
      return invoke<T>(tag, input);
    };
    hub.cacheProjection(threadUuid, "vm1", projection, thread);
    await hub.saveBeforeSleep("vm1");
    backends.vm1 = undefined;
    expect(failure(await call("projects.readFile", input, viewer))).toContain("asleep");
    close();
  });

  test("reading a complete transcript cannot hold the VM awake to save its files", async () => {
    const vm = fakeVm();
    const { hub, close, store } = setup({ vm1: vm.backend });
    let leases = 0;
    hub.fleet.lease = () => {
      leases++;
      return () => {};
    };
    const thread = { id: threadUuid };
    hub.cacheProjection(threadUuid, "vm1", { thread, messages: [{ role: "assistant", text: "[Movie](/workspace/movie.mp4)" }] });
    await Bun.sleep(0);
    expect(store.projection(threadUuid, "vm1")).toBeTruthy();
    expect(leases).toBe(0);
    expect(vm.assets).toEqual([]);
    close();
  });

  test("a view-only subscriber replaying events cannot schedule file transfers", async () => {
    const vm = fakeVm();
    const { hub, client, rpc, close } = setup({ vm1: vm.backend });
    const viewer = { ...client, access: { level: "view" as const, projects: null } };
    let refreshes = 0;
    hub.refreshProjectionSoon = () => { refreshes++; };
    let replayed = false;
    vm.backend.request = (_tag, _input, receive) => {
      replayed = true;
      receive({ _tag: "Chunk", values: [{ kind: "event", sequence: 2 }] });
      return () => {};
    };
    hub.sawLive(viewer.clientId, "vm1", threadUuid, 1);
    await rpc.handle(viewer, { _tag: "Request", id: 1, tag: "orchestration.subscribeThread", payload: { threadId: threadUuid, afterSequence: 1 } });
    expect(replayed).toBe(true);
    expect(refreshes).toBe(0);
    close();
  });

  test("expired and altered video links fail but a new link works while asleep", async () => {
    const vm = fakeVm();
    const backends: Record<string, Backend | undefined> = { vm1: vm.backend };
    const { call, fetch, close, woken, store } = setup(backends);
    const resource = { _tag: "media-file", threadId: threadUuid, path: "clip.mp4" };
    vm.serve(() => new Response("movie", { headers: { "content-type": "video/mp4" } }));
    const first = value(await call("assets.createUrl", { resource }));
    backends.vm1 = undefined;
    const url = String(first.relativeUrl);
    try {
      setSystemTime(new Date(Number(first.expiresAt) + 1));
      expect((await fetch(url)).status).toBe(404);
      expect((await fetch(url.replace(String(first.expiresAt), String(Date.now() + 1000)))).status).toBe(404);
      expect((await fetch(url.replace(/\.\d+\.[a-f0-9]+\//, "/"))).status).toBe(404);
      // The old gateway treats every routable row ID as a permanent image link after a rollback.
      const saved = store.db.one<{ id: string }>("SELECT id FROM kept_images")!;
      expect(bridgeAssetUrl.test(`/api/assets/kept.${saved.id}/movie.mp4`)).toBe(false);
      const fresh = value(await call("assets.createUrl", { resource }));
      expect(await (await fetch(String(fresh.relativeUrl))).text()).toBe("movie");
      expect(woken).toEqual([]);
    } finally {
      setSystemTime();
      close();
    }
  });

  test("images saved without size metadata still serve all bytes after an upgrade", async () => {
    const vm = fakeVm();
    const { call, fetch, store, close } = setup({ vm1: vm.backend });
    vm.serve(() => new Response("jpeg", { headers: { "content-type": "image/jpeg" } }));
    const resource = { _tag: "media-file", threadId: threadUuid, path: "photo.jpg" };
    const saved = value(await call("assets.createUrl", { resource }));
    store.db.run("UPDATE kept_images SET size_bytes = NULL");
    expect(await (await fetch(String(saved.relativeUrl))).text()).toBe("jpeg");
    close();
  });

  test("a missing linked text preview can wake on read while unrelated probes cannot", async () => {
    const vm = fakeVm();
    const backends: Record<string, Backend | undefined> = { vm1: vm.backend };
    const { hub, store, call, client, close, woken } = setup(backends);
    store.insertProject({ id: "app", url: "https://github.com/acme/app.git", branch: "main", title: "App", createdAt: 0 });
    store.addProjectVm("app", "vm1");
    store.setCheckout("app", "vm1", "/workspace/app");
    const thread = { id: threadUuid, projectId: "app", worktreePath: "/workspace/wt" };
    const projection = { thread, messages: [{ role: "assistant", text: "[Movie](movie.mp4) [Notes](notes.txt) [Sheet](data.csv) [Config](notes.ini)" }] };
    vm.backend.json = async <T>() => ({ projection }) as T;
    const invoke = vm.backend.call.bind(vm.backend);
    vm.backend.call = async <T>(tag: string, input: unknown) => {
      if (tag === "projects.readFile") throw new Error("preview unavailable");
      if (tag === "assets.createUrl") {
        const { resource } = input as { resource: Wire };
        if (resource.path === "/workspace/wt/notes.ini" && !resource.disposition) throw new T3Rejected(tag, "vm1");
      }
      return invoke<T>(tag, input);
    };
    await hub.fleet.onConnect("vm1", vm.backend);
    vm.report({ kind: "snapshot", snapshot: { projects: [], threads: [thread] } });
    await hub.saveBeforeSleep("vm1");
    expect(hub.hasSavedReply(threadUuid)).toBe(true);
    backends.vm1 = undefined;
    store.updateVm("vm1", { state: "sleeping" });
    hub.fleet.ensure = async (id) => {
      woken.push(id);
      return vm.backend;
    };
    const input = { cwd: "/vms/vm1/workspace/wt", relativePath: "notes.txt" };
    const viewer = { ...client, access: { level: "view" as const, projects: null } };
    expect(failure(await call("projects.readFile", input, viewer))).toContain("asleep");
    expect(failure(await call("projects.readFile", { ...input, relativePath: "probe.txt" }))).toContain("asleep");
    expect(woken).toEqual([]);
    expect(value(await call("projects.readFile", input)).relativePath).toBe("notes.txt");
    expect(woken).toEqual(["vm1"]);
    expect(value(await call("projects.readFile", input, viewer)).relativePath).toBe("notes.txt");
    // All copies expire while the thread stays open. Its links still have to work.
    hub.assets.sweep(Date.now() + 25 * 60 * 60_000);
    expect(hub.hasSavedReply(threadUuid)).toBe(false);
    expect(value(await call("projects.readFile", input)).relativePath).toBe("notes.txt");
    expect(woken).toEqual(["vm1", "vm1"]);
    expect(value(await call("projects.readFile", { ...input, relativePath: "data.csv" })).relativePath).toBe("data.csv");
    expect(woken).toEqual(["vm1", "vm1", "vm1"]);
    expect(value(await call("projects.readFile", { ...input, relativePath: "notes.ini" }))?.relativePath).toBe("notes.ini");
    expect(woken).toHaveLength(4);
    close();
  });

  test("a missing text link from a moved thread cannot wake the former checkout", async () => {
    const vm = fakeVm();
    const backends: Record<string, Backend | undefined> = { vm1: vm.backend };
    const { hub, store, call, woken, close } = setup(backends);
    store.insertProject({ id: "app", url: "https://github.com/acme/app.git", branch: "main", title: "App", createdAt: 0 });
    store.addProjectVm("app", "vm1");
    store.setCheckout("app", "vm1", "/workspace/app");
    const thread = { id: threadUuid, projectId: "app", worktreePath: "/workspace/app" };
    const projection = { thread, messages: [{ role: "assistant", text: "[Notes](notes.txt)" }] };
    vm.backend.json = async <T>() => ({ projection }) as T;
    await hub.fleet.onConnect("vm1", vm.backend);
    vm.report({ kind: "snapshot", snapshot: { projects: [], threads: [thread] } });
    await hub.saveBeforeSleep("vm1");
    hub.assets.sweep(Date.now() + 25 * 60 * 60_000);
    const input = { cwd: "/projects/app/app", relativePath: "notes.txt" };
    expect(hub.readPreview("vm1", input, { ...input, cwd: "/workspace/app" })?.linked).toBe(true);
    vm.report({ kind: "thread.updated", thread: { ...thread, projectId: "other", worktreePath: "/workspace/other" }, location: "active" });
    backends.vm1 = undefined;
    expect(failure(await call("projects.readFile", input))).toContain("asleep");
    expect(woken).toEqual([]);
    close();
  });

  test("an authorized live app can wake a sleeping VM even when its thread has saved files", async () => {
    const vm = fakeVm();
    const backends: Record<string, Backend | undefined> = { vm1: vm.backend };
    const { hub, call, client, woken, close } = setup(backends);
    await call("assets.createUrl", { resource: { _tag: "media-file", threadId: threadUuid, path: "clip.mp4" } });
    expect(hub.hasSavedReply(threadUuid)).toBe(true);
    backends.vm1 = undefined;
    hub.fleet.ensure = async (id) => {
      woken.push(id);
      return vm.backend;
    };
    const resource = {
      _tag: "attachment",
      attachmentId: `${threadUuid}-11111111-2222-4333-8444-555555555555`,
      renderIntent: "mcp-app",
      disposition: "inline",
      mimeType: "text/html",
    };
    const viewer = { ...client, access: { level: "view" as const, projects: null } };
    expect(failure(await call("assets.createUrl", { resource }, viewer))).toContain("asleep");
    expect(woken).toEqual([]);
    expect(value(await call("assets.createUrl", { resource }))?.relativeUrl).toContain("/vm1.");
    expect(woken).toEqual(["vm1"]);
    close();
  });

  test("a failed download retries on the next save pass without retrying oversized files forever", async () => {
    const vm = fakeVm();
    const { hub, close } = setup({ vm1: vm.backend });
    const thread = { id: threadUuid, worktreePath: "/workspace/wt" };
    const projection = { thread, messages: [{ role: "assistant", text: "[Movie](movie.mp4) [Large](large.mp4)" }] };
    vm.backend.json = async <T>() => ({ projection }) as T;
    const invoke = vm.backend.call.bind(vm.backend);
    vm.backend.call = async <T>(tag: string, input: unknown) => {
      if (tag !== "assets.createUrl") return invoke<T>(tag, input);
      const path = (input as { resource: Wire }).resource.path;
      return { relativeUrl: "/api/assets/token/" + String(path).split("/").at(-1), fileRevision: "1" } as T;
    };
    let movies = 0;
    let large = 0;
    vm.backend.http = async (path) => {
      if (path.endsWith("large.mp4")) {
        large++;
        return new Response(null, { headers: { "content-length": "100000000" } });
      }
      if (++movies === 1) throw new Error("connection reset");
      if (movies === 2) return new Response(null, { status: 503 });
      return new Response("movie", { headers: { "content-type": "video/mp4" } });
    };
    await hub.fleet.onConnect("vm1", vm.backend);
    vm.report({ kind: "snapshot", snapshot: { projects: [], threads: [thread] } });
    await Bun.sleep(0);
    expect(movies).toBe(1);
    expect(hub.hasSavedReply(threadUuid)).toBe(false);
    await hub.saveBeforeSleep("vm1");
    expect(movies).toBe(2);
    expect(hub.hasSavedReply(threadUuid)).toBe(false);
    await hub.saveBeforeSleep("vm1");
    expect(movies).toBe(3);
    expect(hub.hasSavedReply(threadUuid)).toBe(true);
    await hub.saveBeforeSleep("vm1");
    expect(large).toBe(3);
    close();
  });

  test("a restricted device cannot read a file if a thread changes projects during wake", async () => {
    const vm = fakeVm();
    const backends: Record<string, Backend | undefined> = { vm1: vm.backend };
    const { hub, call, client, close } = setup(backends);
    await hub.fleet.onConnect("vm1", vm.backend);
    const thread = { id: threadUuid, projectId: "old", worktreePath: "/workspace/wt" };
    vm.report({ kind: "snapshot", snapshot: { projects: [], threads: [thread] } });
    backends.vm1 = undefined;
    let wakes = 0;
    hub.fleet.ensure = async () => {
      wakes++;
      backends.vm1 = vm.backend;
      vm.report({ kind: "thread.updated", thread: { ...thread, projectId: "new" }, location: "active" });
      return vm.backend;
    };
    const reader = { ...client, access: { level: "full" as const, projects: ["old"] } };
    const resource = { _tag: "media-file", threadId: threadUuid, path: "result.mp4" };
    const result = await call("assets.createUrl", { resource }, reader);
    expect(wakes).toBe(1);
    expect(failure(result)).toContain("EnvironmentAuthorizationError");
    expect(vm.requests.some(({ tag }) => tag === "assets.createUrl")).toBe(false);

    // A reader allowed in both projects may fetch the file, but the old project cannot reuse it.
    vm.report({ kind: "thread.updated", thread, location: "active" });
    backends.vm1 = undefined;
    expect(value(await call("assets.createUrl", { resource })).relativeUrl).toContain("/kept.");
    backends.vm1 = undefined;
    expect(hub.hasSavedReply(threadUuid)).toBe(true);
    vm.report({ kind: "thread.updated", thread, location: "active" });
    expect(hub.hasSavedReply(threadUuid)).toBe(false);
    close();
  });

  test("an interrupted save retries on reconnect even if the thread did not change", async () => {
    const vm = fakeVm();
    const backends: Record<string, Backend | undefined> = { vm1: vm.backend };
    const { hub, close } = setup(backends);
    const thread = { id: threadUuid, worktreePath: "/workspace/wt" };
    const projection = { thread, messages: [{ role: "assistant", text: "[Movie](movie.mp4)" }] };
    vm.backend.json = async <T>() => ({ projection }) as T;
    const started = Promise.withResolvers<void>();
    const transfer = Promise.withResolvers<Response>();
    vm.backend.http = () => {
      started.resolve();
      return transfer.promise;
    };
    await hub.fleet.onConnect("vm1", vm.backend);
    const snapshot = { kind: "snapshot", snapshot: { projects: [], threads: [thread] } };
    vm.report(snapshot);
    await started.promise;
    // The replacement connection reports the same thread before the first transfer fails.
    const next = fakeVm();
    next.backend.json = vm.backend.json;
    next.serve(() => new Response("movie", { headers: { "content-type": "video/mp4" } }));
    backends.vm1 = next.backend;
    await hub.fleet.onConnect("vm1", next.backend);
    next.report(snapshot);
    await Bun.sleep(0);
    const saving = hub.saveBeforeSleep("vm1");
    transfer.reject(new Error("VM disconnected"));
    await saving;
    expect(next.assets).toHaveLength(1);
    expect(hub.hasSavedReply(threadUuid)).toBe(true);
    close();
  });

  test("a view-only request for an awake VM's file cannot delay idle sleep", async () => {
    const vm = fakeVm();
    const { call, hub, client, close } = setup({ vm1: vm.backend });
    let leases = 0;
    hub.fleet.lease = () => {
      leases++;
      return () => {};
    };
    const resource = { _tag: "media-file", threadId: threadUuid, path: "clip.mp4" };
    const viewer = { ...client, access: { level: "view" as const, projects: null } };
    expect(value(await call("assets.createUrl", { resource }, viewer)).relativeUrl).toContain("/kept.");
    expect(leases).toBe(0);
    close();
  });

  test("a saved attachment with no disposition can be downloaded while asleep", async () => {
    const vm = fakeVm();
    const backends: Record<string, Backend | undefined> = { vm1: vm.backend };
    const { call, fetch, close, woken } = setup(backends);
    const resource = { _tag: "attachment", attachmentId: `${threadUuid}-11111111-2222-4333-8444-555555555555` };
    await call("assets.createUrl", { resource });
    backends.vm1 = undefined;
    const saved = value(await call("assets.createUrl", { resource: { ...resource, disposition: "attachment" } }));
    expect((await fetch(String(saved.relativeUrl))).headers.get("content-disposition")).toBe("attachment");
    expect(woken).toEqual([]);
    close();
  });

  test("a failed refresh preserves a published video URL without issuing it to new readers", async () => {
    const vm = fakeVm();
    const backends: Record<string, Backend | undefined> = { vm1: vm.backend };
    const { call, fetch, close, hub, woken } = setup(backends);
    const resource = { _tag: "media-file", threadId: threadUuid, path: "clip.mp4" };
    vm.answerAssets({ relativeUrl: "/api/assets/payload.signature/clip.mp4", fileRevision: "1" });
    vm.serve(() => new Response("clip", { headers: { "content-type": "video/mp4" } }));
    const first = value(await call("assets.createUrl", { resource }));
    vm.answerAssets({ fileRevision: "2", relativeUrl: "/api/assets/payload.signature/clip.mp4" });
    vm.serve(() => new Response("cl", { status: 206, headers: { "content-type": "video/mp4" } }));
    expect(value(await call("assets.createUrl", { resource })).relativeUrl).toBe("/api/assets/vm1.payload.signature/clip.mp4");
    expect(await (await fetch(String(first.relativeUrl))).text()).toBe("clip");
    backends.vm1 = undefined;
    hub.fleet.ensure = async (id) => {
      woken.push(id);
      return vm.backend;
    };
    expect(value(await call("assets.createUrl", { resource })).relativeUrl).not.toBe(first.relativeUrl);
    expect(woken).toEqual(["vm1"]);
    close();
  });

  test("an unlinked CSV can be read from cache but a miss cannot wake its VM", async () => {
    const vm = fakeVm();
    const backends: Record<string, Backend | undefined> = { vm1: vm.backend };
    const { call, close, woken, hub, client, store } = setup(backends);
    store.insertProject({ id: "app", url: "https://github.com/acme/app.git", branch: "main", title: "App", createdAt: 0 });
    store.addProjectVm("app", "vm1");
    store.setCheckout("app", "vm1", "/workspace/app");
    const input = { cwd: "/projects/app/app", relativePath: "results.csv" };
    const first = value(await call("projects.readFile", input));
    expect(first.contents).toBe("a,b\n1,2\n");
    woken.length = 0;
    backends.vm1 = undefined;
    expect(value(await call("projects.readFile", input))).toEqual(first);
    const viewer = { ...client, access: { level: "view" as const, projects: null } };
    expect(value(await call("projects.readFile", input, viewer))).toEqual(first);
    expect(failure(await call("projects.readFile", { ...input, relativePath: "other.csv" }, viewer))).toContain("asleep");
    expect(woken).toEqual([]);
    hub.fleet.ensure = async (id) => {
      woken.push(id);
      return vm.backend;
    };
    expect(failure(await call("projects.readFile", { ...input, relativePath: "other.csv" }))).toContain("asleep");
    expect(woken).toEqual([]);
    close();
  });

  test("a thread's image is kept, so it still shows once its VM sleeps, and is fetched from the VM once", async () => {
    const vm1 = fakeVm();
    const backends: Record<string, Backend | undefined> = { vm1: vm1.backend };
    const { call, fetch, close } = setup(backends);
    const resource = { _tag: "attachment", attachmentId: `${threadUuid}-11111111-2222-4333-8444-555555555555`, disposition: "inline" };
    const minted = value(await call("assets.createUrl", { resource }));
    expect(String(minted.relativeUrl)).toMatch(/^\/api\/assets\/kept\.[\da-f-]{36}\/image\.png$/);
    expect(minted.sourcePath).toBe("/vms/vm1/workspace/a.png");
    const image = await fetch(String(minted.relativeUrl));
    expect(await image.text()).toBe("png");
    expect(image.headers.get("content-type")).toBe("image/png");
    expect(image.headers.get("content-security-policy")).toContain("sandbox");
    // The same resource, with its keys in another order, reuses the copy.
    expect(value(await call("assets.createUrl", { resource: { disposition: "inline", attachmentId: resource.attachmentId, _tag: "attachment" } })).relativeUrl).toBe(minted.relativeUrl);
    expect(vm1.assets).toHaveLength(1);

    // Asleep: the link the client already has works, and a new one points at the same copy without asking the VM.
    backends.vm1 = undefined;
    const requests = vm1.requests.length;
    expect(await (await fetch(String(minted.relativeUrl))).text()).toBe("png");
    expect(value(await call("assets.createUrl", { resource }))).toMatchObject({ relativeUrl: minted.relativeUrl, sourcePath: "/vms/vm1/workspace/a.png" });
    expect(vm1.requests).toHaveLength(requests);
    close();
  });

  test("an app drawing a screenshot gets a smaller copy with the same pixels, and a download gets the PNG", async () => {
    const vm1 = fakeVm();
    const { call, fetch, close } = setup({ vm1: vm1.backend });
    // Noise in a few colors: large enough to be worth shrinking, and the pixels show whether any were lost.
    const png = screenshot();
    vm1.serve(() => new Response(png, { headers: { "content-type": "image/png" } }));
    const kept = String(value(await call("assets.createUrl", { resource: { _tag: "attachment", attachmentId: `${threadUuid}-11111111-2222-4333-8444-555555555555` } })).relativeUrl);
    const { attachmentId, relativeUrl } = value(await call("attachments.createUploadUrl", { type: "image", name: "image.png", mimeType: "image/png", sizeBytes: png.byteLength }));
    await fetch(String(relativeUrl), { method: "POST", body: png });
    const held = String(value(await call("assets.createUrl", { resource: { _tag: "attachment", attachmentId } })).relativeUrl);

    for (const url of [kept, held]) {
      for (const drawing of <Record<string, string>[]>[
        { accept: "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8" },
        { accept: "image/*,*/*;q=0.8" },
        { "user-agent": "Dalvik/2.1.0 (Linux; U; Android 16)" },
      ]) {
        // Over Cloudflare, the smaller copy is waited for.
        const drawn = await fetch(url, { headers: { ...drawing, "cf-ray": "1" } });
        const smaller = await drawn.bytes();
        expect(drawn.headers.get("content-type")).toBe("image/webp");
        expect(drawn.headers.get("cache-control")).toContain("immutable");
        expect(drawn.headers.get("vary")).toBe("Accept, User-Agent, Origin");
        const head = await fetch(url, { method: "HEAD", headers: { ...drawing, "cf-ray": "1" } });
        expect(head.headers.get("content-type")).toBe("image/webp");
        expect(smaller.byteLength).toBeLessThan(png.byteLength);
        expect(await pixels(smaller)).toEqual(await pixels(png));
      }
      for (const saving of <Record<string, string>[]>[{ accept: "*/*" }, { accept: "text/html,image/webp,*/*;q=0.8" }, { "user-agent": "okhttp/4.12.0" }]) {
        const saved = await fetch(url, { headers: { ...saving, "cf-ray": "1" } });
        expect(saved.headers.get("content-type")).toBe("image/png");
        expect(await saved.bytes()).toEqual(png);
      }
    }
    // Neither can change, so the VM is asked for its image once.
    await call("assets.createUrl", { resource: { _tag: "attachment", attachmentId: `${threadUuid}-11111111-2222-4333-8444-555555555555` } });
    expect(vm1.requests.filter((request) => request.tag === "assets.createUrl")).toHaveLength(1);
    close();
  });

  test("an animated, damaged or huge PNG is sent as it is", async () => {
    const vm1 = fakeVm();
    const { call, fetch, close } = setup({ vm1: vm1.backend });
    const png = screenshot();
    // Animated: an acTL chunk right after the 33 bytes of signature and header.
    const animated = new Uint8Array(Buffer.concat([png.subarray(0, 33), Buffer.from([0, 0, 0, 8]), Buffer.from("acTL"), new Uint8Array(12), png.subarray(33)]));
    // One bit per pixel, so 30 million pixels in under 4 MB.
    const huge = pngFile(6000, 5000, [1, 0], new Uint8Array(751 * 5000));
    for (const [index, file] of [animated, bytes(30_000), huge].entries()) {
      vm1.serve(() => new Response(file, { headers: { "content-type": "image/png" } }));
      const url = String(value(await call("assets.createUrl", { resource: { _tag: "tool-output-image", threadId: threadUuid, itemId: "item1", index } })).relativeUrl);
      const drawn = await fetch(url, { headers: { accept: "image/webp,*/*", "cf-ray": "1" } });
      expect(drawn.headers.get("content-type")).toBe("image/png");
      expect(await drawn.bytes()).toEqual(file);
    }
    close();
  });

  test("a changed workspace image is kept again, a large one is only relayed, and copies unused for a day are deleted", async () => {
    const vm1 = fakeVm();
    const backends: Record<string, Backend | undefined> = { vm1: vm1.backend };
    const { hub, call, fetch, close } = setup(backends);
    const resource = { _tag: "workspace-file", threadId: threadUuid, path: "chart.png" };
    vm1.answerAssets({ fileRevision: "r1" });
    const first = String(value(await call("assets.createUrl", { resource })).relativeUrl);
    expect(String(value(await call("assets.createUrl", { resource })).relativeUrl)).toBe(first);
    expect(vm1.assets).toHaveLength(1);
    vm1.answerAssets({ fileRevision: "r2" });
    vm1.serve(() => new Response("png2", { headers: { "content-type": "image/png" } }));
    const second = String(value(await call("assets.createUrl", { resource })).relativeUrl);
    expect(second).not.toBe(first);
    expect(await (await fetch(first)).text()).toBe("png");
    expect(await (await fetch(second)).text()).toBe("png2");

    vm1.serve(() => new Response(bytes(10 * 1024 * 1024 + 1), { headers: { "content-type": "image/png" } }));
    const large = value(await call("assets.createUrl", { resource: { _tag: "tool-output-image", threadId: threadUuid, itemId: "item1", index: 0 } }));
    expect(large.relativeUrl).toBe("/api/assets/vm1.payload.signature/image.png");

    expect(hub.assets.sweep(Date.now() + 23 * 60 * 60_000)).toBe(0);
    expect(hub.assets.sweep(Date.now() + 25 * 60 * 60_000)).toBe(2);
    expect((await fetch(first)).status).toBe(404);
    expect((await fetch(second)).status).toBe(404);
    backends.vm1 = undefined;
    hub.fleet.ensure = async () => vm1.backend;
    vm1.serve(() => new Response("png3", { headers: { "content-type": "image/png" } }));
    const refreshed = value(await call("assets.createUrl", { resource }));
    expect(await (await fetch(String(refreshed.relativeUrl))).text()).toBe("png3");
    close();
  });

  test("a held upload is found, served safely and deleted on request", async () => {
    const { call, fetch, close } = setup({});
    const page = new TextEncoder().encode("<script>alert(1)</script>");
    const minted = value(await call("attachments.createUploadUrl", { type: "file", name: "x.html", mimeType: "text/html", sizeBytes: page.byteLength }));
    await fetch(String(minted.relativeUrl), { method: "POST", body: page });
    const resource = { _tag: "attachment", attachmentId: minted.attachmentId };
    const asset = value(await call("assets.createUrl", { resource }));
    const served = await fetch(String(asset.relativeUrl));
    expect(await served.text()).toBe("<script>alert(1)</script>");
    expect(served.headers.get("content-type")).toBe("application/octet-stream");
    expect(served.headers.get("content-security-policy")).toContain("sandbox");

    // A void answer still carries `value`, which the client requires.
    expect(await call("attachments.delete", { attachmentId: minted.attachmentId })).toEqual({ _tag: "Success", value: null });
    expect((await call("assets.createUrl", { resource })).cause).toEqual([{ _tag: "Fail", error: expect.objectContaining({ _tag: "AssetAttachmentNotFoundError" }) }]);
    expect((await fetch(String(asset.relativeUrl))).status).toBe(404);
    close();
  });

  test("clients are told uploads work when the VMs take them, up to what VM Bridge holds", () => {
    const { hub, close } = setup({}, { attachmentUploads: true, questionAttachments: true, fileAttachments: { maxUploadBytes: 500 * 1024 * 1024 } });
    expect(hub.descriptor().capabilities).toMatchObject({ attachmentUploads: true, questionAttachments: true, fileAttachments: { maxUploadBytes: 50 * 1024 * 1024 } });
    close();
    const older = setup({}, {});
    expect(older.hub.descriptor().capabilities).toMatchObject({ attachmentUploads: false });
    expect(older.hub.descriptor().capabilities).not.toHaveProperty("fileAttachments");
    older.close();
  });
});
