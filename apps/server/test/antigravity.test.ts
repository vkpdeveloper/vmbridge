import { afterEach, beforeEach, expect, test } from "bun:test";
import { AntigravityLogins, configureAntigravity } from "../src/agent-auth/antigravity.ts";
import { InvalidSignIn } from "../src/agent-auth/profiles.ts";
import { openDatabase } from "../src/bun/sqlite.ts";
import { Settings } from "../src/settings.ts";
import type { Fleet } from "../src/fleet.ts";
import type { Backend, Frame } from "../src/vm/backend.ts";
import { antigravityInstance, antigravityTokenPath } from "../src/vm/runtime.ts";

const google = "https://accounts.google.com/o/oauth2/auth?redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&state=test";
const token = JSON.stringify({ token: { access_token: "access", refresh_token: "refresh" } });

let db: ReturnType<typeof openDatabase>;
let logins: AntigravityLogins;
beforeEach(() => {
  db = openDatabase(":memory:");
  logins = new AntigravityLogins(new Settings(db));
});
afterEach(() => db.close());

function vm(url = google, file = token) {
  let instanceId = "";
  let installed = false;
  let responded = false;
  let registered = false;
  const calls: string[] = [];
  const backend = {
    vmId: "vm1",
    async call(tag: string, payload: Record<string, unknown>) {
      calls.push(tag);
      if (tag === "server.updateSettings") {
        const mutation = payload.providerInstanceMutation as { operation: string; instanceId: string };
        instanceId = mutation.operation === "remove" ? "" : mutation.instanceId;
      }
      if (tag === "server.getConfig") {
        const providers = registered ? [{ instanceId, driver: "antigravity", enabled: true }] : [];
        registered = true;
        return { providers };
      }
      if (tag === "provider.install.start") installed = true;
      if (tag === "provider.auth.respond") {
        expect(payload).toEqual({ instanceId, flowId: "flow", interactionId: "flow", response: { type: "credentials", values: { code: "code" } } });
        responded = true;
      }
    },
    request(tag: string, _: unknown, handler: (f: Frame) => void) {
      calls.push(tag);
      const state = tag === "provider.install.subscribe"
        ? installed ? { phase: "succeeded", installedVersion: "1.5.30" } : { phase: "idle" }
        : responded ? { phase: "succeeded" } : { phase: "waiting", flowId: "flow", authorizationUrl: url, interaction: { type: "credentials", id: "flow" } };
      queueMicrotask(() => handler({ _tag: "Chunk", values: [state] }));
      return () => {};
    },
  } as unknown as Backend;
  const box = {
    files: { read: async (path: string) => {
      expect(path).toBe(antigravityTokenPath(instanceId));
      expect(instanceId).not.toBe(antigravityInstance);
      return file;
    } },
    run: async (command: string) => {
      calls.push(command);
      return { ok: true };
    },
  };
  const fleet = {
    connected: () => ["vm1"], backend: () => backend, box: () => box, lease: () => () => calls.push("released"),
  } as unknown as Fleet;
  return { fleet, backend, box, calls, id: () => instanceId };
}

const removeTokens = (path: string) => `rm -f ${path} ${path.replace("/antigravity-acp/", "/usage-home/.gemini/antigravity-cli/")}`;

test("a concurrent cancel reports that finish already owns the sign-in, including during cleanup", async () => {
  const { fleet, box } = vm();
  const login = await logins.start(fleet);
  const cleanup = Promise.withResolvers<{ ok: boolean }>();
  const removing = Promise.withResolvers<void>();
  box.run = () => { removing.resolve(); return cleanup.promise; };
  const finishing = logins.finish(fleet, login.id, "code");
  await expect(logins.cancel(login.id)).rejects.toThrow("already being completed");
  await removing.promise;
  const cancel = logins.cancel(login.id);
  cleanup.resolve({ ok: true });
  await expect(cancel).rejects.toThrow("already being completed");
  expect(await finishing).toBe(token);
});

test("Antigravity waits for registration, installs, and completes a one-use Google login in an isolated profile", async () => {
  const { fleet, calls, id } = vm();
  const login = await logins.start(fleet);
  expect(login.url).toBe(google);
  expect(calls.slice(1, 3)).toEqual(["server.getConfig", "server.getConfig"]);
  expect(calls).toContain("provider.install.start");
  const path = antigravityTokenPath(id());
  expect(await logins.finish(fleet, login.id, "code")).toBe(token);
  expect(id()).toBe("");
  expect(calls.slice(-2)).toEqual([removeTokens(path), "released"]);
  await expect(logins.finish(fleet, login.id, "code")).rejects.toThrow(InvalidSignIn);
});

test("Antigravity rejects unexpected callbacks, invalid profiles and cancelled attempts", async () => {
  const bad = vm(google + "&redirect_uri=https://example.com");
  await expect(logins.start(bad.fleet)).rejects.toThrow(InvalidSignIn);
  expect(bad.calls.at(-1)).toBe("released");
  const { fleet, calls } = vm(google, "malformed-secret");
  const first = await logins.start(fleet);
  await logins.cancel(first.id);
  await expect(logins.finish(fleet, first.id, "code")).rejects.toThrow(InvalidSignIn);
  expect(calls).not.toContain("provider.auth.respond");
  const second = await logins.start(fleet);
  await expect(logins.finish(fleet, second.id, "code")).rejects.toThrow("Could not verify");
  expect(calls.at(-1)).toBe("released");
});

test("a failed temporary token deletion blocks sign-in and can be retried without reusing the code", async () => {
  const { fleet, calls, box } = vm();
  const login = await logins.start(fleet);
  const remove = box.run;
  box.run = async () => ({ ok: false });
  await expect(logins.finish(fleet, login.id, "code")).rejects.toThrow("clean up");
  expect(calls).toContain("released");
  await expect(logins.finish(fleet, login.id, "code")).rejects.toThrow("expired");
  box.run = remove;
  await logins.cancel(login.id);
  await logins.cancel(login.id);
  expect(calls.filter((call) => call.startsWith("rm -f"))).toHaveLength(1);
  expect(calls.filter((call) => call === "released")).toHaveLength(1);
});

test("a rejected token deletion retries on the affected VM's next connection", async () => {
  const { fleet, box, calls } = vm();
  const login = await logins.start(fleet);
  const run = box.run;
  box.run = async () => { throw new Error("offline"); };
  await expect(logins.cancel(login.id)).rejects.toThrow("clean up");
  Object.assign(fleet, { box: () => ({ run }) });
  logins.retryCleanup("other", fleet, []);
  expect(calls.at(-1)).toBe("released");
  logins.retryCleanup("vm1", fleet, []);
  await Bun.sleep(0);
  expect(calls.at(-1)).toStartWith("rm -f ");
});

test("a takeover retries abandoned logins even after the temporary instance is gone", async () => {
  const { fleet, box, calls, id } = vm();
  const settings = new Settings(db);
  const login = await logins.start(fleet);
  expect(settings.get("temporaryLogins")).toEqual([{ vmId: "vm1", id: login.id }]);
  const path = antigravityTokenPath(id());
  const run = box.run;
  box.run = async () => ({ ok: false });
  await expect(logins.cancel(login.id)).rejects.toThrow("clean up");
  expect(id()).toBe("");
  box.run = run;
  const next = new AntigravityLogins(new Settings(db));
  const legacy = "vmbridge-agy-login-" + crypto.randomUUID();
  next.retryCleanup("vm1", fleet, [antigravityInstance, "antigravity", legacy]);
  await next.closeAll(500);
  expect(calls.filter((call) => call.startsWith("rm -f")).sort()).toEqual([
    removeTokens(path), removeTokens(antigravityTokenPath(legacy)),
  ].sort());
  expect(settings.get("temporaryLogins")).toEqual([]);
});

test("recovery leaves a live login alone and cleans up after a crash before cancellation", async () => {
  const { fleet, id, calls } = vm();
  await logins.start(fleet);
  const temporary = id();
  logins.retryCleanup("vm1", fleet, [temporary]);
  expect(id()).toBe(temporary);
  const next = new AntigravityLogins(new Settings(db));
  next.retryCleanup("vm1", fleet, [temporary]);
  await next.closeAll(500);
  expect(id()).toBe("");
  expect(calls.filter((call) => call.startsWith("rm -f"))).toEqual([removeTokens(antigravityTokenPath(temporary))]);
  await logins.closeAll(500);
});

test("shutdown waits for an already running cleanup retry within the deadline", async () => {
  const { fleet, box } = vm();
  const login = await logins.start(fleet);
  box.run = async () => ({ ok: false });
  await expect(logins.cancel(login.id)).rejects.toThrow("clean up");
  const deletion = Promise.withResolvers<{ ok: boolean }>();
  box.run = () => deletion.promise;
  logins.retryCleanup("vm1", fleet, []);
  let done = false;
  const shutdown = logins.closeAll(500).then(() => { done = true; });
  await Bun.sleep(0);
  expect(done).toBe(false);
  deletion.resolve({ ok: true });
  await shutdown;
});

test("failed instance removal still deletes the token and retries at shutdown", async () => {
  const { fleet, calls, backend, id } = vm();
  const login = await logins.start(fleet);
  const call = backend.call;
  backend.call = async () => { throw new Error("disconnected"); };
  await expect(logins.cancel(login.id)).rejects.toThrow("clean up");
  expect(calls).toContain(removeTokens(antigravityTokenPath(id())));
  backend.call = call;
  await logins.closeAll(500);
  expect(id()).toBe("");
  expect(calls.filter((call) => call === "released")).toHaveLength(1);
});

test("shutdown removes all temporary profiles and prevents late login responses", async () => {
  const first = vm();
  const second = vm();
  await logins.start(first.fleet);
  const starting = logins.start(second.fleet);
  await logins.closeAll(500);
  await expect(starting).rejects.toThrow(InvalidSignIn);
  expect(second.calls).not.toContain("provider.auth.start");
  for (const { calls, id } of [first, second]) {
    expect(id()).toBe("");
    expect(calls.filter((call) => call === "released")).toHaveLength(1);
  }
});

test("shutdown releases the Google consent lease even when T3 stops responding", async () => {
  const { fleet, backend, calls } = vm();
  const login = await logins.start(fleet);
  expect(calls).not.toContain("released");
  backend.call = () => new Promise(() => {});
  await logins.closeAll(20);
  expect(calls).toContain("released");
  await expect(logins.finish(fleet, login.id, "code")).rejects.toThrow(InvalidSignIn);
}, 1500);

test("shutdown releases a lease exactly once when cancellation is already removing the instance", async () => {
  const { fleet, backend, calls } = vm();
  const login = await logins.start(fleet);
  const cleanup = Promise.withResolvers<void>();
  backend.call = (() => cleanup.promise) as Backend["call"];
  const cancelling = logins.cancel(login.id);
  await logins.closeAll(20);
  expect(calls).toContain("released");
  cleanup.resolve();
  await cancelling;
  expect(calls.filter((call) => call === "released")).toHaveLength(1);
});

test("Antigravity configures a new VM once and removes only its managed instance", async () => {
  const { backend, calls, id } = vm();
  await configureAntigravity(backend, false, ["antigravity"]);
  expect(calls).toHaveLength(0);
  await configureAntigravity(backend, true, ["antigravity"]);
  expect(id()).toBe(antigravityInstance);
  await configureAntigravity(backend, true, [antigravityInstance]);
  expect(calls.filter((call) => call === "provider.install.start")).toHaveLength(1);
  expect(calls).toContain("server.refreshProviders");
  await configureAntigravity(backend, false, [antigravityInstance]);
  expect(id()).toBe("");
});
