import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { connect, createServer, type AddressInfo } from "node:net";
import { join } from "node:path";

const names = ["gitlab.com", "git.example.com", "bitbucket.org", "api.bitbucket.org", "github.com"];

interface Account {
  token: string;
  /** Bitbucket's API signs in with it beside the token. */
  email?: string;
  scopes?: string[];
  /** `group/project` paths the token reaches. */
  repositories: string[];
}

/**
 * gitlab.com, a self-managed GitLab at git.example.com and Bitbucket Cloud, on this computer: their APIs as far as VM
 * Bridge uses them, and the repositories in `dir` served by git itself, over HTTPS, to whoever has the right token.
 * `fetch` reaches them from here and `gitConfig` from a VM. github.com answers too, with no repositories.
 */
export function fakeGitHosts(dir: string) {
  mkdirSync(dir, { recursive: true });
  const cert = mkdtempSync(join(dir, "cert-"));
  const made = Bun.spawnSync(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=fake", "-addext", `subjectAltName=${names.map((name) => `DNS:${name}`).join()}`, "-keyout", `${cert}/key`, "-out", `${cert}/cert`]);
  if (!made.success) throw new Error(made.stderr.toString());
  const accounts: Record<string, Account> = {};
  /** Every request, with the token it brought: "gitlab.com GET /api/v4/user glpat-one". */
  const seen: string[] = [];

  const json = (value: unknown, headers?: Record<string, string>) => Response.json(value, { headers });
  const file = (host: string, path: string, name: string) => {
    const shown = Bun.spawnSync(["git", "-C", `${dir}/${host}/${path}.git`, "show", `HEAD:${name}`]);
    return shown.success ? new Response(shown.stdout) : new Response("{}", { status: 404 });
  };

  /** Anyone may read what is public, and is told a private project is not there. */
  const reads = (account: Account | undefined, project: string) => project.startsWith("public/") || account?.repositories.includes(project);

  function gitlab(host: string, url: URL, account: Account | undefined) {
    const path = url.pathname.replace("/api/v4", "");
    const [, id = "", name] = /^\/projects\/([^/]+)(?:\/repository\/files\/([^/]+)\/raw)?$/.exec(path) ?? [];
    const project = decodeURIComponent(id);
    if (project) return !reads(account, project) ? new Response("{}", { status: 404 }) : name ? file(host, project, decodeURIComponent(name)) : json({ path_with_namespace: project, web_url: `https://${host}/${project}`, http_url_to_repo: `https://${host}/${project}.git`, ssh_url_to_repo: `git@${host}:${project}.git` });
    if (!account) return new Response("{}", { status: 401 });
    if (path === "/user") return json({ id: 7, username: "mona", name: "Mona Example", commit_email: `mona@${host}` });
    if (path === "/personal_access_tokens/self") return json({ scopes: account.scopes ?? ["api", "write_repository"], expires_at: "2027-06-01" });
    if (path === "/projects") {
      // Two pages, as GitLab splits them.
      const page = Number(url.searchParams.get("page"));
      const [one, ...rest] = account.repositories;
      return json((page === 1 ? [one] : rest).map((path_with_namespace) => ({ path_with_namespace })), { "x-next-page": page === 1 && rest.length ? "2" : "" });
    }
    return new Response("{}", { status: 404 });
  }

  function bitbucket(url: URL, account: Account | undefined) {
    const path = url.pathname.replace("/2.0", "");
    if (path === "/user") return account ? json({ nickname: "mona", display_name: "Mona Example" }) : new Response("", { status: 401 });
    if (path === "/user/workspaces") return json({ values: [{ workspace: { slug: "acme" } }] });
    if (path === "/repositories/acme") return json({ values: (account?.repositories ?? []).map((full_name) => ({ full_name })) });
    const [, project = "", name] = /^\/repositories\/([^/]+\/[^/]+)(?:\/src\/HEAD\/(.+))?$/.exec(path) ?? [];
    if (!reads(account, project)) return new Response("{}", { status: 404 });
    return name ? file("bitbucket.org", project, name) : json({ full_name: project });
  }

  async function git(host: string, url: URL, request: Request, allowed: boolean) {
    if (!allowed) return new Response("Sign in.", { status: 401, headers: { "www-authenticate": 'Basic realm="git"' } });
    const backend = Bun.spawn(["git", "http-backend"], {
      stdin: await request.bytes(),
      env: {
        PATH: "/usr/bin:/bin",
        GIT_PROJECT_ROOT: `${dir}/${host}`,
        GIT_HTTP_EXPORT_ALL: "1",
        PATH_INFO: url.pathname,
        QUERY_STRING: url.search.slice(1),
        REQUEST_METHOD: request.method,
        REMOTE_USER: "mona",
        CONTENT_TYPE: request.headers.get("content-type") ?? "",
        HTTP_CONTENT_ENCODING: request.headers.get("content-encoding") ?? "",
        GIT_PROTOCOL: request.headers.get("git-protocol") ?? "",
      },
    });
    const answer = Buffer.from(await new Response(backend.stdout).arrayBuffer());
    const end = answer.indexOf("\r\n\r\n");
    const headers = new Headers(answer.subarray(0, end).toString().split("\r\n").map((line) => line.split(": ") as [string, string]));
    return new Response(answer.subarray(end + 4), { status: Number(headers.get("status")?.split(" ")[0] ?? 200), headers });
  }

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    tls: { cert: Bun.file(`${cert}/cert`), key: Bun.file(`${cert}/key`) },
    async fetch(request) {
      const url = new URL(request.url);
      const host = request.headers.get("host")!.replace(/:\d+$/, "");
      const [scheme, value = ""] = (request.headers.get("authorization") ?? "").split(" ");
      // glab brings a token in GitLab's own header.
      const [user, password] = scheme === "Basic" ? atob(value).split(":") : ["", value || request.headers.get("private-token")];
      seen.push(`${host} ${request.method} ${url.pathname} ${password || "-"}`);
      const known = accounts[host === "api.bitbucket.org" ? "bitbucket.org" : host];
      const account = known && password === known.token ? known : undefined;
      if (host === "api.bitbucket.org") return bitbucket(url, account && user === account.email ? account : undefined);
      if (url.pathname.startsWith("/api/v4/")) return gitlab(host, url, account);
      const repository = /^\/(.+)\.git\//.exec(url.pathname)?.[1] ?? "";
      const rightUser = host !== "bitbucket.org" || user === "x-bitbucket-api-token-auth";
      return git(host, url, request, Boolean(rightUser ? reads(account, repository) : reads(undefined, repository)));
    },
  });
  /** Takes git's connections to every host to the server above. */
  const proxy = createServer((socket) => {
    socket.on("error", () => {});
    socket.once("data", () => {
      const upstream = connect(server.port!, "127.0.0.1", () => {
        socket.write("HTTP/1.1 200 OK\r\n\r\n");
        socket.pipe(upstream).pipe(socket);
      });
      upstream.on("error", () => socket.destroy());
    });
  }).listen(0, "127.0.0.1");
  const proxyUrl = () => `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;

  return {
    accounts,
    seen,
    cert: `${cert}/cert`,
    proxyUrl,
    gitConfig: () => `[http]\n\tproxy = ${proxyUrl()}\n\tsslCAInfo = ${cert}/cert\n`,
    /** Takes the place of `fetch`, passing on what is for none of these hosts. */
    fetch(next: typeof fetch): typeof fetch {
      const faked = async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (!names.includes(url.hostname)) return next(input, init);
        const target = `https://127.0.0.1:${server.port}${url.pathname}${url.search}`;
        return next(target, { ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), host: url.host }, tls: { rejectUnauthorized: false } } as RequestInit);
      };
      return Object.assign(faked, { preconnect: next.preconnect });
    },
    /** Makes a repository with one commit on `main` and an empty branch `dev`. */
    repository(host: string, path: string, files: Record<string, string> = { "README.md": "hello\n" }) {
      const bare = `${dir}/${host}/${path}.git`;
      const work = mkdtempSync(join(dir, "work-"));
      for (const [name, text] of Object.entries(files)) writeFileSync(join(work, name), text);
      const script = `git init -q --bare -b main "$1" && git -C "$1" config http.receivepack true && cd "$2" && git init -q -b main && git add . && git -c user.name=t -c user.email=t@t commit -qm first && git push -q "$1" main main:dev`;
      const run = Bun.spawnSync(["sh", "-c", script, "sh", bare, work]);
      if (!run.success) throw new Error(run.stderr.toString());
    },
    log: (host: string, path: string, branch: string) => Bun.spawnSync(["git", "-C", `${dir}/${host}/${path}.git`, "log", "--format=%an <%ae> %s", branch]).stdout.toString().trim().split("\n"),
    stop() {
      void server.stop(true);
      proxy.close();
    },
  };
}
