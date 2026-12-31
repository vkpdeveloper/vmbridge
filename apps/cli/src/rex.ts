import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { compiled, dataDir } from "@vmbridge/server/local";
import { notTyped } from "@vmbridge/contracts";
import { launch, repository, resume, type TerminalAgent } from "./launch.ts";
import { openShell } from "./shell.ts";
import { ask, savedSignIn, signIn } from "./sign-in.ts";
import { makeVm } from "./vms.ts";
import actions from "./rex.lua" with { type: "text" };

// Rex may run outside the shell that did setup. Pin the same directory in actions, splits and trusted restores.
const program = [process.execPath, ...(compiled ? [] : [Bun.main]), `--rex-home=${resolve(dataDir())}`];
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const base64 = (text: string) => Buffer.from(text).toString("base64");

function config(agents: TerminalAgent[]) {
  const choices = agents.map(({ kind, label }) => `{id=${JSON.stringify(kind)}, title=${JSON.stringify(label)}}`);
  return actions.replaceAll("__PROGRAM__", () => program.map((part) => JSON.stringify(part)).join(", ")).replace("__AGENTS__", choices.join(", "));
}

const begin = "-- BEGIN VM Bridge (managed by vb rex setup)";
const end = "-- END VM Bridge";

export function updateConfig(current: string, lua: string | null) {
  const at = current.indexOf(begin);
  const last = current.indexOf(end);
  const marker = (index: number, text: string) =>
    index === -1 || ((index === 0 || current[index - 1] === "\n") && /^(?:\r?\n|$)/.test(current.slice(index + text.length)));
  if (!marker(at, begin) || !marker(last, end) || at !== current.lastIndexOf(begin) || last !== current.lastIndexOf(end) || (at < 0) !== (last < 0) || last < at)
    throw new Error("The VM Bridge markers in your Rex configuration are incomplete or repeated.");
  const block = lua ? `${begin}\ndo\n${lua.trim()}\nend\n${end}\n` : "";
  if (at === -1) return current + (current && block && !current.endsWith("\n") ? "\n" : "") + block;
  return current.slice(0, at) + block + current.slice(last + end.length).replace(/^\r?\n/, "");
}

function rexCommand(args: string[]) {
  const command = Bun.which("rex", { PATH: process.env.REX_BIN_DIR }) ?? Bun.which("rex");
  if (!command) throw new Error("Install the Rex CLI first. `rex version` should show the version.");
  const result = Bun.spawnSync([command, ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  if (!result.success) throw new Error(result.stderr.toString().trim() || `rex ${args[0]} failed.`);
  return result.stdout.toString();
}

async function setup(lua: string | null) {
  const { path, exists } = JSON.parse(rexCommand(["config", "check", "--json"])) as { path: string; exists: boolean };
  const file = exists ? realpathSync(path) : path;
  const before = exists ? readFileSync(file, "utf8") : "";
  const next = updateConfig(before, lua);
  if (next !== before) {
    mkdirSync(dirname(file), { recursive: true });
    const temp = `${file}.${crypto.randomUUID()}.lua`;
    try {
      writeFileSync(temp, next, { flag: "wx", mode: exists ? statSync(file).mode : 0o600 });
      rexCommand(["config", "check", temp]);
      if (existsSync(file) !== exists || (exists && readFileSync(file, "utf8") !== before)) throw new Error("Your Rex configuration changed. Try again.");
      renameSync(temp, file);
    } finally {
      rmSync(temp, { force: true });
    }
  }
  rexCommand(["config", "reload"]);
  console.log(lua ? "Open the Rex command palette and search for VM Bridge." : "Removed VM Bridge from Rex.");

  // Only report a change Rex accepted. Removal must still work after a device is unpaired.
  const device = lua ? undefined : savedSignIn();
  if (device === null) return;
  try {
    await ask("/api/vmbridge/rex", { method: lua ? "PUT" : "DELETE", signal: AbortSignal.timeout(5_000) }, device);
  } catch (error) {
    console.error(`Could not update the Rex status in VM Bridge. ${error instanceof Error ? error.message : error} Run \`vb rex ${lua ? "setup" : "remove"}\` again to retry.`);
  }
}

function status(state: "working" | "blocked" | "done" | "error" | "clear", text = "") {
  process.stdout.write(`\x1b]7501;state=${state}:app=vmbridge${text ? ":msg=" + base64(text) : ""}\x07`);
}

/** The only command that may return on a Rex restart waits for the user before contacting a VM. */
function record(token: string | undefined, args: string[]) {
  if (!token) return;
  const argv = [...program, "rex", "restore", ...args].map(base64).join(",");
  const body = `pid=${process.pid}:time=${Math.floor(Date.now() / 1000)}:argv=${argv}:cwd=${base64(process.cwd())}`;
  process.stdout.write(`\x1b]7577;${body}:mac=${hash(body + ":" + token)}\x07`);
}

async function dormant() {
  const input = process.stdin;
  console.log("Restored. Press Enter to reconnect or Ctrl+C to leave.");
  input.setRawMode(true);
  try {
    return await new Promise<boolean>((resolve) => {
      const read = (bytes: Buffer) => {
        const keys = bytes.toString();
        if (notTyped.test(keys) || !/[\r\n\x03\x04]/.test(keys)) return;
        input.off("data", read);
        resolve(keys === "\r" || keys === "\n");
      };
      input.on("data", read);
    });
  } finally {
    input.pause();
    input.setRawMode(false);
  }
}

export async function rex(agents: TerminalAgent[], args: string[], branch?: string) {
  const [action, target, folder = "workspace"] = args;
  if (action === "config") return console.log(config(agents));
  if (action === "remove") return setup(null);
  if (action === "setup") {
    if ((await signIn()).given) throw new Error("Pair with `vb login` before setting up Rex.");
    return setup(config(agents));
  }
  const block = process.env.REX_BLOCK;
  if (!block || !process.stdin.isTTY || !process.stdout.isTTY) throw new Error("Open a Rex terminal or run `vb rex setup` first.");
  const token = process.env.OSC7577_TOKEN;
  delete process.env.OSC7577_TOKEN;
  const restoring = action === "restore";
  if (restoring && (args.length !== 5 || !args[2] || (target !== "shell" && target !== "agent")))
    throw new Error("This Rex pane has an incomplete restore command.");
  if (restoring) {
    record(token, args.slice(1));
    if (!(await dormant())) return;
  }
  const shell = restoring ? target === "shell" : action === "shell" || action === "new";
  let id = restoring ? args[2] : target;
  // A terminal restored after a different pairing or a change of origin must never connect to another project.
  const { url, given } = await signIn();
  if (given) throw new Error("Pair with `vb login` first. Rex panes cannot save a VM Bridge access token.");
  const identity = hash(JSON.stringify([url, shell ? null : (await repository()).remote]));
  if (restoring && identity !== args[4]) throw new Error("VM Bridge or the repository changed. Open a new pane.");
  status("working", "Connecting");
  try {
    if (action === "new") {
      const vm = await makeVm({});
      id = vm.id;
      try {
        rexCommand(["window", "rename", "--", vm.name]);
      } catch (error) {
        // The VM is there and billed, so its shell matters more than the tab's name.
        console.error(String(error));
      }
    }
    if (shell) {
      // Rex's name matcher rejects hidden path components such as .worktrees.
      const directory = restoring ? Buffer.from(args[3]!, "base64url").toString() : folder;
      if (!id || !directory || !/^workspace(\/\.worktrees\/[^/\p{Cc}]+\/[a-z0-9]+)?$/u.test(directory) || directory.split("/").includes(".."))
        throw new Error("Expected a VM and its worktree.");
      const encoded = Buffer.from(directory).toString("base64url");
      await openShell([id], { directory, status, ready: (vm) => record(token, ["shell", vm.id, encoded, identity]) });
      // Rex keeps a pane that failed. How the last command in a shell went is no failure of the pane.
      process.exitCode = 0;
      return;
    }
    const paired = agents.map((agent): TerminalAgent => ({
      ...agent,
      async run(params) {
        const { ready, root } = params;
        record(token, ["agent", ready.name, agent.kind, identity]);
        status("clear");
        try {
          rexCommand(["block", "rename", block, "--", `${ready.project} · ${ready.name}`]);
          if (!restoring) {
            rexCommand(["split", "-b", block, "--focus=false", "--label", ready.vm, "--cwd", root, "--", ...program, "rex", "shell", ready.vmId, ready.directory.slice(1)]);
          }
        } catch (error) {
          // Losing the Rex control socket must not discard an agent that's already on the VM.
          status("error", "Could not arrange Rex panes");
          console.error(String(error));
        }
        return agent.run({ ...params, activity: status });
      },
    }));
    if (restoring) {
      const agent = paired.find(({ kind }) => kind === args[3]);
      if (!agent) throw new Error("This Rex pane's agent is unavailable.");
      return await resume([agent], id);
    }
    if (action === "resume") return await resume(paired, id);
    const agent = paired.find(({ kind }) => kind === target);
    if (action !== "start" || !agent) throw new Error("Use `vb rex start <agent>` or `vb rex resume [id]`.");
    await launch(agent, { branch });
  } catch (error) {
    status("error", "VM Bridge failed");
    throw error;
  }
}
