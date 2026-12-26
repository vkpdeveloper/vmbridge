import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CapyConnector, parseEnv } from "../src/bun/capy-connector.ts";
import { openDatabase } from "../src/bun/sqlite.ts";
import { type DispatchResult, dockTokenSecret, isDockToken } from "../src/capy.ts";
import { Secrets } from "../src/settings.ts";
import { testEncryption } from "./key.ts";

const token = `capyk_${"a".repeat(43)}.${"b".repeat(59)}`;
const connected = 'echo "[2026-12-26T00:00:00Z] connected to wss://gateway.example"';

let dir: string;
let secrets: Secrets;
let connector: CapyConnector;
/** What the stand-in `capy dock serve` runs. */
let serve: string;
let installs: number;
let calls: Record<string, string>[];
let reply: DispatchResult;
let did: string[];

/** A stand-in for Capy's program, which notes how it was started. */
async function install(home: string) {
  installs++;
  const binary = join(home, ".capy", "dock-install", "current", "bin", "capy");
  mkdirSync(dirname(binary), { recursive: true });
  writeFileSync(
    binary,
    `#!/bin/sh
echo "$*" >> "$HOME/args"
if [ "$2" = init ]; then printf %s "$CAPY_DOCK_TOKEN" > "$HOME/token"; exit 0; fi
env > "$HOME/env"
${serve}
`,
  );
  chmodSync(binary, 0o755);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vmbridge-capy-"));
  const db = openDatabase(":memory:");
  secrets = new Secrets(db, testEncryption);
  serve = `${connected}\nexec sleep 30`;
  installs = 0;
  calls = [];
  reply = { code: 0, text: '{"exists":true}' };
  did = [];
  connector = new CapyConnector({
    secrets,
    dir,
    install,
    traffic: { record: () => {} } as never,
    fleet: { emit: () => true },
    sandboxes: {
      dispatch: async (variables) => (calls.push(variables), reply),
      list: () => [],
      sleepAll: async () => void did.push("sleepAll"),
      removeAll: async () => void did.push("removeAll"),
    },
  });
});
afterEach(async () => {
  await connector.stop();
  rmSync(dir, { recursive: true, force: true });
});

async function until(ready: () => boolean) {
  const deadline = Date.now() + 10_000;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error(`Still ${JSON.stringify(connector.status())}`);
    await Bun.sleep(10);
  }
}
const reached = (state: string) => until(() => connector.status().state === state);
const home = () => join(dir, "capy");

/** Runs the script the way Capy's connector does: without arguments, with its own environment and the operation's. */
async function dispatch(variables: Record<string, string>) {
  const env = parseEnv(readFileSync(join(home(), "env"), "utf8"));
  const child = Bun.spawn([join(home(), "dispatch.sh")], { env: { ...env, ...variables }, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code, stdout: stdout.trim(), stderr: stderr.trim() };
}

test("a pasted token installs and starts the connector", async () => {
  connector.connect(token);
  await reached("running");
  expect(installs).toBe(1);
  expect(readFileSync(join(home(), "token"), "utf8")).toBe(token);
  // Other users on this machine can read arguments.
  const args = readFileSync(join(home(), "args"), "utf8");
  expect(args).toBe(`dock init --dispatch ${join(home(), "dispatch.sh")}\ndock serve\n`);
  expect(statSync(home()).mode & 0o777).toBe(0o700);
  expect(statSync(join(home(), "dispatch.sh")).mode & 0o777).toBe(0o700);
});

test("the script passes Capy's variables on and answers with the reply's exit code", async () => {
  connector.connect(token);
  await reached("running");
  await until(() => existsSync(join(home(), "env")));
  const variables = { CAPY_DOCK_OPERATION: "status", CAPY_SANDBOX_ID: "a=b c'd\"" };
  expect(await dispatch(variables)).toEqual({ code: 0, stdout: '{"exists":true}', stderr: "" });
  expect(calls).toEqual([variables]);

  reply = { code: 2, text: '{"exists":false}' };
  expect(await dispatch(variables)).toMatchObject({ code: 2, stdout: '{"exists":false}' });
  reply = { code: 1, text: "It failed.\nBadly." };
  expect(await dispatch(variables)).toEqual({ code: 1, stdout: "", stderr: "It failed.\nBadly." });
});

test("the script never says the files are gone when VM Bridge does not answer or takes it for a stranger", async () => {
  connector.connect(token);
  await reached("running");
  await until(() => existsSync(join(home(), "env")));
  reply = { code: 2, text: "" };
  expect((await dispatch({ VMBRIDGE_CAPY_KEY: "wrong" })).code).toBe(1);
  expect(calls).toEqual([]);
  await connector.stop();
  expect((await dispatch({})).code).toBe(1);
});

test("stops trying when Capy refuses the token, until it is saved again", async () => {
  serve = 'echo "[2026-12-26T00:00:00Z] This dock was revoked. Add it again in Capy." >&2\nexit 1';
  connector.connect(token);
  await reached("failed");
  expect(connector.status().error).toBe("This dock was revoked. Add it again in Capy.");
  await Bun.sleep(1_200);
  expect(readFileSync(join(home(), "args"), "utf8").match(/dock serve/g)).toHaveLength(1);

  serve = `${connected}\nexec sleep 30`;
  await install(home());
  connector.connect(token);
  await reached("running");
});

test("starts again after a crash, and installs a newer connector when Capy asks for one", async () => {
  serve = `if [ ! -f "$HOME/crashed" ]; then touch "$HOME/crashed"; echo "socket hang up"; exit 1; fi
if [ ! -f "$HOME/updated" ]; then touch "$HOME/updated"; echo "The gateway requires a newer dock connector. Run capy dock update and restart."; exit 1; fi
${connected}
exec sleep 30`;
  connector.connect(token);
  await reached("failed");
  expect(connector.status().error).toBe("socket hang up");
  await reached("running");
  expect(installs).toBe(2);
});

test("a new token puts the old one's sandboxes to sleep, and the same one restarts nothing", async () => {
  connector.connect(token);
  await reached("running");
  connector.connect(token);
  expect(connector.status().state).toBe("running");
  expect(did).toEqual([]);

  const next = token.replace("capyk_a", "capyk_c");
  connector.connect(next);
  await reached("running");
  expect(did).toEqual(["sleepAll"]);
  expect(readFileSync(join(home(), "token"), "utf8")).toBe(next);
});

test("a disconnect removes the token, the program and the sandboxes", async () => {
  connector.connect(token);
  await reached("running");
  await connector.disconnect();
  expect(connector.status().state).toBe("off");
  expect(secrets.has(dockTokenSecret)).toBe(false);
  expect(existsSync(home())).toBe(false);
  expect(did).toEqual(["removeAll"]);
});

test("a disconnect during the download ends it", async () => {
  connector = new CapyConnector({ ...(connector as unknown as { deps: ConstructorParameters<typeof CapyConnector>[0] }).deps, install: (_, signal) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")))) });
  connector.connect(token);
  await reached("installing");
  await connector.disconnect();
  await Bun.sleep(20);
  expect(connector.status()).toEqual({ state: "off", error: null, sandboxes: [] });
});

test("knows a dock token", () => {
  expect(isDockToken(token)).toBe(true);
  expect(isDockToken("capyk_short.token")).toBe(false);
});
