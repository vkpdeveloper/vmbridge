import { once } from "node:events";
import type { FleetAccess } from "@vmbridge/contracts";
import { clientSessionMs } from "../auth/clients.ts";
import { hashToken, newToken } from "../auth/tokens.ts";
import { BudgetReached } from "../budget.ts";
import { mayLink, ownVm, ruleFor } from "../placement.ts";
import type { VmRow } from "../store.ts";
import type { Backend } from "../vm/backend.ts";
import { descriptor } from "../vm/peer-agent.ts";
import { offersHandoff } from "./capabilities.ts";
import { between, listThreads, readSaved, savedOutcome, threadLink } from "./fleet-reads.ts";
import type { Hub } from "./hub.ts";
import { vmForPath } from "./paths.ts";
import type { PeerRoutes } from "./peer-links.ts";
import { callNative, message, modeLimit, protocol, toolResult } from "./peer-mcp.ts";
import { challenge, endTarget, linkScope, prepareTarget, redeemTarget, redirectUri, targetBearer, type Credential } from "./peer-target.ts";
import { threadStamp } from "./saved.ts";
import { messageMatcher, SavedThreadSearch, type SavedThread } from "./search.ts";
import { isWorking, str, type Projection, type Row, type Wire } from "./types.ts";

/** Where a VM's route to VM Bridge itself goes. Other routes name a VM, or "local" for this computer. */
export const fleetTarget = "fleet";

/** The link a VM's T3 has to VM Bridge, which its agents reach the other VMs through. */
export interface FleetLink {
  id: string;
  source: string;
  /** The machine the VM ran on and the identity of its T3 then. A moved or rebuilt VM gets another credential. */
  machine: string;
  environmentId: string;
  access: string;
  expiresAt: number;
  /** Of the credential the VM holds. Null once that opens nothing, until the VM's T3 has dropped the link too. */
  hash: string | null;
  /** VM Bridge's own sign-in to each VM it called for this one. */
  targets: (Credential & { expiresAt: number })[];
}

interface SignIn {
  link: FleetLink;
  code: string;
  challenge?: string;
}

/** What an agent is told when a call cannot run, in T3's own form. */
class Refusal extends Error {
  constructor(
    text: string,
    readonly code: "invalid_request" | "capability_denied" | "orchestration_error" = "invalid_request",
  ) {
    super(text);
  }
}

/** Tools for one thread that go to its VM's T3 as they are, while it is awake. */
const threadTools = new Set([
  "t3_thread_interrupt",
  "t3_thread_organize",
  "t3_thread_update",
  "t3_thread_configure",
  "t3_thread_group",
  "t3_pending_request",
  "t3_queue",
]);

/** A link with less left than this is made anew. */
const renewMs = 7 * 86_400_000;
const retryMs = 10 * 60_000;
/** How long a search waits for one VM. */
const searchMs = 10_000;

const ownVmText = "That is on your own VM. Call again without environmentId.";
const denied = (error: string) => Response.json({ error }, { status: 400 });

interface Call {
  link: FleetLink;
  headers: Headers;
  signal: AbortSignal;
  /** The other VMs this one's agents may reach. */
  vms: Set<string>;
  /** Whether they may see a project, by its repository's rule. One VM Bridge does not know goes by its VM alone. */
  allows: (projectId: unknown) => boolean;
}

/**
 * Agents' access to the user's other VMs, off until the user turns it on. Each VM's T3 gets one link, to VM Bridge itself,
 * so T3's own thread and project tools take VM Bridge's environment ID and cover the fleet. The link's credential opens
 * nothing but this, and only over that VM's private route (see `PrivatePeers`). Lists, search and saved threads are answered
 * here, without waking a VM. Everything else goes to the thread's VM over a link of its own at the same access level, so T3
 * there enforces the level and the calling agent's modes, as for any linked environment.
 */
export class FleetLinks {
  /** For each link, by its ID: T3's MCP sessions on the VMs called for it, and the threads it launched. */
  private readonly live = new Map<string, { sessions: Map<string, string>; launched: Set<string> }>();
  private readonly signIns = new Map<string, SignIn>();
  private readonly minting = new Map<string, Promise<string>>();
  private readonly syncing = new Map<string, Promise<void>>();
  /** When a VM whose T3 could not be linked is tried again. */
  private retryAt = new WeakMap<Backend, number>();
  private readonly search: SavedThreadSearch;

  constructor(
    private readonly hub: Hub,
    private readonly routes: PeerRoutes,
  ) {
    this.search = new SavedThreadSearch((threadId, vmId) => hub.store.projection<Projection>(threadId, vmId));
    hub.on("awake", (vmId) => void this.sync(vmId));
    hub.on("offline", (vmId) => this.left(vmId));
    hub.fleet.on("distrusted", (vmId) => this.left(vmId));
  }

  // Links

  private links() {
    return this.hub.settings.get("fleetLinks");
  }

  private link(source: string) {
    return this.links().find((link) => link.source === source);
  }

  private save(source: string, link?: FleetLink) {
    const others = this.links().filter((row) => row.source !== source);
    this.hub.settings.set("fleetLinks", link ? [...others, link] : others);
  }

  /**
   * Whether a VM may take part, as the one calling or the one called. Not one the user does not trust, one made for a single
   * command or thread, one with limited internet access, which another VM would get around, or one a move left behind.
   */
  private takesPart(vm: VmRow) {
    const temporary = vm.id in this.hub.settings.get("temporaryVms");
    return vm.state !== "gone" && vm.distrustedAt === null && !vm.movedTo && !temporary && !vm.own?.thread && !vm.own?.internet;
  }

  /** The access a VM's agents have to the others now, if any. */
  private access(vmId: string) {
    const level = this.hub.settings.get("fleetAccess");
    const vm = this.hub.store.vm(vmId);
    return level !== "off" && vm && this.takesPart(vm) ? level : undefined;
  }

  /** Whether a link still opens something: at the level set now, from the machine and T3 it was made for. */
  private valid({ id, source }: FleetLink) {
    const link = this.link(source);
    return (
      link?.id === id &&
      link.hash !== null &&
      link.expiresAt > Date.now() &&
      this.access(source) === link.access &&
      this.hub.store.vm(source)?.sandboxId === link.machine &&
      this.hub.nativeConfig(source)?.environment?.environmentId === link.environmentId
    );
  }

  /** VM Bridge's environment ID on a VM whose agents reach the others now. */
  reach(vmId: string) {
    const link = this.link(vmId);
    return link && this.valid(link) ? this.hub.settings.get("bridgeId") : undefined;
  }

  /** Whether a link a VM's T3 lists is this one, which is not the user's to manage. */
  owns(source: string, environmentId: string) {
    return environmentId === this.hub.settings.get("bridgeId") && this.link(source) !== undefined;
  }

  /** Changes what agents may do. Links at another level end at once. */
  set(level: FleetAccess) {
    if (level === this.hub.settings.get("fleetAccess")) return;
    this.hub.settings.set("fleetAccess", level);
    for (const link of this.links()) this.end(link);
    this.retryAt = new WeakMap();
    void this.refresh();
  }

  /** Links the VMs that should be, renews old links, and tries again what failed. */
  async refresh() {
    await Promise.all(this.hub.fleet.connected().map((vmId) => this.sync(vmId)));
  }

  private end(link: FleetLink) {
    this.signIns.delete(link.source);
    this.live.delete(link.id);
    // Ends the calls under way too: they run for as long as the VM's route is open.
    this.routes.remove(link.source, this.hub.settings.get("bridgeId"));
    for (const target of link.targets) void endTarget(this.hub, link.id, target).catch(() => {});
    const vm = this.hub.store.vm(link.source);
    this.save(link.source, vm && vm.state !== "gone" ? { ...link, hash: null, targets: [] } : undefined);
  }

  /** A VM went away. When that is for good, or it is no longer trusted, so do the credentials it holds and those for it. */
  private left(vmId: string) {
    const vm = this.hub.store.vm(vmId);
    if (vm && this.takesPart(vm)) return;
    for (const link of this.links()) {
      if (link.source === vmId) this.end(link);
      else if (link.targets.some((target) => target.vmId === vmId)) {
        this.save(link.source, { ...link, targets: link.targets.filter((target) => target.vmId !== vmId) });
      }
    }
  }

  /** One at a time for each VM, so a change made while one runs is seen by the next. */
  sync(vmId: string) {
    const next = (this.syncing.get(vmId) ?? Promise.resolve()).then(() => this.reconcile(vmId));
    this.syncing.set(vmId, next);
    void next.then(() => {
      if (this.syncing.get(vmId) === next) this.syncing.delete(vmId);
    });
    return next;
  }

  /** Gives an awake VM's T3 the link it should have now, or takes the one it should not. Never throws. */
  private async reconcile(vmId: string) {
    const { fleet, settings, store } = this.hub;
    const backend = fleet.backend(vmId);
    const machine = store.vm(vmId)?.sandboxId;
    const config = this.hub.nativeConfig(vmId);
    const environmentId = str(config?.environment?.environmentId);
    const access = this.access(vmId);
    const link = this.link(vmId);
    if (!backend || !machine || !environmentId) return;
    if (access ? link && this.valid(link) && link.expiresAt > Date.now() + renewMs : !link) return;
    if (!offersHandoff(config) || Date.now() < (this.retryAt.get(backend) ?? 0)) return;
    const bridgeId = settings.get("bridgeId");
    try {
      const { links } = await backend.call<{ links: { environmentId: string; urls: string[] }[] }>("peerLinks.list", {}, 30_000);
      const old = links.find((row) => row.environmentId === bridgeId);
      // The user linked this VM to VM Bridge's own address. That link stays theirs.
      if (old && !old.urls.every((url) => url.startsWith("http://127.0.0.1:"))) return;
      if (old) await backend.call("peerLinks.unlink", { environmentId: bridgeId }, 30_000);
      if (!access) return this.save(vmId);
      // The same T3 at the same level keeps VM Bridge's sign-ins to the other VMs: below full access, T3 there lets a link
      // change only the threads that very sign-in started.
      const same = link?.environmentId === environmentId && link.access === access;
      if (link && !same) this.end(link);
      this.routes.remove(vmId, bridgeId);
      const code = newToken();
      const next = { id: same ? link.id : crypto.randomUUID(), source: vmId, machine, environmentId, access, expiresAt: 0, hash: null, targets: [] };
      this.signIns.set(vmId, { link: next, code: hashToken(code) });
      const { url, ticket } = await this.routes.prepare(vmId, fleetTarget, bridgeId, code, access);
      await backend.call("peerLinks.link", { url, pairingCode: ticket, access }, 60_000);
    } catch {
      this.signIns.delete(vmId);
      if (!this.link(vmId)?.hash) this.routes.remove(vmId, bridgeId);
      // The level changed meanwhile. The sync that change asked for comes next.
      if (this.access(vmId) !== access) return;
      this.retryAt.set(backend, Date.now() + retryMs);
      this.hub.traffic.record({ kind: "system", operation: "Link this VM's agents to the other VMs", vmId, status: "error" });
    }
  }

  /** A request over a VM's private route. `PrivatePeers` has matched it to the credential it saw that VM get. */
  async receive(source: string, method: string, path: string, headers: Headers, body: string, signal: AbortSignal): Promise<Response> {
    if (method === "GET" && path === descriptor) return Response.json(this.hub.descriptor());
    if (method !== "POST") return new Response(null, { status: 404 });
    if (path === "/mcp") return this.tools(source, headers, body, signal);
    if (path === "/oauth/mcp/register") {
      const { client_name } = JSON.parse(body) as Wire;
      const client = { client_id: source, client_name, redirect_uris: [redirectUri], grant_types: ["authorization_code"], response_types: ["code"], token_endpoint_auth_method: "none" };
      return Response.json(client, { status: 201 });
    }
    const signIn = this.signIns.get(source);
    if (path === "/oauth/mcp/decision") {
      const { authorization, decision } = JSON.parse(body) as { authorization: Wire; decision: Wire };
      const proof = str(authorization.code_challenge);
      if (!signIn || signIn.challenge || !proof || hashToken(String(decision.code)) !== signIn.code || authorization.code_challenge_method !== "S256" || authorization.redirect_uri !== redirectUri) {
        return Response.json({ _tag: "AuthMcpApprovalError", message: "Invalid or expired peer pairing code." }, { status: 400 });
      }
      const code = newToken();
      this.signIns.set(source, { ...signIn, code: hashToken(code), challenge: proof });
      return Response.json({ redirectTo: `${redirectUri}?${new URLSearchParams({ code, state: str(authorization.state) ?? "" })}` });
    }
    const form = new URLSearchParams(body);
    if (path === "/oauth/mcp/token") {
      if (!signIn?.challenge || hashToken(form.get("code") ?? "") !== signIn.code || challenge(form.get("code_verifier") ?? "") !== signIn.challenge) return denied("invalid_grant");
      this.signIns.delete(source);
      const { link } = signIn;
      // The setting can have changed since the sign-in began.
      if (this.access(source) !== link.access) return denied("invalid_grant");
      const token = newToken();
      const targets = this.link(source)?.targets ?? [];
      this.save(source, { ...link, targets, hash: hashToken(token), expiresAt: Date.now() + clientSessionMs });
      return Response.json({ access_token: token, token_type: "Bearer", expires_in: clientSessionMs / 1000, scope: linkScope(link.access) });
    }
    // Unlinked on the VM. The next refresh links it again while the setting is on.
    if (path === "/oauth/mcp/revoke") {
      const link = this.link(source);
      if (link?.hash === hashToken(form.get("token") ?? "")) this.save(source, { ...link, hash: null });
      return new Response(null);
    }
    return new Response(null, { status: 404 });
  }

  // Tools

  private async tools(source: string, headers: Headers, body: string, signal: AbortSignal): Promise<Response> {
    const token = /^Bearer (.+)$/.exec(headers.get("authorization") ?? "")?.[1];
    const link = this.link(source);
    if (!token || !link || link.hash !== hashToken(token) || !this.valid(link)) return new Response(null, { status: 401 });
    const envelope = JSON.parse(body) as Wire;
    const { id, method } = envelope;
    const params = (envelope.params ?? {}) as Wire;
    if (!modeLimit.test(headers.get("t3-mode-limit") ?? "") || envelope.jsonrpc !== "2.0") return denied("invalid_request");
    const session = this.hub.store.encryption.fingerprint("fleet-session:" + link.hash);
    if (method === "initialize") {
      const response = message({ id, result: { protocolVersion: protocol, capabilities: { tools: {} }, serverInfo: { name: "VM Bridge", version: "1" } } });
      response.headers.set("mcp-session-id", session);
      return response;
    }
    if (headers.get("mcp-session-id") !== session) return new Response(null, { status: 404 });
    if (method === "notifications/initialized") return new Response(null, { status: 202 });
    const name = str(params.name);
    const args = (params.arguments ?? {}) as Wire;
    // An environment named here would be one the other VM is linked to, which the user let that VM's agents reach, not these.
    if (method !== "tools/call" || !name || typeof args !== "object" || Array.isArray(args) || args.environmentId !== undefined) return denied("invalid_request");
    const call = { link, headers, signal, ...this.view(source) };
    try {
      const result = await this.run(call, name, args);
      // Turned off, or no longer trusted, while the call ran.
      if (!this.valid(link)) return new Response(null, { status: 401 });
      return message({ id, ...result });
    } catch (error) {
      if (call.signal.aborted || !this.valid(link)) return new Response(null, { status: 401 });
      const refusal = error instanceof Refusal ? error : new Refusal("VM Bridge could not reach that VM. A message or launch may still have arrived: read before you repeat one.", "orchestration_error");
      const text = JSON.stringify({ _tag: "OrchestratorMcpFailure", code: refusal.code, message: refusal.message });
      return message({ id, result: { isError: true, content: [{ type: "text", text }] } });
    }
  }

  private session(link: FleetLink) {
    let session = this.live.get(link.id);
    if (!session) this.live.set(link.id, (session = { sessions: new Map(), launched: new Set() }));
    return session;
  }

  private view(source: string): Pick<Call, "vms" | "allows"> {
    const { store, settings } = this.hub;
    const own = store.vmOwn(source);
    const rules = settings.get("repoRules");
    const others = store.vms().filter((vm) => vm.id !== source && this.takesPart(vm) && mayLink(own, vm.own));
    return {
      vms: new Set(others.map((vm) => vm.id)),
      // A repository kept separate since can still have threads on a VM from before.
      allows: (projectId) => {
        const url = typeof projectId === "string" ? store.project(projectId)?.url : undefined;
        const kept = ownVm(rules, url);
        return url === undefined || (!kept?.internet && mayLink(own, kept));
      },
    };
  }

  private run(call: Call, name: string, args: Wire): Promise<Wire> | Wire {
    switch (name) {
      case "t3_project_list":
        return this.listProjects(call, args);
      case "t3_project_read": {
        const project = this.projects(call).find((row) => row.id === args.projectId);
        if (!project) throw new Refusal("The project was not found.");
        return { result: toolResult(project) };
      }
      case "t3_thread_list":
        return this.listThreads(call, args);
      case "t3_thread_search":
        return this.searchThreads(call, args);
      case "t3_thread_read":
        return this.readThread(call, args);
      case "t3_thread_wait":
        return this.waitForThread(call, args);
      case "t3_thread_send":
        return this.send(call, args);
      case "t3_thread_launch":
        return this.launch(call, args);
      case "orchestrator_capabilities": {
        const vmId = this.hub.fleet.connected().find((id) => call.vms.has(id));
        if (!vmId) throw new Refusal("Every other VM is asleep. They have the same agents as yours, and t3_thread_launch wakes the one it needs.", "orchestration_error");
        return this.forward(call, vmId, name, args);
      }
    }
    if (!threadTools.has(name)) throw new Refusal(`VM Bridge does not offer ${name} for the other VMs. Only the user can do that, in T3 Code.`);
    const { vmId } = this.thread(call, args.threadId);
    if (!this.hub.fleet.backend(vmId)) throw new Refusal("That thread's VM is asleep, so nothing runs in it. A message wakes it.");
    return this.forward(call, vmId, name, args);
  }

  private projects({ vms, allows }: Call): Row[] {
    const { store } = this.hub;
    // A repository's row as VM Bridge has it: the merged one also takes what a VM that is not trusted reported.
    const known = store.projects().filter((project) => allows(project.id) && (!project.vms.length || project.vms.some((row) => vms.has(row.vmId))));
    const local = (this.hub.shell().projects ?? []).filter((row) => !store.project(row.id) && vms.has(vmForPath(str(row.workspaceRoot) ?? "") ?? ""));
    return [...known.map((project) => this.hub.catalogProject(project)), ...local].map((row) => ({ ...row, deletedAt: null }));
  }

  private listProjects(call: Call, args: Wire) {
    const all = this.projects(call);
    const cursor = between(args.cursor, 0, 0, Number.MAX_SAFE_INTEGER);
    const end = cursor + between(args.limit, 20, 1, 100);
    return { result: toolResult({ projects: all.slice(cursor, end), nextCursor: end < all.length ? end : null }) };
  }

  /** The threads of the other VMs, as clients see them, with the VM each is on. */
  private rows({ vms, allows }: Call, { archived, projectId }: Wire) {
    const shell = this.hub.shell();
    const rows = (archived === true ? shell.archivedThreads : shell.threads) ?? [];
    const owners = this.hub.store.threadVms(rows.map((row) => row.id));
    return rows.flatMap((row) => {
      const vmId = owners.get(row.id);
      const hidden = (row.lineage as Wire | undefined)?.sideChat === true || (row.handoff as Wire | undefined)?.state === "departed";
      if (hidden || !vmId || !vms.has(vmId) || !allows(row.projectId) || (projectId !== undefined && row.projectId !== projectId)) return [];
      return [{ row, vmId }];
    });
  }

  private listThreads(call: Call, args: Wire) {
    // A launch asked about by its key. Only the VM it went to knows what became of it.
    const key = this.launchKey(call.link, args);
    if (key) {
      const vmId = this.hub.store.command(key)?.vmId;
      if (vmId && call.vms.has(vmId) && this.hub.fleet.backend(vmId)) return this.forward(call, vmId, "t3_thread_list", args);
      if (vmId) throw new Refusal("The VM that launch went to is asleep. List without clientRequestId to see its threads.");
    }
    const rows = key ? [] : this.rows(call, args).map(({ row }) => row);
    return { result: toolResult(listThreads(rows, args, this.hub.settings.get("bridgeId"))) };
  }

  private async searchThreads(call: Call, args: Wire) {
    const { fleet, settings, store } = this.hub;
    const query = (str(args.query) ?? "").slice(0, 200);
    const limit = between(args.limit, 50, 1, 50);
    const matcher = messageMatcher(query);
    const rows = this.rows(call, args).filter(({ row }) => (row.lineage as Wire | undefined)?.relationshipToParent !== "subagent" && !row.delegatedFrom);
    const byId = new Map(rows.map((entry) => [entry.row.id, entry]));
    const awake = [...new Set(rows.map(({ vmId }) => vmId))].filter((vmId) => fleet.backend(vmId));
    const saved: SavedThread[] = [];
    const matches: Wire[] = [];
    const stamps = new Map<string, Map<string, string | null>>();
    for (const { row, vmId } of rows.toSorted((left, right) => String(right.row.updatedAt).localeCompare(String(left.row.updatedAt)))) {
      if (awake.includes(vmId)) continue;
      if (matcher?.(str(row.title) ?? "")) {
        matches.push({ threadId: row.id, source: "title" });
        continue;
      }
      if (!stamps.has(vmId)) stamps.set(vmId, store.projectionStamps(vmId));
      const stamp = stamps.get(vmId)!.get(row.id);
      if (stamp !== undefined) saved.push({ threadId: row.id, projectId: String(row.projectId), vmId, version: JSON.stringify([vmId, stamp, threadStamp(row)]) });
    }
    const [found] = await Promise.all([
      this.search.search(query, limit, saved, call.signal),
      // One VM that fails or is slow leaves out only its own threads.
      ...awake.map(async (vmId) => {
        const signal = AbortSignal.any([call.signal, AbortSignal.timeout(searchMs)]);
        const { result } = await this.forward({ ...call, signal }, vmId, "t3_thread_search", { query, limit, projectId: args.projectId }).catch(() => ({ result: undefined }));
        const answer = (result as { structuredContent?: { matches?: Wire[] } } | undefined)?.structuredContent?.matches ?? [];
        matches.push(...answer.filter((match) => byId.get(String(match.threadId))?.vmId === vmId));
      }),
    ]);
    const bridgeId = settings.get("bridgeId");
    const shown = [...matches, ...found].flatMap(({ threadId, source, snippet, messageCreatedAt }) => {
      const entry = byId.get(String(threadId));
      if (!entry) return [];
      return [{ threadId, projectId: entry.row.projectId, title: entry.row.title, link: threadLink(bridgeId, entry.row.id), source, ...(source !== "title" && { snippet, messageCreatedAt }) }];
    });
    // Titles first, with a fifth of the room kept for messages, as T3 orders them.
    const titles = shown.filter((match) => match.source === "title");
    const messages = shown.filter((match) => match.source !== "title").toSorted((left, right) => String(right.messageCreatedAt).localeCompare(String(left.messageCreatedAt)));
    const room = Math.min(messages.length, Math.floor(limit / 5));
    return { result: toolResult({ currentThreadId: null, matches: [...titles.slice(0, limit - room), ...messages].slice(0, limit) }) };
  }

  /** The VM a thread is on, and its row there. The row is missing for a moment after a launch. */
  private thread({ link, vms, allows }: Call, threadId: unknown) {
    const vmId = typeof threadId === "string" ? this.hub.store.threadVm(threadId) : null;
    if (vmId === link.source) throw new Refusal(ownVmText);
    const row = vmId ? this.hub.vmThreads(vmId).find((entry) => entry.id === threadId) : undefined;
    const known = row ? allows(row.projectId) : this.session(link).launched.has(String(threadId));
    if (!vmId || !vms.has(vmId) || !known) throw new Refusal("The thread was not found on the other VMs.");
    return { vmId, row };
  }

  private readThread(call: Call, args: Wire) {
    const { vmId, row } = this.thread(call, args.threadId);
    if (this.hub.fleet.backend(vmId)) return this.forward(call, vmId, "t3_thread_read", args);
    const saved = row && this.hub.store.projection<Projection>(row.id, vmId);
    if (!saved) throw new Refusal("That thread's VM is asleep and VM Bridge has no copy of the thread. A message wakes the VM.", "orchestration_error");
    const shown = this.hub.out(row, vmId) as Row;
    return { result: toolResult(readSaved(this.hub.out(saved, vmId) as Projection, shown, args, this.hub.settings.get("bridgeId"))) };
  }

  private async waitForThread(call: Call, args: Wire): Promise<Wire> {
    const { vmId, row } = this.thread(call, args.threadId);
    if (this.hub.fleet.backend(vmId)) return this.forward(call, vmId, "t3_thread_wait", args);
    if (!row) throw new Refusal("That thread's VM is asleep.", "orchestration_error");
    if (!isWorking(row)) return { result: toolResult(savedOutcome(this.hub.store.projection<Projection>(row.id, vmId), row, str(args.runId))) };
    // Its provider took the VM back in the middle of a turn. T3 asks again at once, so the time asked for is waited out here.
    const wait = AbortSignal.any([call.signal, AbortSignal.timeout(between(args.timeoutMs, 30_000, 1, 45_000))]);
    while (!wait.aborted && !this.hub.fleet.backend(vmId)) await once(this.hub, "awake", { signal: wait }).catch(() => {});
    return { result: toolResult({ threadId: row.id, runId: str(args.runId) ?? row.latestRunId ?? null, status: row.status, timedOut: true }) };
  }

  private mayWrite({ link }: Call) {
    if (link.access === "read-only") throw new Refusal("The user lets agents only read on the other VMs.", "capability_denied");
  }

  private async send(call: Call, args: Wire) {
    this.mayWrite(call);
    const { vmId, row } = this.thread(call, args.threadId);
    // T3 there would refuse it too, but only once the VM is awake.
    if (call.link.access !== "full-access" && row && !row.linkOrigin) {
      throw new Refusal("At the access the user set, agents can message only threads they started on the other VMs. Start one with t3_thread_launch.", "capability_denied");
    }
    const release = this.hub.fleet.lease(vmId);
    try {
      await this.wake(call, vmId, "Nothing was sent.");
      await this.hub.afterHeld(vmId, { threadId: args.threadId }, call.signal);
      if (this.hub.waitsBehindHeld(vmId, String(args.threadId))) {
        throw new Refusal("An earlier message in that thread is still waiting to be sent, usually for the user to sign in there. Nothing was sent.", "orchestration_error");
      }
      return await this.forward(call, vmId, "t3_thread_send", args);
    } finally {
      release();
    }
  }

  private async wake({ signal }: Call, vmId: string, then: string) {
    try {
      await this.hub.fleet.ensure(vmId, signal);
    } catch (error) {
      signal.throwIfAborted();
      throw new Refusal(`${error instanceof BudgetReached ? error.message : "That VM could not start."} ${then}`, "orchestration_error");
    }
  }

  private launchKey(link: FleetLink, { clientRequestId }: Wire) {
    return str(clientRequestId) && "fleet-launch:" + hashToken(JSON.stringify([link.id, clientRequestId]));
  }

  /** A new thread goes where one a person starts would, on a new VM if need be. */
  private async launch(call: Call, args: Wire) {
    this.mayWrite(call);
    const { link, signal } = call;
    const { fleet, store } = this.hub;
    const { vmId, reserved } = await this.place(call, args);
    let release = () => {};
    let started: string | undefined;
    try {
      if (vmId === link.source) throw new Refusal(ownVmText);
      // Placement can have just made the VM.
      const { vms } = this.view(link.source);
      if (!vms.has(vmId)) throw new Refusal("New threads of this project go on a VM that agents on other VMs cannot reach. Nothing was started.", "capability_denied");
      release = fleet.lease(vmId);
      await this.wake(call, vmId, "Nothing was started.");
      await this.hub.fetchBase(vmId, "orchestration.launchThread", args);
      signal.throwIfAborted();
      const answer = await this.forward({ ...call, vms }, vmId, "t3_thread_launch", args);
      const threadId = str((answer.result as { structuredContent?: Wire } | undefined)?.structuredContent?.threadId);
      const known = threadId && store.threadVm(threadId);
      if (threadId && store.claimThread(threadId, vmId)) {
        started = threadId;
        this.session(link).launched.add(threadId);
        // A launch asked for again by its key gets the thread it started before.
        if (!known) this.hub.traffic.record({ kind: "system", operation: `Thread started by an agent on ${store.vm(link.source)?.name ?? "another VM"}`, vmId });
      }
      return answer;
    } finally {
      release();
      if (reserved) this.hub.settleLaunch(reserved, started);
    }
  }

  /** The VM for a new thread, and the ID it takes up room there under until T3 gives it its own. */
  private async place(call: Call, args: Wire): Promise<{ vmId: string; reserved?: string }> {
    const { link, signal, vms, allows } = call;
    const { store, settings } = this.hub;
    if (args.scratch === true) {
      const home = this.hub.homeVm();
      if (!home || (home !== link.source && !vms.has(home))) throw new Refusal("No VM can take a scratch thread.");
      return { vmId: home };
    }
    const project = this.projects(call).find((row) => row.id === args.projectId);
    const registered = store.project(String(args.projectId));
    if (registered?.vms.some((row) => row.vmId === link.source && row.checkoutPath) && allows(registered.id)) throw new Refusal(ownVmText);
    if (!project) throw new Refusal(args.projectId === undefined ? "Pass projectId. t3_project_list with this environmentId lists them." : "The project was not found on the other VMs.");
    if (registered && ruleFor(settings.get("repoRules"), registered.url)?.vmPerThread && !this.hub.fleet.projectRules.vm(registered)) {
      throw new Refusal("Each thread of this project gets a VM of its own, which agents on other VMs cannot reach. Ask the user to start it.", "capability_denied");
    }
    const { workspaceStrategy = { type: "root" }, message: text } = args;
    try {
      const payload = { commandId: this.launchKey(link, args), projectId: project.id, workspaceStrategy, initialMessage: { text } };
      const prepared = await this.hub.prepare("orchestration.launchThread", payload, true, undefined, signal);
      return { vmId: prepared.vmId, reserved: str((prepared.payload as Wire).threadId) };
    } catch (error) {
      signal.throwIfAborted();
      throw new Refusal(`${error instanceof BudgetReached ? error.message : "VM Bridge could not find a VM for this. The user can see why in its dashboard."} Nothing was started.`, "orchestration_error");
    }
  }

  /** Calls a tool of the T3 on another VM, with that VM's own sign-in for this link. */
  private async forward(call: Call, vmId: string, name: string, args: Wire, again = true): Promise<Wire> {
    const { link, headers, signal } = call;
    const environmentId = str(this.hub.nativeConfig(vmId)?.environment?.environmentId);
    if (!environmentId || !call.vms.has(vmId)) throw new Error();
    const { sessions } = this.session(link);
    const target = { vmId, environmentId, sealed: null, manager: null };
    const wakes = name === "t3_thread_send" || name === "t3_thread_launch";
    const answer = await callNative(this.hub, target, () => this.bearer(link, vmId, environmentId), sessions, headers, name, args, signal, { wake: wakes, touch: wakes });
    if (!(answer instanceof Response)) return answer;
    // T3 there ended the sign-in. It refused before running the tool, so a new one can ask again.
    if (answer.status !== 401 || !again) throw new Error();
    sessions.delete(vmId);
    this.forget(link, vmId);
    return this.forward(call, vmId, name, args, false);
  }

  private forget(link: FleetLink, vmId: string) {
    const current = this.link(link.source);
    if (current?.id === link.id) this.save(link.source, { ...current, targets: current.targets.filter((target) => target.vmId !== vmId) });
  }

  /** Signs in to a VM the first time it is called for a link. Calls at the same time share one sign-in. */
  private bearer(link: FleetLink, vmId: string, environmentId: string) {
    const check = () => {
      if (!this.valid(link) || !this.view(link.source).vms.has(vmId)) throw new Error();
    };
    check();
    const saved = this.link(link.source)?.targets.find((target) => target.vmId === vmId && target.environmentId === environmentId && target.expiresAt > Date.now());
    if (saved) return Promise.resolve(targetBearer(this.hub, link.id, saved));
    const key = JSON.stringify([link.id, vmId]);
    const pending = this.minting.get(key);
    if (pending) return pending;
    const mint = async () => {
      const signal = AbortSignal.timeout(30_000);
      const started = Date.now();
      const label = `VM Bridge, ${this.hub.store.vm(link.source)?.name ?? "another VM"}`;
      const prepared = await prepareTarget(this.hub, link.id, { vmId, environmentId, sealed: null, manager: null }, link.access, signal, check);
      const { target, seconds } = await redeemTarget(this.hub, link.id, prepared.target, link.access, label, signal, check);
      try {
        check();
      } catch (error) {
        await endTarget(this.hub, link.id, target);
        throw error;
      }
      this.forget(link, vmId);
      const current = this.link(link.source)!;
      this.save(link.source, { ...current, targets: [...current.targets, { ...target, expiresAt: started + seconds * 1000 }] });
      return targetBearer(this.hub, link.id, target);
    };
    const minting = mint().finally(() => this.minting.delete(key));
    this.minting.set(key, minting);
    return minting;
  }
}
