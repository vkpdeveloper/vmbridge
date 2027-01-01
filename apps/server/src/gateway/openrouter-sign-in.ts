import type { Secrets } from "../settings.ts";

const authorizeUrl = "https://openrouter.ai/auth";
const exchangeUrl = "https://openrouter.ai/api/v1/auth/keys";
export const openRouterCallbackPath = "/api/voice/cloud/openrouter/callback";
const savedName = "voice.openrouter.signIns";
/** How long OpenRouter's codes last. */
const lifetimeMs = 10 * 60_000;
const maxStarted = 16;

export type SignInFailure = "expired" | "rejected" | "unavailable";
type Status = "pending" | "signed-in" | SignInFailure;
interface Started {
  state: string;
  /** Proves to OpenRouter that whoever has the code also started the sign-in. Gone once it was used. */
  verifier?: string;
  status: Status;
  expiresAt: number;
}

const random = (size: number) => Buffer.from(crypto.getRandomValues(new Uint8Array(size))).toString("base64url");

/** Whether OpenRouter may return to this address: it takes HTTPS ones, or this computer over HTTP. */
export function isOpenRouterCallback(value: string) {
  const url = URL.parse(value);
  return url !== null && url.pathname === openRouterCallbackPath && !url.username && !url.password && (url.protocol === "https:" || (url.protocol === "http:" && url.hostname === "localhost"));
}

/**
 * Signing in with OpenRouter (OAuth with PKCE), which makes an API key for dictation. The key and the verifier never
 * leave VM Bridge. Sign-ins are kept in the database, as a Durable Object can stop while the person is on OpenRouter's
 * page.
 */
export class OpenRouterSignIn {
  constructor(
    private readonly secrets: Secrets,
    private readonly saveKey: (key: string) => void,
  ) {}

  private started(): Started[] {
    return (JSON.parse(this.secrets.get(savedName) ?? "[]") as Started[]).filter(({ expiresAt }) => expiresAt > Date.now());
  }

  private save(started: Started[]) {
    this.secrets.set(savedName, started.length ? JSON.stringify(started.slice(-maxStarted)) : null);
  }

  /** The page to open. OpenRouter returns to `callbackUrl`, or shows a code to paste when there is none. */
  async start(callbackUrl: string | null, label: string) {
    const state = random(32);
    const verifier = random(64);
    const challenge = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))).toString("base64url");
    this.save([...this.started(), { state, verifier, status: "pending", expiresAt: Date.now() + lifetimeMs }]);
    const query = new URLSearchParams({ ...(callbackUrl ? { callback_url: callbackUrl } : {}), code_challenge: challenge, code_challenge_method: "S256", key_label: label, state });
    return { authorizationUrl: `${authorizeUrl}?${query}`, state };
  }

  status(state: string): Status {
    return this.started().find((entry) => entry.state === state)?.status ?? "expired";
  }

  /** Trades the code for a key and saves it. Returns why it could not. */
  async finish(state: string, code: string): Promise<SignInFailure | null> {
    const verifier = this.started().find((entry) => entry.state === state)?.verifier;
    if (!verifier) return "expired";
    const settle = (status: Status) => this.save(this.started().map((entry) => (entry.state === state ? { state, status, expiresAt: entry.expiresAt } : entry)));
    // Before asking, so the same code sent twice is used once.
    settle("pending");
    const result = await this.exchange(code, verifier);
    if (typeof result === "object") this.saveKey(result.key);
    settle(typeof result === "object" ? "signed-in" : result);
    return typeof result === "object" ? null : result;
  }

  private async exchange(code: string, verifier: string): Promise<{ key: string } | SignInFailure> {
    try {
      const response = await fetch(exchangeUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code, code_verifier: verifier, code_challenge_method: "S256" }),
        redirect: "manual",
        signal: AbortSignal.timeout(30_000),
      });
      if (response.status === 400 || response.status === 403) return "rejected";
      if (!response.ok) return "unavailable";
      const { key } = (await response.json()) as { key?: unknown };
      return typeof key === "string" && key ? { key } : "unavailable";
    } catch {
      return "unavailable";
    }
  }
}
