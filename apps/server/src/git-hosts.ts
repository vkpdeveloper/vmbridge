import { gitHostNames, hostKind, repoParts, type GitHostAccount, type GitHostKind } from "@vmbridge/contracts";
import { checkPublic, normalizeRemote, type Resolve } from "./gateway/repos.ts";
import type { Secrets } from "./settings.ts";

export class GitHostRejected extends Error {}

const secretName = "git.hosts";
/** Removed or replaced while the host answered: that stays as it is now. */
const changedMeanwhile = "This account changed during the check. Try again.";
const bitbucketApi = "https://api.bitbucket.org/2.0";
/** As for GitHub: enough for the picker, and an account with thousands of repositories still answers in time. */
const maxPages = 10;

interface SavedHost {
  account: GitHostAccount;
  token: string;
}

/** What a VM gets for one host: its token, and who it commits as in that host's repositories. */
export type GitHostLogin = Pick<GitHostAccount, "kind" | "host" | "login" | "name" | "email"> & { token: string };

/** The host a person typed for a self-managed GitLab, as `example.com` or its whole address. */
function gitlabHost(typed: string) {
  const text = typed.trim().replace(/\/+$/, "") || "gitlab.com";
  const url = URL.parse(text.includes("://") ? text : `https://${text}`);
  // The host goes into the VMs' git config, so only what a host name is made of.
  if (url?.protocol !== "https:" || !/^[a-z\d.-]+(?::\d+)?$/.test(url.host) || url.pathname !== "/" || url.search || url.hash || url.username || url.password) {
    throw new GitHostRejected("Enter the address GitLab is on, such as gitlab.example.com. It must use HTTPS.");
  }
  return url.host;
}

/** A name as a host sent it, on one line: a self-managed host may send anything, and git refuses a config with a line break in a value. */
const oneLine = (text: string) => text.replace(/\p{Cc}+/gu, " ").trim();

/** What Bitbucket says is missing from a token it knows. */
const missingScopes = (answer: unknown) => {
  const required = (answer as { error?: { detail?: { required?: unknown } } } | null)?.error?.detail?.required;
  return Array.isArray(required) ? required.join(", ") : "";
};

/**
 * GitLab and Bitbucket accounts, connected with a pasted token, one for each host. A token goes to its own host only: to
 * its API from here, and from a VM through git's credential helper and glab's settings (see vm/git-hosts.ts).
 */
export class GitHosts {
  /** Looks up a self-managed host's addresses, to refuse private ones. The bridge sets it where the runtime can. */
  resolve?: Resolve;
  private saved?: SavedHost[];

  constructor(private readonly secrets: Pick<Secrets, "get" | "set">) {}

  private entries() {
    this.saved ??= JSON.parse(this.secrets.get(secretName) ?? "[]") as SavedHost[];
    return this.saved;
  }

  private save(entries: SavedHost[]) {
    this.secrets.set(secretName, entries.length ? JSON.stringify(entries) : null);
    this.saved = entries;
  }

  list(): GitHostAccount[] {
    return this.entries().map(({ account }) => account);
  }

  logins(): GitHostLogin[] {
    return this.entries().map(({ account: { kind, host, login, name, email }, token }) => ({ kind, host, login, name, email, token }));
  }

  token(host: string) {
    return this.entries().find(({ account }) => account.host === host)?.token;
  }

  kind(host: string) {
    return hostKind(host, this.list());
  }

  /** Checks a token with its host, then saves it in place of the one that host had. */
  async connect(input: { kind: GitHostKind; host: string; email: string; token: string }): Promise<GitHostAccount> {
    const { kind, token } = input;
    // Replacing a token where only that is asked for keeps the email address.
    const email = input.email || (this.list().find((account) => account.kind === "bitbucket")?.email ?? "");
    const host = kind === "gitlab" ? gitlabHost(input.host) : "bitbucket.org";
    const known = this.entries().find((entry) => entry.account.host === host);
    const account = kind === "gitlab" ? await this.gitlabAccount(host, token) : await this.bitbucketAccount(email, token);
    if (known && !this.entries().includes(known)) throw new GitHostRejected(changedMeanwhile);
    this.save(known ? this.entries().map((entry) => (entry === known ? { account, token } : entry)) : [...this.entries(), { account, token }]);
    return account;
  }

  /** Asks the host about a saved token again. */
  async check(host: string): Promise<GitHostAccount> {
    const entry = this.entries().find(({ account }) => account.host === host);
    if (!entry) throw new GitHostRejected("Connect this account first.");
    const { kind, email } = entry.account;
    const account = kind === "gitlab" ? await this.gitlabAccount(host, entry.token) : await this.bitbucketAccount(email, entry.token);
    if (!this.entries().includes(entry)) throw new GitHostRejected(changedMeanwhile);
    this.save(this.entries().map((other) => (other === entry ? { ...entry, account } : other)));
    return account;
  }

  remove(host: string) {
    this.save(this.entries().filter(({ account }) => account.host !== host));
  }

  /** `host/path` of the repositories the accounts reach, the last active first. A host that does not answer hides no other's. */
  async repositories(): Promise<string[]> {
    const lists = await Promise.allSettled(
      this.entries().map(async ({ account: { kind, host, email }, token }) =>
        (kind === "gitlab" ? await this.gitlabProjects(host, token) : await this.bitbucketRepositories(email, token)).map((path) => `${host}/${path}`),
      ),
    );
    return lists.flatMap((list) => (list.status === "fulfilled" ? list.value : []));
  }

  /** Whether `file` can read files of this repository: other hosts have no API VM Bridge knows. */
  readsFiles(repo: string) {
    return this.kind(repoParts(repo).host) !== null;
  }

  /**
   * A text file on the default branch of `repo` (`host/path`), or null when it is not there or the host has no API for it.
   * With `confirm`, a repository the token cannot see is told apart, as in `fetchRepoFile`.
   */
  async file(repo: string, path: string, maxBytes: number, confirm = false): Promise<string | null> {
    const { host, path: project } = repoParts(repo);
    const kind = this.kind(host);
    if (!kind) return null;
    const token = this.token(host);
    const base = kind === "gitlab" ? `https://${host}/api/v4/projects/${encodeURIComponent(project)}` : `${bitbucketApi}/repositories/${project}`;
    const headers = kind === "gitlab" ? gitlabHeaders(token) : bitbucketHeaders(this.entries().find(({ account }) => account.host === host)?.account.email, token);
    const response = await this.request(host, `${base}/${kind === "gitlab" ? `repository/files/${encodeURIComponent(path)}/raw?ref=HEAD` : `src/HEAD/${path}`}`, headers);
    if (response.status === 404) {
      if (confirm && !(await this.request(host, base, headers)).ok) {
        throw new GitHostRejected(`${gitHostNames[kind]} does not show ${project} to VM Bridge. Check the ${gitHostNames[kind]} token's access.`);
      }
      return null;
    }
    if (!response.ok) throw new GitHostRejected(`${host} answered ${response.status} for ${path} in ${project}.`);
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    for await (const chunk of response.body ?? []) {
      bytes += chunk.byteLength;
      // Leaving the loop cancels the rest of the download.
      if (bytes > maxBytes) throw new GitHostRejected(`${path} in ${project} is over ${maxBytes / 1024} KB.`);
      chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString();
  }

  /** Follows no redirect, so a token never leaves the host it is for, nor a request the public internet. */
  private async request(host: string, url: string, headers: Record<string, string>) {
    await checkPublic(url, this.resolve).catch((error: Error) => {
      throw new GitHostRejected(error.message);
    });
    return fetch(url, { headers: { accept: "application/json", "user-agent": "vmbridge", ...headers }, redirect: "manual", signal: AbortSignal.timeout(10_000) }).catch(() => {
      throw new GitHostRejected(`Could not reach ${host}.`);
    });
  }

  private async gitlabAccount(host: string, token: string): Promise<GitHostAccount> {
    const get = (path: string) => this.request(host, `https://${host}/api/v4${path}`, gitlabHeaders(token));
    const response = await get("/user");
    if (response.status === 401) throw new GitHostRejected("GitLab rejected that token.");
    if (response.status === 403) throw new GitHostRejected("This token may not read your account. Give it the scopes api and write_repository.");
    const user = response.ok ? ((await response.json().catch(() => null)) as { id?: number; username?: string; name?: string; commit_email?: string | null } | null) : null;
    if (!user?.username) throw new GitHostRejected(response.ok ? `${host} does not answer like GitLab.` : `${host} answered ${response.status}.`);
    // Not there on an old GitLab, which leaves its scopes and expiry unknown.
    const self = await get("/personal_access_tokens/self").catch(() => null);
    const about = self?.ok ? ((await self.json().catch(() => null)) as { scopes?: string[]; expires_at?: string | null } | null) : null;
    const expiresAt = Date.parse(about?.expires_at ?? "");
    const lacks = (scope: string) => about?.scopes !== undefined && !about.scopes.includes(scope);
    return {
      kind: "gitlab",
      host,
      login: user.username,
      name: oneLine(user.name || user.username),
      email: oneLine(user.commit_email || `${user.id}-${user.username}@users.noreply.${host.replace(/:\d+$/, "")}`),
      expiresAt: Number.isNaN(expiresAt) ? null : expiresAt,
      checkedAt: Date.now(),
      // The api scope covers git too.
      warning: !lacks("api") ? null : lacks("write_repository") ? "VMs cannot push or open merge requests with this token. Give it the scopes api and write_repository." : "VMs cannot open merge requests with this token. Give it the scope api.",
    };
  }

  private async bitbucketAccount(typed: string, token: string): Promise<GitHostAccount> {
    const email = typed.trim();
    if (!/^[^\s:<>"]+@[^\s:<>"]+$/.test(email)) throw new GitHostRejected("Enter the email address of your Atlassian account.");
    const headers = bitbucketHeaders(email, token);
    const response = await this.request("Bitbucket", `${bitbucketApi}/user`, headers);
    if (response.status === 401) throw new GitHostRejected("Bitbucket rejected that email address and token.");
    if (response.status === 403) throw new GitHostRejected(`This token lacks a scope: ${missingScopes(await response.json().catch(() => null)) || "read:user:bitbucket"}.`);
    if (!response.ok) throw new GitHostRejected(`Bitbucket answered ${response.status}.`);
    const user = (await response.json()) as { nickname?: string; display_name?: string };
    const repositories = await this.request("Bitbucket", `${bitbucketApi}/user/workspaces`, headers).catch(() => null);
    return {
      kind: "bitbucket",
      host: "bitbucket.org",
      login: user.nickname || email,
      name: oneLine(user.display_name || user.nickname || email),
      email,
      // Bitbucket does not say.
      expiresAt: null,
      checkedAt: Date.now(),
      warning: repositories?.status === 403 ? "This token cannot list your repositories. Give it the scope read:workspace:bitbucket." : null,
    };
  }

  private async gitlabProjects(host: string, token: string) {
    const names: string[] = [];
    // Counted here: a server that names the same next page again would be asked for ever.
    for (let page = 1; page <= maxPages; page++) {
      const response = await this.request(host, `https://${host}/api/v4/projects?membership=true&archived=false&simple=true&order_by=last_activity_at&per_page=100&page=${page}`, gitlabHeaders(token));
      if (!response.ok) break;
      names.push(...((await response.json()) as { path_with_namespace: string }[]).map((project) => project.path_with_namespace));
      if (!response.headers.get("x-next-page")) break;
    }
    return names;
  }

  /** Bitbucket lists repositories only by workspace. */
  private async bitbucketRepositories(email: string, token: string) {
    const headers = bitbucketHeaders(email, token);
    const response = await this.request("Bitbucket", `${bitbucketApi}/user/workspaces?pagelen=100`, headers);
    if (!response.ok) return [];
    const { values } = (await response.json()) as { values: { workspace: { slug: string } }[] };
    const lists = await Promise.all(
      values.map(async ({ workspace }) => {
        const names: string[] = [];
        for (let page = 1; page <= maxPages; page++) {
          const query = new URLSearchParams({ role: "member", sort: "-updated_on", pagelen: "100", page: String(page), fields: "next,values.full_name" });
          const listed = await this.request("Bitbucket", `${bitbucketApi}/repositories/${encodeURIComponent(workspace.slug)}?${query}`, headers).catch(() => null);
          if (!listed?.ok) break;
          const { values, next } = (await listed.json()) as { values: { full_name: string }[]; next?: string };
          names.push(...values.map((repository) => repository.full_name));
          if (!next) break;
        }
        return names;
      }),
    );
    return lists.flat();
  }
}

const gitlabHeaders = (token: string | undefined): Record<string, string> => (token ? { authorization: `Bearer ${token}` } : {});
const bitbucketHeaders = (email: string | undefined, token: string | undefined): Record<string, string> => (email && token ? { authorization: `Basic ${Buffer.from(`${email}:${token}`).toString("base64")}` } : {});

/** What T3 is told about a repository on `kind`, from its URL. Null for a host whose service is not known. */
export function hostRepository(url: string, kind: GitHostKind | "github" | null) {
  if (kind !== "gitlab" && kind !== "bitbucket") return null;
  const { host, hostname, port, pathname } = new URL(normalizeRemote(url, () => kind));
  const nameWithOwner = pathname.slice(1).replace(/\/+$/, "").replace(/\.git$/, "");
  const page = `https://${host}/${nameWithOwner}`;
  // T3 clones these over SSH by default, and VM Bridge turns that back into HTTPS. SSH has no place for the web port.
  return { provider: kind, nameWithOwner, url: page, sshUrl: port ? `${page}.git` : `git@${hostname}:${nameWithOwner}.git` };
}
