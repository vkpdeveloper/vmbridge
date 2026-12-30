import { SignInError, type SignInApp } from "./oauth-sign-in.ts";

/** Another address is only for testing against House's own test servers. */
export const houseUrl = process.env.VMBRIDGE_HOUSE_API_URL || "https://api.house.dev";

/** What names a person's own account, rather than an organization's, in a request. */
export const personalAccount = "personal";

/**
 * Only what VM Bridge calls: start, stop, wake and snapshot houses (manage), run commands and move files in them (run),
 * open T3's port (share), and delete VMs and old base snapshots (delete). House adds `view` itself.
 */
const scopes = ["manage", "run", "share", "delete"];

/** "Connect House" (docs.house.dev/connect-house). How a sign-in works is in oauth-sign-in.ts. */
export const houseApp: SignInApp = {
  id: "house",
  // Not a secret: House shows it in every sign-in link.
  clientId: process.env.VMBRIDGE_HOUSE_CLIENT_ID || "appc_b5e7acdca380729f2f96c974d5b9dcea",
  redirectUri: process.env.VMBRIDGE_HOUSE_REDIRECT_URI || "https://vmbridge.ordinity.com/house/callback",
  authorizeUrl: `${houseUrl}/oauth/authorize`,
  tokenUrl: `${houseUrl}/oauth/token`,
  revokeUrl: `${houseUrl}/oauth/revoke`,
  scopes,
  // On House's page people can turn permissions off and pick several accounts. VM Bridge needs all of the first and
  // one of the second: a VM it cannot stop or delete keeps costing, and it could not tell which account should pay.
  async account(get) {
    const connection = (await get(`${houseUrl}/v1/connection`)) as {
      accounts: { id: string; name: string; display_name?: string; org: boolean }[];
      permissions: string[];
    };
    if (!scopes.every((scope) => connection.permissions.includes(scope))) {
      throw new SignInError("permissions", "House did not give VM Bridge every permission it asked for. Connect again and leave them all on.");
    }
    const [account, ...others] = connection.accounts;
    if (!account || others.length) throw new SignInError("one-account", "VM Bridge works in one House account. Connect again and pick only that one.");
    return account.org ? { account: account.display_name || account.name, accountId: account.id } : { account: "Personal account", accountId: personalAccount };
  },
};
