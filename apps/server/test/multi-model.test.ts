import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentAuth } from "../src/agent-auth/profiles.ts";
import { bunMachine } from "../src/bun/machine.ts";
import { openSocket } from "../src/bun/socket.ts";
import { openDatabase } from "../src/bun/sqlite.ts";
import { Fleet } from "../src/fleet.ts";
import { relayedCapabilities } from "../src/gateway/capabilities.ts";
import { Clones } from "../src/gateway/clones.ts";
import { Hub } from "../src/gateway/hub.ts";
import { Rpc, type RpcClient } from "../src/gateway/rpc.ts";
import type { Wire } from "../src/gateway/types.ts";
import { Secrets, Settings } from "../src/settings.ts";
import { Skills } from "../src/skills.ts";
import { Store } from "../src/store.ts";
import type { Traffic } from "../src/traffic.ts";
import { testEncryption } from "./key.ts";
import { localVms } from "./local-vms.ts";
import { git } from "./move-rig.ts";

const url = "https://git.example.invalid/acme/app.git";
const picture = Uint8Array.from({ length: 1_500_000 }, (_, index) => index % 251);
const image = { type: "image", name: "screen.png", mimeType: "image/png", sizeBytes: picture.byteLength };

const cleanUps: (() => void)[] = [];
afterEach(() => {
  for (const cleanUp of cleanUps.splice(0).reverse()) cleanUp();
});

/** One project on VMs with 2 vCPUs, so 4 threads each, and a T3 on each that takes uploads and launches as T3 does. */
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "vmbridge-models-"));
  const origin = join(dir, "origin");
  git(dir, "init", "-q", "-b", "main", origin);
  git(origin, "commit", "-q", "--allow-empty", "-m", "first");
  const vms = localVms(join(dir, "vms"), { [url]: origin });

  /** Each VM's uploads by the ID its T3 gave them, and the launches its T3 got. */
  const uploads = new Map<string, { vm: string; bytes?: Uint8Array }>();
  const launches: { vm: string; payload: Wire }[] = [];
  const faults = { launch: (_payload: Wire): string | undefined => undefined, upload: async (_vm: string) => true };
  vms.answers.request = (vm, tag, payload) => {
    if (tag === "attachments.createUploadUrl") {
      const attachmentId = `pending-${crypto.randomUUID()}`;
      uploads.set(attachmentId, { vm });
      return Promise.resolve({ _tag: "Success", value: { attachmentId, relativeUrl: `/api/attachments/upload/${attachmentId}`, expiresAt: 1 } });
    }
    if (tag !== "orchestration.launchThread") return undefined;
    launches.push({ vm, payload });
    const refused = faults.launch(payload);
    if (refused) return Promise.resolve({ _tag: "Failure", cause: [{ _tag: "Fail", error: { _tag: "OrchestrationV2ThreadLaunchError", message: refused } }] });
    return Promise.resolve({ _tag: "Success", value: { threadId: payload.threadId, resumed: false } });
  };
  vms.answers.upload = async (vm, path, request) => {
    const bytes = new Uint8Array(await request.arrayBuffer());
    if (!(await faults.upload(vm))) return new Response(null, { status: 500 });
    uploads.get(path.split("/").at(-1)!)!.bytes = bytes;
    return new Response(null, { status: 204 });
  };

  const db = openDatabase(":memory:");
  const settings = new Settings(db);
  settings.set("providers", ["boxd"]);
  settings.set("defaultProvider", "boxd");
  settings.set("t3Version", "1.0.0");
  const store = new Store(db, testEncryption);
  store.insertProject({ id: "p1", url, branch: "main", title: "app", createdAt: 0 });
  const traffic = { record: () => {}, refused: () => {} } as unknown as Traffic;
  const agents = { vmSecrets: async () => ({}), adoptCodex: () => {}, codexDue: () => false } as unknown as AgentAuth;
  const fleet = new Fleet(store, settings, new Secrets(db, testEncryption), traffic, agents, new Skills(db, testEncryption, bunMachine(undefined, () => [])), openSocket);
  fleet.driver = () => vms.driver;
  const hub = new Hub(store, settings, fleet, traffic, { get: () => null, lastDisk: () => null });
  const rpc = new Rpc(hub, new Clones(hub), {} as never, traffic, () => false);
  cleanUps.push(() => rmSync(dir, { recursive: true, force: true }), vms.stop, () => (hub.close(), fleet.close()));

  const exits = new Map<number, (exit: Wire) => void>();
  const client: RpcClient = { clientId: "c1", cancels: new Map(), open: () => true, send: (frame) => void (frame._tag === "Exit" && exits.get(Number(frame.requestId))?.(frame.exit as Wire)) };
  let requests = 0;
  const call = (tag: string, payload: Wire) => {
    const id = ++requests;
    const exit = new Promise<Wire>((resolve) => exits.set(id, resolve));
    void rpc.handle(client, { _tag: "Request", id, tag, payload });
    return exit;
  };
  const upload = async () => {
    const { value } = (await call("attachments.createUploadUrl", image)) as { value: { attachmentId: string; relativeUrl: string } };
    const body = new Request("http://bridge/", { method: "POST", body: picture });
    expect((await hub.attachments.receive(value.relativeUrl.split("/").at(-1)!, body)).status).toBe(204);
    return { ...image, id: value.attachmentId };
  };
  const launch = (model: string, attachments: Wire[] = []) => ({
    commandId: crypto.randomUUID(),
    creationSource: "web",
    threadId: `${model}-${crypto.randomUUID()}`,
    projectId: "p1",
    title: "Add search",
    generateTitle: true,
    modelSelection: { instanceId: "codex", model },
    runtimeMode: "full-access",
    interactionMode: "default",
    workspaceStrategy: { type: "worktree", baseRef: "main", startFromOrigin: true },
    initialMessage: { messageId: crypto.randomUUID(), text: "Add search", attachments },
  });
  /** What T3's web client sends for one prompt to several models (`useMultipleModelSend`): a launch for each, all at once. */
  const send = (models: string[], attachments?: Wire[]) => Promise.all(models.map((model) => call("orchestration.launchThread", launch(model, attachments))));
  /** The launches each VM got, by model, oldest VM first. */
  const placed = () => store.vms().map((vm) => launches.filter((launch) => launch.vm === vm.sandboxId).map(({ payload }) => (payload.modelSelection as Wire).model));
  const created = () => vms.events.filter((event) => event.startsWith("create")).length;
  /** The threads placement counts on each VM. */
  const counted = () => store.vms().map((vm) => fleet.load(vm).turns);
  return { ...vms, store, settings, fleet, hub, call, upload, launch, send, counted, uploads, launches, faults, placed, created };
}

const outcomes = (exits: Wire[]) => exits.map((exit) => exit._tag);
const models = (count: number) => Array.from({ length: count }, (_, index) => `model${index + 1}`);

describe("one prompt to several models", () => {
  test("starts each model's thread once, in a worktree, and its attachment reaches every VM they are on", async () => {
    const { store, call, upload, send, uploads, launches, placed, created } = setup();
    const attachment = await upload();
    const exits = await send(models(6), [attachment]);
    expect(exits.map((exit) => JSON.stringify(exit.cause ?? "started"))).toEqual(Array(6).fill('"started"'));
    // Four threads fill the first VM. The project had none before.
    expect(created()).toBe(2);
    expect(placed().map((on) => on.length)).toEqual([4, 2]);
    expect(placed().flat().sort()).toEqual(models(6));
    expect(new Set(launches.map(({ payload }) => payload.threadId)).size).toBe(6);
    for (const { vm, payload } of launches) {
      expect(payload.workspaceStrategy).toEqual({ type: "worktree", baseRef: "main", startFromOrigin: true });
      const [sent] = (payload.initialMessage as { attachments: { id: string }[] }).attachments;
      expect(uploads.get(sent!.id)?.vm).toBe(vm);
      expect(Buffer.from(uploads.get(sent!.id)!.bytes!).equals(picture)).toBe(true);
    }
    // One copy for each VM, however many threads there use it.
    expect(uploads.size).toBe(2);
    // T3's client deletes the upload once every thread started.
    await call("attachments.delete", { attachmentId: attachment.id });
    for (const table of ["attachment_uploads", "attachment_chunks", "attachment_copies"]) expect(store.db.all(`SELECT * FROM ${table}`)).toEqual([]);
  });

  test("wakes a sleeping VM once for all of them", async () => {
    const { fleet, upload, send, events, uploads, placed, created } = setup();
    const vmId = await fleet.place("p1");
    await fleet.sleep(vmId);
    events.length = 0;
    expect(outcomes(await send(models(3), [await upload()]))).toEqual(["Success", "Success", "Success"]);
    expect(events.filter((event) => event.startsWith("wake"))).toHaveLength(1);
    expect(created()).toBe(0);
    expect(placed()).toEqual([expect.arrayContaining(models(3))]);
    expect(uploads.size).toBe(1);
  });

  test("a message that takes the attachment to another VM leaves it for the launches still to come", async () => {
    const { call, upload, send, launches, placed } = setup();
    const attachment = await upload();
    await send(["first"], [attachment]);
    await send(models(7));
    const { threadId } = launches.find((launch) => launch.vm === "machine2")!.payload;
    const message = { type: "message.dispatch", commandId: "m1", threadId, messageId: "m1", text: "Like this", attachments: [attachment] };
    expect((await call("orchestration.dispatchCommand", message))._tag).toBe("Success");
    expect(outcomes(await send(["last"], [attachment]))).toEqual(["Success"]);
    expect(placed().map((on) => on.length)).toEqual([4, 4, 1]);
  });

  test("a launch sent again counts once on its VM, whichever of the two fails", async () => {
    const { call, upload, launch, faults, counted } = setup();
    const again = launch("model1", [await upload()]);
    let tries = 0;
    faults.upload = async () => ++tries > 1;
    expect([(await call("orchestration.launchThread", again))._tag, counted()]).toEqual(["Failure", [0]]);
    expect([(await call("orchestration.launchThread", again))._tag, counted()]).toEqual(["Success", [1]]);
    // T3 has the thread but has not listed it yet.
    faults.launch = () => "T3 is busy.";
    expect([(await call("orchestration.launchThread", again))._tag, counted()]).toEqual(["Failure", [1]]);
  });

  test("a launch T3 refuses fails alone, and trying it again needs no other VM", async () => {
    const { upload, send, uploads, faults, created } = setup();
    const attachment = await upload();
    faults.launch = (payload) => ((payload.modelSelection as Wire).model === "model2" ? "That model is off." : undefined);
    const exits = await send(models(3), [attachment]);
    expect(outcomes(exits)).toEqual(["Success", "Failure", "Success"]);
    expect(JSON.stringify(exits[1])).toContain("That model is off.");
    // T3's client keeps the prompt, with its attachment, for the models that did not start.
    for (let tries = 0; tries < 3; tries++) expect(outcomes(await send(["model2"], [attachment]))).toEqual(["Failure"]);
    faults.launch = () => undefined;
    expect(outcomes(await send(["model2"], [attachment]))).toEqual(["Success"]);
    expect([created(), uploads.size]).toEqual([1, 1]);
  });

  test("an upload one launch could not hand over is tried again for the next", async () => {
    const { upload, send, faults } = setup();
    let tries = 0;
    faults.upload = async () => ++tries > 1;
    // Any of the three can be the first to send it.
    expect(outcomes(await send(models(3), [await upload()])).toSorted()).toEqual(["Failure", "Success", "Success"]);
  });

  test("is offered only while every VM's T3 fails a launch it cannot make a worktree for", () => {
    const config = (capabilities: Wire) => ({ environment: { capabilities } });
    const current = config({ requiredWorktreeBootstrap: true });
    expect(relayedCapabilities([current, current]).requiredWorktreeBootstrap).toBe(true);
    // Nothing in a launch says it is one of several, so an older VM could not refuse just those.
    expect(relayedCapabilities([current, config({})]).requiredWorktreeBootstrap).toBeUndefined();
    expect(relayedCapabilities([]).requiredWorktreeBootstrap).toBeUndefined();
  });
});
