import type { SignInApp } from "./oauth-sign-in.ts";

/** "Connect Boat" (docs.boat.dev/oauth-apps). How a sign-in works is in oauth-sign-in.ts. */
export const boatApp: SignInApp = {
  id: "boat",
  // Release builds bake in the ID from the repository's secret (scripts/compile.ts). Cloudflare and source installs
  // build without it, so they use this one. It is no secret: Boat shows it in every sign-in link.
  clientId: process.env.VMBRIDGE_BOAT_CLIENT_ID || "boatapp_WyVQRBIeJPzt2s8xynbGJpVc",
  redirectUri: process.env.VMBRIDGE_BOAT_REDIRECT_URI || "https://vmbridge.ordinity.com/boat/callback",
  authorizeUrl: "https://boat.dev/api/boat/oauth2/authorize",
  tokenUrl: "https://boat.dev/api/boat/oauth2/token",
  revokeUrl: "https://boat.dev/api/boat/oauth2/revoke",
  /**
   * Only what VM Bridge calls: the account's email (account.read, shown in Accounts so people know which Boat account is
   * connected), list, create, wake (resume), rename and extend (update), stop and delete VMs, run commands and move files
   * in them, open T3's port (host), and save and check base snapshots. `sandbox.delete`, not `sandbox.delete-own`: VMs an
   * API key created before connecting must stay deletable, and VM Bridge only deletes VMs it tracks.
   *
   * Left out on purpose: `environment.read`, which with `exec` makes Boat add `environment.values.read`, the
   * environments' secrets. A person who wants VMs in one environment picks it on Boat's page when connecting.
   */
  scopes: [
    "account.read",
    "sandbox.read",
    "sandbox.create",
    "sandbox.resume",
    "sandbox.update",
    "sandbox.stop",
    "sandbox.delete",
    "exec",
    "file.read",
    "file.write",
    "host",
    "snapshot.read",
    "snapshot.write",
  ],
  // Only shown to the person, so a failure leaves it out rather than failing the connect.
  async account(get) {
    const me = (await get("https://boat.dev/api/v1/me").catch(() => null)) as { user?: { email?: string | null; login?: string | null } } | null;
    return { account: me?.user?.email || me?.user?.login || null };
  },
};
