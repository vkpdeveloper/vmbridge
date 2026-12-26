/**
 * The part of the skills script (see skills.ts) that lists VM Bridge's MCP servers in each agent's own config. It runs
 * on the VM with plain Node and defines `syncMcp(root, servers, previous)`. `previous` and what it returns hold, for
 * each agent, the address VM Bridge wrote under each name.
 *
 * An entry is VM Bridge's while it still has that address, or already the one wanted. Any other entry of the same name
 * is the user's and wins. What else is in an entry of VM Bridge's stays on an update, such as a server turned off or a
 * tool allowed for good on the VM. A file that cannot be read for sure is left as it is, and so is what was noted of it.
 */
export const mcpScript = String.raw`
const own = (object, key) => (Object.hasOwn(object, key) ? object[key] : undefined);
const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

// Null when there is no file. A link to nothing throws, as it is not VM Bridge's to fill.
const readConfig = (path) => (exists(path) ? readFileSync(path, "utf8") : null);

// The file holds a token, so only its user can read it. A link stays a link: the file it leads to is replaced.
function writeConfig(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  const target = exists(path) ? realpathSync(path) : path;
  const temp = target + ".vmbridge-" + randomUUID();
  try {
    writeFileSync(temp, text, { mode: 0o600 });
    renameSync(temp, target);
  } finally {
    rmSync(temp, { force: true });
  }
}

// Claude Code's lock for its file, as in edit-json.ts: a folder beside it that counts as left behind after ten seconds.
function locked(path, change) {
  const lock = path + ".lock";
  mkdirSync(dirname(path), { recursive: true });
  for (const started = Date.now(); ; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)) {
    try {
      mkdirSync(lock);
      break;
    } catch (error) {
      if (error.code !== "EEXIST" || Date.now() - started > 20_000) throw error;
    }
    try {
      if (Date.now() - statSync(lock).mtimeMs > 10_000) rmdirSync(lock);
    } catch {}
  }
  try {
    return change();
  } finally {
    rmdirSync(lock);
  }
}

// Changes the servers in one JSON file, kept under "key" by name.
function editJsonServers(path, state, key, servers, before, entry) {
  const list = state[key] ?? {};
  if (!isObject(list)) throw new Error("Not a list of servers");
  const old = JSON.stringify(state);
  const urls = Object.fromEntries(servers.map(({ name, url }) => [name, url]));
  const ours = (name) => {
    const url = own(list, name)?.url;
    return url !== undefined && (url === own(before, name) || url === own(urls, name));
  };
  for (const name of Object.keys(before)) if (!Object.hasOwn(urls, name) && ours(name)) delete list[name];
  const written = {};
  for (const server of servers) {
    if (Object.hasOwn(list, server.name) && !ours(server.name)) continue;
    list[server.name] = { ...own(list, server.name), ...entry(server) };
    written[server.name] = server.url;
  }
  if (servers.length) state[key] = list;
  if (JSON.stringify(state) !== old) writeConfig(path, JSON.stringify(state, null, 2) + "\n");
  return written;
}

const bearer = ({ token }) => "Bearer " + token;
const httpEntry = (server) => ({ type: "http", url: server.url, headers: { Authorization: bearer(server) } });

// Claude Code, Droid and Pi share one format.
const mcpServersFile = (path, entry) => (servers, before) =>
  locked(path, () => {
    const state = JSON.parse(readConfig(path) ?? "{}");
    if (!isObject(state)) throw new Error("Not a settings file");
    return editJsonServers(path, state, "mcpServers", servers, before, entry);
  });

// JSON with comments and trailing commas, which OpenCode takes in all its files.
function parseJsonc(text) {
  let comments = false;
  const plain = text.replace(/"(?:[^"\\]|\\.)*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (part) => {
    if (part[0] === '"') return part;
    comments = true;
    return " ";
  });
  const state = JSON.parse(plain.replace(/"(?:[^"\\]|\\.)*"|,(?=\s*[}\]])/g, (part) => (part === "," ? "" : part)));
  if (!isObject(state) || !isObject(state.mcp ?? {}) || !isObject(state.mcp?.servers ?? {})) throw new Error("Not a settings file");
  return { state, comments };
}

// OpenCode 1 and 2 both merge opencode.json with opencode.jsonc, and both take the entries of version 1. Only version 1
// reads config.json. Version 2 keeps its own entries in "servers", so a server cannot have that name, nor "timeout".
// Writing a file would lose its comments, so the entries go in one without any.
const openCodeFiles = (dir) => (servers, before) => {
  const files = ["opencode.json", "opencode.jsonc", "config.json"].map((name) => {
    const text = readConfig(join(dir, name));
    return { path: join(dir, name), ...parseJsonc(text ?? "{}") };
  });
  const [main, second] = files;
  const holds = (file) => Object.keys(before).some((name) => own(file.state.mcp ?? {}, name)?.url === before[name]);
  // Where they are already, so that no server is in both files.
  const file = [main, second].find(holds) ?? (main.comments ? second : main);
  if (file.comments) throw new Error("It has comments");
  const taken = (name) =>
    ["servers", "timeout"].includes(name) ||
    files.some(({ state }) => Object.hasOwn(state.mcp?.servers ?? {}, name)) ||
    files.some((other) => other !== file && Object.hasOwn(other.state.mcp ?? {}, name));
  return editJsonServers(file.path, file.state, "mcp", servers.filter(({ name }) => !taken(name)), before, (server) => ({
    type: "remote",
    url: server.url,
    headers: { Authorization: bearer(server) },
    // The key is in the header. Without this, OpenCode answers a refusal with a sign-in in the browser.
    oauth: false,
  }));
};

// Splits a TOML file into its table headers and its keys, each with its full path and where it starts and ends.
// Nothing else is read, so every other byte can stay. Throws at anything it does not know.
function scanToml(text) {
  const items = [];
  let at = 0;
  let table = [];
  const fail = () => {
    throw new Error("Not TOML");
  };
  const match = (pattern) => {
    pattern.lastIndex = at;
    const found = pattern.exec(text);
    if (found) at = pattern.lastIndex;
    return found?.[0];
  };
  const string = () => match(/"""(?:[^\\]|\\[\s\S])*?"""+|'''[\s\S]*?'''+|"(?!"")(?:[^"\\\n]|\\.)*"|'(?!'')[^'\n]*'/y) ?? fail();
  const keyPath = () => {
    const path = [];
    do {
      match(/[ \t]*/y);
      const quoted = text[at] === '"' || text[at] === "'";
      const part = quoted ? string() : (match(/[A-Za-z0-9_-]+/y) ?? fail());
      path.push(part[0] === '"' ? JSON.parse(part) : quoted ? part.slice(1, -1) : part);
      match(/[ \t]*/y);
    } while (match(/\./y));
    return path;
  };
  const endLine = () => match(/[ \t]*(?:#[^\n]*)?\r?(?:\n|$)/y) ?? fail();
  while (at < text.length) {
    if (match(/[ \t]*(?:#[^\n]*)?\r?\n|[ \t]*(?:#[^\n]*)?$/y) !== undefined) continue;
    const start = at;
    match(/[ \t]*/y);
    const open = match(/\[\[?/y);
    if (open) {
      table = keyPath();
      if (!match(open === "[[" ? /\]\]/y : /\]/y)) fail();
      endLine();
      items.push({ header: open, table, path: table, start, end: at });
      continue;
    }
    const key = keyPath();
    if (!match(/=[ \t]*/y)) fail();
    const from = at;
    for (let depth = 0; at < text.length; ) {
      const next = text[at];
      if (next === '"' || next === "'") string();
      else if (!depth && (next === "\n" || next === "#")) break;
      else if (next === "#") match(/[^\n]*/y);
      else {
        if (next === "[" || next === "{") depth++;
        if (next === "]" || next === "}") depth--;
        if (depth < 0) fail();
        at++;
      }
      if (at === text.length && depth) fail();
    }
    const value = text.slice(from, at).trim();
    if (!value) fail();
    endLine();
    items.push({ table, path: [...table, ...key], value, start, end: at });
  }
  return items;
}

const tomlText = (value) => {
  if (value?.[0] === "'") return value.slice(1, -1);
  try {
    return JSON.parse(value);
  } catch {}
};

// Codex and Grok Build keep a table for each server and rewrite the file themselves, so each table is found by its name
// every time. "headers" is what the agent calls the headers: a value in the table, or a table of its own once Grok wrote it.
const tomlFile = (path, headers) => (servers, before) => {
  const old = readConfig(path) ?? "";
  let text = old;
  const urls = Object.fromEntries(servers.map(({ name, url }) => [name, url]));
  const about = (name) => scanToml(text).filter(({ path }) => path[0] === "mcp_servers" && path[1] === name);
  // Tables cannot be added to one written as a value.
  if (scanToml(text).some(({ path, header }) => path[0] === "mcp_servers" && path.length === 1 && header !== "[")) throw new Error("Not in tables");
  const ours = (name, items) => {
    const url = tomlText(items.find(({ path }) => path.length === 3 && path[2] === "url")?.value);
    // A server written another way than in tables of its own is the user's.
    const inTables = items.every(({ table }) => table[0] === "mcp_servers" && table[1] === name);
    return inTables && url !== undefined && (url === own(before, name) || url === own(urls, name));
  };
  // From the last one, so those before it stay where they are. A table takes along the empty line above it.
  const cut = (items) => {
    for (const { header, start, end } of items.toReversed()) {
      const above = header ? (text.slice(0, start).match(/\n(\r?\n)$/)?.[1].length ?? 0) : 0;
      text = text.slice(0, start - above) + text.slice(end);
    }
  };
  const written = {};
  for (const name of Object.keys(before)) {
    const items = about(name);
    // With every table below it: Codex refuses its whole config over one that is left without an address.
    if (!Object.hasOwn(urls, name) && ours(name, items)) cut(items);
  }
  for (const server of servers) {
    const items = about(server.name);
    const authorization = JSON.stringify(bearer(server));
    const lines = "url = " + JSON.stringify(server.url) + "\n" + headers + " = { Authorization = " + authorization + " }\n";
    if (!items.length) {
      if (text && !text.endsWith("\n")) text += "\n";
      text += (text ? "\n" : "") + "[mcp_servers." + server.name + "]\n" + lines;
    } else if (!ours(server.name, items)) continue;
    else {
      const url = items.find(({ path }) => path.length === 3 && path[2] === "url");
      const sent = items.filter(({ path }) => path[2] === headers);
      if (tomlText(url.value) !== server.url || !sent.some(({ value }) => value?.includes(authorization))) {
        cut(sent);
        const { start, end } = about(server.name).find(({ path }) => path.length === 3 && path[2] === "url");
        text = text.slice(0, start) + lines + text.slice(end);
      }
    }
    written[server.name] = server.url;
  }
  if (text !== old) writeConfig(path, text);
  return written;
};

function syncMcp(root, servers, previous) {
  const claude = process.env.CLAUDE_CONFIG_DIR || homedir();
  const codex = tomlFile(join(process.env.CODEX_HOME || join(homedir(), ".codex"), "config.toml"), "http_headers");
  const agents = {
    claude: mcpServersFile(join(claude, ".claude.json"), httpEntry),
    // Codex merges a repository's own entry of the same name into this one, and refuses its whole config when that one is
    // a command. So here the names are VM Bridge's own.
    codex: (list, before) => codex(list.map((server) => ({ ...server, name: "vb-" + server.name })), before),
    opencode: openCodeFiles(join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "opencode")),
    droid: mcpServersFile(join(root, "droid", ".factory", "mcp.json"), (server) => ({ ...httpEntry(server), oauth: false })),
    grok: tomlFile(join(root, "grok", "config.toml"), "headers"),
    pi: mcpServersFile(join(root, "pi", "mcp.json"), httpEntry),
  };
  const managed = {};
  for (const [agent, sync] of Object.entries(agents)) {
    const before = previous[agent] ?? {};
    if (!servers.length && !Object.keys(before).length) continue;
    try {
      managed[agent] = sync(servers, before);
    } catch {
      // One file VM Bridge cannot edit must not keep the other agents from their servers. What it wrote there before
      // stays noted, so a later sync can still update or remove it.
      managed[agent] = before;
    }
  }
  return managed;
}
`;
