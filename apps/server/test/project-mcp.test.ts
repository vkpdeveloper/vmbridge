import { EventEmitter } from "node:events";
import { describe, expect, test } from "bun:test";
import type { DeviceAccess } from "@vmbridge/contracts";
import { openDatabase } from "../src/bun/sqlite.ts";
import type { Fleet } from "../src/fleet.ts";
import { Hub } from "../src/gateway/hub.ts";
import { Rpc } from "../src/gateway/rpc.ts";
import type { Wire } from "../src/gateway/types.ts";
import { Settings } from "../src/settings.ts";
import { Store } from "../src/store.ts";
import { Traffic } from "../src/traffic.ts";
import type { Backend } from "../src/vm/backend.ts";
import { testEncryption } from "./key.ts";

type Servers = Record<string, Wire>;

const http = (url: string) => ({ enabled: true, transport: { type: "http", url, headers: [] } });
const address = (server: Wire) => (server.transport as { url: string }).url;

/**
 * A VM's T3 as far as its MCP gateway goes: it lists and signs in to the environment's servers, or those of the project
 * a request names. One from before v0.1.17 (`older`) does not know that field, and takes every request as the environment's.
 */
function gatewayVm(name: string, environment: Servers, projects: Record<string, Servers>, { older = false } = {}) {
  const requests: { tag: string; payload: Wire }[] = [];
  const signedIn = new Set<string>();
  const vm = { saving: Promise.resolve() };
  const settings = () => ({ mcpServers: environment, projectSettingsOverrides: Object.fromEntries(Object.entries(projects).map(([id, mcpServers]) => [id, { mcpServers }])) });
  const config = { environment: { orchestrationProtocolVersion: 2, environmentId: `env-${name}`, capabilities: { projectSettingsOverrides: true, ...(older ? {} : { projectMcpServerEdits: true }) } }, settings: settings() as Wire, keybindings: [], providers: [] };
  const answer = (tag: string, payload: Wire): unknown => {
    const projectId = older ? undefined : (((payload.removingFrom === undefined ? payload.projectId : payload.removingFrom) ?? undefined) as string | undefined);
    const servers = projectId === undefined ? environment : (projects[projectId] ?? {});
    const server = servers[String(payload.server)];
    if (tag === "mcpGateway.servers") {
      const rows = Object.entries(servers).map(([row, saved]) => ({ name: row, summary: address(saved), signIn: signedIn.has(address(saved)) ? "signed-in" : "signed-out" }));
      return { enabled: true, servers: rows, ...(projectId === undefined ? {} : { projectId }) };
    }
    if (tag === "mcpGateway.signIn.start") return { authorizationUrl: `https://auth.example/login?state=${encodeURIComponent(address(server!))}` };
    if (tag === "mcpGateway.signIn.complete") signedIn.add(address(server!));
    if (tag === "mcpGateway.signOut") signedIn.delete(address(server!));
    return tag === "mcpGateway.signIn.complete" ? { signedInAt: "2026-12-31T00:00:00.000Z" } : null;
  };
  const backend = {
    call: async (tag: string, payload: Wire) => {
      if (tag === "server.getConfig") return config;
      if (tag === "server.updateSettings") {
        await vm.saving;
        for (const [id, entry] of Object.entries(((payload.patch as Wire).projectSettingsOverrides ?? {}) as Record<string, Wire | null>)) projects[id] = (entry?.mcpServers ?? {}) as Servers;
        return settings();
      }
      if (!tag.startsWith("mcpGateway.")) return {};
      requests.push({ tag, payload });
      return answer(tag, payload);
    },
    request: (tag: string, payload: Wire, handler: (frame: Wire) => void) => {
      if (!tag.startsWith("mcpGateway.")) return () => {};
      requests.push({ tag, payload });
      queueMicrotask(() => handler({ _tag: "Exit", exit: { _tag: "Success", value: answer(tag, payload) } }));
      return () => {};
    },
    json: async () => ({ projects: [] }),
  } as unknown as Backend;
  return { backend, requests, vm };
}

type Vm = ReturnType<typeof gatewayVm>;

/** p1 is on vm1, its primary VM, and vm2. p2 is on vm2 alone. */
async function setup(vms: Record<string, Vm>) {
  const db = openDatabase(":memory:");
  const store = new Store(db, testEncryption);
  for (const id of ["vm1", "vm2"]) store.insertVm({ id, provider: "instabox", name: id, size: "4x8", state: "ready", createdAt: 0 });
  for (const [id, ...on] of [["p1", "vm1", "vm2"], ["p2", "vm2"]] as const) {
    store.insertProject({ id, url: `https://github.com/acme/${id}.git`, branch: "main", title: id, createdAt: 0 });
    for (const vmId of on) {
      store.addProjectVm(id, vmId);
      store.setCheckout(id, vmId, `/workspace/${id}`);
    }
  }
  const awake = new Set(Object.keys(vms));
  const woken: string[] = [];
  const fleet = Object.assign(new EventEmitter(), {
    backend: (id: string) => (awake.has(id) ? vms[id]?.backend : undefined),
    connected: () => [...awake],
    ensure: async (id: string) => {
      woken.push(id);
      await hub.fleet.onConnect(id, vms[id]!.backend);
      awake.add(id);
      return vms[id]!.backend;
    },
    lease: () => () => {},
    any: async () => {},
  }) as unknown as Fleet;
  const traffic = new Traffic(db);
  const hub: Hub = new Hub(store, new Settings(db), fleet, traffic, { get: () => null, lastDisk: () => null });
  const rpc = new Rpc(hub, {} as never, {} as never, traffic, () => false);
  for (const [id, { backend }] of Object.entries(vms)) await hub.fleet.onConnect(id, backend);
  let id = 0;
  const ask = async (tag: string, payload: Wire = {}, access?: DeviceAccess) => {
    const sent: Wire[] = [];
    await rpc.handle({ clientId: "c1", access, cancels: new Map(), send: (frame) => sent.push(frame as Wire), open: () => true }, { _tag: "Request", id: ++id, tag, payload });
    for (let tries = 0; tries < 50 && !sent.some((frame) => frame._tag === "Exit"); tries++) await Bun.sleep(1);
    const exit = sent.find((frame) => frame._tag === "Exit")!.exit as { _tag: string; value: Wire; cause: { error?: Wire }[] };
    return exit._tag === "Success" ? exit.value : { failed: exit.cause[0]!.error?._tag ?? "refused" };
  };
  /** What Settings shows of a project's servers: none unless the answer names the project, as T3's clients read it. */
  const shown = async (projectId: string) => {
    const answer = await ask("mcpGateway.servers", { projectId });
    return answer.projectId === projectId ? Object.fromEntries((answer.servers as Wire[]).map((row) => [row.name, `${row.signIn} ${row.summary}`])) : "the environment's";
  };
  const signIn = async (input: Wire) => {
    const { authorizationUrl } = await ask("mcpGateway.signIn.start", input);
    if (!authorizationUrl) return "refused";
    const state = new URL(String(authorizationUrl)).searchParams.get("state")!;
    return { state, finish: () => ask("mcpGateway.signIn.complete", { ...input, callbackUrl: `http://127.0.0.1/callback?code=x&state=${encodeURIComponent(state)}` }) };
  };
  return { ask, shown, signIn, woken, sleep: (vmId: string) => awake.delete(vmId) };
}

const refused = { failed: "ProviderMcpSignInError" };

describe("a project's own MCP servers in Settings", () => {
  test("show their own status and sign in apart from the environment's server of the same name", async () => {
    const vm1 = gatewayVm("vm1", { docs: http("https://env.example") }, { p1: { docs: http("https://p1.example") } });
    const vm2 = gatewayVm("vm2", {}, { p1: { docs: http("https://p1.example") }, p2: { docs: http("https://p2.example") } });
    const { ask, shown, signIn } = await setup({ vm1, vm2 });
    expect(await shown("p1")).toEqual({ docs: "signed-out https://p1.example" });
    expect(await shown("p2")).toEqual({ docs: "signed-out https://p2.example" });
    expect(vm2.requests).toEqual([{ tag: "mcpGateway.servers", payload: { projectId: "p2" } }]);

    // Both started before either finishes.
    const environment = await signIn({ server: "docs" });
    const project = await signIn({ server: "docs", projectId: "p1" });
    if (typeof environment === "string" || typeof project === "string") throw new Error("A sign-in was refused.");
    expect([environment.state, project.state]).toEqual(["https://env.example", "https://p1.example"]);
    const mixedUp = { server: "docs", callbackUrl: `http://127.0.0.1/callback?state=${encodeURIComponent(project.state)}` };
    expect(await ask("mcpGateway.signIn.complete", mixedUp)).toEqual(refused);
    expect(await project.finish()).toEqual({ signedInAt: "2026-12-31T00:00:00.000Z" });
    expect(await shown("p1")).toEqual({ docs: "signed-in https://p1.example" });
    expect((await ask("mcpGateway.servers")).servers).toEqual([{ name: "docs", summary: "https://env.example", signIn: "signed-out" }]);
    expect(await environment.finish()).toEqual({ signedInAt: "2026-12-31T00:00:00.000Z" });

    expect(await ask("mcpGateway.signOut", { server: "docs", projectId: "p1" })).toBeNull();
    expect(await shown("p1")).toEqual({ docs: "signed-out https://p1.example" });
    expect((await ask("mcpGateway.servers")).servers).toMatchObject([{ signIn: "signed-in" }]);
    expect(await signIn({ server: "unknown", projectId: "p1" })).toBe("refused");
    expect(await signIn({ server: "docs", projectId: "gone" })).toBe("refused");
  });

  test("keep their status while the VM sleeps, and only a sign-in wakes it", async () => {
    const vm1 = gatewayVm("vm1", {}, { p1: { docs: http("https://docs.example"), wiki: http("https://wiki.example") } });
    const vm2 = gatewayVm("vm2", {}, { p1: { docs: http("https://docs.example") } });
    const { ask, shown, signIn, woken, sleep } = await setup({ vm1, vm2 });
    const login = await signIn({ server: "docs", projectId: "p1" });
    if (typeof login !== "string") await login.finish();
    const status = { docs: "signed-in https://docs.example", wiki: "signed-out https://wiki.example" };
    expect(await shown("p1")).toEqual(status);
    sleep("vm1");
    expect(await shown("p1")).toEqual(status);
    // Its sign-in was for the address it had.
    await ask("server.updateSettings", { patch: { setProjectMcpServer: { projectId: "p1", name: "docs", server: http("https://moved.example") } } });
    expect(await shown("p1")).toEqual({ ...status, docs: "unreachable https://moved.example" });
    expect(woken).toEqual([]);
    expect(await signIn({ server: "wiki", projectId: "p1" })).toMatchObject({ state: "https://wiki.example" });
    expect(woken).toEqual(["vm1"]);
    expect(await shown("p1")).toEqual({ ...status, docs: "signed-out https://moved.example" });
    expect(vm2.requests).toEqual([]);
  });

  test("go to the VM that has one an agent set up there, when the project's primary VM does not", async () => {
    const vm1 = gatewayVm("vm1", { notes: http("https://env.example") }, {});
    const vm2 = gatewayVm("vm2", {}, { p1: { notes: http("https://notes.example") } });
    const { shown, signIn } = await setup({ vm1, vm2 });
    expect(await shown("p1")).toEqual({ notes: "signed-out https://notes.example" });
    expect(await signIn({ server: "notes", projectId: "p1" })).toMatchObject({ state: "https://notes.example" });
    expect(vm1.requests).toEqual([]);
  });

  test("one just added shows its status once its VM has it", async () => {
    const vm1 = gatewayVm("vm1", {}, {});
    const { ask, shown } = await setup({ vm1 });
    const saved = Promise.withResolvers<void>();
    vm1.vm.saving = saved.promise;
    await ask("server.updateSettings", { patch: { setProjectMcpServer: { projectId: "p1", name: "docs", server: http("https://docs.example") } } });
    const status = shown("p1");
    await Bun.sleep(5);
    saved.resolve();
    expect(await status).toEqual({ docs: "signed-out https://docs.example" });
  });

  test("a sign-in waits for a change that is still on its way to the VM", async () => {
    const vm1 = gatewayVm("vm1", {}, { p1: { docs: http("https://old.example") } });
    const { ask, signIn } = await setup({ vm1 });
    const saved = Promise.withResolvers<void>();
    vm1.vm.saving = saved.promise;
    await ask("server.updateSettings", { patch: { setProjectMcpServer: { projectId: "p1", name: "docs", server: http("https://new.example") } } });
    const login = signIn({ server: "docs", projectId: "p1" });
    await Bun.sleep(5);
    saved.resolve();
    expect(await login).toMatchObject({ state: "https://new.example" });
  });

  test("a change the VM did not take shows no status and no sign-in of the address before it", async () => {
    const vm1 = gatewayVm("vm1", {}, { p1: { docs: http("https://old.example") } });
    const { ask, shown, signIn } = await setup({ vm1 });
    vm1.vm.saving = Promise.reject(new Error("timed out"));
    vm1.vm.saving.catch(() => {});
    await ask("server.updateSettings", { patch: { setProjectMcpServer: { projectId: "p1", name: "docs", server: http("https://new.example") } } });
    expect(await shown("p1")).toEqual({ docs: "unreachable https://new.example" });
    expect(await signIn({ server: "docs", projectId: "p1" })).toBe("refused");
    expect(await ask("mcpGateway.signOut", { server: "docs", projectId: "p1" })).toEqual(refused);
    expect(vm1.requests.map(({ tag }) => tag)).toEqual(["mcpGateway.servers"]);
  });

  test("one only another VM has shows beside the primary VM's own, and can be signed in to and removed", async () => {
    const vm1 = gatewayVm("vm1", {}, { p1: { docs: http("https://docs.example") } });
    const vm2 = gatewayVm("vm2", {}, { p1: { docs: http("https://other.example"), notes: http("https://notes.example") } });
    const { ask, shown, signIn } = await setup({ vm1, vm2 });
    const servers = async () => Object.keys(((((await ask("server.getSettings")).projectSettingsOverrides as Record<string, Wire>).p1 ?? {}).mcpServers ?? {}) as Servers).sort();
    expect(await servers()).toEqual(["docs", "notes"]);
    expect(await shown("p1")).toEqual({ docs: "signed-out https://docs.example", notes: "signed-out https://notes.example" });
    expect(await signIn({ server: "notes", projectId: "p1" })).toMatchObject({ state: "https://notes.example" });
    // As T3's clients remove one: they sign out first, and keep it when that fails.
    vm1.requests.length = vm2.requests.length = 0;
    expect(await ask("mcpGateway.signOut", { server: "notes", removingFrom: "p1" })).toBeNull();
    expect(await ask("mcpGateway.signOut", { server: "docs", removingFrom: "p1" })).toBeNull();
    expect([vm1.requests, vm2.requests].map((requests) => requests.map(({ payload }) => payload.server))).toEqual([["docs"], ["notes"]]);
    await ask("server.updateSettings", { patch: { removeProjectMcpServer: { projectId: "p1", name: "notes" } } });
    expect(await servers()).toEqual(["docs"]);
    expect(await shown("p1")).toEqual({ docs: "signed-out https://docs.example" });
  });

  test("a T3 that ignores the project never lists, signs in to or signs out of the environment's server instead", async () => {
    const vm1 = gatewayVm("vm1", { docs: http("https://env.example") }, { p1: { docs: http("https://p1.example") } }, { older: true });
    const { ask, shown, signIn } = await setup({ vm1 });
    const environment = await signIn({ server: "docs" });
    if (typeof environment !== "string") await environment.finish();
    vm1.requests.length = 0;
    expect(await shown("p1")).toEqual({ docs: "unreachable https://p1.example" });
    expect(await signIn({ server: "docs", projectId: "p1" })).toBe("refused");
    expect(await ask("mcpGateway.signOut", { server: "docs", projectId: "p1" })).toEqual(refused);
    // As T3's clients start removing one.
    expect(await ask("mcpGateway.signOut", { server: "docs", removingFrom: "p1" })).toEqual(refused);
    expect(vm1.requests.map(({ tag }) => tag)).toEqual(["mcpGateway.servers"]);
    expect((await ask("mcpGateway.servers")).servers).toMatchObject([{ name: "docs", signIn: "signed-in" }]);
  });
});
