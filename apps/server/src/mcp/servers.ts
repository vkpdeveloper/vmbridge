import { timingSafeEqual } from "node:crypto";
import {
  auth,
  extractWWWAuthenticateParams,
  OAuthError,
  OAuthErrorCode,
  refreshAuthorization,
  type FetchLike,
  type OAuthClientProvider,
  type OAuthDiscoveryState,
  type StoredOAuthClientInformation,
  type StoredOAuthTokens,
} from "@modelcontextprotocol/client";
import { mcpNamePattern, type LocalMcpServer, type McpOutcome, type McpServerInfo, type McpTransport } from "@vmbridge/contracts";
import { newToken } from "../auth/tokens.ts";
import type { FoundMcpServer } from "../bun/local-mcp.ts";
import type { Secrets } from "../settings.ts";

export class McpError extends Error {}

/** What a browser sign-in left: enough to refresh it without asking the user again. */
interface Grant {
  client?: StoredOAuthClientInformation;
  tokens?: StoredOAuthTokens;
  discovery?: OAuthDiscoveryState;
  resource?: string;
  /** When the access token runs out, when the service said. */
  expiresAt?: number;
}

interface SavedServer {
  transport: McpTransport;
  grant?: Grant;
  state: McpServerInfo["state"];
  tools: number | null;
  error: string | null;
}

type SavedServers = Record<string, SavedServer>;

interface Pending {
  name: string;
  /** The server as it was when the sign-in began. One changed since then must not get its sign-in. */
  url: string;
  redirectUrl: string;
  startedAt: number;
  verifier: string;
  grant: Grant;
}

/** MCP servers on the machine VM Bridge runs on. Absent on Cloudflare Workers, which has no files or programs. */
export interface LocalMcp {
  servers(): FoundMcpServer[];
  fill(found: FoundMcpServer, values: Record<string, string>): McpTransport;
}

const secretName = "mcp.servers";
const signInMs = 15 * 60_000;
/** So a token does not run out halfway through a request. */
const refreshEarlyMs = 60_000;

const expiry = ({ expires_in }: StoredOAuthTokens) => (expires_in ? Date.now() + expires_in * 1000 : undefined);
/** A service that never answers must not hold a sign-in, or the requests waiting for a refresh. */
const bounded: FetchLike = (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(20_000) });

/** The host or program only. A path, query or argument can hold a key. */
export const mcpTarget = (transport: McpTransport) =>
  transport.type === "command" ? transport.command.split(/[\\/]/).at(-1)! : (URL.parse(transport.url)?.host ?? "");

const isLoopback = ({ hostname }: URL) => hostname === "localhost" || hostname === "[::1]" || /^127\./.test(hostname);
const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

const isStrings = (value: unknown): value is Record<string, string> =>
  value !== null && typeof value === "object" && !Array.isArray(value) && Object.values(value).every((entry) => typeof entry === "string");

/** A server as the dashboard sent it, or as found on this machine. */
export function checkedTransport(input: unknown): McpTransport {
  const value = (input ?? {}) as Record<string, unknown>;
  if (value.type === "command") {
    const { command, args, env } = value;
    if (typeof command !== "string" || !command.trim()) throw new McpError("Enter the command.");
    if (!Array.isArray(args) || !args.every((arg) => typeof arg === "string") || !isStrings(env)) throw new McpError("Check the command and its variables.");
    if ([command, ...args, ...Object.entries(env).flat()].some((part) => part.includes("\0"))) throw new McpError("A command cannot contain a null character.");
    return { type: "command", command: command.trim(), args, env };
  }
  if (value.type !== "http" && value.type !== "sse") throw new McpError("Pick an address or a command.");
  const url = typeof value.url === "string" ? URL.parse(value.url.trim()) : null;
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:")) throw new McpError("Enter an address that starts with https:// or http://.");
  if (!isStrings(value.headers)) throw new McpError("Check the headers.");
  try {
    new Headers(value.headers);
  } catch {
    throw new McpError("A header has a name or value that cannot be sent.");
  }
  return { type: value.type, url: url.href, headers: value.headers };
}

/**
 * The MCP servers agents on every VM can use, with their keys and sign-ins, as one secret. VM Bridge connects to them
 * itself (see proxy.ts). So a sign-in is refreshed in one place: services end a refresh token once it was used, and
 * copies on several VMs would sign each other out.
 */
export class McpServers {
  private saved: SavedServers;
  private readonly pending = new Map<string, Pending>();
  private readonly refreshing = new Map<string, Promise<string | undefined>>();
  /** The set of servers changed, which VMs need to know. */
  onChange: () => void = () => {};
  onRemove: (name: string) => void = () => {};
  /** Only how a server is doing changed, which the dashboard shows. */
  onStatus: () => void = () => {};
  /** Asks a server for its tools (see `McpProxy.check`). */
  check: (name: string) => Promise<void> = async () => {};

  constructor(
    private readonly secrets: Pick<Secrets, "get" | "set">,
    private readonly machine?: LocalMcp,
  ) {
    this.saved = JSON.parse(secrets.get(secretName) ?? "{}") as SavedServers;
  }

  private save() {
    this.secrets.set(secretName, Object.keys(this.saved).length ? JSON.stringify(this.saved) : null);
  }

  names() {
    return Object.keys(this.saved).sort();
  }

  transport(name: string): McpTransport | undefined {
    return this.find(name)?.transport;
  }

  state(name: string) {
    return this.find(name)?.state;
  }

  private find(name: string) {
    return Object.hasOwn(this.saved, name) ? this.saved[name] : undefined;
  }

  info(name: string): McpServerInfo {
    const { transport, state, tools, error } = this.read(name);
    return { name, type: transport.type, target: mcpTarget(transport), state, tools, error };
  }

  list(): McpServerInfo[] {
    return this.names().map((name) => this.info(name));
  }

  private read(name: string) {
    const server = this.find(name);
    if (!server) throw new McpError("That MCP server is no longer here.");
    return server;
  }

  /** Servers set up for agents on this machine. */
  local(): LocalMcpServer[] {
    return (this.machine?.servers() ?? []).map(({ id, name, from, transport, needs }) => ({
      id, name, from, type: transport.type, target: mcpTarget(transport), needs, added: Boolean(this.find(name)),
    }));
  }

  addLocal(id: string, values: unknown) {
    const found = this.machine?.servers().find((server) => server.id === id);
    if (!this.machine || !found) throw new McpError("That server's settings changed. Load the page again.");
    if (!isStrings(values)) throw new McpError("Send the missing values.");
    const missing = found.needs.filter((name) => !values[name]);
    if (missing.length) throw new McpError(`Enter ${missing.join(", ")}.`);
    return this.add(found.name, this.machine.fill(found, values));
  }

  add(name: string, input: unknown) {
    if (!mcpNamePattern.test(name)) throw new McpError("Use at most 40 letters, digits, dashes and underscores for the name.");
    if (this.find(name)) throw new McpError(`There is already a server named ${name}.`);
    const transport = checkedTransport(input);
    if (transport.type === "command" && !this.machine) throw new McpError("VM Bridge has no computer to run a command on here. Add the server by its address.");
    this.saved = { ...this.saved, [name]: { transport, state: "checking", tools: null, error: null } };
    this.save();
    this.onChange();
    void this.check(name);
    return this.info(name);
  }

  remove(name: string) {
    this.read(name);
    const { [name]: _removed, ...rest } = this.saved;
    this.saved = rest;
    this.save();
    this.onRemove(name);
    this.onChange();
  }

  /** Notes how a server is doing. One removed meanwhile stays removed. */
  report(name: string, status: Partial<Pick<SavedServer, "state" | "tools" | "error">>) {
    const server = this.find(name);
    if (!server) return;
    const next = { ...server, error: null, ...status };
    if (next.state === server.state && next.tools === server.tools && next.error === server.error) return;
    this.saved[name] = next;
    this.save();
    this.onStatus();
  }

  /** The access token to send, refreshed first when it is about to run out. Undefined without a sign-in. */
  async bearer(name: string): Promise<string | undefined> {
    const grant = this.find(name)?.grant;
    if (!grant?.tokens) return undefined;
    const { access_token: token, refresh_token: renewable } = grant.tokens;
    // Without a way to renew it, the service says when it is over.
    if (!renewable || !grant.expiresAt || grant.expiresAt - refreshEarlyMs > Date.now()) return token;
    try {
      return await this.refresh(name, token);
    } catch (error) {
      if (grant.expiresAt > Date.now()) return token;
      throw error;
    }
  }

  /**
   * A new access token in place of `used`, which the server refused or which runs out. One refresh at a time: every
   * request that failed on the same token waits for it. Undefined once the user has to sign in again.
   */
  refresh(name: string, used: string): Promise<string | undefined> {
    const current = this.find(name)?.grant?.tokens?.access_token;
    if (current !== used) return Promise.resolve(current);
    const running = this.refreshing.get(name);
    if (running) return running;
    const refreshed = this.renew(name, used).finally(() => this.refreshing.delete(name));
    this.refreshing.set(name, refreshed);
    return refreshed;
  }

  private async renew(name: string, used: string) {
    const server = this.find(name);
    const grant = server?.grant;
    const { client, tokens, discovery, resource } = grant ?? {};
    if (!server || !client || !tokens?.refresh_token || !discovery) return this.signedOut(name, used);
    try {
      const fresh = await refreshAuthorization(discovery.authorizationServerUrl, {
        metadata: discovery.authorizationServerMetadata,
        clientInformation: client,
        refreshToken: tokens.refresh_token,
        resource: resource ? new URL(resource) : undefined,
        fetchFn: bounded,
      });
      // Removed, or signed in again, while the service answered.
      const now = this.find(name);
      if (now?.grant?.tokens?.access_token !== used) return now?.grant?.tokens?.access_token;
      this.keep(name, { ...grant, tokens: { ...tokens, ...fresh }, expiresAt: expiry(fresh) });
      return fresh.access_token;
    } catch (error) {
      const ended: OAuthErrorCode[] = [OAuthErrorCode.InvalidGrant, OAuthErrorCode.InvalidClient, OAuthErrorCode.UnauthorizedClient];
      if (error instanceof OAuthError && ended.includes(error.code as OAuthErrorCode)) return this.signedOut(name, used);
      // The service may be down. The sign-in stays for the next try.
      throw error;
    }
  }

  private keep(name: string, grant: Grant | undefined) {
    const server = this.find(name);
    if (!server) return;
    this.saved[name] = { ...server, grant };
    this.save();
  }

  private signedOut(name: string, used: string) {
    if (this.find(name)?.grant?.tokens?.access_token === used) this.keep(name, undefined);
    this.report(name, { state: "sign-in" });
    return undefined;
  }

  /**
   * Starts a browser sign-in and gives the page to send the user to. Services only send a browser back to an HTTPS
   * address or to the computer it runs on, so the dashboard has to be open at one of those.
   */
  async startSignIn(name: string, origin: string): Promise<string> {
    const { transport } = this.read(name);
    if (transport.type === "command") throw new McpError("A command signs in on its own.");
    const dashboard = new URL(origin);
    if (dashboard.protocol !== "https:" && !isLoopback(dashboard)) {
      throw new McpError("To sign in, open the dashboard at an HTTPS address, or at localhost on the computer VM Bridge runs on.");
    }
    const { url } = transport;
    const state = newToken();
    const pending: Pending = { name, url, redirectUrl: `${dashboard.origin}/admin/api/mcp/callback`, startedAt: Date.now(), verifier: "", grant: {} };
    let page: URL | undefined;
    try {
      // The refusal says where to sign in, and for what.
      const refused = await bounded(url, { method: "POST", headers: { ...transport.headers, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: "{}", redirect: "manual" });
      await refused.body?.cancel();
      const { resourceMetadataUrl, scope } = refused.status === 401 ? extractWWWAuthenticateParams(refused) : {};
      await auth(this.provider(pending, state, (address) => (page = address)), { serverUrl: url, resourceMetadataUrl, scope, fetchFn: bounded });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (/dynamic client registration/i.test(reason)) throw new McpError(`${mcpTarget(transport)} does not let new apps sign in. Remove the server and add it again with an access token in an Authorization header.`);
      throw new McpError(`Could not start the sign-in: ${reason.slice(0, 200)}`);
    }
    // The address comes from the server, and the browser goes there.
    if (!page || (page.protocol !== "https:" && !isLoopback(page))) throw new McpError(`${mcpTarget(transport)} gave no usable sign-in page.`);
    for (const [key, { startedAt }] of this.pending) if (Date.now() - startedAt > signInMs) this.pending.delete(key);
    this.pending.set(state, pending);
    return page.href;
  }

  /** Ends a sign-in as the browser comes back. Anyone can call this, so only its random state counts. */
  async finishSignIn(params: URLSearchParams): Promise<{ outcome: McpOutcome; name?: string }> {
    const sent = params.get("state") ?? "";
    const state = [...this.pending.keys()].find((key) => same(key, sent));
    const pending = state && this.pending.get(state);
    if (!pending) return { outcome: "expired" };
    this.pending.delete(state);
    const { name, url } = pending;
    const code = params.get("code");
    if (Date.now() - pending.startedAt > signInMs) return { outcome: "expired", name };
    if (!code) return { outcome: params.get("error") === "access_denied" ? "denied" : "failed", name };
    try {
      await auth(this.provider(pending, state, () => {}), { serverUrl: url, authorizationCode: code, iss: params.get("iss") ?? undefined, fetchFn: bounded });
    } catch {
      return { outcome: "failed", name };
    }
    const transport = this.transport(name);
    if (!pending.grant.tokens || !transport || transport.type === "command" || transport.url !== url) return { outcome: "failed", name };
    this.keep(name, pending.grant);
    this.report(name, { state: "checking" });
    void this.check(name);
    return { outcome: "connected", name };
  }

  /** Each sign-in registers anew, as a registration is for one address to come back to and the dashboard can have several. */
  private provider(pending: Pending, state: string, open: (page: URL) => void): OAuthClientProvider {
    const { grant } = pending;
    return {
      redirectUrl: pending.redirectUrl,
      clientMetadata: {
        client_name: "VM Bridge",
        client_uri: "https://vmbridge.ordinity.com",
        redirect_uris: [pending.redirectUrl],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      },
      state: () => state,
      clientInformation: () => grant.client,
      saveClientInformation: (client) => void (grant.client = client),
      tokens: () => grant.tokens,
      saveTokens(tokens) {
        grant.tokens = tokens;
        grant.expiresAt = expiry(tokens);
      },
      redirectToAuthorization: open,
      saveCodeVerifier: (verifier) => void (pending.verifier = verifier),
      codeVerifier: () => pending.verifier,
      saveDiscoveryState: (discovery) => void (grant.discovery = discovery),
      discoveryState: () => grant.discovery,
      saveResourceUrl: (resource) => void (grant.resource = resource),
      sdkLogger: {},
    };
  }
}
