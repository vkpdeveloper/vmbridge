import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { McpTransport } from "@vmbridge/contracts";

/** An MCP server found in the settings of an agent on this machine. */
export interface FoundMcpServer {
  id: string;
  name: string;
  from: string[];
  /**
   * As the settings have it, with `${NAME}` or `${NAME:-default}` where they name a variable. A plain `${` in a value
   * is written `${:-$}{`, so it is not taken for one. `fillMcpServer` turns both into the real text.
   */
  transport: McpTransport;
  /** Variables it names that this machine's environment lacks and that have no default. */
  needs: string[];
}

type Env = Record<string, string | undefined>;
type Settings = Record<string, unknown>;
/** Turns a value as an app writes it into one with `${NAME}` variables. It throws on what only that app can fill in. */
type ReadText = (text: string) => string;

const isRecord = (value: unknown): value is Settings => typeof value === "object" && value !== null && !Array.isArray(value);

/** VM Bridge's own settings hold its password and encryption key, so no MCP server gets them from here. */
const fromEnv = (env: Env, name: string) => (name.startsWith("VMBRIDGE_") ? undefined : env[name]);

/** The transport with `value` called for each variable in it. */
function replaceVariables(transport: McpTransport, value: (name: string, fallback?: string) => string): McpTransport {
  const replace = (text: string) =>
    text.replace(/\$\{([A-Za-z_]\w*)?(?::-([^}]*))?\}/g, (_, name?: string, fallback?: string) => (name ? value(name, fallback) : (fallback ?? "")));
  const replaceAll = (texts: Record<string, string>) => Object.fromEntries(Object.entries(texts).map(([key, text]) => [key, replace(text)]));
  return transport.type === "command"
    ? { type: "command", command: replace(transport.command), args: transport.args.map(replace), env: replaceAll(transport.env) }
    : { type: transport.type, url: replace(transport.url), headers: replaceAll(transport.headers) };
}

/** Codex and Claude Desktop have no variables in their values. */
const literal: ReadText = (text) => text.replaceAll("${", () => "${:-$}{");

function variable(name: string) {
  if (!/^[A-Za-z_]\w*$/.test(name)) throw new Error("Not a variable name");
  return `\${${name}}`;
}

/** Replaces what `pattern` finds, and keeps the text around it as it is. */
function readVariables(text: string, pattern: RegExp, replace: (match: RegExpExecArray) => string) {
  let result = "";
  let end = 0;
  for (const match of text.matchAll(pattern)) {
    result += literal(text.slice(end, match.index)) + replace(match);
    end = match.index + match[0].length;
  }
  return result + literal(text.slice(end));
}

const claudeText: ReadText = (text) => readVariables(text, /\$\{[A-Za-z_]\w*(?::-[^}]*)?\}/g, (match) => match[0]);

/** Cursor and VS Code. Others, such as `${input:key}` and `${workspaceFolder}`, mean something only in the editor. */
const editorText = (home: string): ReadText => (text) =>
  readVariables(text, /\$\{([^}]*)\}/g, ([, name = ""]) => {
    if (name === "userHome") return literal(home);
    if (name === "pathSeparator" || name === "/") return "/";
    if (!name.startsWith("env:")) throw new Error("Only the editor knows this value");
    return variable(name.slice(4));
  });

const openCodeText: ReadText = (text) =>
  readVariables(text, /\{(env|file):([^}]+)\}/g, ([, kind, name = ""]) => {
    if (kind === "file") throw new Error("The value is in another file");
    return variable(name);
  });

function readString(value: unknown, read: ReadText) {
  if (typeof value !== "string" || !value) throw new Error("Not a text");
  return read(value);
}

function readList(value: unknown, read: ReadText) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error("Not a list");
  return value.map((item: unknown) => {
    if (typeof item !== "string") throw new Error("Not a text");
    return read(item);
  });
}

/** VS Code also allows numbers, and null for a variable that is not set. */
function readValues(value: unknown, read: ReadText): Record<string, string> {
  if (value === undefined || value === null) return {};
  if (!isRecord(value)) throw new Error("Not a list of values");
  const values: [string, string][] = [];
  for (const [key, item] of Object.entries(value)) {
    if (item === null) continue;
    if (typeof item !== "string" && typeof item !== "number") throw new Error("Not a text");
    values.push([key, read(String(item))]);
  }
  return Object.fromEntries(values);
}

/** A path from the folder the program starts in, also as a variable's default, such as `${CLAUDE_PROJECT_DIR:-.}/server.js`. */
const relativePath = /^(\$\{\w+:-)?\.\.?([/}]|$)/;

/** VM Bridge starts programs in its own folder, so one that needs another folder would not find its files. */
function program(command: string, args: string[], env: Record<string, string>): McpTransport {
  const found = !command.includes("/") || command.startsWith("/") || command.startsWith("${");
  if (!found || [command, ...args].some((text) => relativePath.test(text))) throw new Error("It needs a folder to start in");
  return { type: "command", command, args, env };
}

function remote(type: "http" | "sse", url: string, headers: Record<string, string>): McpTransport {
  // VS Code also connects to sockets, as `unix:///path`.
  if (!/^(https?:\/\/|\$\{\w)/i.test(url)) throw new Error("Not a web address");
  return { type, url, headers };
}

/** An entry of `mcpServers`, which Claude, Cursor and VS Code (as `servers`) write almost the same way. */
const readStandard = (read: ReadText) => (settings: Settings) => {
  const type = settings.type ?? (settings.url === undefined ? "stdio" : "http");
  if (type === "stdio") return program(readString(settings.command, read), readList(settings.args, read), readValues(settings.env, read));
  if (type !== "http" && type !== "streamable-http" && type !== "sse") throw new Error("Unknown type");
  return remote(type === "sse" ? "sse" : "http", readString(settings.url, read), readValues(settings.headers, read));
};

function readCodex(settings: Settings) {
  // Run on another machine, or signed in with the ChatGPT account Codex uses.
  if ((settings.environment_id ?? "local") !== "local" || (settings.auth ?? "oauth") !== "oauth") throw new Error("Only Codex can reach it");
  if (settings.command !== undefined) {
    const passed: Record<string, string> = {};
    for (const item of Array.isArray(settings.env_vars) ? settings.env_vars : []) {
      const name: unknown = isRecord(item) && item.source !== "remote" ? item.name : item;
      if (typeof name !== "string") throw new Error("Not a variable name");
      passed[name] = variable(name);
    }
    return program(readString(settings.command, literal), readList(settings.args, literal), { ...passed, ...readValues(settings.env, literal) });
  }
  const token = settings.bearer_token_env_var;
  return remote("http", readString(settings.url, literal), {
    ...readValues(settings.http_headers, literal),
    ...readValues(settings.env_http_headers, variable),
    ...(token === undefined ? {} : { Authorization: `Bearer ${readString(token, variable)}` }),
  });
}

function readOpenCode(settings: Settings) {
  if (settings.type === "remote") return remote("http", readString(settings.url, openCodeText), readValues(settings.headers, openCodeText));
  if (settings.type !== "local") throw new Error("Unknown type");
  const [command, ...args] = readList(settings.command, openCodeText);
  if (!command) throw new Error("No command");
  return program(command, args, readValues(settings.environment, openCodeText));
}

/**
 * Settings a transport has no place for: a folder to start in, a file with more variables, a sandbox the user wants
 * around the program, and a command that makes the headers. Without them the server would fail or run less safely.
 */
const unsupported = ["cwd", "envFile", "sandboxEnabled", "headersHelper", "http_headers_helper"];

/** An address VM Bridge itself puts in the settings of a VM's agents, found when VM Bridge runs on such a VM. */
const ownAddress = /^http:\/\/127\.0\.0\.1:21\d{3}\/mcp\//;

/** The same for the same settings, whatever order an app writes them in. */
function serverId(name: string, transport: McpTransport) {
  const text = JSON.stringify([name, transport], (_, value: unknown) => (isRecord(value) ? Object.fromEntries(Object.entries(value).sort()) : value));
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

/** A missing or broken file counts as empty, so the other apps' servers are still found. */
function load(path: string, parse: (text: string) => unknown = Bun.JSONC.parse): Settings {
  try {
    const settings = parse(readFileSync(path, "utf8"));
    return isRecord(settings) ? settings : {};
  } catch {
    return {};
  }
}

const thisMachine = () => ({ home: homedir(), env: process.env as Env, platform: process.platform as string });

/** The MCP servers set up for the user's agents on this machine. `machine` replaces where to look, for tests. */
export function localMcpServers(machine = thisMachine()): FoundMcpServer[] {
  const { home, env, platform } = machine;
  const config = env.XDG_CONFIG_HOME || join(home, ".config");
  /** Where desktop apps keep their settings. */
  const appData = platform === "darwin" ? join(home, "Library", "Application Support") : config;
  const found = new Map<string, FoundMcpServer>();

  const add = (app: string, servers: unknown, read: (settings: Settings) => McpTransport) => {
    if (!isRecord(servers)) return;
    for (const [key, settings] of Object.entries(servers)) {
      if (!key || !isRecord(settings) || settings.disabled === true || settings.enabled === false) continue;
      if (unsupported.some((setting) => settings[setting])) continue;
      let transport: McpTransport;
      try {
        transport = read(settings);
      } catch {
        continue;
      }
      if (transport.type !== "command" && ownAddress.test(transport.url)) continue;
      const name = key.replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 40);
      const id = serverId(name, transport);
      const same = found.get(id);
      if (same) {
        if (!same.from.includes(app)) same.from.push(app);
        continue;
      }
      const needs = new Set<string>();
      replaceVariables(transport, (variableName, fallback) => {
        if (fallback === undefined && fromEnv(env, variableName) === undefined) needs.add(variableName);
        return "";
      });
      found.set(id, { id, name, from: [app], transport, needs: [...needs] });
    }
  };

  const claude = load(join(env.CLAUDE_CONFIG_DIR || home, ".claude.json"));
  const readClaude = readStandard(claudeText);
  add("Claude Code", claude.mcpServers, readClaude);
  // `claude mcp add` saves a server for the current project only, unless told otherwise.
  for (const [folder, project] of Object.entries(isRecord(claude.projects) ? claude.projects : {})) {
    if (!isRecord(project) || !isRecord(project.mcpServers)) continue;
    const disabled = Array.isArray(project.disabledMcpServers) ? project.disabledMcpServers : [];
    const servers = Object.entries(project.mcpServers).filter(([name]) => !disabled.includes(name));
    add("Claude Code", Object.fromEntries(servers), (settings) => {
      const transport = readClaude(settings);
      // Claude Code starts these in the project, so `node server.js` works there and nowhere else.
      if (transport.type === "command" && transport.args.some((arg) => arg && existsSync(join(folder, arg)))) throw new Error("It needs the project's folder");
      return transport;
    });
  }

  add("Claude Desktop", load(join(appData, "Claude", "claude_desktop_config.json")).mcpServers, readStandard(literal));
  add("Cursor", load(join(home, ".cursor", "mcp.json")).mcpServers, readStandard(editorText(home)));
  add("VS Code", load(join(appData, "Code", "User", "mcp.json")).servers, readStandard(editorText(home)));
  add("Codex", load(join(env.CODEX_HOME || join(home, ".codex"), "config.toml"), Bun.TOML.parse).mcp_servers, readCodex);

  // OpenCode joins its files, a later one winning, so one file can turn off a server another one has.
  const openCode: Record<string, Settings> = {};
  for (const file of ["config.json", "opencode.json", "opencode.jsonc"]) {
    const { mcp } = load(join(config, "opencode", file));
    if (!isRecord(mcp)) continue;
    // OpenCode 2 has the servers in `mcp.servers`, OpenCode 1 in `mcp` itself.
    const servers = { ...mcp, ...(isRecord(mcp.servers) ? mcp.servers : {}) };
    for (const [name, settings] of Object.entries(servers)) {
      if (isRecord(settings)) openCode[name] = { ...openCode[name], ...settings };
    }
  }
  add("OpenCode", openCode, readOpenCode);

  return [...found.values()];
}

/**
 * The transport with its variables filled in, from `values` first and then this machine's environment. It throws when
 * one has no value, as a key saved half empty would only fail later.
 */
export function fillMcpServer(found: FoundMcpServer, values: Record<string, string>, env: Env = process.env): McpTransport {
  return replaceVariables(found.transport, (name, fallback) => {
    const value = values[name] ?? fromEnv(env, name) ?? fallback;
    if (value === undefined) throw new Error(`${name} has no value.`);
    return value;
  });
}
