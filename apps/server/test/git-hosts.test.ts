import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GitHostAccount, Overview, RepoRule } from "@vmbridge/contracts";
import { Admin, type AdminDeps } from "../src/admin.ts";
import { openBridge } from "../src/bridge.ts";
import { openSocket } from "../src/bun/socket.ts";
import { openDatabase } from "../src/bun/sqlite.ts";
import { GitHosts, type GitHostLogin } from "../src/git-hosts.ts";
import { Clones } from "../src/gateway/clones.ts";
import { normalizeRemote, RemoteBranches, repoKey, repoUrl, repositoryIdentity } from "../src/gateway/repos.ts";
import { Rpc } from "../src/gateway/rpc.ts";
import { mayHold, ownVm } from "../src/placement.ts";
import { repoEnvVars, Secrets } from "../src/settings.ts";
import { hostGitConfig, hostSignIns } from "../src/vm/git-hosts.ts";
import { credentialsFingerprint } from "../src/vm/runtime.ts";
import { saveCheckout } from "../src/vm/saved-checkout.ts";
import { fakeGitHosts } from "./fake-git-hosts.ts";
import { testEncryption } from "./key.ts";
import { localVms } from "./local-vms.ts";

const gitlab = "glpat-the-gitlab-token";
const own = "glpat-the-self-managed-token";
const bitbucket = "ATATT-the-bitbucket-token";
const email = "mona@example.com";

const realFetch = globalThis.fetch;
let dir: string;
let hosts: ReturnType<typeof fakeGitHosts>;
let fetches: ReturnType<typeof spyOn<typeof globalThis, "fetch">>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vmbridge-hosts-"));
  hosts = fakeGitHosts(join(dir, "hosts"));
  hosts.accounts["gitlab.com"] = { token: gitlab, repositories: ["group/sub/app", "group/tool", "gitlab/app"] };
  hosts.accounts["git.example.com"] = { token: own, repositories: ["team/site"] };
  hosts.accounts["bitbucket.org"] = { token: bitbucket, email, repositories: ["acme/web"] };
  fetches = spyOn(globalThis, "fetch").mockImplementation(hosts.fetch(realFetch));
});
afterEach(() => {
  fetches.mockRestore();
  hosts.stop();
  rmSync(dir, { recursive: true, force: true });
});

describe("a repository's name", () => {
  test("is owner/name on GitHub and host/path elsewhere, however its address is written", () => {
    const same = (key: string, ...spellings: string[]) => expect(spellings.map((spelling) => repoKey(spelling))).toEqual(spellings.map(() => key));
    same("acme/app", "acme/app", "github.com/acme/app", "https://github.com/acme/app.git", "git@github.com:acme/app.git");
    same("gitlab.com/group/sub/app", "gitlab.com/group/sub/app", "https://gitlab.com/group/sub/app", "https://gitlab.com/group/sub/app.git/", "git@gitlab.com:group/sub/app.git", "ssh://git@altssh.gitlab.com:443/group/sub/app.git", "https://gitlab.com/group/sub/app/-/tree/main");
    same("bitbucket.org/acme/web", "https://bitbucket.org/acme/web/src/main/", "git@bitbucket.org:acme/web.git");
    // One folder deep, it is still not a GitHub owner and name.
    same("git.example.com:8443/app", "https://git.example.com:8443/app.git", "git.example.com:8443/app");
    // Every name is taken back as it is, or a saved rule could not be saved again.
    for (const url of ["https://[2606:4700:4700::1111]/app.git", "https://[2606:4700:4700::1111]:8443/team/app", "https://git.example.com./app"]) {
      expect(repoKey(url)).toBeString();
      expect(repoKey(repoKey(url)!)).toBe(repoKey(url)!);
    }
    // As copied from a page of a connected GitLab whose address does not say so. Elsewhere that can be the repository's own path.
    expect(repoKey("https://git.example.com/team/site/-/tree/main", () => "gitlab")).toBe("git.example.com/team/site");
    expect(normalizeRemote("https://code.example.com/team/-/app.git")).toBe("https://code.example.com/team/-/app.git");
    same("code.example.com/team/-/app", "https://code.example.com/team/-/app.git");
    expect(["acme/app", "gitlab.com/group/sub/app"].map(repoUrl)).toEqual(["https://github.com/acme/app.git", "https://gitlab.com/group/sub/app.git"]);
  });

  test("is refused for an address VMs must not clone", () => {
    for (const bad of ["http://gitlab.com/a/b", "https://127.0.0.1/a/b", "10.0.0.4/a/b", "git@localhost:a/b.git", "ssh://git@192.168.1.9/a/b", "https://user:pass@gitlab.com/a/b", "gitlab.com/group", "app"]) {
      expect(repoKey(bad)).toBeUndefined();
    }
    expect(() => normalizeRemote("git@10.0.0.4:a/b.git")).toThrow("public");
  });

  test("gives T3 the same identity as its own server, with a GitLab subgroup", () => {
    expect(repositoryIdentity({ url: "https://gitlab.com/Group/sub/App.git" }, "/projects/p/App")).toMatchObject({ canonicalKey: "gitlab.com/group/sub/app", provider: "gitlab", owner: "Group", name: "App", displayName: "Group/sub/App", webUrl: "https://gitlab.com/Group/sub/App" });
    expect(repositoryIdentity({ url: "https://git.example.com/team/site.git" }, "/x")).not.toHaveProperty("provider");
    expect(repositoryIdentity({ url: "https://git.example.com/team/site.git" }, "/x", "gitlab")).toMatchObject({ provider: "gitlab", owner: "team", name: "site" });
  });

  test("lets a VM with limited internet access reach its own host", () => {
    const rules: RepoRule[] = ["gitlab.com/group/app", "acme/app"].map((repo) => ({ repo, provider: null, size: null, limitInternet: { hosts: ["api.example.com"] } }));
    const reached = (url: string) => ownVm(rules, url)!.internet!.hosts;
    expect(reached("https://gitlab.com/Group/app.git")).toEqual(expect.arrayContaining(["gitlab.com", "registry.npmjs.org", "api.example.com"]));
    expect(reached("https://github.com/acme/app")).not.toContain("gitlab.com");
  });
});

describe("accounts", () => {
  const setup = () => {
    const db = openDatabase(":memory:");
    return { db, hosts: new GitHosts(new Secrets(db, testEncryption)) };
  };

  test("list a GitLab's repositories even when it names the same next page for ever", async () => {
    const { hosts: accounts } = setup();
    await accounts.connect({ kind: "gitlab", host: "git.example.com", email: "", token: own });
    let asked = 0;
    // Ends by itself in the end, so that without a limit this fails rather than hangs.
    globalThis.fetch = (async () => Response.json([{ path_with_namespace: "team/site" }], { headers: { "x-next-page": ++asked < 50 ? "1" : "" } })) as unknown as typeof fetch;
    expect(await accounts.repositories()).toContain("git.example.com/team/site");
    expect(asked).toBe(10);
  });

  test("are checked with their host, saved encrypted, replaced in place and removed", async () => {
    const { db, hosts: accounts } = setup();
    const connected = await accounts.connect({ kind: "gitlab", host: "https://gitlab.com/", email: "", token: gitlab });
    expect(connected).toMatchObject({ kind: "gitlab", host: "gitlab.com", login: "mona", email: "mona@gitlab.com", expiresAt: Date.parse("2027-06-01"), warning: null });
    await accounts.connect({ kind: "bitbucket", host: "", email, token: bitbucket });
    await accounts.connect({ kind: "gitlab", host: "git.example.com", email: "", token: own });
    expect(JSON.stringify(db.all("SELECT * FROM secrets")) + JSON.stringify(db.all("SELECT * FROM settings"))).not.toMatch(/glpat|ATATT|mona/);
    expect(JSON.stringify(accounts.list())).not.toMatch(/glpat|ATATT/);

    await expect(accounts.connect({ kind: "gitlab", host: "gitlab.com", email: "", token: "wrong" })).rejects.toThrow("GitLab rejected that token.");
    await expect(accounts.connect({ kind: "bitbucket", host: "", email: "other@example.com", token: bitbucket })).rejects.toThrow("Bitbucket rejected");
    expect(accounts.token("gitlab.com")).toBe(gitlab);
    // A new token without the email address keeps the saved one, and takes the old one's place.
    hosts.accounts["bitbucket.org"]!.token = "ATATT-new";
    await accounts.connect({ kind: "bitbucket", host: "", email: "", token: "ATATT-new" });
    expect(accounts.list().map(({ host }) => host)).toEqual(["gitlab.com", "bitbucket.org", "git.example.com"]);
    expect(await accounts.repositories()).toEqual(["gitlab.com/group/sub/app", "gitlab.com/group/tool", "gitlab.com/gitlab/app", "bitbucket.org/acme/web", "git.example.com/team/site"]);
    accounts.remove("gitlab.com");
    expect(accounts.token("gitlab.com")).toBeUndefined();
    // Each token went to its own host only.
    expect(hosts.seen.filter((line) => line.includes(gitlab) && !line.startsWith("gitlab.com ")).concat(hosts.seen.filter((line) => line.includes(own) && !line.startsWith("git.example.com ")))).toEqual([]);
  });

  test("disconnected while a new token is checked stay disconnected", async () => {
    const { hosts: accounts } = setup();
    const connect = () => accounts.connect({ kind: "gitlab", host: "gitlab.com", email: "", token: gitlab });
    await connect();
    const replacing = connect();
    accounts.remove("gitlab.com");
    await expect(replacing).rejects.toThrow("changed during the check");
    expect(accounts.list()).toEqual([]);
  });

  test("say what a token with too few scopes cannot do", async () => {
    const { hosts: accounts } = setup();
    hosts.accounts["gitlab.com"]!.scopes = ["read_user", "write_repository"];
    expect((await accounts.connect({ kind: "gitlab", host: "", email: "", token: gitlab })).warning).toBe("VMs cannot open merge requests with this token. Give it the scope api.");
  });

  test("are never looked for on a private address, nor is a token sent after a redirect", async () => {
    const { hosts: accounts } = setup();
    const connect = (host: string) => accounts.connect({ kind: "gitlab", host, email: "", token: gitlab });
    accounts.resolve = async (host) => (host === "inside.example.com" ? ["203.0.113.7", "10.0.0.4"] : ["203.0.113.8"]);
    fetches.mockClear();
    for (const host of ["127.0.0.1", "192.168.1.4:8443", "localhost", "gitlab", "inside.example.com"]) await expect(connect(host)).rejects.toThrow("public");
    for (const host of ["http://git.example.com", "git.example.com/gitlab", "user:pass@git.example.com", "[::1]", 'git".example.com']) await expect(connect(host)).rejects.toThrow("HTTPS");
    expect(fetches).not.toHaveBeenCalled();
    fetches.mockImplementation((async () => new Response("", { status: 302, headers: { location: "https://evil.example.com/" } })) as unknown as typeof fetch);
    await expect(connect("git.example.com")).rejects.toThrow("answered 302");
    expect(fetches).toHaveBeenCalledTimes(1);
    // What a host says of itself cannot add to a VM's git config.
    fetches.mockImplementation((async () => Response.json({ id: 1, username: "mona", name: 'Mona"\n[core]\n\tsshCommand = x' })) as unknown as typeof fetch);
    expect((await connect("git.example.com")).name).toBe('Mona" [core] sshCommand = x');
  });
});

test("commits are by the host's account, whether its repository was cloned over HTTPS or SSH", async () => {
  const vm = (text: string) => text.replaceAll("/workspace", dir);
  const logins: GitHostLogin[] = [{ kind: "gitlab", host: "gitlab.com", login: "mona", name: "Mona", email: "mona@gitlab.com", token: gitlab }];
  for (const [path, text] of Object.entries(hostSignIns(logins).files)) await Bun.write(vm(path), vm(text));
  writeFileSync(join(dir, ".gitconfig"), vm(`[user]\n\temail = someone@else.example\n${hostGitConfig(logins).join("\n")}\n`));
  const git = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd: dir, env: { PATH: "/usr/bin:/bin", HOME: dir } }).stdout.toString().trim();
  git("init", "-q");
  git("remote", "add", "origin", "https://example.com/other.git");
  const author = (url: string) => (git("remote", "set-url", "origin", url), git("config", "user.email"));
  expect(author("https://example.com/other.git")).toBe("someone@else.example");
  for (const url of ["https://gitlab.com/group/app.git", "git@gitlab.com:group/sub/app.git", "ssh://git@gitlab.com/group/app.git"]) expect(`${url} ${author(url)}`).toBe(`${url} mona@gitlab.com`);
});

/** A VM Bridge whose VMs are folders here. Git on them reaches the fake hosts, with the config its setup includes. */
function bridge() {
  const vms = localVms(join(dir, "vms"));
  for (const id of ["machine1", "machine2", "machine3"]) {
    mkdirSync(vms.home(id), { recursive: true });
    writeFileSync(join(vms.home(id), ".gitconfig"), `${hosts.gitConfig()}[include]\n\tpath = ${vms.home(id)}/workspace/.vmbridge/gitconfig\n`);
    // There already, so nothing downloads it.
    const glab = join(vms.home(id), "workspace/.vmbridge/glab/bin/glab");
    mkdirSync(join(glab, ".."), { recursive: true });
    writeFileSync(glab, '#!/bin/sh\n[ "$1" = --version ] && echo "glab 1.141.0 (test)" || cat "$GLAB_CONFIG_DIR/config.yml"\n', { mode: 0o755 });
  }
  const parts = openBridge({
    db: openDatabase(":memory:"),
    key: () => ({ key: new Uint8Array(32).fill(7), location: "the test", created: false }),
    passwords: {} as never,
    openSocket,
    prepare: ({ migrated, markMigrated }) => void (migrated || markMigrated()),
  });
  const { fleet, hub, settings, store, secrets, traffic } = parts;
  fleet.driver = () => vms.driver;
  settings.set("providers", ["boxd"]);
  settings.set("defaultProvider", "boxd");
  settings.set("t3Version", "1.0.0");
  const admin = new Admin({ ...parts, network: { allows: () => true }, auth: { authenticated: () => true }, store, version: "0", updates: { status: () => null, automatic: null, temporaryAddress: false } } as unknown as AdminDeps);
  const dashboard = async <T>(method: string, path: string, body?: object) => {
    const response = await admin.fetch(new Request(`https://bridge.test/admin/api${path}`, { method, headers: { "content-type": "application/json", "sec-fetch-site": "same-origin" }, body: body && JSON.stringify(body) }), { address: "127.0.0.1", secure: true });
    return { status: response.status, value: (await response.json()) as T };
  };
  const clones = new Clones(hub);
  const branches = new RemoteBranches((repository) => fleet.githubToken(repository), undefined, fleet.gitHosts);
  const rpc = new Rpc(hub, clones, branches, traffic, () => false);
  /** Asks as a T3 client does, and answers the value, or the error T3 shows. */
  const t3 = async (tag: string, payload: object) => {
    const sent: { exit?: { _tag: string; value?: unknown; cause?: unknown } }[] = [];
    await rpc.handle({ send: (message: never) => void sent.push(message), cancels: new Map() } as never, { _tag: "Request", id: 1, tag, payload } as never);
    const exit = sent.find((message) => message.exit)?.exit;
    return exit?._tag === "Success" ? exit.value : exit;
  };
  const connect = async () => {
    await dashboard("PUT", "/git-hosts", { kind: "gitlab", host: "gitlab.com", token: gitlab });
    await dashboard("PUT", "/git-hosts", { kind: "gitlab", host: "git.example.com", token: own });
    await dashboard("PUT", "/git-hosts", { kind: "bitbucket", email, token: bitbucket });
  };
  const place = (url: string) => fleet.place(clones.add(url).id);
  /** A file on a VM, or null. The VMs are machine1, machine2 and so on, in the order they were made. */
  const file = (machine: number, path: string) => {
    const at = join(vms.home(`machine${machine}`), "workspace", path);
    return existsSync(at) ? readFileSync(at, "utf8") : null;
  };
  /** Runs a command on a VM as its agents do. */
  const run = async (machine: number, command: string, cwd = "workspace") => {
    const home = vms.home(`machine${machine}`);
    const child = Bun.spawn(["bash", "-c", `. ${home}/workspace/.vmbridge/env\n(${command}) 2>&1`], { cwd: join(home, cwd), env: { PATH: "/usr/bin:/bin", HOME: home }, stdout: "pipe" });
    return child.stdout.text();
  };
  const stop = async () => {
    await clones.settle();
    fleet.close();
    vms.stop();
  };
  return { ...parts, vms, dashboard, t3, connect, place, clones, file, run, stop, secrets };
}

const onLinux = test.skipIf(process.platform !== "linux");

describe("on a VM", () => {
  let b: ReturnType<typeof bridge>;
  beforeEach(() => {
    b = bridge();
    hosts.repository("gitlab.com", "group/sub/app", { "README.md": "app\n", "vb-init.sh": "true\n" });
    hosts.repository("gitlab.com", "group/tool");
    hosts.repository("git.example.com", "team/site");
    hosts.repository("bitbucket.org", "acme/web");
    hosts.repository("gitlab.com", "public/docs");
    hosts.repository("gitlab.com", "gitlab/app");
  });
  afterEach(() => b.stop());

  onLinux("git clones, fetches and pushes with the token of the repository's host, which no other host or VM gets", async () => {
    await b.connect();
    // As T3 clones it: over SSH, which VMs cannot.
    const vmId = await b.place("git@gitlab.com:group/sub/app.git");
    expect(b.file(1, "app/README.md")).toBe("app\n");
    const pushed = await b.run(1, "git switch -q -c topic && git commit -q --allow-empty -m 'From the VM' && git push -q origin topic && git fetch origin && git remote -v", "workspace/app");
    expect(pushed).toContain("https://gitlab.com/group/sub/app.git (push)");
    expect(hosts.log("gitlab.com", "group/sub/app", "topic")[0]).toBe("Mona Example <mona@gitlab.com> From the VM");
    // An agent's remote for another host gets nothing, not even with that host connected here.
    expect(await b.run(1, "git ls-remote https://git.example.com/team/site.git")).toContain("could not read Username");
    expect(hosts.seen.filter((line) => line.startsWith("git.example.com") && line.includes("site.git"))).toEqual(["git.example.com GET /team/site.git/info/refs -"]);

    const workspace = join(b.vms.home("machine1"), "workspace");
    const holding = (text: string) => Bun.spawnSync(["grep", "-rl", text, workspace]).stdout.toString().trim().split("\n").filter(Boolean).map((path) => path.slice(workspace.length + 1)).sort();
    expect(holding(gitlab)).toEqual([".vmbridge/git-hosts/credentials", ".vmbridge/git-hosts/glab/config.yml"]);
    expect([...holding(own), ...holding(bitbucket)]).toEqual([]);
    // Nothing T3 has in its environment changed, so it goes on.
    expect(b.fleet.behind(b.store.vm(vmId)!)).toBe(false);
    expect(JSON.stringify(b.traffic.recent)).not.toMatch(/glpat|ATATT/);
    expect(b.store.given(vmId)).toMatchObject([{ kind: "gitlab", name: "gitlab.com" }]);
  });

  onLinux("a VM loses the token with the host's last repository, and every VM once the account is disconnected", async () => {
    await b.connect();
    const vmId = await b.place("https://git.example.com/team/site.git");
    await b.place("https://gitlab.com/group/tool");
    const held = () => b.file(1, ".vmbridge/git-hosts/credentials")?.split("\n").filter(Boolean).map((line) => line.split("\t")[0]);
    expect(held()).toEqual(["gitlab.com", "git.example.com"]);
    // For the VM's user alone, or glab refuses its file.
    const mode = (path: string) => statSync(join(b.vms.home("machine1"), "workspace/.vmbridge/git-hosts", path)).mode & 0o777;
    expect([mode("credentials"), mode("glab/config.yml")]).toEqual([0o600, 0o600]);
    const login = (host: string, token: string) => ({ token, user: "mona", api_host: host, api_protocol: "https", git_protocol: "https" });
    expect(JSON.parse(await b.run(1, "glab"))).toMatchObject({ host: "gitlab.com", hosts: { "gitlab.com": login("gitlab.com", gitlab), "git.example.com": login("git.example.com", own) } });
    b.store.deleteProject(b.clones.find("https://git.example.com/team/site")!.id);
    await b.fleet.renewGitHubTokens();
    expect(held()).toEqual(["gitlab.com"]);
    await b.dashboard("DELETE", "/git-hosts", { host: "gitlab.com" });
    await b.fleet.shareCredentials();
    expect([b.file(1, ".vmbridge/git-hosts/credentials"), b.file(1, ".vmbridge/github-bin/glab")]).toEqual([null, null]);
    expect(await b.run(1, "git fetch origin", "workspace/tool")).toContain("could not read Username");
    // It still had it once, so the user is told to revoke it.
    expect(b.store.given(vmId).map(({ kind, name }) => `${kind} ${name}`).sort()).toEqual(["gitlab git.example.com", "gitlab gitlab.com"]);
  });

  onLinux("a token whose write was cut short is gone from the VM with the next look", async () => {
    await b.connect();
    await b.place("https://bitbucket.org/acme/web");
    const held = () => b.file(1, ".vmbridge/git-hosts/credentials")!.trim().split("\n").map((line) => line.split("\t")[0]);
    // A file where a folder goes, so the write fails once the token is there.
    const inTheWay = join(b.vms.home("machine1"), "workspace/.vmbridge/git-hosts/glab");
    rmSync(inTheWay, { recursive: true, force: true });
    writeFileSync(inTheWay, "");
    // As T3 clones it: the VM gets the repository only once that worked.
    await b.t3("projectClone.start", { projectId: "tool", remoteUrl: "https://gitlab.com/group/tool" });
    await b.clones.settle();
    expect(b.clones.list()).toMatchObject([{ phase: "failed", error: expect.stringContaining("Writing git tokens failed") }]);
    expect(held()).toEqual(["gitlab.com", "bitbucket.org"]);
    rmSync(inTheWay);
    await b.fleet.renewGitHubTokens();
    expect(held()).toEqual(["bitbucket.org"]);
  });

  onLinux("an account disconnected while a VM is being prepared leaves no token there", async () => {
    await b.dashboard("PUT", "/git-hosts", { kind: "gitlab", host: "gitlab.com", token: gitlab });
    const vmId = await b.place("https://gitlab.com/group/tool");
    await b.fleet.sleep(vmId);
    const { driver } = b.vms;
    const [preparing, go] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const wake: typeof driver.wake = async (vm) => {
      const box = await driver.wake(vm);
      const run = box.run.bind(box);
      box.run = (async (command: string, options?: { stdin?: string }) => {
        if (options?.stdin?.includes("setup.sh")) {
          preparing.resolve();
          await go.promise;
        }
        return run(command, options);
      }) as typeof box.run;
      return box;
    };
    b.fleet.driver = () => ({ ...driver, wake });
    const waking = b.fleet.ensure(vmId);
    await preparing.promise;
    await b.dashboard("DELETE", "/git-hosts", { host: "gitlab.com" });
    go.resolve();
    await waking;
    await b.fleet.renewGitHubTokens();
    expect([b.file(1, ".vmbridge/git-hosts/credentials"), b.file(1, ".vmbridge/github-bin/glab")]).toEqual([null, null]);
  });

  onLinux("a VM that VM Bridge picks a provider for has Bitbucket's account from its first wake too", async () => {
    await b.connect();
    b.settings.set("providers", ["boxd", "daytona"]);
    b.settings.set("pickVms", true);
    await b.place("https://bitbucket.org/acme/web");
    expect(b.file(1, "web/README.md")).toBe("hello\n");
    expect(b.file(1, ".vmbridge/env")).toContain("export T3CODE_BITBUCKET_API_TOKEN=");
  });

  onLinux("T3 finds Bitbucket's account in its environment from its first start, on VMs with a repository there only", async () => {
    await b.connect();
    const vmId = await b.place("https://bitbucket.org/acme/web");
    expect(b.file(1, "web/README.md")).toBe("hello\n");
    expect(b.file(1, ".vmbridge/env")).toContain(`export T3CODE_BITBUCKET_EMAIL='${email}'\nexport T3CODE_BITBUCKET_API_TOKEN='${bitbucket}'`);
    expect(b.fleet.behind(b.store.vm(vmId)!)).toBe(false);
    // A new token needs T3 to start again, while git and glab read GitLab's on each run.
    const [gitlabLogin, bitbucketLogin] = [b.fleet.gitHosts.logins()[0]!, b.fleet.gitHosts.logins()[2]!];
    const fingerprint = (gitHosts?: GitHostLogin[]) => credentialsFingerprint({ gitHosts }, testEncryption);
    expect(fingerprint([gitlabLogin])).toBe(fingerprint());
    expect(fingerprint([bitbucketLogin])).not.toBe(fingerprint());
    expect(fingerprint([{ ...bitbucketLogin, token: "new" }])).not.toBe(fingerprint([bitbucketLogin]));
    hosts.accounts["bitbucket.org"]!.token = "ATATT-new";
    await b.dashboard("PUT", "/git-hosts", { kind: "bitbucket", email, token: "ATATT-new" });
    await b.hub.credentialsChanged();
    expect(b.file(1, ".vmbridge/env")).toContain("export T3CODE_BITBUCKET_API_TOKEN='ATATT-new'");
    expect(b.file(1, ".vmbridge/git-hosts/credentials")).toBe("bitbucket.org\tx-bitbucket-api-token-auth\tATATT-new\n");
  });

  onLinux("a repository kept separate gets its host's token only when its rule allows it, and never GitHub's", async () => {
    await b.connect();
    b.secrets.set("github.token", "ghp_saved");
    b.settings.set("github", { login: "octocat", name: null, avatarUrl: "", profileUrl: "", email: "1+octocat@users.noreply.github.com", scopes: null, expiresAt: null, checkedAt: 0 });
    const rule = (github: boolean) => b.dashboard<RepoRule[]>("PUT", "/repo-rules", { rules: [{ repo: "https://gitlab.com/group/sub/app.git", provider: null, size: null, separate: { github, agent: null } }] });
    expect((await rule(false)).value).toMatchObject([{ repo: "gitlab.com/group/sub/app" }]);
    await expect(b.place("https://gitlab.com/group/sub/app")).rejects.toThrow("without the GitLab token");
    expect(b.file(1, ".vmbridge/git-hosts/credentials")).toBeNull();
    await rule(true);
    await b.place("https://gitlab.com/group/sub/app");
    expect(b.file(1, "app/README.md")).toBe("app\n");
    expect(b.file(1, ".vmbridge/env")).not.toContain("ghp_saved");
    expect(b.file(1, ".vmbridge/git-credentials")).toBeNull();
    // Another repository goes elsewhere.
    await b.place("https://gitlab.com/public/docs");
    expect([b.file(1, "docs/README.md"), b.file(2, "docs/README.md")]).toEqual([null, "hello\n"]);
  });

  onLinux("a public repository needs no account, and a private one says which to connect", async () => {
    await b.place("https://gitlab.com/public/docs");
    expect(b.file(1, "docs/README.md")).toBe("hello\n");
    expect(b.file(1, ".vmbridge/git-hosts/credentials")).toBeNull();
    await expect(b.place("https://bitbucket.org/acme/web")).rejects.toThrow("Check Bitbucket access in the VM Bridge dashboard.");
  });

  onLinux("T3 clients find, look up and clone repositories on these hosts, and see a sleeping project's branches", async () => {
    type Provider = { kind: string; status: string; installHint: string; auth: { status: string; host: object; accounts?: { host: string }[] } };
    const providers = async () => ((await b.t3("server.discoverSourceControl", {})) as { sourceControlProviders: Provider[] }).sourceControlProviders;
    const lookup = (provider: string, repository: string) => b.t3("sourceControl.lookupRepository", { provider, repository });
    expect((await providers()).map(({ kind, status }) => `${kind} ${status}`)).toEqual(["github missing", "gitlab missing", "bitbucket missing"]);
    expect(await lookup("gitlab", "public/docs")).toMatchObject({ url: "https://gitlab.com/public/docs" });
    expect(JSON.stringify(await lookup("gitlab", "group/sub/app"))).toContain("Repository group/sub/app is private or missing. Connect GitLab in the VM Bridge dashboard.");
    await b.connect();
    const [, listed] = await providers();
    expect(listed).toMatchObject({ status: "available", auth: { status: "authenticated", host: { value: "gitlab.com" }, accounts: [{ host: "gitlab.com", account: "mona" }, { host: "git.example.com" }] } });

    expect(await lookup("gitlab", "group/sub/app")).toEqual({ provider: "gitlab", nameWithOwner: "group/sub/app", url: "https://gitlab.com/group/sub/app", sshUrl: "git@gitlab.com:group/sub/app.git" });
    expect(await lookup("gitlab", "team/site")).toMatchObject({ url: "https://git.example.com/team/site" });
    expect(await lookup("gitlab", "https://git.example.com/team/site/-/tree/main")).toMatchObject({ nameWithOwner: "team/site" });
    // A group can be called what a host is.
    expect(await lookup("gitlab", "gitlab/app")).toMatchObject({ url: "https://gitlab.com/gitlab/app" });
    expect(await lookup("bitbucket", "https://bitbucket.org/acme/web")).toMatchObject({ provider: "bitbucket", sshUrl: "git@bitbucket.org:acme/web.git" });
    const missing = JSON.stringify(await lookup("gitlab", "group/none"));
    expect(missing).toMatch(/SourceControlRepositoryError.*GitLab has no repository group\/none that this account can read/);
    expect(missing).not.toMatch(/glpat/);

    const started = (await b.t3("projectClone.start", { projectId: "site", remoteUrl: "git@git.example.com:team/site.git" })) as object;
    expect(started).toMatchObject({ remoteUrl: "https://git.example.com/team/site.git", repository: { provider: "gitlab", nameWithOwner: "team/site" } });
    await b.clones.settle();
    expect(b.clones.list()).toMatchObject([{ projectId: "site", phase: "done", error: null }]);
    expect(b.hub.catalogProject(b.store.project("site")!).repositoryIdentity).toMatchObject({ canonicalKey: "git.example.com/team/site", provider: "gitlab" });

    await b.fleet.sleep(b.store.vms()[0]!.id);
    const project = b.store.project("site")!;
    const branches = new RemoteBranches(() => undefined, undefined, b.fleet.gitHosts);
    expect((await branches.refs(project, {})).refs.map(({ name }) => name)).toEqual(["main", "origin/dev"]);
    expect(await branches.status(project, "/projects/site/site")).toMatchObject({ refName: "main", sourceControlProvider: { kind: "gitlab", baseUrl: "https://git.example.com" } });
  });

  onLinux("a snapshot holds a checkout from these hosts, and the token that cloned it nowhere", async () => {
    await b.place("https://gitlab.com/public/docs");
    const box = await b.vms.driver.connect("machine1");
    const workspace = join(b.vms.home("machine1"), "workspace");
    for (const [name, token] of [["gitlab.com/group/tool", gitlab], ["bitbucket.org/acme/web", bitbucket]] as const) {
      expect(await saveCheckout(box, { repo: name, name, script: "" }, token)).toBeNull();
      expect(b.file(1, `${name.split("/").at(-1)}/README.md`)).toBe("hello\n");
      expect(Bun.spawnSync(["grep", "-rl", token, workspace]).stdout.toString()).toBe("");
      expect(await saveCheckout(box, { repo: `${name}s`, name: `${name}s`, script: "" }, token)).toContain("Cloning the repository failed");
    }
  });

  onLinux("rules, setup scripts and variables work for them, and the picker lists them", async () => {
    await b.connect();
    expect((await b.dashboard("GET", "/git-hosts/repos")).value).toEqual(["gitlab.com/group/sub/app", "gitlab.com/group/tool", "gitlab.com/gitlab/app", "git.example.com/team/site", "bitbucket.org/acme/web"]);
    const rule = (repo: string) => ({ repo, provider: null, size: null });
    const saved = await b.dashboard<RepoRule[]>("PUT", "/repo-rules", { rules: [rule("Acme/app"), rule("https://gitlab.com/group/sub/app"), rule("https://codeberg.org/acme/lib.git")] });
    expect(saved.value.map(({ repo }) => repo)).toEqual(["Acme/app", "gitlab.com/group/sub/app", "codeberg.org/acme/lib"]);
    for (const bad of ["https://192.168.1.4/a/b.git", "http://gitlab.com/a/b"]) expect((await b.dashboard("PUT", "/repo-rules", { rules: [rule(bad)] })).status).toBe(400);

    const file = (repo: string) => b.dashboard("GET", `/repo-setup?${new URLSearchParams({ repo })}`);
    expect((await file("gitlab.com/group/sub/app")).value).toEqual({ file: "true\n", readable: true });
    expect((await file("bitbucket.org/acme/web")).value).toEqual({ file: null, readable: true });
    expect((await file("bitbucket.org/acme/gone")).value).toMatchObject({ error: expect.stringContaining("Bitbucket does not show acme/gone") });
    // No API to read it with, which the dashboard says instead of offering the file.
    expect((await file("codeberg.org/acme/lib")).value).toEqual({ file: null, readable: false });

    await b.dashboard("PUT", "/repo-env", { repo: "gitlab.com/group/sub/app", vars: { API_KEY: "for the app" } });
    await b.place("https://gitlab.com/group/sub/app.git");
    expect(b.file(1, ".vmbridge/env")).toContain("export API_KEY='for the app'");
    expect(b.store.vms()[0]!.own).toMatchObject({ repo: "gitlab.com/group/sub/app" });
    expect(b.fleet.initScript("https://gitlab.com/group/sub/app.git")).toMatchObject({ repo: "gitlab.com/group/sub/app", source: "file" });
  });

  test("names that differ only in case are two repositories on a host that may tell them apart, with nothing of each other's", async () => {
    const [one, other] = ["https://code.example.com/team/App.git", "https://code.example.com/team/app.git"];
    const rule = (repo: string, more: Partial<RepoRule> = {}) => ({ repo, provider: null, size: null, ...more });
    const save = (...rules: object[]) => b.dashboard<RepoRule[]>("PUT", "/repo-rules", { rules });
    expect((await save(rule(one, { setupScript: "true" }), rule(other))).value.map(({ repo }) => repo)).toEqual(["code.example.com/team/App", "code.example.com/team/app"]);
    await b.dashboard("PUT", "/repo-env", { repo: one, vars: { API_KEY: "one" } });
    expect([repoEnvVars(b.secrets, "code.example.com/team/App"), repoEnvVars(b.secrets, "code.example.com/team/app")]).toEqual([{ API_KEY: "one" }, {}]);
    const rules = b.settings.get("repoRules");
    expect(rules.map(({ env }) => env)).toEqual([["API_KEY"], undefined]);
    expect([mayHold(rules, one, ownVm(rules, one)), mayHold(rules, other, ownVm(rules, one))]).toEqual([true, false]);
    expect([b.fleet.initScript(one)?.script, b.fleet.initScript(other)]).toEqual(["true", null]);
    // GitHub, GitLab and Bitbucket take any spelling for the same one.
    await b.dashboard("DELETE", `/repo-env/API_KEY?${new URLSearchParams({ repo: one })}`, {});
    for (const [same, spelled] of [["acme/app", "Acme/App"], ["gitlab.com/group/app", "https://gitlab.com/Group/App"], ["bitbucket.org/acme/web", "https://bitbucket.org/Acme/Web"]]) {
      expect((await save(rule(same!), rule(spelled!))).status).toBe(400);
    }
  });

  test("T3 is told a project's host is GitLab as soon as its account is connected", async () => {
    b.clones.add("https://git.example.com/team/site.git");
    const added = b.clones.add("https://code.example.com/team/-/app.git");
    expect(added.url).toBe("https://code.example.com/team/-/app.git");
    const provider = () => (b.hub.shell().projects![0]!.repositoryIdentity as { provider?: string }).provider;
    expect(provider()).toBeUndefined();
    let told = 0;
    b.hub.on("shell", () => told++);
    await b.dashboard("PUT", "/git-hosts", { kind: "gitlab", host: "git.example.com", token: own });
    expect([provider(), told > 0]).toEqual(["gitlab", true]);
    // And its pages lead to the project.
    expect(b.clones.add("https://git.example.com/team/site/-/tree/main").url).toBe("https://git.example.com/team/site.git");
    expect((await b.dashboard<RepoRule[]>("PUT", "/repo-rules", { rules: [{ repo: "https://git.example.com/team/site/-/issues", provider: null, size: null }] })).value).toMatchObject([{ repo: "git.example.com/team/site" }]);
    await b.dashboard("DELETE", "/git-hosts", { host: "git.example.com" });
    expect(provider()).toBeUndefined();
  });

  test("the dashboard gets the accounts without their tokens", async () => {
    await b.connect();
    const list = await b.dashboard<GitHostAccount[]>("POST", "/git-hosts/check", { host: "gitlab.com" });
    expect(list.value.map(({ host }) => host)).toEqual(["gitlab.com", "git.example.com", "bitbucket.org"]);
    expect(JSON.stringify(list.value)).not.toMatch(/glpat|ATATT/);
    expect((await b.dashboard<{ error: string }>("PUT", "/git-hosts", { kind: "gitlab", host: "10.0.0.8", token: gitlab })).value.error).toContain("public HTTPS hosts only");
    const _type: Overview["gitHosts"] = list.value;
  });
});
