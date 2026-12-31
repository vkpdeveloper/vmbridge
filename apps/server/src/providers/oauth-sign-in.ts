import { timingSafeEqual } from "node:crypto";
import { SandboxError } from "@opencoredev/sandbox-sdk";
import type { Fetch } from "@opencoredev/sandbox-sdk/provider";
import { signInProviders, type ProviderSignIn, type SignInOutcome, type SignInProviderId } from "@vmbridge/contracts";
import { sleep } from "../runtime.ts";
import type { Secrets } from "../settings.ts";
import type { AccountCredentials, ProviderConfig, SignIn } from "./types.ts";

/**
 * Connecting a provider by signing in (Boat, House): OAuth with PKCE through one public VM Bridge app at the provider,
 * so nobody registers their own. The app has no secret, so every install shares its client ID.
 *
 * A provider only sends people back to an address the app lists, and every install has its own (Tailscale, a home
 * network, a Worker). So it sends them to one page on VM Bridge's website (apps/landing/lib/sign-in-callback.ts), which
 * forwards the code to the install named in `state`. The page never sees the PKCE verifier, so the code is useless to it.
 *
 * Refresh tokens rotate: every refresh gives a new one, and using an old one again later than `resendWindowMs` allows
 * for disconnects the app. So one refresh runs at a time, and its tokens are saved before use. Bun runs one process and
 * a Worker one Durable Object, so a promise in memory is enough to keep it to one.
 */
export interface SignInApp {
  id: SignInProviderId;
  clientId: string;
  redirectUri: string;
  authorizeUrl: string;
  tokenUrl: string;
  revokeUrl: string;
  scopes: string[];
  /**
   * Whose account was connected. Throws when VM Bridge cannot work with what the person allowed, which fails the connect
   * and gives the access up.
   */
  account(get: (url: string) => Promise<unknown>): Promise<SignInAccount>;
}

export interface SignInAccount {
  /** The account's email, login or name, to show in Accounts, or null when the provider did not say. */
  account: string | null;
  /** What names the account in each request, where the provider wants that (House). */
  accountId?: string;
}

/** The provider's codes last a few minutes. A person may take longer to choose on its page. */
const pendingMs = 15 * 60_000;
/** Access tokens last an hour. Refresh this long before, so a long request does not outlive its token. */
const refreshEarlyMs = 5 * 60_000;
/** House ends a connection unused for 90 days, and Boat's docs give no time, so none goes longer than this without a refresh. */
const idleRefreshMs = 24 * 60 * 60_000;
/**
 * Boat accepts the same refresh again for a minute and House for two, for a response that was lost. The last resend
 * leaves before the shorter one ends.
 */
const resendWindowMs = 50_000;

interface Saved extends SignInAccount {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  refreshedAt: number;
  connectedAt: number;
}

interface Pending {
  state: string;
  verifier: string;
  /** The dashboard page to go back to. */
  back: string;
  startedAt: number;
}

interface TokenResponse {
  access_token: string;
  refresh_token: string;
  expires_in: number;
}

/** A connect that did not finish. `outcome` is all the dashboard is told, so nobody can put words in its toast. */
export class SignInError extends Error {
  constructor(
    readonly outcome: SignInOutcome,
    message: string,
    /**
     * No connect started here matches it: a link opened again, a callback that arrived twice, or anyone's guess. It
     * changed nothing, so it is no failure of the connection.
     */
    readonly unmatched = false,
  ) {
    super(message);
  }
}

/** Every provider's sign-in, by its ID. */
export type SignIns = Record<SignInProviderId, OAuthSignIn>;

/** Compares without leaking how much of `a` matched, as this route takes guesses from anyone. */
function same(a: string, b: string) {
  const left = new TextEncoder().encode(a);
  const right = new TextEncoder().encode(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

const base64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
const random = (size: number) => base64url(crypto.getRandomValues(new Uint8Array(size)));

/** State carries the install's origin for the callback page, then a random part only this install knows. */
const newState = (origin: string) => `${base64url(new TextEncoder().encode(origin))}.${random(32)}`;

export class OAuthSignIn implements SignIn {
  private refreshing?: Promise<void>;
  private readonly label: string;
  private readonly savedName: string;
  private readonly pendingName: string;

  constructor(
    private readonly app: SignInApp,
    private readonly secrets: Pick<Secrets, "get" | "set">,
    private readonly fetcher: Fetch = (input, init) => fetch(input, init),
  ) {
    this.label = signInProviders[app.id];
    this.savedName = `provider.${app.id}.signIn`;
    this.pendingName = `provider.${app.id}.signInPending`;
  }

  private lost() {
    return new SandboxError(`${this.label} ended VM Bridge's access. Connect ${this.label} again in Accounts.`, { code: "auth", provider: this.app.id });
  }

  private unanswered() {
    return new SandboxError(`${this.label} did not answer while refreshing VM Bridge's access. It is tried again on the next request.`, {
      code: "unavailable",
      provider: this.app.id,
    });
  }

  private saved(): Saved | null {
    const text = this.secrets.get(this.savedName);
    return text ? (JSON.parse(text) as Saved) : null;
  }

  private save(saved: Saved | null) {
    this.secrets.set(this.savedName, saved && JSON.stringify(saved));
  }

  connected(): boolean {
    return this.saved() !== null;
  }

  status(): Omit<ProviderSignIn, "sleeps"> {
    const saved = this.saved();
    return { connected: saved !== null, account: saved?.account ?? null };
  }

  accountId(): string | null {
    return this.saved()?.accountId ?? null;
  }

  /** Changes on each connect and disconnect, never on a refresh, so drivers are rebuilt only then. */
  connection(): string | null {
    return this.saved()?.connectedAt.toString() ?? null;
  }

  /** Where to send the browser to connect: the provider's page that asks the person. `back` is the dashboard page to return to. */
  async start(origin: string, back: string): Promise<string> {
    const verifier = random(48);
    const challenge = base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
    const pending: Pending = { state: newState(origin), verifier, back, startedAt: Date.now() };
    // Kept in the database, so a restart (or a Durable Object put to sleep) while the person is on that page is fine.
    this.secrets.set(this.pendingName, JSON.stringify(pending));
    const url = new URL(this.app.authorizeUrl);
    url.search = new URLSearchParams({
      response_type: "code",
      client_id: this.app.clientId,
      redirect_uri: this.app.redirectUri,
      scope: this.app.scopes.join(" "),
      state: pending.state,
      code_challenge: challenge,
      code_challenge_method: "S256",
    }).toString();
    return url.href;
  }

  /**
   * Finishes a connect with what the provider sent back. Returns the dashboard page to go back to. Without a matching
   * state it throws and changes nothing: this route has no session cookie to check (the dashboard's is SameSite=Strict,
   * and this request comes from another site), so the state is what proves the person started it here.
   */
  async finish(query: URLSearchParams): Promise<string> {
    const text = this.secrets.get(this.pendingName);
    const pending = text ? (JSON.parse(text) as Pending) : null;
    const state = query.get("state");
    if (!pending || !state || !same(state, pending.state)) {
      throw new SignInError("invalid", `This ${this.label} sign-in link is not for this VM Bridge. Connect again from Accounts.`, true);
    }
    // One use only.
    this.secrets.set(this.pendingName, null);
    if (Date.now() - pending.startedAt > pendingMs) throw new SignInError("expired", `The ${this.label} sign-in took too long. Connect again.`);
    if (query.get("error") === "access_denied") throw new SignInError("denied", `${this.label} access was not allowed.`);
    const code = query.get("code");
    if (!code) throw new SignInError("invalid", `${this.label} sent back no sign-in code. Connect again.`);
    const tokens = await this.tokens(
      { grant_type: "authorization_code", code, redirect_uri: this.app.redirectUri, code_verifier: pending.verifier },
      `${this.label} did not accept the sign-in. Connect again.`,
    );
    const account = await this.account(tokens);
    const now = Date.now();
    // Connecting again replaces an earlier connection, whose access is given up rather than left alive at the provider.
    const earlier = this.saved();
    this.save({
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
      expiresAt: now + tokens.expires_in * 1000,
      refreshedAt: now,
      connectedAt: now,
      ...account,
    });
    if (earlier) await this.revoke(earlier.refreshToken);
    return pending.back;
  }

  private async account(tokens: TokenResponse): Promise<SignInAccount> {
    try {
      return await this.app.account(async (url) => {
        const response = await this.fetcher(url, { headers: { authorization: `Bearer ${tokens.access_token}` }, signal: AbortSignal.timeout(10_000) });
        if (!response.ok) throw new Error(`${this.label} did not say whose account was connected (HTTP ${response.status}).`);
        return await response.json();
      });
    } catch (error) {
      await this.revoke(tokens.refresh_token);
      throw error;
    }
  }

  /**
   * Forgets the tokens, then revokes VM Bridge's access at the provider. Forgets them even when the provider cannot be
   * reached, and returns false then, so the person can end the access there themselves.
   */
  async disconnect(): Promise<boolean> {
    const saved = this.saved();
    this.save(null);
    return saved ? await this.revoke(saved.refreshToken) : true;
  }

  private async revoke(refreshToken: string): Promise<boolean> {
    try {
      const response = await this.fetcher(this.app.revokeUrl, {
        method: "POST",
        body: new URLSearchParams({ token: refreshToken, client_id: this.app.clientId }),
        signal: AbortSignal.timeout(10_000),
      });
      return response.ok;
    } catch {
      return false;
    }
  }

  async token(): Promise<string> {
    let saved = this.saved();
    if (!saved) throw this.lost();
    if (saved.expiresAt - Date.now() < refreshEarlyMs) {
      await this.refresh();
      saved = this.saved();
      if (!saved) throw this.lost();
    }
    return saved.accessToken;
  }

  /** For a daily job: refreshes a connection nothing has used for a day, so its refresh token never sits unused. */
  async keepFresh(): Promise<void> {
    const saved = this.saved();
    if (saved && Date.now() - saved.refreshedAt > idleRefreshMs) await this.refresh();
  }

  /** One refresh at a time. Calls while one runs wait for it. */
  refresh(): Promise<void> {
    this.refreshing ??= this.refreshNow().finally(() => {
      this.refreshing = undefined;
    });
    return this.refreshing;
  }

  /** The secrets errors must never show. */
  secretValues(): string[] {
    const saved = this.saved();
    return saved ? [saved.accessToken, saved.refreshToken] : [];
  }

  private async refreshNow() {
    const saved = this.saved();
    if (!saved) throw this.lost();
    // Requests sent with the access token a refresh just replaced fail with 401 and ask again. The new one is fine.
    if (Date.now() - saved.refreshedAt < 30_000) return;
    const tokens = await this.tokens({ grant_type: "refresh_token", refresh_token: saved.refreshToken }, null);
    // A disconnect or a new connect while the provider answered wins: these tokens belong to a connection that is gone.
    const current = this.saved();
    if (current?.refreshToken !== saved.refreshToken || current.connectedAt !== saved.connectedAt) return;
    const now = Date.now();
    this.save({ ...saved, accessToken: tokens.access_token, refreshToken: tokens.refresh_token, expiresAt: now + tokens.expires_in * 1000, refreshedAt: now });
  }

  /**
   * One call to the provider's token endpoint. A response that never arrived is sent again, unchanged, within
   * `resendWindowMs`. A refused refresh token means the provider ended the connection, so it is forgotten.
   */
  private async tokens(form: Record<string, string>, refused: string | null): Promise<TokenResponse> {
    const body = new URLSearchParams({ ...form, client_id: this.app.clientId }).toString();
    const started = Date.now();
    for (let attempt = 0; ; attempt++) {
      let response: Response | null = null;
      try {
        response = await this.fetcher(this.app.tokenUrl, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
          body,
          signal: AbortSignal.timeout(15_000),
        });
      } catch {
        // Lost on the way, or timed out: sent again below.
      }
      if (response && response.status < 500) {
        const json = (await response.json().catch(() => null)) as (Partial<TokenResponse> & { error?: string }) | null;
        if (response.ok && json?.access_token && json.refresh_token && typeof json.expires_in === "number") return json as TokenResponse;
        if (refused !== null) throw new SignInError("refused", refused);
        if (json?.error === "invalid_grant") {
          // Unless a new connect replaced it meanwhile.
          if (this.saved()?.refreshToken === form.refresh_token) this.save(null);
          throw this.lost();
        }
        throw new SandboxError(`${this.label} refused to refresh VM Bridge's access (HTTP ${response.status}).`, { code: "auth", provider: this.app.id });
      }
      // Every resend must arrive inside the window: a wait that would end past it is not taken, and a wait that ran
      // late (a paused process, a slow timer) sends nothing.
      const wait = 1_000 * 2 ** attempt;
      if (Date.now() + wait - started > resendWindowMs) throw this.unanswered();
      await sleep(wait);
      if (Date.now() - started > resendWindowMs) throw this.unanswered();
    }
  }
}

/**
 * What each request authenticates with: the sign-in while it is connected, otherwise the saved API key. Read for every
 * request, because VMs already open keep the provider they were opened with: after a disconnect, or a key saved or
 * replaced later, they use what is saved now instead of failing until they reconnect.
 */
export function signInOrKey(id: SignInProviderId, config: ProviderConfig): AccountCredentials {
  const label = signInProviders[id];
  const { signIn } = config;
  const key = () => (config.latest?.() ?? config.values).apiKey || null;
  const keyToken = () => {
    const value = key();
    if (value) return value;
    // Disconnected with no key saved: the sign-in says to connect again.
    if (signIn) return signIn.token();
    throw new SandboxError(`Add a ${label} API key or connect ${label} in Accounts.`, { code: "auth", provider: id });
  };
  return {
    token: async () => (signIn?.connected() ? signIn.token() : keyToken()),
    // A key cannot be refreshed: a refused one stays refused.
    refresh: async () => (signIn?.connected() ? signIn.refresh() : undefined),
    // A key belongs to one account.
    accountId: () => (signIn?.connected() ? signIn.accountId() : null),
    // The key the driver opened with too, in case an error still carries it.
    secretValues: () => [...(signIn?.secretValues() ?? []), config.values.apiKey, key()].filter((value): value is string => Boolean(value)),
  };
}
