import {
  agentFeedbackModes,
  fleetAccessLevels,
  agentKinds,
  envUndoMs,
  hostPattern,
  machineNameMaxLength,
  vmNameMaxLength,
  notificationKinds,
  providerIds,
  gitHostKinds,
  gitHostNames,
  repoId,
  type AddressKind,
  type LiveMessage,
  type BridgeNetworkInfo,
  type Overview,
  type ProviderId,
  type ProviderInfo,
  type ProviderListing,
  type RepoRule,
  type UsageReport,
  type VmInfo,
  type VmSize,
  type OpenCodeConnection,
  hasSignIn,
  type ProviderDisconnect,
  type ProviderRemoval,
  type SignInOutcome,
  type SignInProviderId,
  signInIds,
  signInProviders,
  type AccessAction,
  type AccessReport,
  type DeviceAccess,
  type AgentProfile,
  type CapyInfo,
  raisedLimitVcpus,
} from "@vmbridge/contracts";
import { analyticsReport } from "./analytics.ts";
import { InvalidSignIn, type AgentAuth, type TokenInput } from "./agent-auth/profiles.ts";
import { accessEvents, browserName, recordAccess } from "./auth/access-log.ts";
import { InvalidPassword, isLoopback, publicMinLength, TooManyAttempts, type DashboardAuth } from "./auth/dashboard.ts";
import { testAddress } from "./connection-test.ts";
import { GitHostRejected } from "./git-hosts.ts";
import { connectedGitHubRepos, fetchGitHubAccount, githubOwner, githubOwners, githubTokenFor, GitHubRejected, saveGitHubOwner, type PullRequests } from "./github.ts";
import { type CapyControl, capyProviders, dockTokenSecret, isDockToken } from "./capy.ts";
import type { Clients } from "./auth/clients.ts";
import { FolderNotListed, message, providerValues, type Fleet, type Notice } from "./fleet.ts";
import type { Hub } from "./gateway/hub.ts";
import { keptIconHeaders, projectIcon } from "./gateway/icons.ts";
import type { T3Gateway } from "./gateway/http.ts";
import type { Commands } from "./gateway/exec.ts";
import type { VmPorts } from "./gateway/vm-ports.ts";
import { restartUnlessRunning, sleepUnlessRunning, sleepWhenDone } from "./gateway/sleep.ts";
import { projectHost } from "./gateway/opencode-auth.ts";
import { openCodePrefix, type OpenCodeGateway } from "./gateway/opencode.ts";
import { newToken } from "./auth/tokens.ts";
import { githubName, repoKey } from "./gateway/repos.ts";
import { agentKind, agentName } from "./gateway/agents.ts";
import { putAway, str, threadActivity, type Wire } from "./gateway/types.ts";
import { SignInError, type SignIns } from "./providers/oauth-sign-in.ts";
import { defaultIdleMinutes, defaultInstaboxTemplate, hasSize, isProvider, machineLabel, providerEnabled, providers, sizeOf } from "./providers/index.ts";
import type { Notifications } from "./notifications.ts";
import { envVars, machineName, repoEnvVars, saveEnvVars, saveRepoEnvVars, type Secrets, type Settings } from "./settings.ts";
import { InstructionsError, isInstructionName } from "./instructions.ts";
import { SkillError, type Skills } from "./skills.ts";
import { McpError, type McpServers } from "./mcp/servers.ts";
import { MoveRefused, type Moves } from "./moves.ts";
import { projectRoutes } from "./project-rules.ts";
import type { Store, VmRow } from "./store.ts";
import type { Traffic } from "./traffic.ts";
import type { Updates } from "./updates.ts";
import { hoursElsewhere, type Usage } from "./usage.ts";
import { asleepDiskOnly, priceIs, pricedSizes } from "./pricing.ts";
import { usualWake } from "./wake-times.ts";
import { sleep } from "./runtime.ts";
import { spotRisk, spotRiskWindowMs } from "./spot-risk.ts";
import type { Budget } from "./budget.ts";
import { heldBy } from "./given.ts";
import { initFileName, initMaxBytes } from "./vm/init-script.ts";
import { envNameProblem, envValueProblem } from "./vm/runtime.ts";
import type { SkillsState } from "./vm/skills.ts";
import { vmSkill } from "./vm/vm-skill.ts";
import { describeOpenCodeSessions, type OpenCodeSessions } from "./vm/opencode-sessions.ts";
import type { Stats } from "./vm/stats.ts";

/**
 * Where VM Bridge is reached, and the settings for it. Bun's covers loopback, Tailscale, the local network and
 * Cloudflare Tunnel (bun/bridge-network.ts). A Worker has only the address it was reached on.
 */
export interface BridgeNetwork {
  /** `request` is the one asking, whose address a Worker shows as its own. */
  info(request: Request): Promise<BridgeNetworkInfo>;
  /** Whether the dashboard's API answers on this Host header, against DNS rebinding. */
  allows(host: string | null): Promise<boolean>;
  /** A POST to /network/<setting>, such as the Tailscale HTTPS switch. Null when this runtime has no such setting. */
  change(setting: string, input: Record<string, unknown>): Promise<BridgeNetworkInfo | null>;
}

/** Who sent a request, for login throttling, and whether it arrived over HTTPS, for the cookie's Secure flag. */
export interface RequestOrigin {
  address: string;
  secure: boolean;
}

/** The menu bar app on the Mac VM Bridge runs on. */
export interface MenubarInstall {
  installed(): boolean;
  /** Installs and opens it. */
  install(): Promise<void>;
}

export interface AdminDeps {
  version: string;
  startedAt: number;
  network: BridgeNetwork;
  /** Where the dashboard password is set instead of the dashboard, such as a Worker's secret. Null when it can be changed here. */
  passwordSource: string | null;
  updates: Updates;
  menubar: MenubarInstall | null;
  settings: Settings;
  secrets: Secrets;
  store: Store;
  fleet: Fleet;
  signIns: SignIns;
  hub: Hub;
  moves: Moves;
  traffic: Traffic;
  clients: Clients;
  auth: DashboardAuth;
  gateway: T3Gateway;
  opencode: OpenCodeGateway;
  agents: AgentAuth;
  stats: Stats;
  openCodeSessions: OpenCodeSessions;
  pullRequests: PullRequests;
  skills: Skills;
  mcp: McpServers;
  usage: Usage;
  budget: Budget;
  notifications: Notifications;
  commands: Commands;
  ports: VmPorts;
  /** Null where Capy's connector cannot run. */
  capy: CapyControl | null;
}

export class BadRequest extends Error {}

const nameRepository = "Name a GitHub repository as owner/name, or any other by its public HTTPS address.";

const json = (value: unknown, status = 200) => Response.json(value, { status, headers: { "cache-control": "no-store" } });
/** The dashboard asks the user, and sends the request again with what they chose. */
const stillRunning = (titles: string[]) => json({ error: `Still running: ${titles.join(", ")}.` }, 409);
const withCookie = (cookie: string) => new Response(JSON.stringify({ ok: true }), { headers: { "content-type": "application/json", "set-cookie": cookie } });
/** The addresses other devices can use, the one most can reach first. */
const addressPreference: AddressKind[] = ["public", "cloudflare", "worker", "tailscale-https", "tailscale-dns", "tailscale", "lan"];

/** An agent sign-in as the record of changes names it. */
const signInName = ({ agent, name }: AgentProfile) => `${{ claude: "Claude", codex: "Codex", opencode: "OpenCode" }[agent]} sign-in "${name}"`;

/** Whether a browser sent this from a page on the address it was sent to. Browsers send Origin with every POST. */
function sameOrigin(request: Request) {
  const origin = request.headers.get("origin");
  const host = request.headers.get("host");
  if (!origin) return request.headers.get("sec-fetch-site") === "same-origin";
  try {
    const url = new URL(origin);
    return host !== null && new URL(`${url.protocol}//${host}`).host === url.host;
  } catch {
    return false;
  }
}

export async function body(request: Request): Promise<Record<string, unknown>> {
  const value: unknown = await request.json().catch(() => null);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new BadRequest("Send a JSON object.");
  return value as Record<string, unknown>;
}

const text = (value: unknown, label: string) => {
  if (typeof value !== "string") throw new BadRequest(`${label} must be text.`);
  return value.trim();
};

/** The provider and size asked for a new VM, each left out for the default. */
export function vmChoice({ provider, size }: Record<string, unknown>) {
  if (provider !== undefined && !isProvider(provider)) throw new BadRequest("Unknown provider.");
  if (size !== undefined && typeof size !== "string") throw new BadRequest("Pick a size.");
  return { provider, size, ...(size !== undefined && { asked: true }) };
}

/** Environment variables as sent, each with a name and value VMs can have. */
function checkedVars(vars: unknown): Record<string, string> {
  if (!vars || typeof vars !== "object" || Array.isArray(vars)) throw new BadRequest("Send the variables.");
  const checked: Record<string, string> = {};
  for (const [name, value] of Object.entries(vars)) {
    const problem = envNameProblem(name) ?? (typeof value === "string" ? envValueProblem(value) : "The value must be text.");
    // Reserved-name problems already say the name.
    if (problem) throw new BadRequest(problem.startsWith(name) ? problem : `${name}: ${problem}`);
    checked[name] = value as string;
  }
  return checked;
}

/** The dashboard sends its own range, such as the start of the month in its time zone. */
function timeRange(request: Request) {
  const params = new URL(request.url).searchParams;
  const from = Number(params.get("from"));
  const to = Number(params.get("to") ?? Date.now());
  if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to) throw new BadRequest("Send a time range.");
  return { from, to };
}

/**
 * The dashboard's API under /admin/api. Every route except login and first password setup needs the dashboard cookie.
 * Secret values go in and never come out: responses only say whether each one is set. The exceptions are credentials
 * VM Bridge makes for clients to copy, such as pairing links and OpenCode passwords.
 */
export class Admin {
  /** The dashboard's install of the menu bar app: whether it runs, and why the last one failed. */
  private menubarInstall: { installing: boolean; error: string | null } = { installing: false, error: null };
  /** Values of environment variables removed in the last seconds, for Undo. In memory alone, and never in a response. */
  private readonly removedEnv = new Map<string, { value: string }>();
  /** Event streams of the menu bar app on this machine that take care of notices: it shows them, or the user turned them off there. */
  private notifiers = 0;

  /** Each provider's latest disconnect, for the next one to wait for. */
  private readonly disconnecting = new Map<SignInProviderId, Promise<unknown>>();

  constructor(private readonly deps: AdminDeps) {}

  /** The menu bar app takes care of notices on this machine, so VM Bridge must not show them. */
  get notified() {
    return this.notifiers > 0;
  }

  async fetch(request: Request, origin: RequestOrigin): Promise<Response> {
    const path = new URL(request.url).pathname.slice("/admin/api".length);
    const { auth } = this.deps;
    if (!(await this.deps.network.allows(request.headers.get("host")))) return new Response("Unknown host", { status: 421 });
    if (request.method !== "GET" && request.method !== "HEAD" && !sameOrigin(request)) return json({ error: "Send this from the dashboard." }, 403);
    // A JSON body forces a CORS preflight, which VM Bridge never answers, so other sites cannot post here.
    if (request.method !== "GET" && !request.headers.get("content-type")?.startsWith("application/json")) {
      return json({ error: "Send JSON." }, 415);
    }
    try {
      if (path === "/auth" && request.method === "GET") {
        return json({ authenticated: auth.authenticated(request), hasPassword: auth.hasKey(), onboarded: this.deps.settings.get("onboarded") });
      }
      const { address, secure } = origin;
      const place = { device: browserName(request), address };
      const { db } = this.deps.store;
      if (path === "/login" && request.method === "POST") {
        const { key } = await body(request);
        const cookie = await auth.login(typeof key === "string" ? key : "", auth.knownBrowser(request) ?? address, secure, place);
        recordAccess(db, cookie ? "signed-in" : "sign-in-failed", place);
        if (!cookie) return json({ error: "That key is not right." }, 401);
        return withCookie(cookie);
      }
      // The first password, set in onboarding with the code only the terminal that started VM Bridge printed.
      if (path === "/setup" && request.method === "POST") {
        const { code, key } = await body(request);
        const cookie = await auth.claim(typeof code === "string" ? code : "", typeof key === "string" ? key : "", address, secure, place);
        recordAccess(db, cookie ? "signed-in" : "sign-in-failed", place);
        if (!cookie) return json({ error: "This setup link does not work. Open the link printed in the terminal where VM Bridge is running." }, 401);
        return withCookie(cookie);
      }
      // Before the session check: a provider's page sends the browser here from another site, which never brings the
      // dashboard's SameSite=Strict cookie. The sign-in's state is what proves the person started it (see OAuthSignIn).
      const signIn = signInIds.find((id) => path === `/providers/${id}/callback`);
      if (signIn && request.method === "GET") return await this.signInCallback(signIn, request, address);
      if (path === "/mcp/callback" && request.method === "GET") return await this.mcpCallback(request, address);
      if (!auth.authenticated(request)) return json({ error: "Log in first." }, 401);
      return await this.route(request, path, origin);
    } catch (error) {
      if (error instanceof TooManyAttempts) return json({ error: error.message }, 429);
      if (error instanceof MoveRefused) return json({ error: error.message }, 409);
      if (error instanceof BadRequest || error instanceof InvalidPassword || error instanceof InvalidSignIn || error instanceof GitHubRejected || error instanceof GitHostRejected || error instanceof SkillError || error instanceof McpError || error instanceof InstructionsError || error instanceof FolderNotListed) return json({ error: error.message }, 400);
      return json({ error: message(error) }, 500);
    }
  }

  private async route(request: Request, path: string, { address, secure }: RequestOrigin): Promise<Response> {
    const { settings, secrets, store, fleet, hub, clients, auth, gateway, agents, skills, mcp } = this.deps;
    const method = request.method;
    const [, section, id, action, item] = path.split("/");
    const place = { device: browserName(request), address };
    const note = (what: AccessAction, subject?: string | null) => recordAccess(store.db, what, place, subject);

    if (path === "/access" && method === "GET") {
      return json({ browsers: auth.browsers(request), events: accessEvents(store.db) } satisfies AccessReport);
    }
    if (section === "browsers" && id && !action && method === "DELETE") {
      const browser = auth.browsers(request).find((entry) => entry.id === id);
      if (!browser || !auth.end(id)) return json({ error: "This browser is no longer signed in." }, 404);
      note("browser-ended", browser.name ?? browser.address);
      return json({ ok: true });
    }
    if (path === "/logout" && method === "POST") {
      note("signed-out");
      auth.logout(request);
      return json({ ok: true });
    }
    if (path === "/key" && method === "POST") {
      if (this.deps.passwordSource) throw new BadRequest(`Change the password in ${this.deps.passwordSource}.`);
      const input = await body(request);
      const current = typeof input.current === "string" ? input.current : "";
      const next = text(input.key, "The password");
      // Not 401: the session is still fine, and the dashboard treats 401 as logged out.
      const cookie = await auth.changeKey(current, next, auth.knownBrowser(request) ?? address, secure);
      note(cookie ? "password-changed" : "sign-in-failed");
      if (!cookie) return json({ error: "The current password is not right." }, 403);
      return withCookie(cookie);
    }
    if (path === "/onboarding" && method === "POST") {
      const { sync } = await body(request);
      if (typeof sync !== "boolean") throw new BadRequest("Say whether to bring your skills and instructions.");
      // One choice for everything this machine has: every local skill and every agent's global instructions file.
      if (sync) {
        skills.setSyncAll(true);
        for (const agent of agentKinds) skills.instructions.setSync(agent, true);
      }
      settings.set("onboarded", true);
      return json({ ok: true });
    }
    if (path === "/overview" && method === "GET") return json(this.overview());
    if (path === "/update/check" && method === "POST") {
      return json({ checked: await this.deps.updates.check(), available: this.deps.updates.status()?.version ?? null });
    }
    if (path === "/update" && method === "POST") {
      if (!this.deps.updates.install()) throw new BadRequest("There is no update to install from the dashboard.");
      return json({ ok: true }, 202);
    }
    if (path === "/menubar" && method === "POST") {
      const { menubar } = this.deps;
      if (!menubar) throw new BadRequest("VM Bridge can't install the menu bar app from here.");
      if (!this.menubarInstall.installing) {
        this.menubarInstall = { installing: true, error: null };
        void menubar
          .install()
          .then(
            () => (this.menubarInstall = { installing: false, error: null }),
            (error) => (this.menubarInstall = { installing: false, error: message(error) }),
          )
          .finally(() => fleet.emit("changed"));
        fleet.emit("changed");
      }
      return json({ ok: true }, 202);
    }
    if (path === "/events" && method === "GET") {
      // Only an app on this machine stands in for its notifications: one on another machine shows them there. A proxy on
      // this machine connects from loopback too, but keeps the name it was asked for.
      const { hostname, searchParams } = new URL(request.url);
      const local = isLoopback(address) && ["127.0.0.1", "localhost", "[::1]"].includes(hostname);
      const notifies = searchParams.get("notifies") === "1" && local;
      return this.events(request, notifies);
    }
    if (path === "/traffic" && method === "GET") return json(this.deps.traffic.recent);
    if (path === "/usage" && method === "GET") {
      const { from, to } = timeRange(request);
      const report = this.deps.usage.report(from, to);
      const titles = new Map(store.vms().flatMap((vm) => hub.vmThreads(vm.id).map((thread) => [thread.id, str(thread.title)])));
      // microsandbox's listed prices are its Shared tier's, not those of new VMs on the Performance one.
      const added = settings.get("providers").filter((provider) => provider !== "microsandbox" || settings.get("providerOptions").microsandbox?.computeType !== "performance");
      return json({
        ...report,
        threads: report.threads.map((thread) => ({ ...thread, title: titles.get(thread.threadId) ?? null })),
        elsewhere: hoursElsewhere(report.vms, added),
      } satisfies UsageReport);
    }
    if (path === "/budget" && method === "PUT") {
      const input = await body(request);
      const current = settings.get("budget");
      let monthlyUsd = current.monthlyUsd;
      if (input.monthlyUsd !== undefined) {
        monthlyUsd = input.monthlyUsd === null ? null : Number(input.monthlyUsd);
        if (monthlyUsd !== null && !(Number.isFinite(monthlyUsd) && monthlyUsd > 0 && monthlyUsd <= 1_000_000)) throw new BadRequest("Enter a budget above $0, or leave it empty for none.");
      }
      if (input.stopAtLimit !== undefined && typeof input.stopAtLimit !== "boolean") throw new BadRequest("Say whether to stop at the budget.");
      settings.set("budget", { monthlyUsd, stopAtLimit: input.stopAtLimit ?? current.stopAtLimit });
      fleet.emit("changed");
      return json(this.deps.budget.status());
    }
    if (path === "/analytics" && method === "GET") {
      const { from, to } = timeRange(request);
      // Days split at the dashboard's midnights.
      const timeZone = new URL(request.url).searchParams.get("tz") || Intl.DateTimeFormat().resolvedOptions().timeZone;
      try {
        return json(analyticsReport(store, this.deps.usage, from, to, timeZone, (agent, model) => this.deps.hub.modelName(agent, model)));
      } catch (error) {
        if (error instanceof RangeError) throw new BadRequest("Unknown time zone.");
        throw error;
      }
    }

    if (path === "/network" && method === "GET") return json(await this.deps.network.info(request));
    if (path === "/network/test" && method === "POST") {
      const { addresses } = await this.deps.network.info(request);
      return json(await Promise.all(addresses.map((address) => testAddress(address.url, settings.get("bridgeId")))));
    }
    if (section === "projects" && id && action === "icon" && method === "GET") {
      const icon = hub.icons.get(id);
      const file = icon && hub.icons.file(icon.revision);
      if (!file) return json({ error: "This project has no logo." }, 404);
      return new Response(file, { headers: keptIconHeaders(file.type) });
    }
    // Where new threads of one project go. Null: where its repository's rule or the defaults say.
    if (section === "projects" && id && action === "rule" && method === "PUT") {
      const project = store.project(id);
      if (!project) throw new BadRequest(hub.shell().projects?.some((row) => row.id === id) ? "This project is only on the VM it was made on." : "This project no longer exists.");
      const refused = await fleet.projectRules.save(project, (await body(request)).rule);
      if (refused) throw new BadRequest(refused);
      // Its setup script's snapshot has to be where its new VMs are made.
      void fleet.prepareRepos().catch(() => {});
      return json({ ok: true });
    }
    // A project's OpenCode address and password, made the first time, and a new pairing code for a QR code. `renew`
    // makes a new password and ends the connections and pairing codes that used the old one.
    if (section === "projects" && id && action === "opencode" && method === "POST") {
      const project = store.project(id);
      if (!project) return json({ error: "Not found." }, 404);
      const renew = (await body(request)).renew === true;
      let password = store.openCodePassword(id);
      if (!password || renew) {
        password = newToken();
        store.setOpenCodePassword(id, password);
      }
      note(renew ? "project-password-changed" : "project-password-shown", project.title);
      const { addresses } = await this.deps.network.info(request);
      const urls = addresses.map((address) => ({ ...address, url: `${address.url}${openCodePrefix}${id}` }));
      // OpenCode's phone app takes only an address without a path, so the QR code carries VM Bridge's own: the code says
      // which project, and the session token it trades for routes each request after. A phone cannot reach this machine's
      // loopback address. The one most devices can reach goes first, as clients keep it.
      const reachable = addressPreference.flatMap((kind) => addresses.filter((address) => address.kind === kind));
      if (this.deps.opencode.domain) {
        const dedicated = { kind: "worker" as const, label: "OpenCode", url: "https://" + projectHost(id, this.deps.opencode.domain) };
        urls.unshift(dedicated);
        reachable.unshift(dedicated);
      }
      const pairing = reachable.length > 0 ? { ...this.deps.opencode.pairingCode(id), urls: reachable.map((address) => address.url) } : null;
      return json({ urls, password, pairing } satisfies OpenCodeConnection);
    }
    if (section === "network" && id && !action && method === "POST") {
      const input = await body(request);
      if (id === "cloudflare" && input.enabled === true && !settings.get("cloudflareTunnel").enabled) {
        if (typeof input.password !== "string" || !input.password) throw new BadRequest("Type your current password.");
        if (!(await auth.verify(input.password, auth.knownBrowser(request) ?? address))) {
          note("sign-in-failed");
          return json({ error: "The current password is not right." }, 403);
        }
        if (auth.short) throw new BadRequest(`Your password has fewer than ${publicMinLength} characters. Choose a longer one under Password first.`);
      }
      const changed = await this.deps.network.change(id, input);
      if (changed && id === "cloudflare" && (input.token === null || input.token)) note(input.token ? "secret-changed" : "secret-removed", "Cloudflare Tunnel token");
      if (!changed) return json({ error: "Not found." }, 404);
      // The overview says whether the address is temporary.
      fleet.emit("changed");
      return json(changed);
    }

    if (path === "/capy" && this.deps.capy) {
      const { capy } = this.deps;
      if (method === "POST") {
        const { token = "", provider } = await body(request);
        const pasted = text(token, "The dock token");
        if (!isProvider(provider) || !capyProviders.includes(provider) || !settings.get("providers").includes(provider)) throw new BadRequest("Choose a provider that Capy can use.");
        // Without a token only the provider changes.
        if (pasted ? !isDockToken(pasted) : !secrets.has(dockTokenSecret)) throw new BadRequest("That is not a dock token. Copy the whole token from Capy, starting with capyk_.");
        settings.set("capyProvider", provider);
        if (pasted) {
          capy.connect(pasted);
          note("secret-changed", "Capy dock token");
        }
        fleet.emit("changed");
        return json(this.capyInfo());
      }
      if (method === "DELETE") {
        await capy.disconnect();
        note("secret-removed", "Capy dock token");
        return json(this.capyInfo());
      }
    }

    if (section === "providers") {
      if (!id) {
        const shown = providerIds.filter((provider) => providerEnabled(provider) || settings.get("providers").includes(provider));
        const problems = this.deps.traffic.problems();
        const failures = store.vmFailures(Date.now() - 7 * 86_400_000);
        return json(shown.map((provider): ProviderListing => ({ ...this.providerInfo(provider, problems), wake: usualWake(store, provider), failures: failures.get(provider) ?? 0, keySetup: providers[provider].keySetup ?? null })));
      }
      if (!isProvider(id)) return json({ error: "Unknown provider." }, 404);
      const definition = providers[id];
      if (!action && method === "PUT") {
        const { values } = await body(request);
        if (!values || typeof values !== "object") throw new BadRequest("Send the provider's values.");
        const previous = settings.get("providerOptions")[id];
        const options = { ...previous };
        // Every value is checked before any is saved.
        for (const field of definition.fields) {
          const value = (values as Record<string, unknown>)[field.key];
          if (value === undefined) continue;
          if (value !== null && typeof value !== "string") throw new BadRequest(`${field.label} must be text.`);
          if (id === "instabox" && field.key === "template" && value?.trim() && !field.options?.some((option) => option.value === value.trim())) {
            throw new BadRequest("Pick one of Instabox's templates.");
          }
        }
        const { region } = values as { region?: string | null };
        if (definition.spot && region !== undefined) {
          const regionOf = (saved?: string | null) => saved?.trim() || definition.fields.find(({ key }) => key === "region")?.options?.[0]?.value;
          // Machines are only seen in the region of the settings, so those left in the old one would be billed unseen.
          if (regionOf(region) !== regionOf(options.region)) {
            const held = store.vms().filter((vm) => vm.provider === id && vm.state !== "gone").length;
            if (held) throw new BadRequest(`You have ${held} ${definition.label} ${held === 1 ? "VM" : "VMs"} in this region. Delete ${held === 1 ? "it" : "them"} before you change the region.`);
            if (fleet.bases.running(id) || store.builders(id).length) throw new BadRequest(`${definition.label} is still setting up in this region. Change it once that is done.`);
          }
        }
        for (const field of definition.fields) {
          const value = (values as Record<string, string | null | undefined>)[field.key];
          if (value === undefined) continue;
          const trimmed = value?.trim() ?? "";
          if (field.kind === "secret") {
            // An empty secret field means "leave it as it is"; null clears it.
            if (value === null || trimmed) {
              secrets.set(`provider.${id}.${field.key}`, value === null ? null : trimmed);
              note(value === null ? "secret-removed" : "secret-changed", `${definition.label} ${field.label}`);
            }
          } else if (trimmed) options[field.key] = trimmed;
          else delete options[field.key];
        }
        const templateChanged = id === "instabox" && (previous?.template ?? defaultInstaboxTemplate) !== (options.template ?? defaultInstaboxTemplate);
        const moved = options.region !== previous?.region || templateChanged;
        settings.set("providerOptions", { ...settings.get("providerOptions"), [id]: options });
        // New values, such as a key replacing one the provider refused, try a failed setup again, and recheck the
        // provider at once so a failure from the old key clears (or shows again) now, not at the next check.
        if (settings.get("providers").includes(id)) {
          if (moved) fleet.bases.move(id);
          fleet.prepareBase(id, true);
          void fleet.reconcile(id);
        }
        fleet.emit("changed");
        return json(this.providerInfo(id));
      }
      if (action === "verify" && method === "POST") {
        await fleet.driver(id).verify();
        return json({ ok: true });
      }
      if (action === "options" && method === "GET") {
        const field = new URL(request.url).searchParams.get("field") ?? "";
        return json(await fleet.driver(id).options(field));
      }
      if (action === "limit") {
        const driver = fleet.driver(id);
        if (method === "GET") return json((await driver.limit?.()) ?? null);
        if (method === "POST" && driver.raiseLimit) {
          await driver.raiseLimit(raisedLimitVcpus);
          return json({ ok: true });
        }
      }
      if (action === "add" && method === "POST") {
        if (!providerEnabled(id)) throw new BadRequest(`Start VM Bridge with --enable-${id}-provider first.`);
        await this.addProvider(id);
        return json(this.providerInfo(id));
      }
      if (hasSignIn(id) && action === "connect" && method === "POST") {
        const back = (await body(request)).back;
        // Checked after the URL parser has resolved it, as the redirect back will be: `/dashboard/..//x` is `//x`.
        const resolved = typeof back === "string" ? new URL(back, "http://bridge") : null;
        if (!resolved || resolved.origin !== "http://bridge" || !/^\/dashboard(\/|$)/.test(resolved.pathname)) {
          throw new BadRequest("Say which dashboard page to come back to.");
        }
        // The address the browser uses, which sameOrigin checked against the host. The provider's page sends it back there.
        const origin = request.headers.get("origin") ?? new URL(request.url).origin;
        return json({ url: await this.deps.signIns[id].start(origin, `${resolved.pathname}${resolved.search}`) });
      }
      if (hasSignIn(id) && action === "disconnect" && method === "POST") {
        const left = await this.disconnect(id);
        note("secret-removed", `${signInProviders[id]} sign-in`);
        this.signInChanged(id);
        return json({ provider: this.providerInfo(id), ...left } satisfies ProviderDisconnect);
      }
      if (action === "setup" && method === "POST") {
        if (!settings.get("providers").includes(id)) throw new BadRequest(`Add ${definition.label} first.`);
        fleet.prepareBase(id, true);
        return json(this.providerInfo(id));
      }
      if (action === "default" && method === "POST") {
        if (!settings.get("providers").includes(id)) throw new BadRequest(`Add ${definition.label} first.`);
        settings.set("defaultProvider", id);
        this.providersChanged();
        return json(this.providerInfo(id));
      }
      // VMs already on the provider keep running. Only new VMs stop going there.
      if (!action && method === "DELETE") {
        const remaining = settings.get("providers").filter((entry) => entry !== id);
        settings.set("providers", remaining);
        // Its base snapshots are billed until deleted, so a failure stays on the provider in Accounts.
        const dropped = fleet.bases.drop(id).catch((error) =>
          this.deps.traffic.record({ kind: "provider", operation: "remove provider", provider: id, status: "error", reason: message(error) }),
        );
        if (settings.get("defaultProvider") === id) settings.set("defaultProvider", remaining[0] ?? null);
        let stillAwake = 0;
        // A removed provider's sign-in is not kept alive there by the daily refresh.
        if (hasSignIn(id) && this.deps.signIns[id].connected()) {
          // Deleting them needs the sign-in. One still being built takes about a minute, and nobody waits longer for it.
          ({ stillAwake } = await this.disconnect(id, () => Promise.race([dropped, sleep(60_000)])));
          note("secret-removed", `${signInProviders[id]} sign-in`);
          this.signInChanged(id);
        }
        this.providersChanged();
        return json({ provider: this.providerInfo(id), stillAwake } satisfies ProviderRemoval);
      }
    }

    if (path === "/github/repos" && method === "GET") {
      const [reached, own] = await Promise.all([fleet.githubApps.repositories(), connectedGitHubRepos(secrets)]);
      return json([...new Set([...reached, ...own])]);
    }
    if (section === "github" && id === "apps") {
      // Every VM gets what follows from the change, as for a new token.
      const changed = () => {
        fleet.emit("changed");
        void hub.credentialsChanged().catch(() => {});
        hub.emit("config");
      };
      if (action === "start" && method === "POST") {
        const { organization } = await body(request);
        // The address the browser uses, which sameOrigin checked against the host. GitHub sends the browser back there.
        const origin = request.headers.get("origin") ?? new URL(request.url).origin;
        return json(fleet.githubApps.start(origin, organization === undefined || organization === null ? null : text(organization, "The organization")));
      }
      if (!action && method === "POST") {
        const input = await body(request);
        const app = await fleet.githubApps.finish(text(input.code, "The code"), text(input.state, "The state"));
        note("secret-changed", `GitHub App ${app.name}`);
        changed();
        return json(app);
      }
      if (action === "check" && method === "POST") {
        await fleet.checkGitHubApps();
        changed();
        return json(fleet.githubApps.list());
      }
      if (action && method === "DELETE") {
        const removed = fleet.githubApps.remove(Number(action));
        if (removed) note("secret-removed", `GitHub App ${removed.name}`);
        changed();
        return json({ ok: true });
      }
    }
    if (path === "/git-hosts/repos" && method === "GET") return json(await fleet.gitHosts.repositories());
    if ((path === "/git-hosts" && (method === "PUT" || method === "DELETE")) || (path === "/git-hosts/check" && method === "POST")) {
      const input = await body(request);
      const host = text(input.host ?? "", "The host");
      const kind = gitHostKinds.find((entry) => entry === input.kind);
      if (method === "PUT") {
        if (!kind) throw new BadRequest("Choose GitLab or Bitbucket.");
        const token = text(input.token, "The token");
        if (!token) throw new BadRequest("Paste a token.");
        const account = await fleet.gitHosts.connect({ kind, host, email: text(input.email ?? "", "The email address"), token });
        note("secret-changed", `${gitHostNames[kind]} token for ${account.host}`);
      } else if (method === "DELETE") {
        fleet.gitHosts.remove(host);
        note("secret-removed", `Token for ${host}`);
      } else await fleet.gitHosts.check(host);
      fleet.emit("changed");
      void hub.credentialsChanged().catch(() => {});
      hub.emit("config");
      hub.hostsChanged();
      return json(fleet.gitHosts.list());
    }
    if (path === "/repo-rules" && method === "PUT") {
      const { rules } = await body(request);
      if (!Array.isArray(rules)) throw new BadRequest("Send the repository rules.");
      const seen = new Set<string>();
      const parsed = rules.map((rule): RepoRule => {
        const repo = typeof rule?.repo === "string" ? repoKey(rule.repo, (host) => fleet.gitHosts.kind(host)) : undefined;
        if (!repo) throw new BadRequest(nameRepository);
        if (seen.has(repoId(repo))) throw new BadRequest(`${repo} is listed twice.`);
        seen.add(repoId(repo));
        if (rule.provider !== null && !isProvider(rule.provider)) throw new BadRequest("Unknown provider.");
        // A rule that names no provider keeps its size when the default provider changes, as it applies again on one
        // that has it (see Fleet.placement).
        const size = rule.size;
        const known = typeof size === "string" && (rule.provider ? hasSize(rule.provider, size) : providerIds.some((id) => hasSize(id, size)));
        if (size !== null && !known) throw new BadRequest("Pick one of the provider's sizes.");
        // Kept as typed, spaces at the end included: bash can give them a meaning.
        if (rule.setupScript !== undefined && typeof rule.setupScript !== "string") throw new BadRequest("The setup script must be text.");
        const script = (rule.setupScript ?? "").replaceAll("\r\n", "\n");
        if (Buffer.byteLength(script) > initMaxBytes) throw new BadRequest(`Keep the setup script under ${initMaxBytes / 1024} KB.`);
        const separate = rule.separate;
        if (separate !== undefined && (typeof separate?.github !== "boolean" || (separate.agent !== null && !agentKinds.includes(separate.agent)))) {
          throw new BadRequest("Say which sign-ins a repository kept separate gets.");
        }
        let hosts: string[] | undefined;
        if (rule.limitInternet !== undefined) {
          const sent: unknown = rule.limitInternet?.hosts;
          if (!Array.isArray(sent) || sent.length > 50) throw new BadRequest("Send up to 50 hosts.");
          hosts = [...new Set(sent.map((host) => text(host, "Each host").toLowerCase()))].sort();
          const wrong = hosts.find((host) => !hostPattern.test(host));
          if (wrong !== undefined) throw new BadRequest(`${wrong || "An empty line"} is not a host. Use one like example.com, or *.example.com for its subdomains.`);
        }
        return {
          repo,
          provider: rule.provider,
          size: rule.size,
          ...(script.trim() ? { setupScript: script } : {}),
          ...(separate ? { separate: { github: separate.github, agent: separate.agent } } : {}),
          ...(rule.vmPerThread === true ? { vmPerThread: true } : {}),
          ...(hosts ? { limitInternet: { hosts } } : {}),
        };
      });
      const before = settings.get("repoRules");
      for (const rule of parsed) {
        const names = Object.keys(repoEnvVars(secrets, rule.repo));
        if (names.length) rule.env = names;
      }
      // Their values cannot be read back, and a page open since before they were added sends a list without the rule.
      const kept = before.find((rule) => rule.env && !seen.has(repoId(rule.repo)));
      if (kept) throw new BadRequest(`${kept.repo} has environment variables of its own. Remove them first.`);
      const signIns = (list: RepoRule[]) => JSON.stringify(list.flatMap((rule) => (rule.separate || rule.env ? [[repoId(rule.repo), rule.separate, rule.env]] : [])).sort());
      const changed = signIns(before) !== signIns(parsed);
      settings.set("repoRules", parsed);
      fleet.emit("changed");
      if (changed) void hub.credentialsChanged().catch(() => {});
      // A new or changed script gets its snapshot now, before the next new VM needs it.
      void fleet.prepareRepos().catch(() => {});
      return json(parsed);
    }
    // What the repository itself holds, read now: the dashboard shows it, and it can be edited from there.
    if (path === "/repo-setup" && method === "GET") {
      const repo = repoKey(new URL(request.url).searchParams.get("repo") ?? "");
      if (!repo) throw new BadRequest(nameRepository);
      // On a host without an API VM Bridge knows, a script saved in the dashboard is the only one.
      const readable = githubName(repo) !== undefined || fleet.gitHosts.readsFiles(repo);
      return json({ file: await fleet.repoFile(repo, initFileName, initMaxBytes, true), readable });
    }
    if (path === "/repo-setup/retry" && method === "POST") {
      const repo = repoKey(text((await body(request)).repo, "The repository"));
      if (!repo) throw new BadRequest(nameRepository);
      fleet.retryRepo(repo);
      return json({ ok: true });
    }

    if (path === "/github/commit-name" && method === "PUT") {
      const { email, name } = await body(request);
      if (typeof email !== "string" || !this.githubAuthors().some((author) => author.email === email)) throw new BadRequest("Reload Accounts to choose a connected GitHub account.");
      const commitName = text(name, "The commit name");
      if (commitName.length > 100 || /[<>\p{Cc}]/u.test(commitName)) throw new BadRequest("Use up to 100 characters without angle brackets or control characters.");
      // Git drops these from the ends of a name, and refuses to commit when nothing is left.
      if (/^[\s.,:;"'\\]+$/.test(commitName)) throw new BadRequest("Use a name with more than punctuation.");
      const names = settings.get("githubCommitNames");
      if (commitName) names[email] = commitName;
      else delete names[email];
      settings.set("githubCommitNames", names);
      fleet.emit("changed");
      void hub.credentialsChanged().catch(() => {});
      return json({ ok: true });
    }

    // Older servers ignore query parameters on /github. Keep owner writes on a separate route.
    const ownerRoute = path === "/github/owner" || path === "/github/owner/check";
    const checkGitHub = (path === "/github/check" || path === "/github/owner/check") && method === "POST";
    if (checkGitHub || ((path === "/github" || path === "/github/owner") && (method === "PUT" || method === "DELETE"))) {
      const target = new URL(request.url).searchParams.get("owner");
      if (!ownerRoute && target !== null) throw new BadRequest("Reload Accounts to manage owner tokens.");
      const owner = ownerRoute ? githubOwner(target ?? "") : null;
      const current = () => owner ? githubOwners(secrets).find((item) => item.owner === owner)?.token : secrets.get("github.token");
      const token = method === "DELETE" ? null : checkGitHub ? current() : text((await body(request)).token, "The token");
      if (!token && method !== "DELETE") throw new BadRequest(checkGitHub ? "Connect GitHub first." : "Paste a personal access token.");
      const account = token ? await fetchGitHubAccount(token, owner) : null;
      if (checkGitHub && current() !== token) throw new BadRequest("This token changed during the check. Check again.");
      if (owner) saveGitHubOwner(secrets, owner, token && account ? { token, account } : null);
      else {
        secrets.set("github.token", token ?? null);
        settings.set("github", account);
      }
      if (!checkGitHub) note(token ? "secret-changed" : "secret-removed", owner ? `GitHub token for ${owner}` : "GitHub token");
      fleet.emit("changed");
      void hub.credentialsChanged().catch(() => {});
      hub.emit("config");
      return json(account ?? { ok: true });
    }

    // Variables only one repository's VMs get. As below, values go in and never come out.
    if (section === "repo-env" && ((!id && method === "PUT") || (id && !action && method === "DELETE"))) {
      const input = id ? null : await body(request);
      const added = input ? checkedVars(input.vars) : {};
      const repo = repoKey(input ? text(input.repo, "The repository") : (new URL(request.url).searchParams.get("repo") ?? ""));
      if (!repo) throw new BadRequest(nameRepository);
      const { [id ? decodeURIComponent(id) : ""]: _removed, ...rest } = repoEnvVars(secrets, repo);
      saveRepoEnvVars(settings, secrets, repo, { ...rest, ...added });
      fleet.emit("changed");
      void hub.credentialsChanged().catch(() => {});
      return json(settings.get("repoRules"));
    }

    // Several at once, as pasted: every one is checked before any is saved, so VMs get them in a single update.
    if (path === "/env" && method === "PUT") {
      const added = checkedVars((await body(request)).vars);
      saveEnvVars(secrets, { ...envVars(secrets), ...added });
      for (const name of Object.keys(added)) {
        this.removedEnv.delete(name);
        note("secret-changed", name);
      }
      fleet.emit("changed");
      void hub.credentialsChanged().catch(() => {});
      return json(Object.keys(envVars(secrets)));
    }

    // Environment variables for every VM. Values go in and never come out.
    if (section === "env" && id) {
      const name = decodeURIComponent(id);
      // Each change reads the saved variables right before writing them, after any await, so overlapping saves keep each other's.
      if (!action && method === "PUT") {
        const problem = envNameProblem(name);
        if (problem) throw new BadRequest(problem);
        const { value } = await body(request);
        if (typeof value !== "string") throw new BadRequest("The value must be text.");
        const invalid = envValueProblem(value);
        if (invalid) throw new BadRequest(invalid);
        saveEnvVars(secrets, { ...envVars(secrets), [name]: value });
        this.removedEnv.delete(name);
        note("secret-changed", name);
      } else if (!action && method === "DELETE") {
        const saved = envVars(secrets);
        const { [name]: value, ...rest } = saved;
        saveEnvVars(secrets, rest);
        if (Object.hasOwn(saved, name)) {
          this.holdRemovedEnv(name, value!);
          note("secret-removed", name);
        }
      } else if (action === "undo" && method === "POST") {
        const removed = this.removedEnv.get(name);
        if (!removed) throw new BadRequest(`It is too late to undo. Add ${name} again if you need it.`);
        saveEnvVars(secrets, { ...envVars(secrets), [name]: removed.value });
        this.removedEnv.delete(name);
        note("secret-changed", name);
      } else return json({ error: "Not found." }, 404);
      fleet.emit("changed");
      void hub.credentialsChanged().catch(() => {});
      return json(Object.keys(envVars(secrets)));
    }

    if (path === "/agents" && method === "POST") {
      const input = await body(request);
      const name = input.name === undefined ? "" : text(input.name, "The name");
      const token = text(input.token, "The token");
      if (!token) throw new BadRequest("Paste the token.");
      const replaces = input.replaces === undefined ? undefined : text(input.replaces, "The sign-in to replace");
      let profile: TokenInput;
      if (input.agent === "claude" && input.method === "setup-token") profile = { agent: "claude", method: "setup-token", name, token };
      else if (input.agent === "claude" && input.method === "auth-token") {
        const baseUrl = input.baseUrl == null ? "" : text(input.baseUrl, "The base URL");
        profile = { agent: "claude", method: "auth-token", name, token, baseUrl: baseUrl || null };
      } else if (input.agent === "codex" && input.method === "api-key") {
        const baseUrl = input.baseUrl == null ? "" : text(input.baseUrl, "The base URL");
        profile = { agent: "codex", method: "api-key", name, token, baseUrl: baseUrl || null };
      } else if (input.agent === "opencode" && input.method === "api-key") profile = { agent: "opencode", method: "api-key", name, token };
      else throw new BadRequest("Unknown sign-in method.");
      const added = await agents.addToken(profile, null, replaces);
      note("secret-changed", signInName(added));
      return json(added);
    }
    if (section === "agents" && id && action === "use" && method === "POST") {
      agents.use(id);
      return json({ ok: true });
    }
    if (section === "agents" && id && !action && method === "DELETE") {
      const removed = agents.list().find((profile) => profile.id === id);
      agents.remove(id);
      note("secret-removed", removed && signInName(removed));
      return json({ ok: true });
    }
    if (path === "/claude-login" && method === "POST") return json(agents.startClaudeLogin());
    if (section === "claude-login" && id && method === "POST") {
      const input = await body(request);
      const name = input.name === undefined ? "" : text(input.name, "The name");
      const replaces = input.replaces === undefined ? undefined : text(input.replaces, "The sign-in to replace");
      const added = await agents.finishClaudeLogin(id, text(input.code, "The code"), name, replaces);
      note("secret-changed", signInName(added));
      return json(added);
    }
    if (path === "/codex-login" && method === "POST") {
      const { name, replaces } = await body(request);
      const old = replaces === undefined ? undefined : text(replaces, "The sign-in to replace");
      return json(await agents.startCodexLogin(name === undefined ? "" : text(name, "The name"), () => note("secret-changed", "Codex sign-in"), old));
    }
    if (section === "codex-login" && id) {
      if (method === "GET") {
        const login = agents.codexLogin(id);
        return login ? json(login) : json({ error: "That sign-in expired. Start again." }, 404);
      }
      if (method === "DELETE") {
        agents.cancelCodexLogin(id);
        return json({ ok: true });
      }
    }

    if (path === "/settings" && method === "PUT") {
      const input = await body(request);
      if (input.vmSizes !== undefined) {
        if (typeof input.vmSizes !== "object" || input.vmSizes === null) throw new BadRequest("Send a size for each provider.");
        const sizes: Partial<Record<ProviderId, VmSize>> = {};
        for (const [provider, size] of Object.entries(input.vmSizes)) {
          if (!isProvider(provider)) throw new BadRequest("Unknown provider.");
          if (typeof size !== "string" || !hasSize(provider, size)) throw new BadRequest(`Pick one of ${providers[provider].label}'s sizes.`);
          sizes[provider] = size;
        }
        settings.set("vmSizes", sizes);
      }
      if (input.providerIdleMinutes !== undefined) {
        if (typeof input.providerIdleMinutes !== "object" || input.providerIdleMinutes === null) throw new BadRequest("Send the idle minutes of each provider.");
        const idle: Partial<Record<ProviderId, number>> = {};
        for (const [provider, minutes] of Object.entries(input.providerIdleMinutes)) {
          if (!isProvider(provider)) throw new BadRequest("Unknown provider.");
          if (typeof minutes !== "number" || !Number.isInteger(minutes) || minutes < 1 || minutes > 240) throw new BadRequest("Idle minutes must be 1 to 240.");
          idle[provider] = minutes;
        }
        settings.set("providerIdleMinutes", idle);
      }
      if (input.pickVms !== undefined) {
        if (typeof input.pickVms !== "boolean") throw new BadRequest("Turn picking VMs on or off.");
        settings.set("pickVms", input.pickVms);
        // Agents can ask for more memory only while it is on.
        void fleet.shareSkills();
      }
      if (input.t3Version !== undefined) {
        const version = input.t3Version === null ? "" : text(input.t3Version, "The T3 version");
        if (version && !/^\d+\.\d+\.\d+(?:-[\w.]+)?$/.test(version)) throw new BadRequest("Use an exact version, such as 0.1.11.");
        settings.set("t3Version", version || null);
      }
      if (input.agentFeedback !== undefined) {
        const mode = agentFeedbackModes.find((entry) => entry === input.agentFeedback);
        if (!mode) throw new BadRequest("Pick off, on-request or auto.");
        if (mode !== settings.get("agentFeedback")) hub.setAgentFeedback(mode);
      }
      if (input.fleetAccess !== undefined) {
        const level = fleetAccessLevels.find((entry) => entry === input.fleetAccess);
        if (!level) throw new BadRequest("Pick what agents may do on your other VMs.");
        if (!hub.fleetLinks) throw new BadRequest("VM Bridge cannot link VMs here.");
        hub.fleetLinks.set(level);
      }
      if (input.autoUpdate !== undefined) {
        if (typeof input.autoUpdate !== "boolean") throw new BadRequest("Turn automatic updates on or off.");
        if (this.deps.updates.automatic === null) throw new BadRequest("VM Bridge can't update itself here.");
        settings.set("autoUpdate", input.autoUpdate);
      }
      if (input.machineName !== undefined) {
        const name = machineName(text(input.machineName, "The machine name"));
        if (!name) throw new BadRequest(`Keep the machine name to ${machineNameMaxLength} characters.`);
        settings.set("machineName", name);
        // Clients subscribed to T3's server config get the new name right away.
        hub.emit("config");
      }
      // A new default size needs its own base snapshot, and a new T3 version an updated one. Either may fix a failed build.
      // Awake VMs move to a new T3 version once nothing runs on them.
      if (input.t3Version !== undefined) void fleet.checkT3(true);
      else if (input.vmSizes !== undefined) fleet.prepareBases(true);
      fleet.emit("changed");
      return json(this.overview().settings);
    }

    if (path === "/notifications" && (method === "PUT" || method === "DELETE")) {
      const { notifications } = this.deps;
      if (method === "DELETE") {
        notifications.remove();
        note("secret-removed", "Notifications address");
      } else {
        const input = await body(request);
        const kind = notificationKinds.find((entry) => entry === input.kind);
        if (!kind) throw new BadRequest("Pick ntfy, Slack or a webhook.");
        try {
          notifications.save(kind, text(input.url, "The address"));
          note("secret-changed", "Notifications address");
        } catch (error) {
          throw new BadRequest(message(error));
        }
      }
      fleet.emit("changed");
      return json(notifications.address());
    }
    if (path === "/notifications/test" && method === "POST") {
      await this.deps.notifications.test().catch((error) => {
        throw new BadRequest(message(error));
      });
      return json({ ok: true });
    }

    if (section === "pairing") {
      if (!id && method === "GET") return json(clients.links());
      if (!id && method === "POST") {
        let link;
        try {
          const input = await body(request);
          if (input.manageLinks !== undefined && typeof input.manageLinks !== "boolean") throw new BadRequest("Choose whether this device can manage links.");
          link = clients.createLink(text(input.name, "The name"), input.manageLinks, this.deviceAccess(input.access));
        } catch (error) {
          throw new BadRequest(message(error));
        }
        note("link-created", link.link.name);
        const network = await this.deps.network.info(request);
        const urls = network.addresses.map((address) => {
          const url = `${address.url}/pair#token=${link.token}`;
          return { kind: address.kind, label: address.label, url };
        });
        return json({ link: link.link, urls });
      }
      if (id && method === "DELETE") {
        const removed = clients.links().find((link) => link.id === id);
        clients.deleteLink(id);
        note("link-removed", removed?.name);
        return json({ ok: true });
      }
    }
    if (section === "clients" && id && !action && method === "PUT") {
      const { manageLinks } = await body(request);
      if (typeof manageLinks !== "boolean") throw new BadRequest("Choose whether this device can manage links.");
      if (!clients.setManageLinks(id, manageLinks)) return json({ error: "This device is no longer paired." }, 404);
      note("device-changed", clients.name(id));
      fleet.emit("changed");
      return json({ ok: true });
    }
    if (section === "clients" && id && !action && method === "DELETE") {
      clients.revoke(id);
      note("device-removed", clients.name(id));
      gateway.disconnect(id);
      this.deps.opencode.removeDevice(id);
      fleet.emit("changed");
      return json({ ok: true });
    }

    if (section === "skills") {
      if (id === "local" && !action && method === "GET") return json(skills.discover());
      if (id === "local" && !action && method === "PUT") {
        const input = await body(request);
        if (typeof input.sync !== "boolean") throw new BadRequest("Say whether to sync every local skill.");
        skills.setSyncAll(input.sync);
        return json(skills.discover());
      }
      if (id === "search" && !action && method === "GET") {
        const query = new URL(request.url).searchParams.get("q")?.trim() ?? "";
        return json(query ? await skills.search(query) : []);
      }
      if (!id && method === "POST") {
        const input = await body(request);
        if (input.source === "skills.sh") await skills.installFromSkillsSh(text(input.repo, "The repository"), text(input.skill, "The skill"));
        else if (input.source === "local") await skills.installLocal(text(input.path, "The folder"));
        else if (input.source === "upload") skills.installUpload(text(input.name, "The skill's name"), input.files);
        else throw new BadRequest("Pick a skill from skills.sh or this machine, or upload one.");
        return json(skills.list());
      }
      if (id && action === "update" && method === "POST") return json({ changed: await skills.update(decodeURIComponent(id)) });
      if (id && !action && method === "DELETE") {
        skills.remove(decodeURIComponent(id));
        return json(skills.list());
      }
    }

    // MCP servers for the agents on every VM. Keys go in and never come out.
    if (section === "mcp") {
      if (id === "local" && !action && method === "GET") return json(mcp.local());
      if (!id && method === "POST") {
        const input = await body(request);
        const added = input.local === undefined ? mcp.add(text(input.name, "The name"), input.transport) : mcp.addLocal(text(input.local, "The server"), input.values);
        note("secret-changed", `MCP server ${added.name}`);
        return json(added);
      }
      if (id && !action && method === "DELETE") {
        mcp.remove(id);
        note("secret-removed", `MCP server ${id}`);
        return json({ ok: true });
      }
      if (id && action === "check" && method === "POST") {
        // A program can take a minute to start, so the answer comes with the overview.
        void mcp.check(id);
        return json(mcp.info(id));
      }
      // The dashboard's own origin, checked above, is where the browser comes back to.
      if (id && action === "sign-in" && method === "POST") return json({ url: await mcp.startSignIn(id, request.headers.get("origin") ?? "") });
    }
    if (path === "/instructions" && method === "GET") return json(skills.instructions.saved());
    if (section === "instructions" && id && isInstructionName(id) && !action && method === "PUT") {
      const input = await body(request);
      if (typeof input.text !== "string") throw new BadRequest(`Send the text of ${id}.`);
      skills.instructions.save(id, input.text);
      return json(skills.instructions.saved());
    }
    if (section === "instructions" && id && !action && method === "PUT") {
      const agent = agentKinds.find((kind) => kind === id);
      if (!agent) return json({ error: "No such agent." }, 404);
      const input = await body(request);
      if (typeof input.sync !== "boolean") throw new BadRequest("Say whether to sync it.");
      skills.instructions.setSync(agent, input.sync);
      return json(skills.instructions.list());
    }

    if (section === "vms" && id) {
      const vm = store.vm(id);
      if (!vm) return json({ error: "No such VM." }, 404);
      if (action === "distrust" && method === "POST") {
        // An old or unfinished copy from a move goes with the VM that has the work, as both hold the same files.
        const original = vm.movedTo ?? store.moveWith(id)?.vmId ?? id;
        if (original !== id) throw new BadRequest(`Mark ${store.vmLabel(original)?.name} instead. ${vm.name} is marked with it.`);
        await Promise.all([hub.saveBeforeSleep(id), hub.keepFiles(id)]);
        for (const { name } of [vm, ...store.copies(id)]) note("vm-distrusted", name);
        await fleet.distrust(id);
        return json({ ok: true });
      }
      if (action === "trust" && method === "POST") {
        for (const { name, distrustedAt } of [vm, ...store.copies(id)]) if (distrustedAt !== null) note("vm-trusted", name);
        fleet.trust(id);
        return json({ ok: true });
      }
      if (action === "wake" && method === "POST") {
        fleet.checkWake(id);
        void fleet.ensure(id).catch(() => {});
        return json({ ok: true });
      }
      if (!action && method === "PUT") {
        // One line, as it goes into tables, logs and notifications.
        const name = text((await body(request)).name, "The name").replace(/[\s\p{Cc}]+/gu, " ");
        if (name.length > vmNameMaxLength) throw new BadRequest(`Keep the name to ${vmNameMaxLength} characters.`);
        fleet.rename(id, name);
        return json({ ok: true });
      }
      // Tries again on a VM the provider refused to create, which has nothing to wake.
      if (action === "create" && method === "POST") {
        await fleet.createAgain(id);
        void fleet.ensure(id).catch(() => {});
        return json({ ok: true });
      }
      // A fresh reading for an open details panel. It never wakes the VM.
      if (action === "stats" && method === "GET") return json(await this.deps.stats.sample(id));
      if (action === "starts" && method === "GET") return json(store.starts(id));
      if (action === "ports" && !item && method === "GET") return json({ ports: await this.deps.ports.list(id), openable: this.deps.ports.openable(new URL(request.url)) });
      // The dashboard links here, and this goes on to the port's own address, signed in. No other page may send a browser.
      if (action === "ports" && item && method === "GET") {
        const foreign = !["same-origin", "none"].includes(request.headers.get("sec-fetch-site") ?? "none");
        const link = foreign ? null : await this.deps.ports.link(id, Number(item), new URL(request.url));
        if (!link) return json({ error: "Nothing listens on this port now." }, 404);
        return new Response(null, { status: 302, headers: { location: link, "cache-control": "no-store" } });
      }
      if (action === "log" && method === "GET") return json({ log: await fleet.t3Log(id) });
      // Refused while a thread runs, as a sleep is, unless told to go ahead.
      if (action === "restart" && method === "POST") {
        if ((await body(request)).force === true) await fleet.restartNow(id);
        else {
          const running = await restartUnlessRunning(this.deps, id);
          if (running.length > 0) return stillRunning(running);
        }
        return json({ ok: true });
      }
      // Refused while something runs, which may have started since the dashboard last heard, unless told to go ahead
      // (`force`) or to wait for it (`whenDone`).
      if (action === "sleep" && method === "POST") {
        const { force, whenDone } = await body(request);
        if (force === true) await hub.sleepNow(id);
        else {
          const running = await (whenDone === true ? sleepWhenDone : sleepUnlessRunning)(this.deps, id);
          if (running.length > 0) return stillRunning(running);
        }
        return json({ ok: true });
      }
      // Takes back a sleep asked for with `whenDone`.
      if (action === "sleep" && method === "DELETE") {
        store.updateVm(id, { sleepWhenDone: false });
        fleet.emit("changed");
        return json({ ok: true });
      }
      if (action === "delete-folder" && method === "POST") {
        const { path } = await body(request);
        // Exactly as listed, so not trimmed. The fleet refuses any other.
        if (typeof path !== "string") throw new BadRequest("Name the folder.");
        fleet.checkWake(id);
        void fleet.deleteFolder(id, path).catch(() => {});
        return json({ ok: true });
      }
      if (action === "move" && method === "POST") {
        const { provider, size } = await body(request);
        if (!isProvider(provider)) throw new BadRequest("Unknown provider.");
        if (size !== undefined && typeof size !== "string") throw new BadRequest("Pick a size.");
        await this.deps.moves.start(id, { provider, size });
        return json({ ok: true });
      }
      if (action === "move" && method === "DELETE") {
        await this.deps.moves.dismiss(id);
        return json({ ok: true });
      }
      if (!action && method === "DELETE") {
        await hub.deleteVm(id);
        return json({ ok: true });
      }
    }
    if (section === "vms" && !id && method === "POST") {
      const vm = await fleet.create(vmChoice(await body(request)));
      void fleet.ensure(vm.id).catch(() => {});
      return json({ id: vm.id });
    }

    return json({ error: "Not found." }, 404);
  }

  /** Keeps a removed variable's value until Undo ends, and a little longer so an Undo at the last moment still arrives. */
  private holdRemovedEnv(name: string, value: string) {
    const removed = { value };
    this.removedEnv.set(name, removed);
    setTimeout(() => {
      // Removed again since, it has its own time.
      if (this.removedEnv.get(name) === removed) this.removedEnv.delete(name);
    }, envUndoMs + 2_000).unref?.();
  }

  /** What a new device may do: full access unless the dashboard asked for less. */
  private deviceAccess(input: unknown): DeviceAccess | undefined {
    if (input === undefined) return undefined;
    const { level, projects } = (input ?? {}) as Record<string, unknown>;
    if (level !== "full" && level !== "view") throw new BadRequest("Choose full access or view only.");
    if (projects === null) return { level, projects };
    if (!Array.isArray(projects) || !projects.length || !projects.every((id) => typeof id === "string" && this.deps.store.project(id))) {
      throw new BadRequest("Pick at least one project.");
    }
    return { level, projects: [...new Set(projects as string[])] };
  }

  private providerInfo(id: ProviderId, problems = this.deps.traffic.problems()): ProviderInfo {
    const definition = providers[id];
    const { settings, secrets } = this.deps;
    const values = { ...settings.get("providerOptions")[id] };
    const secretsSet = definition.fields
      .filter((field) => field.kind === "secret" && secrets.has(`provider.${id}.${field.key}`))
      .map((field) => field.key);
    const all = providerValues(settings, secrets, id);
    const { sizes, defaultSize } = this.deps.fleet.machineSizes(id);
    const signIn = hasSignIn(id) ? { ...this.deps.signIns[id].status(), sleeps: this.sleptByDisconnect(id).length } : null;
    return {
      id,
      label: definition.label,
      website: definition.website,
      fields: definition.fields,
      existingMachines: definition.existingMachines === true,
      autoSize: definition.autoSize === true,
      features: definition.features,
      sizes: pricedSizes(id, sizes),
      priceIs: priceIs(id),
      asleepDiskOnly: asleepDiskOnly(id),
      defaultSize,
      defaultIdleMinutes: defaultIdleMinutes(id),
      values,
      secretsSet,
      configured: Boolean(signIn?.connected) || definition.fields.every((field) => !field.required || Boolean(all[field.key])),
      added: settings.get("providers").includes(id),
      isDefault: settings.get("defaultProvider") === id,
      setup: this.deps.fleet.setup(id),
      problem: problems.providers.get(id) ?? null,
      signIn,
    };
  }

  /** Checks the provider's credentials, then adds it. The first provider added becomes the default. */
  private async addProvider(id: ProviderId) {
    const { fleet, settings } = this.deps;
    await fleet.driver(id).verify();
    const added = settings.get("providers");
    if (!added.includes(id)) {
      settings.set("providers", [...added, id]);
      // No VM is created there until it is built, so the first one already starts from it.
      fleet.prepareBase(id);
    }
    if (!settings.get("defaultProvider")) settings.set("defaultProvider", id);
    this.providersChanged();
  }

  /**
   * The VMs that could run on, billed, with nothing to stop them once this provider's sign-in is gone, also those still
   * being created. Also with a key saved, as the key can be another account's. It wakes them again if it is not.
   */
  private leftByDisconnect(id: SignInProviderId) {
    const { store, signIns } = this.deps;
    if (!providers[id].sleepOnDisconnect || !signIns[id].connected()) return [];
    return store.vms().filter((vm) => vm.provider === id && (vm.sandboxId ? vm.state !== "gone" : vm.state === "provisioning"));
  }

  private sleptByDisconnect(id: SignInProviderId) {
    return this.leftByDisconnect(id).filter((vm) => vm.state !== "sleeping");
  }

  /** Puts them to sleep. One that fails does not hold up the disconnect. Returns how many failed. */
  private async sleepBeforeDisconnect(id: SignInProviderId): Promise<number> {
    const { fleet, hub } = this.deps;
    // One marked asleep can still be on its way there, which needs the sign-in. The fleet waits for that, and does nothing
    // to one that is there. It also waits for one still being created.
    const slept = await Promise.allSettled(this.leftByDisconnect(id).map((vm) => (vm.state === "sleeping" ? fleet.sleep(vm.id) : hub.sleepNow(vm.id))));
    return slept.filter((result) => result.status === "rejected").length;
  }

  /** Gives up a provider's sign-in. One at a time, as a second one would take the sign-in the first still needs. */
  private disconnect(id: SignInProviderId, before?: () => Promise<unknown>) {
    const turn = (this.disconnecting.get(id) ?? Promise.resolve()).then(() => this.signOut(id, before));
    this.disconnecting.set(id, turn.catch(() => {}));
    return turn;
  }

  /**
   * Gives up the sign-in once the provider's VMs are asleep, those building a base snapshot are deleted and `before` is
   * done. Nothing starts there meanwhile.
   */
  private async signOut(id: SignInProviderId, before?: () => Promise<unknown>) {
    const { fleet, signIns } = this.deps;
    const stops = providers[id].sleepOnDisconnect === true && signIns[id].connected();
    if (stops) fleet.leaving.add(id);
    try {
      const [awake, building] = await Promise.all([this.sleepBeforeDisconnect(id), stops ? fleet.bases.stop(id) : 0]);
      await before?.();
      return { revoked: await signIns[id].disconnect(), stillAwake: awake + building };
    } finally {
      fleet.leaving.delete(id);
    }
  }

  /** A new connection, like a new key, tries a failed setup again and rechecks the provider. */
  private signInChanged(id: ProviderId) {
    const { fleet, settings } = this.deps;
    if (settings.get("providers").includes(id)) {
      fleet.prepareBase(id, true);
      void fleet.reconcile(id);
    }
    this.providersChanged();
  }

  /** The browser comes back here from an MCP server's sign-in: from another site, as from a provider's, so without the cookie. */
  private async mcpCallback(request: Request, address: string): Promise<Response> {
    const { outcome, name } = await this.deps.mcp.finishSignIn(new URL(request.url).searchParams);
    if (outcome === "connected") recordAccess(this.deps.store.db, "secret-changed", { device: browserName(request), address }, `MCP server ${name}`);
    else if (!name) this.deps.traffic.refused({ path: "MCP sign-in callback", reason: "No sign-in started here matches it." });
    const location = `/dashboard?${new URLSearchParams({ view: "accounts", tab: "mcp", mcp: outcome })}`;
    return new Response(null, { status: 303, headers: { location, "referrer-policy": "no-referrer", "cache-control": "no-store" } });
  }

  /**
   * Where the provider's page sends the browser after the person chose (through VM Bridge's website, see OAuthSignIn).
   * Goes back to the dashboard page the connect started on, adding the provider when it is not added yet, with its ID and
   * how it ended, such as `boat=connected`. Details go to the traffic log, not the address.
   */
  private async signInCallback(id: SignInProviderId, request: Request, address: string): Promise<Response> {
    const label = signInProviders[id];
    const go = (back: string, outcome: SignInOutcome) => {
      const url = new URL(back, "http://bridge");
      url.searchParams.set(id, outcome);
      return new Response(null, { status: 303, headers: { location: `${url.pathname}${url.search}`, "referrer-policy": "no-referrer", "cache-control": "no-store" } });
    };
    let back: string;
    try {
      back = await this.deps.signIns[id].finish(new URL(request.url).searchParams);
    } catch (error) {
      if (error instanceof SignInError && error.unmatched) {
        // Anyone can send these, and they change nothing, so they never flag the provider in the dashboard.
        this.deps.traffic.refused({ path: `${label} sign-in callback`, reason: error.message });
        return go("/dashboard?view=accounts&tab=provider", error.outcome);
      }
      this.deps.traffic.record({ kind: "provider", operation: `connect ${label}`, provider: id, status: "error", reason: message(error) });
      return go("/dashboard?view=accounts&tab=provider", error instanceof SignInError ? error.outcome : "failed");
    }
    // Puts right an earlier failed connect, which would otherwise flag the provider for a day.
    this.deps.traffic.record({ kind: "provider", operation: `connect ${label}`, provider: id, status: "ok" });
    recordAccess(this.deps.store.db, "secret-changed", { device: browserName(request), address }, `${label} sign-in`);
    this.signInChanged(id);
    if (!this.deps.settings.get("providers").includes(id)) {
      try {
        await this.addProvider(id);
      } catch (error) {
        this.deps.traffic.record({ kind: "provider", operation: "add provider", provider: id, status: "error", reason: message(error) });
        return go(back, "not-added");
      }
    }
    return go(back, "connected");
  }

  private providersChanged() {
    this.deps.fleet.emit("changed");
    // T3's agent list labels agents with the provider when there is only one.
    this.deps.hub.emit("config");
  }

  overview(): Overview {
    const { settings, secrets, store, fleet, hub, clients, gateway, auth } = this.deps;
    const defaultProvider = settings.get("defaultProvider");
    const agents = this.deps.agents.list();
    const projects = store.projects();
    const problems = this.deps.traffic.problems();
    // What T3 lists for each agent, from the VMs' last reports, such as its name.
    const agentReports = new Map(hub.agents().map((report) => [report.instanceId, report]));
    // How long each VM was awake in the last week, for how likely its provider is to take it back.
    const now = Date.now();
    const peaks = store.peaks(now);
    const spotEvents = store.spotEvents(now - spotRiskWindowMs);
    const awakeMs = new Map<string, number>();
    for (const interval of this.deps.usage.intervals(now - spotRiskWindowMs, now, now)) {
      if (interval.state === "awake") awakeMs.set(interval.vmId, (awakeMs.get(interval.vmId) ?? 0) + interval.endedAt - interval.startedAt);
    }
    // A session's pull request, from its branch. The project's own branch is where pull requests go, so it is not asked.
    const pullRequestOf = (projectId: string | null, branch: string | null | undefined) => {
      const project = projects.find((entry) => entry.id === projectId);
      const github = project && githubName(project.url);
      if (!github || !branch || branch === "HEAD" || branch === project.branch) return null;
      return this.deps.pullRequests.get(github, branch);
    };
    const costs = this.deps.usage.hourly();
    const month = this.deps.budget.vms(now);
    const vms = store
      .vms()
      .filter((vm) => vm.state !== "gone")
      .map((vm): VmInfo => {
        const openCodeSessions = describeOpenCodeSessions(this.deps.openCodeSessions.get(vm.id), vm.id, store).map((session) => ({
          ...session,
          pullRequest: pullRequestOf(session.projectId, session.branch),
        }));
        // The hub marks a VM busy from T3's threads only. A running OpenCode session shows the same.
        const openCodeWorking = openCodeSessions.some((session) => session.activity.state === "working");
        const idle = vm.state === "ready" && !openCodeWorking && !fleet.leased(vm.id);
        const idleMinutes = fleet.idleMinutes(vm.provider);
        return {
          id: vm.id,
          name: vm.name,
          named: vm.named,
          provider: vm.provider,
          providerLabel: providers[vm.provider].label,
          sandboxId: vm.sandboxId,
          // A VM asleep as a checkpoint has no page of its own until it wakes.
          providerPage: (vm.sandboxId && !vm.checkpoint && providers[vm.provider].page?.(vm.sandboxId, settings.get("providerOptions")[vm.provider] ?? {})) || null,
          size: vm.size,
          sizeLabel: machineLabel(vm),
          arm: vm.arch === "arm64",
          reason: vm.reason,
          existingMachine: providers[vm.provider].existingMachines === true,
          state: vm.state === "ready" && openCodeWorking ? "busy" : vm.state,
          error: vm.error,
          createdAt: vm.createdAt,
          lastActivityAt: vm.lastActivityAt,
          lastConnectedAt: vm.lastConnectedAt,
          lastSleptAt: vm.lastSleptAt,
          idleMinutes,
          sleepWhenDone: vm.sleepWhenDone,
          sleepsAt: idle ? (vm.lastActivityAt ?? vm.createdAt) + idleMinutes * 60_000 : null,
          projects: projects.filter((project) => project.vms.some((entry) => entry.vmId === vm.id)).map((project) => project.id),
          sessions: hub.vmThreads(vm.id).map((thread) => {
            const selection = thread.modelSelection as Wire | undefined;
            const instance = str(thread.providerInstanceId) ?? str(selection?.instanceId) ?? str(selection?.provider);
            const report = instance ? agentReports.get(instance) : undefined;
            const driver = report?.driver ?? instance;
            const model = str(selection?.model);
            return {
              threadId: thread.id,
              title: String(thread.title ?? "Untitled"),
              projectId: typeof thread.projectId === "string" ? thread.projectId : null,
              model: model ? hub.modelName(instance, model) : null,
              agent: driver ? { kind: agentKind(driver), name: report?.displayName ?? agentName(driver) } : null,
              activity: threadActivity(thread),
              putAway: putAway(thread),
              updatedAt: typeof thread.updatedAt === "string" ? thread.updatedAt : null,
              pullRequest: pullRequestOf(str(thread.projectId) ?? null, str(thread.branch)),
            };
          }),
          openCodeSessions,
          workflows: hub.workflows.names(vm.id),
          t3Version: vm.t3Version,
          // An old VM never wakes, so nothing is on its way to it.
          updatePending: !vm.movedTo && fleet.behind(vm),
          t3Update: vm.movedTo ? null : fleet.t3Update(vm),
          stats: vm.state === "ready" || vm.state === "busy" ? this.deps.stats.get(vm.id) : null,
          peak: peaks.get(vm.id) ?? null,
          skillsPending: !vm.movedTo && this.skillsPending(vm, fleet.skillState(vm)),
          problem: problems.vms.get(vm.id) ?? null,
          spotRisk: spotRisk(
            {
              ...(spotEvents.get(vm.id) ?? { reclaims: [], noCapacity: [] }),
              awakeMs: awakeMs.get(vm.id) ?? 0,
            },
            vm.spotCapacity,
            now,
          ),
          cost: { ...(costs.get(vm.id) ?? { hourly: null, diskOnly: false }), month: month.get(vm.id) ?? { amount: 0, partial: false } },
          progress: fleet.progress(vm.id),
          fullDisk: fleet.fullDisk(vm.id),
          move: this.deps.moves.status(vm.id),
          movedTo: this.deps.moves.leftFor(vm),
          movingFrom: this.deps.moves.filledFrom(vm.id),
          // It gets no updates any more, so it waits for none.
          ...(vm.distrustedAt !== null && {
            fullDisk: null,
            updatePending: false,
            t3Update: null,
            skillsPending: false,
            problem: "Marked as not trusted. VM Bridge does not wake it or send it anything.",
            distrusted: {
              at: vm.distrustedAt,
              held: heldBy(store.given(vm.id), { github: secrets.get("github.token"), githubOwners: Object.fromEntries(githubOwners(secrets).map(({ owner, token }) => [owner, token])), gitHosts: Object.fromEntries(fleet.gitHosts.logins().map(({ host, token }) => [host, token])), env: { ...envVars(secrets), ...(vm.own && repoEnvVars(secrets, vm.own.repo)) }, agents: this.deps.agents.values() }, store.encryption),
            },
          }),
        };
      });
    return {
      bridge: { id: settings.get("bridgeId"), version: this.deps.version, startedAt: this.deps.startedAt, update: this.deps.updates.status(), temporaryAddress: this.deps.updates.temporaryAddress, menubar: this.deps.menubar && { installed: this.deps.menubar.installed(), ...this.menubarInstall } },
      setup: {
        provider: Boolean(defaultProvider),
        github: secrets.has("github.token") || secrets.has("github.owners") || fleet.githubApps.active || fleet.gitHosts.list().length > 0,
        agents: agents.some((profile) => profile.inUse),
      },
      providers: settings.get("providers").map((id) => this.providerInfo(id, problems)),
      defaultProvider,
      repoRules: settings.get("repoRules"),
      repoSetups: this.deps.fleet.repoSetups(),
      github: secrets.has("github.token") ? settings.get("github") : null,
      githubOwners: githubOwners(secrets).map(({ owner, account }) => ({ owner, account })),
      githubApps: fleet.githubApps.list(),
      githubAuthors: this.githubAuthors(),
      githubAccess: fleet.githubApps.active
        ? fleet.githubRepositories().map((repo) => ({ repo, access: fleet.githubApps.reaches(repo) ? "app" : githubTokenFor(secrets, repo) ? "token" : "none" }))
        : [],
      gitHosts: fleet.gitHosts.list(),
      agents,
      env: Object.keys(envVars(secrets)),
      settings: {
        machineName: settings.get("machineName"),
        vmSizes: settings.get("vmSizes"),
        providerIdleMinutes: settings.get("providerIdleMinutes"),
        pickVms: settings.get("pickVms"),
        t3Version: settings.get("t3Version"),
        agentFeedback: settings.get("agentFeedback"),
        fleetAccess: hub.fleetLinks ? settings.get("fleetAccess") : null,
        autoUpdate: this.deps.updates.automatic,
      },
      clients: clients.list(gateway.connected()),
      connectTrouble: gateway.connectTrouble(),
      vms,
      projects: projects.map((project) => ({
        id: project.id,
        title: project.title,
        icon: projectIcon(project.id, project.title, hub.pickedIcon(project.id), hub.icons.get(project.id)),
        url: project.url,
        branch: project.branch,
        vmIds: project.vms.map((entry) => entry.vmId),
        createdAt: project.createdAt,
      })),
      projectRoutes: projectRoutes(hub),
      skills: this.deps.skills.list(),
      syncLocalSkills: this.deps.skills.syncAll,
      instructions: this.deps.skills.instructions.list(),
      savedInstructions: this.deps.skills.instructions.savedNames(),
      mcp: this.deps.mcp.list(),
      machine: this.deps.skills.hasMachine,
      passwordSource: this.deps.passwordSource,
      password: { minLength: auth.minLength, short: auth.isPublic() && auth.short },
      budget: this.deps.budget.status(),
      notifications: this.deps.notifications.address(),
      capy: this.capyInfo(),
    };
  }

  private githubAuthors(): Overview["githubAuthors"] {
    const { fleet, secrets, settings } = this.deps;
    const names = settings.get("githubCommitNames");
    const saved = secrets.has("github.token") && settings.get("github");
    // As in `Fleet.credentials`: with a default token VMs commit only as its account, and otherwise the first name an email has here is used.
    const accounts = saved ? [saved] : githubOwners(secrets).map(({ account }) => account);
    const authors = new Map<string, string>();
    for (const { email, name, login } of accounts) {
      if (!authors.has(email)) authors.set(email, name ?? login);
    }
    const app = fleet.githubApps.author;
    if (!saved && app && !authors.has(app.email)) authors.set(app.email, app.name);
    return Array.from(authors, ([email, defaultName]) => ({ email, defaultName, commitName: names[email] ?? null }));
  }

  private capyInfo(): CapyInfo | null {
    const { capy, settings, secrets, usage, budget } = this.deps;
    if (!capy) return null;
    const { sandboxes, ...status } = capy.status();
    const costs = usage.hourly();
    const month = budget.vms(Date.now());
    return {
      ...status,
      connected: secrets.has(dockTokenSecret),
      provider: settings.get("capyProvider"),
      canUse: capyProviders.map((id) => ({ id, label: providers[id].label, added: settings.get("providers").includes(id) })),
      sandboxes: sandboxes.map((sandbox) => ({
        ...sandbox,
        cost: { ...(costs.get(sandbox.id) ?? { hourly: null, diskOnly: false }), month: month.get(sandbox.id) ?? { amount: 0, partial: false } },
      })),
    };
  }

  /** Only for what the user installed: a VM waiting for just the built-in skill is not worth a note. */
  private skillsPending(vm: VmRow, skills: SkillsState) {
    const installed = skills.skills.some((skill) => skill.hash !== vmSkill.hash) || skills.instructions.length > 0;
    return vm.sandboxId !== null && vm.skills !== skills.fingerprint && (installed || vm.skills !== null);
  }

  /** Server-sent events: every traffic event, a fresh overview whenever the fleet changes, and notices to show. */
  private events(request: Request, notifies: boolean) {
    const { traffic, fleet, hub, auth } = this.deps;
    const encoder = new TextEncoder();
    let cleanup = () => {};
    let closed = false;
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        const close = () => {
          if (closed) return;
          closed = true;
          cleanup();
          controller.close();
        };
        const write = (text: string) => controller.enqueue(encoder.encode(`data: ${text}\n\n`));
        const send = (live: LiveMessage) => write(JSON.stringify(live));
        // Only an overview that differs from the last one sent: a working agent changes the fleet many times a second,
        // and every overview the dashboard gets redraws it.
        let lastOverview = "";
        const sendOverview = () => {
          const text = JSON.stringify({ type: "overview", overview: this.overview() } satisfies LiveMessage);
          if (text === lastOverview) return;
          lastOverview = text;
          write(text);
        };
        let timer: ReturnType<typeof setTimeout> | undefined;
        const changed = () => {
          timer ??= setTimeout(() => {
            timer = undefined;
            sendOverview();
          }, 500);
        };
        const unsubscribe = traffic.subscribe((event) => send({ type: "traffic", event }));
        const notice = (shown: Notice) => send({ type: "notice", ...shown });
        const heartbeat = setInterval(() => controller.enqueue(encoder.encode(": ping\n\n")), 25_000);
        fleet.on("changed", changed);
        fleet.on("notice", notice);
        hub.on("shell", changed);
        // The cookie was checked when the stream opened. Stop sending once that session ends.
        const unwatch = auth.watch(request, close);
        sendOverview();
        if (notifies) this.notifiers++;
        cleanup = () => {
          if (notifies) this.notifiers--;
          clearTimeout(timer);
          clearInterval(heartbeat);
          unsubscribe();
          unwatch();
          fleet.off("changed", changed);
          fleet.off("notice", notice);
          hub.off("shell", changed);
        };
        request.signal.addEventListener("abort", close);
      },
      cancel: () => {
        if (closed) return;
        closed = true;
        cleanup();
      },
    });
    return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" } });
  }
}
