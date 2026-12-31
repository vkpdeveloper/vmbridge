import { gitHostKinds, gitHostNames, type GitHostKind } from "@vmbridge/contracts";
import { hostRepository, type GitHosts } from "../git-hosts.ts";
import type { RemoteBranches } from "./repos.ts";

const none = { _tag: "None" };
const some = (value: string) => ({ _tag: "Some", value });

/** GitLab and Bitbucket in T3's `server.discoverSourceControl`. */
export const hostProviders = (hosts: GitHosts) =>
  gitHostKinds.map((kind) => {
    const accounts = hosts.list().filter((account) => account.kind === kind);
    const [first] = accounts;
    return {
      kind,
      label: gitHostNames[kind],
      status: first ? "available" : "missing",
      version: none,
      detail: some("Managed by VM Bridge"),
      installHint: `Connect ${gitHostNames[kind]} in the VM Bridge dashboard, or add a public repository by its Git URL.`,
      auth: {
        status: first ? "authenticated" : "unknown",
        account: first ? some(first.login) : none,
        host: some(first?.host ?? (kind === "gitlab" ? "gitlab.com" : "bitbucket.org")),
        detail: none,
        // T3 also tells from these which service a self-managed host runs.
        ...(first && { accounts: accounts.map(({ host, login }) => ({ host, account: login, active: host === first.host, authenticated: true })) }),
      },
    };
  });

/**
 * T3's `sourceControl.lookupRepository` for GitLab and Bitbucket: a repository's address, or its path on the connected
 * hosts, `gitlab.com` before self-managed ones.
 */
export async function lookupHostRepository(hosts: GitHosts, branches: Pick<RemoteBranches, "check">, kind: GitHostKind, reference: string) {
  const typed = reference.trim().replace(/^\/+/, "");
  const [first = ""] = typed.split("/");
  // A group can be called gitlab too, but a host VMs can reach has a dot.
  const named = /^[a-z]+:\/\/|^git@/i.test(typed) ? typed : first.includes(".") && hosts.kind(first) ? `https://${typed}` : null;
  const own = hosts.list().filter((account) => account.kind === kind).map((account) => account.host);
  const usual = kind === "gitlab" ? "gitlab.com" : "bitbucket.org";
  const known = own.length ? own.sort((a, b) => Number(b === usual) - Number(a === usual)) : [usual];
  let failure: unknown;
  for (const url of named ? [named] : known.map((host) => `https://${host}/${typed}`)) {
    try {
      const repository = hostRepository(url, kind);
      if (!repository) break;
      await branches.check(`${repository.url}.git`).catch(() => {
        const { nameWithOwner } = repository;
        throw new Error(own.length ? `${gitHostNames[kind]} has no repository ${nameWithOwner} that this account can read.` : `Repository ${nameWithOwner} is private or missing. Connect ${gitHostNames[kind]} in the VM Bridge dashboard.`);
      });
      return repository;
    } catch (error) {
      failure ??= error;
    }
  }
  throw failure;
}
