import { expect, test } from "bun:test";
import { AntigravityLogins, configureAntigravity } from "../src/agent-auth/antigravity.ts";
import { InvalidSignIn } from "../src/agent-auth/profiles.ts";
import type { Fleet } from "../src/fleet.ts";
import type { Backend, Frame } from "../src/vm/backend.ts";
import { antigravityInstance, antigravityTokenPath } from "../src/vm/runtime.ts";

const google = "https://accounts.google.com/o/oauth2/auth?redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&state=test";
const token = JSON.stringify({ token: { access_token: "access", refresh_token: "refresh" } });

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
    run: async (command: string) => calls.push(command),
  };
  const fleet = {
    connected: () => ["vm1"], backend: () => backend, box: () => box, lease: () => () => calls.push("released"),
  } as unknown as Fleet;
  return { fleet, backend, calls, id: () => instanceId };
}

test("Antigravity waits for registration, installs, and completes a one-use Google login in an isolated profile", async () => {
  const { fleet, calls, id } = vm();
  const logins = new AntigravityLogins();
  const login = await logins.start(fleet);
  expect(login.url).toBe(google);
  expect(calls.slice(1, 3)).toEqual(["server.getConfig", "server.getConfig"]);
  expect(calls).toContain("provider.install.start");
  const path = antigravityTokenPath(id());
  expect(await logins.finish(fleet, login.id, "code")).toBe(token);
  expect(id()).toBe("");
  expect(calls.slice(-2)).toEqual([`rm -f ${path}`, "released"]);
  await expect(logins.finish(fleet, login.id, "code")).rejects.toThrow(InvalidSignIn);
});

test("Antigravity rejects unexpected callbacks, invalid profiles and cancelled attempts", async () => {
  const logins = new AntigravityLogins();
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

test("shutdown removes all temporary profiles and prevents late login responses", async () => {
  const first = vm();
  const second = vm();
  const logins = new AntigravityLogins();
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
  const logins = new AntigravityLogins();
  const login = await logins.start(fleet);
  expect(calls).not.toContain("released");
  backend.call = () => new Promise(() => {});
  await logins.closeAll(20);
  expect(calls).toContain("released");
  await expect(logins.finish(fleet, login.id, "code")).rejects.toThrow(InvalidSignIn);
}, 1500);

test("shutdown releases a lease exactly once when cancellation is already removing the instance", async () => {
  const { fleet, backend, calls } = vm();
  const logins = new AntigravityLogins();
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
