// VM Bridge's parts, wired together the same way on every runtime. Bun's entry is index.ts, a Worker's is workers/.
import { AgentAuth } from "./agent-auth/profiles.ts";
import { workflowMaxBytes } from "./arm.ts";
import { Budget } from "./budget.ts";
import { Clients } from "./auth/clients.ts";
import { DashboardAuth } from "./auth/dashboard.ts";
import type { Passwords } from "./auth/password.ts";
import { type Encryption, openEncryption, type KeySource } from "./encryption.ts";
import { Fleet } from "./fleet.ts";
import { PullRequests, fetchPullRequestNews, fetchPullRequestStatus, fetchRepoFile } from "./github.ts";
import { AccountLimits } from "./gateway/account-limits.ts";
import { Clones } from "./gateway/clones.ts";
import { CodexGateway } from "./gateway/codex.ts";
import { Commands } from "./gateway/exec.ts";
import { FileTrees } from "./gateway/files.ts";
import { FleetLinks } from "./gateway/fleet-links.ts";
import { T3Gateway } from "./gateway/http.ts";
import { openCodeLauncher } from "./gateway/opencode-launch.ts";
import { OpenCodeGateway } from "./gateway/opencode.ts";
import { VmPorts } from "./gateway/vm-ports.ts";
import { boatApp } from "./providers/boat-sign-in.ts";
import { houseApp } from "./providers/house-sign-in.ts";
import { OAuthSignIn, type SignIns } from "./providers/oauth-sign-in.ts";
import { Hub } from "./gateway/hub.ts";
import { LinkedTasks } from "./gateway/linked-tasks.ts";
import { WaitingAgents } from "./gateway/waiting-agents.ts";
import { RemoteBranches } from "./gateway/repos.ts";
import type { PeerRoutes } from "./gateway/peer-links.ts";
import { Rpc } from "./gateway/rpc.ts";
import { McpProxy, type StartCommand } from "./mcp/proxy.ts";
import { McpServers, type LocalMcp } from "./mcp/servers.ts";
import { McpTunnels } from "./mcp/tunnels.ts";
import { Moves } from "./moves.ts";
import { Notifications } from "./notifications.ts";
import { terminalAgents } from "./gateway/terminal-launch.ts";
import { Terminals } from "./gateway/terminals.ts";
import { isFree } from "./pricing.ts";
import type { OpenSocket } from "./runtime.ts";
import { Secrets, Settings } from "./settings.ts";
import { Skills, type Machine } from "./skills.ts";
import type { Sql } from "./sql.ts";
import { Store } from "./store.ts";
import { Traffic } from "./traffic.ts";
import { Usage } from "./usage.ts";
import { VmFacts } from "./vm/facts.ts";
import { initFileName, initMaxBytes } from "./vm/init-script.ts";
import { OpenCodeSessions } from "./vm/opencode-sessions.ts";
import { Stats } from "./vm/stats.ts";

export interface BridgeRuntime {
  db: Sql;
  key: (create: boolean) => KeySource;
  passwords: Passwords;
  openSocket: OpenSocket;
  /** Every address a host name resolves to, to keep branch lookups off private hosts. Undefined where fetch cannot reach them anyway. */
  resolve?: (hostname: string) => Promise<string[]>;
  /** Skills and instructions files on the machine VM Bridge runs on. Absent where there is none, such as on Workers. */
  machine?: Machine;
  peers?: (hub: Hub) => PeerRoutes;
  /** MCP servers set up on that machine, and running programs there. Absent on Workers too. */
  mcp?: LocalMcp & { start: StartCommand };
  openCodeDomain?: string;
  /** Runs once encryption is open, before the fleet reads any saved value: moves older data in, seals or drops plain values. */
  prepare(parts: { encryption: Encryption; migrated: boolean; markMigrated: () => void; secrets: Secrets; store: Store; skills: Skills }): void;
}

export function openBridge(runtime: BridgeRuntime) {
  const { db } = runtime;
  const settings = new Settings(db);
  const { encryption, key, migrated, markMigrated } = openEncryption(db, runtime.key);
  const secrets = new Secrets(db, encryption);
  const store = new Store(db, encryption);
  const traffic = new Traffic(db);
  const skills = new Skills(db, encryption, runtime.machine);
  // Before AgentAuth, which reads the sign-ins it may import.
  runtime.prepare({ encryption, migrated, markMigrated, secrets, store, skills });
  const agents = new AgentAuth(db, settings, encryption);

  const fleet = new Fleet(store, settings, secrets, traffic, agents, skills, runtime.openSocket);
  const signIns: SignIns = { boat: new OAuthSignIn(boatApp, secrets), house: new OAuthSignIn(houseApp, secrets) };
  fleet.signIns = signIns;
  fleet.gitHosts.resolve = runtime.resolve;
  fleet.readInitFile = (repo, hadOne) => fleet.repoFile(repo, initFileName, initMaxBytes, hadOne);
  fleet.readWorkflow = async (repo, path) => fetchRepoFile(repo, path, workflowMaxBytes, await fleet.githubToken(repo));
  skills.on("changed", () => {
    fleet.emit("changed");
    void fleet.shareSkills();
  });
  const mcp = new McpServers(secrets, runtime.mcp);
  const mcpProxy = new McpProxy(mcp, runtime.mcp?.start);
  const mcpTunnels = new McpTunnels(fleet, mcp, mcpProxy, store);
  fleet.mcp = mcpTunnels;
  mcp.onStatus = () => fleet.emit("changed");
  mcp.onChange = () => {
    fleet.emit("changed");
    mcpTunnels.sync();
    // Settings files only, so nothing restarts. Agents read them as a session starts.
    void fleet.shareSkills();
  };
  const stats = new Stats(fleet, store);
  const openCodeSessions = new OpenCodeSessions(fleet);
  const githubToken = (repository: string) => fleet.githubToken(repository);
  const pullRequests = new PullRequests(githubToken, () => fleet.emit("changed"));
  const usage = new Usage(store, () => fleet.connected(), (vmId) => fleet.waitingForMachine(vmId));
  for (const event of ["changed", "awake", "offline"] as const) fleet.on(event, () => usage.sync());
  const branches = new RemoteBranches(githubToken, runtime.resolve, fleet.gitHosts);
  const files = new FileTrees(db, githubToken, branches);
  fleet.paths = (project) => files.paths(project);
  const budget = new Budget(settings, usage);
  fleet.refusal = (provider) => (isFree(provider) ? null : budget.refusal());
  const hub = new Hub(store, settings, fleet, traffic, stats, budget, files);
  hub.accountLimits = new AccountLimits(hub, agents);
  hub.hostKind = (host) => fleet.gitHosts.kind(host);
  const facts = new VmFacts(store, budget, fleet, (vmId) => hub.fleetLinks?.reach(vmId));
  agents.onChange = () => {
    fleet.emit("changed");
    // The limits T3 shows are those of the sign-in in use now, also while no VM is awake to report anything.
    hub.emit("config");
    void hub.credentialsChanged().catch(() => {});
  };
  const notifications = new Notifications(secrets, settings, store, traffic);
  hub.on("thread", (vmId, thread, before) => notifications.threadChanged(vmId, thread, before));
  hub.on("close", () => notifications.close());
  hub.on("close", () => void mcpTunnels.close());
  const clones = new Clones(hub);
  const clients = new Clients(db);
  // What a VM's agents pushed before it slept is what the "@" menu lists while it sleeps, when the VM gave no list.
  fleet.on("offline", (vmId) => {
    if (store.vm(vmId)?.state === "sleeping") void files.refresh(store.projects().filter((project) => project.vms.some((entry) => entry.vmId === vmId)));
  });
  const peers = runtime.peers?.(hub);
  if (peers) hub.fleetLinks = new FleetLinks(hub, peers);
  const linkedTasks = new LinkedTasks(hub, peers);
  hub.awaitsLinked = (vmId, threads) => linkedTasks.holds(vmId, threads);
  const waitingAgents = new WaitingAgents(hub, async (repository, number) => {
    const token = await githubToken(repository);
    return token ? fetchPullRequestNews(repository, number, token) : null;
  });
  const rpc = new Rpc(hub, clones, branches, traffic, () => secrets.has("github.token") || secrets.has("github.owners") || fleet.githubApps.active, files, new Terminals(hub), peers);
  const codex = new CodexGateway(store, fleet, traffic, clients);
  const launcher = openCodeLauncher({ store, hub, clones, traffic, githubToken, agents: { ...terminalAgents(hub), codex } });
  const gateway = new T3Gateway(hub, rpc, clients, launcher, codex);
  const commands = new Commands(hub, clones);
  gateway.commands = commands;
  const moves = new Moves(store, fleet, hub, traffic, commands);
  const opencode = new OpenCodeGateway(
    store,
    fleet,
    traffic,
    async (repository, branch) => fetchPullRequestStatus(repository, branch, await githubToken(repository)),
    runtime.openCodeDomain,
  );
  const ports = new VmPorts(store, fleet, rpc.localServers, runtime.openCodeDomain);
  fleet.on("distrusted", (vmId) => {
    ports.end(vmId);
    // Its move ends, which deletes the copy it was filling.
    if (fleet.moving(vmId)) void moves.dismiss(vmId).catch(() => {});
  });
  const auth = new DashboardAuth(db, secrets, runtime.passwords);
  return { settings, encryption, key, secrets, store, traffic, agents, skills, mcp, mcpTunnels, fleet, signIns, stats, openCodeSessions, pullRequests, usage, budget, facts, hub, linkedTasks, waitingAgents, moves, notifications, gateway, commands, opencode, ports, clients, auth };
}

export type Bridge = ReturnType<typeof openBridge>;
