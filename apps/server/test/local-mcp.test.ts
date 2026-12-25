import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { mcpNamePattern } from "@vmbridge/contracts";
import { fillMcpServer, localMcpServers } from "../src/bun/local-mcp.ts";

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A home folder with these settings files. Objects are written as JSON. */
function machine(files: Record<string, unknown>, env: Record<string, string> = {}, platform = "linux") {
  const home = mkdtempSync(join(tmpdir(), "vmbridge-mcp-"));
  temps.push(home);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(home, path)), { recursive: true });
    writeFileSync(join(home, path), typeof content === "string" ? content : JSON.stringify(content));
  }
  return { home, env, platform };
}

const names = (found: { name: string }[]) => found.map((server) => server.name);

describe("each app's settings", () => {
  test("Claude Code: the user's servers and each project's", () => {
    const found = localMcpServers(
      machine(
        {
          ".claude.json": {
            mcpServers: {
              linear: { type: "http", url: "${BASE:-https://mcp.linear.app}/mcp", headers: { Authorization: "Bearer ${LINEAR_KEY}" } },
              old: { type: "sse", url: "https://old.example.com/sse" },
              alias: { type: "streamable-http", url: "https://alias.example.com" },
              helper: { type: "http", url: "https://helper.example.com", headersHelper: "/bin/token" },
              socket: { type: "ws", url: "wss://socket.example.com" },
            },
            projects: {
              "/work/app": { mcpServers: { db: { command: "npx", args: ["-y", "db", "${DB_URL}"], env: { MODE: "ro" } } } },
              "/work/off": { mcpServers: { off: { command: "npx" } }, disabledMcpServers: ["off"] },
            },
          },
        },
        { DB_URL: "postgres://" },
      ),
    );
    expect(found.map(({ name, transport, needs }) => ({ name, transport, needs }))).toEqual([
      {
        name: "linear",
        transport: { type: "http", url: "${BASE:-https://mcp.linear.app}/mcp", headers: { Authorization: "Bearer ${LINEAR_KEY}" } },
        needs: ["LINEAR_KEY"],
      },
      { name: "old", transport: { type: "sse", url: "https://old.example.com/sse", headers: {} }, needs: [] },
      { name: "alias", transport: { type: "http", url: "https://alias.example.com", headers: {} }, needs: [] },
      { name: "db", transport: { type: "command", command: "npx", args: ["-y", "db", "${DB_URL}"], env: { MODE: "ro" } }, needs: [] },
    ]);
  });

  test("Claude Desktop on macOS and Linux", () => {
    const settings = { mcpServers: { files: { command: "npx", args: ["-y", "files", "/data"] } } };
    for (const [path, platform] of [["Library/Application Support/Claude", "darwin"], [".config/Claude", "linux"]] as const) {
      const [server] = localMcpServers(machine({ [`${path}/claude_desktop_config.json`]: settings }, {}, platform));
      expect(server).toMatchObject({ name: "files", from: ["Claude Desktop"] });
    }
  });

  test("Cursor and VS Code: their own variables, and nothing only the editor can fill in", () => {
    const where = machine({
      ".cursor/mcp.json": {
        mcpServers: {
          remote: { url: "https://cursor.example.com/mcp", headers: { "X-Key": "${env:CURSOR_KEY}" } },
          home: { command: "${userHome}/bin/server" },
          workspace: { command: "python", args: ["${workspaceFolder}/server.py"] },
          file: { command: "python", envFile: "/data/.env" },
        },
      },
      ".config/Code/User/mcp.json": `{
        // VS Code allows comments.
        "servers": {
          "code": { "type": "stdio", "command": "npx", "env": { "PORT": 3000, "UNSET": null }, },
          "asks": { "type": "http", "url": "https://asks.example.com", "headers": { "Authorization": "Bearer \${input:key}" } },
          "boxed": { "command": "npx", "sandboxEnabled": true },
        },
      }`,
    });
    const found = localMcpServers(where);
    expect(names(found)).toEqual(["remote", "home", "code"]);
    expect(found[0]).toMatchObject({ transport: { type: "http", headers: { "X-Key": "${CURSOR_KEY}" } }, needs: ["CURSOR_KEY"] });
    expect(found[1]!.transport).toMatchObject({ command: `${where.home}/bin/server` });
    expect(found[2]!.transport).toMatchObject({ env: { PORT: "3000" } });
  });

  test("Codex: variables named in their own settings", () => {
    const where = machine({
      ".codex/config.toml": `
        [mcp_servers.local]
        command = "npx"
        args = ["-y", "local"]
        env_vars = ["PASSED", { name = "ALSO", source = "local" }]
        env = { FIXED = "1" }
        [mcp_servers.remote]
        url = "https://codex.example.com/mcp"
        bearer_token_env_var = "CODEX_TOKEN"
        http_headers = { "X-Team" = "core" }
        env_http_headers = { "X-Key" = "CODEX_KEY" }
        [mcp_servers.off]
        command = "npx"
        enabled = false
        [mcp_servers.folder]
        command = "npx"
        cwd = "/work/app"
        [mcp_servers.elsewhere]
        command = "npx"
        env_vars = [{ name = "FAR", source = "remote" }]
      `,
    });
    expect(localMcpServers(where).map(({ transport, needs }) => ({ transport, needs }))).toEqual([
      {
        transport: { type: "command", command: "npx", args: ["-y", "local"], env: { PASSED: "${PASSED}", ALSO: "${ALSO}", FIXED: "1" } },
        needs: ["PASSED", "ALSO"],
      },
      {
        transport: {
          type: "http",
          url: "https://codex.example.com/mcp",
          headers: { "X-Team": "core", "X-Key": "${CODEX_KEY}", Authorization: "Bearer ${CODEX_TOKEN}" },
        },
        needs: ["CODEX_KEY", "CODEX_TOKEN"],
      },
    ]);
  });

  test("OpenCode: both layouts, with a later file changing an earlier one", () => {
    const found = localMcpServers(
      machine({
        ".config/opencode/opencode.json": {
          mcp: {
            one: { type: "local", command: ["bunx", "one"], environment: { KEY: "{env:ONE_KEY}" } },
            file: { type: "remote", url: "https://file.example.com", headers: { Authorization: "{file:~/.key}" } },
            off: { type: "local", command: ["bunx", "off"] },
          },
        },
        ".config/opencode/opencode.jsonc": `{
          // OpenCode 2
          "mcp": { "off": { "enabled": false }, "timeout": { "startup": 1 }, "servers": {
            "two": { "type": "remote", "url": "https://two.example.com/mcp" },
            "disabled": { "type": "remote", "url": "https://disabled.example.com/mcp", "disabled": true },
          } },
        }`,
      }),
    );
    expect(found.map(({ name, transport }) => ({ name, transport }))).toEqual([
      { name: "one", transport: { type: "command", command: "bunx", args: ["one"], env: { KEY: "${ONE_KEY}" } } },
      { name: "two", transport: { type: "http", url: "https://two.example.com/mcp", headers: {} } },
    ]);
  });

  test("folders named in the environment are used instead of the usual ones", () => {
    const where = machine({
      "a/.claude.json": { mcpServers: { claude: { command: "a" } } },
      "b/config.toml": `[mcp_servers.codex]\ncommand = "b"`,
      "c/opencode/config.json": { mcp: { opencode: { type: "local", command: ["c"] } } },
      ".claude.json": { mcpServers: { unused: { command: "x" } } },
    });
    const env = { CLAUDE_CONFIG_DIR: join(where.home, "a"), CODEX_HOME: join(where.home, "b"), XDG_CONFIG_HOME: join(where.home, "c") };
    expect(names(localMcpServers({ ...where, env }))).toEqual(["claude", "codex", "opencode"]);
  });
});

test("a broken file or entry leaves the others", () => {
  const found = localMcpServers(
    machine({
      ".claude.json": "{ not json",
      ".codex/config.toml": "[mcp_servers",
      ".config/opencode/opencode.json": { mcp: ["not", "servers"] },
      ".cursor/mcp.json": { mcpServers: { none: null, text: "npx", args: { command: "npx", args: "-y" }, env: { command: "npx", env: { A: {} } }, good: { command: "npx" } } },
    }),
  );
  expect(names(found)).toEqual(["good"]);
});

test("programs that need a folder to start in are left out", () => {
  const where = machine({ "app/server.js": "" });
  const project = { inProject: { command: "node", args: ["server.js"] }, anywhere: { command: "node", args: ["other.js"] } };
  const mcpServers = {
    relative: { command: "bin/server" },
    argument: { command: "node", args: ["./server.js"] },
    byDefault: { command: "node", args: ["${CLAUDE_PROJECT_DIR:-.}/server.js"] },
    absolute: { command: "/usr/bin/server" },
  };
  writeFileSync(join(where.home, ".claude.json"), JSON.stringify({ mcpServers, projects: { [join(where.home, "app")]: { mcpServers: project } } }));
  expect(names(localMcpServers(where))).toEqual(["absolute", "anywhere"]);
});

test("one server in several apps is one entry, and two servers of one name are two", () => {
  const found = localMcpServers(
    machine({
      ".claude.json": {
        mcpServers: { docs: { command: "npx", args: ["docs"], env: { A: "1", B: "${KEY}" } } },
        projects: { "/one": { mcpServers: { docs: { command: "npx", args: ["other"] } } }, "/two": { mcpServers: { docs: { command: "npx", args: ["other"] } } } },
      },
      ".cursor/mcp.json": { mcpServers: { docs: { command: "npx", args: ["docs"], env: { B: "${env:KEY}", A: "1" } } } },
    }),
  );
  expect(found.map(({ name, from }) => ({ name, from }))).toEqual([
    { name: "docs", from: ["Claude Code", "Cursor"] },
    { name: "docs", from: ["Claude Code"] },
  ]);
  expect(found[0]!.id).not.toBe(found[1]!.id);
  for (const { id } of found) expect(id).toMatch(/^[0-9a-f]{16}$/);
});

test("names become ones every agent accepts", () => {
  const found = localMcpServers(machine({ ".cursor/mcp.json": { mcpServers: { "My server (é)": { command: "a" }, ["x".repeat(60)]: { command: "b" } } } }));
  expect(names(found)).toEqual(["My-server----", "x".repeat(40)]);
  for (const { name } of found) expect(name).toMatch(mcpNamePattern);
});

test("VM Bridge's own addresses are left out", () => {
  const mcpServers = {
    own: { type: "http", url: "http://127.0.0.1:21042/mcp/linear" },
    port: { type: "http", url: "http://127.0.0.1:3000/mcp/linear" },
    path: { type: "http", url: "http://127.0.0.1:21042/other" },
  };
  expect(names(localMcpServers(machine({ ".claude.json": { mcpServers } })))).toEqual(["port", "path"]);
});

describe("filling in variables", () => {
  test("given values come first, then the environment, then the default", () => {
    const env = { FROM_ENV: "env", BOTH: "env", EMPTY: "" };
    const args = ["${BOTH}", "${FROM_ENV:-default}", "${UNSET:-default}", "${EMPTY:-default}", "a-${GIVEN}-b"];
    const [server] = localMcpServers(machine({ ".claude.json": { mcpServers: { a: { command: "npx", args } } } }, env));
    expect(server!.needs).toEqual(["GIVEN"]);
    // A value that looks like a variable is not filled in again.
    expect(fillMcpServer(server!, { BOTH: "given", GIVEN: "$& ${FROM_ENV}" }, env)).toMatchObject({ args: ["given", "env", "default", "", "a-$& ${FROM_ENV}-b"] });
    expect(() => fillMcpServer(server!, {}, env)).toThrow("GIVEN has no value.");
  });

  test("a `$` that is no variable in the app's settings stays as it is", () => {
    const value = "pa$$ ${HOME} $HOME ${A:-b} $${HOME} ${";
    const env = { HOME: "/secret", KEY: "key" };
    const found = localMcpServers(
      machine(
        {
          ".codex/config.toml": `[mcp_servers.codex]\ncommand = "npx"\nenv = { V = '${value}' }`,
          ".config/opencode/opencode.json": { mcp: { opencode: { type: "local", command: ["npx"], environment: { V: `${value}{env:KEY}` } } } },
          ".claude.json": { mcpServers: { claude: { command: "npx", env: { V: "$HOME ${not a name} $${KEY}" } } } },
        },
        env,
      ),
    );
    const filled = Object.fromEntries(found.map((server) => [server.name, fillMcpServer(server, {}, env)]));
    expect(found.flatMap((server) => server.needs)).toEqual([]);
    expect(filled.codex).toMatchObject({ env: { V: value } });
    expect(filled.opencode).toMatchObject({ env: { V: `${value}key` } });
    expect(filled.claude).toMatchObject({ env: { V: "$HOME ${not a name} $key" } });
  });

  test("VM Bridge's own secrets are never handed out", () => {
    const env = { VMBRIDGE_PASSWORD: "secret" };
    const headers = { A: "${VMBRIDGE_PASSWORD}", B: "${VMBRIDGE_PASSWORD:-none}" };
    const [server] = localMcpServers(machine({ ".claude.json": { mcpServers: { a: { type: "http", url: "https://a.example.com", headers } } } }, env));
    expect(server!.needs).toEqual(["VMBRIDGE_PASSWORD"]);
    expect(() => fillMcpServer(server!, {}, env)).toThrow("VMBRIDGE_PASSWORD has no value.");
    expect(fillMcpServer(server!, { VMBRIDGE_PASSWORD: "typed" }, env)).toMatchObject({ headers: { A: "typed", B: "typed" } });
  });
});
