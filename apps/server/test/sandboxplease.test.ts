import { describe, expect, test } from "bun:test";
import { SandboxError } from "@opencoredev/sandbox-sdk";
import { sandboxplease } from "../src/providers/sandboxplease.ts";

interface Call {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: Headers;
  body: string;
}

type Answer = { status?: number; json?: unknown; bytes?: Uint8Array; ndjson?: unknown[] };

/** A fake SandboxPlease API: `route` answers each call, and every call is recorded. */
function fakeApi(route: (call: Call) => Answer) {
  const calls: Call[] = [];
  const fetch = async (input: string, init: RequestInit) => {
    const url = new URL(input);
    const body = init.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : String(init.body ?? "");
    const call = { method: init.method ?? "GET", path: url.pathname, query: url.searchParams, headers: new Headers(init.headers), body };
    calls.push(call);
    const answer = route(call);
    if (answer.ndjson) {
      const text = answer.ndjson.map((event) => JSON.stringify(event)).join("\n") + "\n";
      return new Response(text, { status: 200, headers: { "content-type": "application/x-ndjson" } });
    }
    const payload = answer.bytes ?? JSON.stringify(answer.json ?? {});
    return new Response(payload, { status: answer.status ?? 200, headers: { "content-type": answer.bytes ? "application/octet-stream" : "application/json" } });
  };
  return { calls, provider: sandboxplease({ apiKey: "sp-v1-secret", baseUrl: "https://api.example.test", fetch }) };
}

const sandbox = (status = "running", id = "sbx_1") => ({ id, provider: "instabox", status, started_at: "2026-12-01T10:00:00Z", end_reason: null });
const apiError = (status: number, code: string, message = "SandboxPlease's own words.") => ({
  status,
  json: { error: { code, message, hint: "", docs_url: "", request_id: "req_1" } },
});
const exited = (stdout = "", exitCode = 0) => ({ ndjson: [...(stdout ? [{ type: "stdout", data: stdout }] : []), { type: "exit", exit_code: exitCode }] });
const isExec = (call: Call) => call.method === "POST" && call.path.endsWith("/exec");
const execBody = (call: Call) => JSON.parse(call.body) as { cmd: string; timeout: number; stream: boolean };

describe("SandboxPlease sandboxes", () => {
  test("a create asks for a day-long sandbox that can pause and open ports, under VM Bridge's key, and gets /workspace", async () => {
    const { calls, provider } = fakeApi((call) => {
      if (call.method === "POST" && call.path === "/v1/sandboxes") return { status: 201, json: sandbox() };
      if (isExec(call)) return exited();
      return { json: sandbox() };
    });
    const info = await provider.create({ key: "vm1", size: "medium", labels: { vmbridge: "b1" } });

    expect(calls[0]!.headers.get("authorization")).toBe("Bearer sp-v1-secret");
    expect(calls[0]!.headers.get("idempotency-key")).toBe("vmbridge-vm1");
    expect(JSON.parse(calls[0]!.body)).toEqual({
      sandbox: "auto",
      size: { cpu: 4, memory_gb: 8 },
      timeout: 86400,
      provider: { require: ["pause", "ports"], ignore: ["blaxel", "freestyle"], order: ["instabox", "tensorlake"], allow_fallbacks: true },
    });
    expect(execBody(calls[1]!).cmd).toContain("sudo -n install -d");
    expect(info).toEqual({ id: "sbx_1", key: "vm1", labels: {}, state: "running", createdAt: Date.parse("2026-12-01T10:00:00Z") });
  });

  test("an account younger than 7 days gets the lifetime SandboxPlease allows, under the same key", async () => {
    let creates = 0;
    const { calls, provider } = fakeApi((call) => {
      if (call.method === "POST" && call.path === "/v1/sandboxes") {
        creates++;
        return creates === 1 ? apiError(403, "new_account_limit", "New accounts keep a sandbox at most 3600 seconds") : { status: 201, json: sandbox() };
      }
      return exited();
    });
    await provider.create({ key: "vm1", size: "small", labels: {} });

    const bodies = calls.filter((call) => call.path === "/v1/sandboxes").map((call) => JSON.parse(call.body).timeout);
    expect(bodies).toEqual([86400, 3600]);
    expect(calls.filter((call) => call.path === "/v1/sandboxes").map((call) => call.headers.get("idempotency-key"))).toEqual(["vmbridge-vm1", "vmbridge-vm1"]);
  });

  test("a new account at its limit of running sandboxes is a full plan, not retried", async () => {
    const { calls, provider } = fakeApi(() => apiError(403, "new_account_limit", "New accounts run at most 3 sandboxes at once"));
    const error = await provider.create({ key: "vm1", labels: {} }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(SandboxError);
    expect((error as SandboxError).code).toBe("quota");
    expect(calls.length).toBe(1);
  });

  test("a key whose sandbox has ended starts its replacement under the next stable key", async () => {
    const { calls, provider } = fakeApi((call) => {
      if (call.method === "POST" && call.path === "/v1/sandboxes") {
        const key = call.headers.get("idempotency-key");
        return { json: key === "vmbridge-vm1" ? sandbox("killed", "sbx_old") : sandbox("running", "sbx_new") };
      }
      return exited();
    });
    const info = await provider.create({ key: "vm1", labels: {} });

    const keys = calls.filter((call) => call.path === "/v1/sandboxes").map((call) => call.headers.get("idempotency-key"));
    expect(keys).toEqual(["vmbridge-vm1", "vmbridge-vm1-r1"]);
    expect(info.id).toBe("sbx_new");
  });

  test("repeating a create after its replacement started finds that replacement, not a new one", async () => {
    // SandboxPlease returns the sandbox a key first created on every later create with that key.
    const byKey = new Map<string, ReturnType<typeof sandbox>>([
      ["vmbridge-vm1", sandbox("killed", "sbx_old")],
      ["vmbridge-vm1-r1", sandbox("killed", "sbx_r1")],
    ]);
    let started = 0;
    const { calls, provider } = fakeApi((call) => {
      if (call.method === "POST" && call.path === "/v1/sandboxes") {
        const key = call.headers.get("idempotency-key")!;
        if (!byKey.has(key)) byKey.set(key, sandbox("running", `sbx_new_${++started}`));
        return { json: byKey.get(key) };
      }
      return exited();
    });
    const first = await provider.create({ key: "vm1", labels: {} });
    const again = await provider.create({ key: "vm1", labels: {} });

    expect(first.id).toBe("sbx_new_1");
    expect(again.id).toBe("sbx_new_1");
    expect(started).toBe(1);
    const keys = calls.filter((call) => call.path === "/v1/sandboxes").map((call) => call.headers.get("idempotency-key"));
    expect(keys).toEqual(["vmbridge-vm1", "vmbridge-vm1-r1", "vmbridge-vm1-r2", "vmbridge-vm1", "vmbridge-vm1-r1", "vmbridge-vm1-r2"]);
  });

  test("an ended sandbox is gone, and SandboxPlease's codes map to the SDK's", async () => {
    const { provider } = fakeApi((call) => (call.path === "/v1/sandboxes/sbx_1" ? { json: sandbox("killed") } : apiError(409, "sandbox_ended")));
    const gone = await provider.connect("sbx_1").catch((caught: unknown) => caught);
    expect((gone as SandboxError).code).toBe("not_found");

    const { provider: refusing } = fakeApi(() => apiError(401, "invalid_key"));
    const refused = await refusing.verify().catch((caught: unknown) => caught);
    expect((refused as SandboxError).code).toBe("auth");
    expect(String(refused)).not.toContain("sp-v1-secret");
  });

  test("pause and resume skip a sandbox already in that state", async () => {
    let status = "running";
    const { calls, provider } = fakeApi((call) => {
      if (call.path.endsWith("/pause")) status = "paused";
      if (call.path.endsWith("/resume")) status = "running";
      return { json: sandbox(status) };
    });
    await provider.pause!("sbx_1");
    await provider.pause!("sbx_1");
    await provider.resume!("sbx_1");
    expect(calls.filter((call) => call.method === "POST").map((call) => call.path)).toEqual(["/v1/sandboxes/sbx_1/pause", "/v1/sandboxes/sbx_1/resume"]);
  });
});

describe("SandboxPlease commands and files", () => {
  test("stdin goes up as a file only the VM's user can read, and output streams back in order", async () => {
    const chunks: string[] = [];
    const { calls, provider } = fakeApi((call) => {
      if (call.method === "PUT") return { json: { path: call.query.get("path"), bytes: 1 } };
      if (isExec(call) && execBody(call).cmd.startsWith("chmod")) return exited();
      if (isExec(call)) return { ndjson: [{ type: "stdout", data: "a" }, { type: "stderr", data: "b" }, { type: "stdout", data: "c" }, { type: "exit", exit_code: 3 }] };
      return { json: {} };
    });
    const result = await provider.exec("sbx_1", {
      command: "cat",
      cwd: "/workspace",
      env: { NAME: "value" },
      stdin: "secret input",
      timeoutMs: 10_000,
      onChunk: (chunk) => chunks.push(`${chunk.stream}:${chunk.text}`),
    });

    const upload = calls.find((call) => call.method === "PUT")!;
    expect(upload.query.get("path")).toStartWith("/tmp/.sandbox-sdk/input/");
    expect(upload.body).toBe("secret input");
    expect(execBody(calls[1]!).cmd).toBe(`chmod 600 '${upload.query.get("path")}'`);
    const run = execBody(calls[2]!);
    expect(run.stream).toBe(true);
    expect(run.cmd).toContain(`< '${upload.query.get("path")}'`);
    expect(run.cmd).toContain("export NAME=");
    expect(chunks).toEqual(["stdout:a", "stderr:b", "stdout:c"]);
    expect(result).toEqual({ exitCode: 3, timedOut: false });
  });

  test("a missing file is file_not_found, and a sandbox that ended stays not_found", async () => {
    const { provider } = fakeApi((call) => {
      if (call.method === "GET" && call.path.endsWith("/files")) return apiError(502, "provider_error");
      if (isExec(call)) return exited("SDK_FILE_NOT_FOUND\n");
      return { json: {} };
    });
    const missing = await provider.files.read("sbx_1", "/workspace/nope").catch((caught: unknown) => caught);
    expect((missing as SandboxError).code).toBe("file_not_found");

    const { provider: ended } = fakeApi(() => apiError(409, "sandbox_ended"));
    const gone = await ended.files.read("sbx_1", "/workspace/file").catch((caught: unknown) => caught);
    expect((gone as SandboxError).code).toBe("not_found");
  });

  test("a listing ignores the newline some providers add after the last entry", async () => {
    const { provider } = fakeApi(() => exited("f|12|1764583200.5|b.txt\0d|4096|1764583100|a dir\0l|7|1764583000|link\0\n"));
    const entries = await provider.files.list("sbx_1", "/workspace/");

    expect(entries).toEqual([
      { path: "/workspace/a dir", type: "directory", size: 4096, modifiedAt: 1764583100000 },
      { path: "/workspace/b.txt", type: "file", size: 12, modifiedAt: 1764583200500 },
      { path: "/workspace/link", type: "symlink", size: 7, modifiedAt: 1764583000000 },
    ]);
  });

  test("a port's URL comes back after one request has opened a connection to it", async () => {
    const { calls, provider } = fakeApi((call) => {
      if (call.path.endsWith("/ports/3773")) return { json: { url: "https://3773-box.provider.test" } };
      return { status: 502, json: {} };
    });
    const preview = await provider.previewUrl("sbx_1", 3773);

    expect(preview).toEqual({ url: "https://3773-box.provider.test" });
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual(["GET /v1/sandboxes/sbx_1/ports/3773", "GET /"]);
  });
});
