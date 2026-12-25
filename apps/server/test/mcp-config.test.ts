import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { applyScript, skillsFingerprint, type VmMcpServer } from "../src/vm/skills.ts";

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const server = (name: string, token = "t1", port = 21042): VmMcpServer => ({ name, url: `http://127.0.0.1:${port}/mcp/${name}`, token });

/** A VM's config files, and the script that lists MCP servers in them. */
function vm() {
  const base = mkdtempSync(join(tmpdir(), "vmbridge-mcp-"));
  temps.push(base);
  const root = join(base, "vmbridge");
  mkdirSync(root);
  writeFileSync(join(root, "skills.mjs"), applyScript);
  const env = { ...process.env, HOME: join(base, "home"), CLAUDE_CONFIG_DIR: join(root, "claude"), CODEX_HOME: join(root, "codex"), XDG_CONFIG_HOME: join(base, "config") };
  const paths = {
    claude: join(root, "claude", ".claude.json"),
    codex: join(root, "codex", "config.toml"),
    opencode: join(base, "config", "opencode", "opencode.json"),
    droid: join(root, "droid", ".factory", "mcp.json"),
    grok: join(root, "grok", "config.toml"),
    pi: join(root, "pi", "mcp.json"),
  };
  return {
    paths,
    manifest: join(root, "skills.json"),
    sync(...mcp: VmMcpServer[]) {
      const incoming = join(root, "incoming.json");
      writeFileSync(incoming, JSON.stringify({ fingerprint: "f", skills: [], instructions: [], mcp }));
      const result = Bun.spawnSync(["bun", join(root, "skills.mjs"), root, incoming], { env });
      if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    },
    write(path: string, text: string) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text);
    },
  };
}

const read = (path: string) => readFileSync(path, "utf8");
const json = (path: string) => JSON.parse(read(path));
const toml = (path: string) => Bun.TOML.parse(read(path)) as { mcp_servers?: Record<string, object> };
const headers = (token = "t1") => ({ Authorization: `Bearer ${token}` });

test("each agent gets the servers in its own format, in files only the user can read", () => {
  const { sync, paths } = vm();
  sync(server("linear"));
  const { url } = server("linear");
  expect(json(paths.claude)).toEqual({ mcpServers: { linear: { type: "http", url, headers: headers() } } });
  // A name of its own in Codex, which merges it with a repository's of the same name.
  expect(toml(paths.codex)).toEqual({ mcp_servers: { "vb-linear": { url, http_headers: headers() } } });
  expect(json(paths.opencode)).toEqual({ mcp: { linear: { type: "remote", url, headers: headers(), oauth: false } } });
  expect(json(paths.droid)).toEqual({ mcpServers: { linear: { type: "http", url, headers: headers(), oauth: false } } });
  expect(toml(paths.grok)).toEqual({ mcp_servers: { linear: { url, headers: headers() } } });
  expect(json(paths.pi)).toEqual({ mcpServers: { linear: { type: "http", url, headers: headers() } } });
  for (const path of Object.values(paths)) {
    expect(statSync(path).mode & 0o777).toBe(0o600);
    // No lock and no temporary file with the token in it.
    expect(readdirSync(dirname(path)).filter((name) => /\.lock$|vmbridge-/.test(name))).toEqual([]);
  }
});

test("without servers no file is made or touched", () => {
  const { sync, paths, write } = vm();
  sync();
  for (const path of Object.values(paths)) expect(existsSync(path)).toBe(false);
  const text = '{"mcpServers":{}, "a":1}';
  write(paths.claude, text);
  sync();
  expect(read(paths.claude)).toBe(text);
});

test("changed servers are updated, removed ones go, and the user's own stay", () => {
  const { sync, paths, write } = vm();
  const mine = { command: "mine" };
  write(paths.claude, JSON.stringify({ numStartups: 3, mcpServers: { github: mine } }));
  write(paths.droid, JSON.stringify({ mcpServers: { github: mine } }));
  write(paths.pi, JSON.stringify({ autoEnableCodemode: false, mcpServers: { github: mine } }));
  write(paths.opencode, JSON.stringify({ model: "a/b", mcp: { github: { type: "local", command: ["mine"] } } }));
  write(paths.codex, '[mcp_servers.github]\ncommand = "mine"\n');
  write(paths.grok, '[mcp_servers.github]\ncommand = "mine"\n');
  const before = Object.fromEntries(Object.values(paths).map((path) => [path, read(path)]));

  sync(server("github"), server("linear"), server("sentry"));
  sync(server("github", "t2", 9), server("linear", "t2", 9));
  for (const path of [paths.claude, paths.droid, paths.pi]) {
    expect(json(path).mcpServers).toEqual({ github: mine, linear: expect.objectContaining({ url: server("linear", "", 9).url, headers: headers("t2") }) });
  }
  expect(json(paths.opencode).mcp).toEqual({ github: { type: "local", command: ["mine"] }, linear: expect.objectContaining({ headers: headers("t2") }) });
  expect(toml(paths.codex).mcp_servers).toEqual({ github: mine, "vb-github": expect.anything(), "vb-linear": { url: server("linear", "", 9).url, http_headers: headers("t2") } });
  expect(toml(paths.grok).mcp_servers).toEqual({ github: mine, linear: { url: server("linear", "", 9).url, headers: headers("t2") } });

  sync();
  for (const path of [paths.claude, paths.droid, paths.pi, paths.opencode]) expect(json(path)).toEqual(JSON.parse(before[path]!));
  for (const path of [paths.codex, paths.grok]) expect(read(path)).toBe(before[path]!);
});

test("an entry the user pointed elsewhere on the VM is theirs from then on", () => {
  const { sync, paths, write } = vm();
  sync(server("linear"));
  for (const path of Object.values(paths)) write(path, read(path).replace(server("linear").url, "https://mcp.linear.app/mcp"));
  const theirs = Object.values(paths).map(read);
  sync(server("linear", "t2"));
  expect(Object.values(paths).map(read)).toEqual(theirs);
  sync();
  expect(Object.values(paths).map(read)).toEqual(theirs);
});

test("what the user set on one of VM Bridge's servers stays when it changes", () => {
  const { sync, paths, write } = vm();
  sync(server("linear"));
  const config = json(paths.claude);
  config.mcpServers.linear.timeout = 5;
  write(paths.claude, JSON.stringify(config));
  write(paths.opencode, read(paths.opencode).replace('"oauth": false', '"oauth": false, "enabled": false'));
  sync(server("linear", "t2"));
  expect(json(paths.claude).mcpServers.linear).toMatchObject({ timeout: 5, headers: headers("t2") });
  expect(json(paths.opencode).mcp.linear).toMatchObject({ enabled: false, headers: headers("t2") });
});

test("a file that cannot be read is left alone, the others go on, and it is cleaned up once it can be", () => {
  const { sync, paths, write, manifest } = vm();
  sync(server("linear"));
  const good = Object.fromEntries(Object.values(paths).map((path) => [path, read(path)]));
  const broken = { [paths.claude]: '{"mcpServers": {', [paths.codex]: 'model = "open\n', [paths.opencode]: "[]", [paths.pi]: '{"mcpServers": []}' };
  for (const [path, text] of Object.entries(broken)) write(path, text);
  sync(server("linear", "t2"));
  for (const [path, text] of Object.entries(broken)) expect(read(path)).toBe(text);
  expect(json(paths.droid).mcpServers.linear.headers).toEqual(headers("t2"));
  expect(json(manifest).fingerprint).toBe("f");

  for (const path of Object.keys(broken)) write(path, good[path]!);
  sync();
  for (const path of Object.values(paths)) expect(read(path)).not.toContain("linear");
});

test("a manifest from before MCP servers, or none at all, still finds VM Bridge's own entries", () => {
  const { sync, paths, manifest } = vm();
  sync(server("linear"));
  writeFileSync(manifest, JSON.stringify({ fingerprint: "old", skills: {} }));
  sync(server("linear", "t2"));
  expect(json(paths.claude).mcpServers.linear.headers).toEqual(headers("t2"));
  expect(toml(paths.codex).mcp_servers).toEqual({ "vb-linear": { url: server("linear").url, http_headers: headers("t2") } });
});

test("a config that is a link stays one, and a link to nothing is left alone", () => {
  const { sync, paths, write } = vm();
  for (const path of [paths.claude, paths.codex]) {
    const real = join(dirname(path), "real");
    write(real, path === paths.claude ? "{}" : "");
    symlinkSync("real", path);
  }
  mkdirSync(dirname(paths.grok), { recursive: true });
  symlinkSync("nowhere", paths.grok);
  sync(server("linear"));
  for (const path of [paths.claude, paths.codex]) {
    expect(lstatSync(path).isSymbolicLink()).toBe(true);
    expect(read(join(dirname(path), "real"))).toContain("Bearer t1");
  }
  expect(existsSync(join(dirname(paths.grok), "nowhere"))).toBe(false);
});

test("a lock Claude Code left behind does not stop the sync", () => {
  const { sync, paths } = vm();
  const lock = `${paths.claude}.lock`;
  mkdirSync(lock, { recursive: true });
  const old = new Date(Date.now() - 60_000);
  utimesSync(lock, old, old);
  sync(server("linear"));
  expect(json(paths.claude).mcpServers.linear.headers).toEqual(headers());
  expect(existsSync(lock)).toBe(false);
});

describe("Codex's config.toml", () => {
  test("keeps every other byte, whatever is in it", () => {
    const { sync, paths, write } = vm();
    const text = `# mine\r
model = "gpt" # [mcp_servers.vb-linear]
notes = """
[mcp_servers.vb-linear]
url = "x" \\""" """
paths = [
  "a]", # ]
  'b',
]

[projects."/a b/c.d"]
trust_level = 'trusted'
nested = { a = [1, 2], b = "}" }
[[hooks]]
at = 2026-01-01T00:00:00Z`;
    write(paths.codex, text);
    sync(server("linear"));
    expect(read(paths.codex)).toBe(`${text}\n\n[mcp_servers.vb-linear]\nurl = "${server("linear").url}"\nhttp_headers = { Authorization = "Bearer t1" }\n`);
    sync();
    expect(read(paths.codex)).toBe(`${text}\n`);
  });

  test("the user's own server wins however it is written", () => {
    const own = [
      '[mcp_servers."vb-linear"]\ncommand = "mine"\n',
      "['mcp_servers' . vb-linear]\ncommand = 'mine'\n",
      '[mcp_servers]\nvb-linear = { command = "mine" }\n',
      '[mcp_servers]\nvb-linear.command = "mine"\n',
      'mcp_servers.vb-linear.command = "mine"\n',
      '[mcp_servers.vb-linear.env]\nA = "b"\n[mcp_servers.vb-linear]\ncommand = "mine"\n',
      // No table can be added to these, so the other server is left out too.
      'mcp_servers = { vb-linear = { command = "mine" } }\n',
      "mcp_servers = {}\n",
    ];
    for (const text of own) {
      const { sync, paths, write } = vm();
      write(paths.codex, text);
      sync(server("linear"));
      expect(read(paths.codex)).toBe(text);
      sync(server("linear"), server("sentry"));
      if (text.startsWith("mcp_servers =")) expect(read(paths.codex)).toBe(text);
      else {
        expect(read(paths.codex).startsWith(text)).toBe(true);
        expect(toml(paths.codex).mcp_servers).toEqual({ "vb-linear": expect.objectContaining({}), "vb-sentry": { url: server("sentry").url, http_headers: headers() } });
      }
      sync();
      expect(read(paths.codex)).toBe(text);
    }
  });

  test("tables Codex adds to a server stay on an update and go with the server", () => {
    const { sync, paths, write } = vm();
    sync(server("linear"), server("sentry"));
    // As Codex 0.180 writes it once the user allows a tool for good and picks a model.
    const [linear, sentry] = read(paths.codex).split("\n\n") as [string, string];
    write(paths.codex, `model = "gpt"\n\n${linear}\nenabled = true\n\n[mcp_servers.vb-linear.tools.search]\napproval_mode = "approve"\n\n# the user's\n[mcp_servers.mine]\ncommand = "x"\n\n${sentry}`);
    sync(server("linear", "t2"), server("sentry", "t2"));
    expect(toml(paths.codex)).toEqual({
      model: "gpt",
      mcp_servers: {
        "vb-linear": { url: server("linear").url, http_headers: headers("t2"), enabled: true, tools: { search: { approval_mode: "approve" } } },
        mine: { command: "x" },
        "vb-sentry": { url: server("sentry").url, http_headers: headers("t2") },
      },
    } as object);
    sync();
    expect(read(paths.codex)).toBe('model = "gpt"\n\n# the user\'s\n[mcp_servers.mine]\ncommand = "x"\n');
  });
});

test("a server Grok rewrote, with its headers in a table of their own, is still updated and removed", () => {
  const { sync, paths, write } = vm();
  sync(server("linear"));
  // As Grok 1.0.116 leaves it after `grok mcp disable`.
  const rewritten = `disabled_mcp_servers = ["linear"]\n\n[mcp_servers.linear]\nurl = "${server("linear").url}"\nenabled = false\n\n[mcp_servers.linear.headers]\nAuthorization = "Bearer t1"\n`;
  write(paths.grok, rewritten);
  sync(server("linear"));
  expect(read(paths.grok)).toBe(rewritten);
  sync(server("linear", "t2"));
  expect(toml(paths.grok).mcp_servers).toEqual({ linear: { url: server("linear").url, headers: headers("t2"), enabled: false } });
  sync();
  expect(read(paths.grok)).toBe('disabled_mcp_servers = ["linear"]\n');
});

describe("OpenCode's files", () => {
  test("one with comments is never rewritten: the servers go in the other", () => {
    const { sync, paths, write } = vm();
    const text = '{\n  // mine: "https://x"\n  "mcp": { "github": { "type": "local", "command": ["mine"], }, },\n}\n';
    write(paths.opencode, text);
    sync(server("github"), server("linear"));
    expect(read(paths.opencode)).toBe(text);
    expect(Object.keys(json(`${paths.opencode}c`).mcp)).toEqual(["linear"]);
    sync();
    expect(json(`${paths.opencode}c`)).toEqual({ mcp: {} });
  });

  test("a server OpenCode 2 or 1 has in any of them is the user's", () => {
    const { sync, paths, write } = vm();
    write(`${paths.opencode}c`, JSON.stringify({ mcp: { servers: { github: { type: "remote", url: "https://x" } } } }));
    write(join(dirname(paths.opencode), "config.json"), JSON.stringify({ mcp: { sentry: { type: "remote", url: "https://x" } } }));
    sync(server("github"), server("sentry"), server("linear"), server("servers"));
    expect(Object.keys(json(paths.opencode).mcp)).toEqual(["linear"]);
  });
});

test("the fingerprint covers each server, and is the old one without any", () => {
  const skills = [{ name: "review", hash: "h" }];
  const instructions = [{ agent: "claude" as const, hash: "i" }];
  // What VM Bridge 1.1.59 gives for these.
  const old = new Bun.CryptoHasher("sha256").update('[["@claude","i"],["review","h"]]').digest("hex");
  expect(skillsFingerprint(skills, instructions)).toBe(old);
  expect(skillsFingerprint(skills, instructions, [])).toBe(old);
  const of = (...mcp: VmMcpServer[]) => skillsFingerprint(skills, instructions, mcp);
  expect(new Set([old, of(server("a")), of(server("b")), of(server("a", "t2")), of(server("a", "t1", 9))]).size).toBe(5);
  expect(of(server("a"), server("b"))).toBe(of(server("b"), server("a")));
});
