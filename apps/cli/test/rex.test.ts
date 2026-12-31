import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { join } from "node:path";
import type { DeviceVm } from "@vmbridge/contracts";
import { Clients } from "../../server/src/auth/clients.ts";
import { updateConfig } from "../src/rex.ts";
import { localBridge, until } from "./local-bridge.ts";

test("Rex setup updates just its own block, and refuses ambiguous markers", () => {
  const user = 'rex.set("terminal.font_size", 14)\n';
  const installed = updateConfig(user, "first");
  expect(updateConfig(installed, "first")).toBe(installed);
  const edited = updateConfig(installed + "-- after\n", "second");
  expect(edited).not.toContain("first");
  expect(updateConfig(edited, null)).toBe(user + "-- after\n");
  expect(() => updateConfig(installed + installed, null)).toThrow("markers");
  expect(() => updateConfig(installed.split("-- END")[0]!, "second")).toThrow("markers");
});

test("only a successful Rex reload changes the paired device on the dashboard", async () => {
  const bridge = await localBridge();
  try {
    const clients = new Clients(bridge.db);
    clients.exchange(clients.createLink("Other computer").token);
    const enabled = () => clients.list(new Set()).filter((client) => client.rexEnabled).map((client) => client.name);
    const config = join(bridge.dir, "init.lua");
    writeFileSync(config, "-- Existing settings\n");
    writeFileSync(join(bridge.dir, "rex"), `#!/bin/sh
case "$2 $3" in
  "check --json") echo '${JSON.stringify({ path: config, exists: true })}' ;;
  "reload ") if [ -n "$FAIL_RELOAD" ]; then exit 1; fi ;;
esac
`, { mode: 0o755 });
    const run = (action: string, fail = false) =>
      bridge.vb(["rex", action], bridge.dir, { REX_BIN_DIR: bridge.dir, FAIL_RELOAD: fail ? "1" : "" });
    expect((await run("setup", true)).code).toBe(1);
    expect(enabled()).toEqual([]);
    expect((await run("setup")).err).toBe("");
    expect(enabled()).toEqual(["Terminal"]);
    const removed = await bridge.vb(["rex", "remove"], bridge.dir, { REX_BIN_DIR: bridge.dir, VMBRIDGE_TOKEN: "unrelated" });
    expect(removed.err).toBe("");
    expect(enabled()).toEqual([]);
    const lua = (await bridge.vb(["rex", "config"], bridge.dir, { VMBRIDGE_HOME: "custom home" })).out;
    expect(lua).toContain(join(bridge.dir, "custom home"));
  } finally {
    await bridge.stop();
  }
}, 30_000);

test("Rex reconnects to its worktree, keeps a cold-start draft unsent, and restores without waking", async () => {
  const bridge = await localBridge();
  const vm = JSON.parse((await bridge.vb(["new", "--json"])).out) as DeviceVm;
  const worktree = "workspace/.worktrees/forge/a1b2c3d4";
  const cwd = join(bridge.vms.home(vm.sandboxId!), worktree);
  mkdirSync(cwd, { recursive: true });
  await Bun.write(join(cwd, "untracked"), "only in the agent worktree\n");

  // Cut only the terminal connection, keeping the real gateway and VM running.
  const sockets = new Set<Socket>();
  const proxy = createServer((client) => {
    const server = connect(Number(new URL(bridge.origin()).port), "127.0.0.1");
    sockets.add(client);
    client.on("close", () => {
      sockets.delete(client);
      server.destroy();
    });
    server.on("close", () => client.destroy());
    client.pipe(server).pipe(client);
  });
  const children = new Set<Bun.Subprocess>();
  try {
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    const address = proxy.address();
    if (!address || typeof address === "string") throw new Error("Missing proxy address");
    const home = join(bridge.dir, "cli");
    const file = join(home, "cli.json");
    const login = await Bun.file(file).json();
    await Bun.write(file, JSON.stringify({ ...login, url: `http://127.0.0.1:${address.port}` }));
    const cli = join(import.meta.dir, "../src/index.ts");
    const pane = (argv: string[], dataDir?: string) => {
      let screen = "";
      const child = Bun.spawn(argv, {
        cwd: bridge.dir,
        env: { PATH: process.env.PATH, HOME: bridge.dir, VMBRIDGE_HOME: dataDir, TERM: "xterm-256color", REX_BLOCK: "test", OSC7577_TOKEN: "local-test" },
        terminal: { cols: 110, rows: 30, data: (_, bytes) => void (screen += Buffer.from(bytes).toString()) },
      });
      children.add(child);
      return {
        type: (keys: string) => child.terminal!.write(keys),
        shown: (text: string) => until(() => screen.includes(text)).catch(() => { throw new Error(`Missing ${text} in ${JSON.stringify(screen)}`); }),
        screen: () => screen,
      };
    };

    const shell = pane([process.execPath, cli, "rex", "shell", vm.id, worktree], home);
    await shell.shown("vm$ ");
    const encoded = /:argv=([^:]+):cwd=/.exec(shell.screen())![1]!;
    const command = encoded.split(",").map((part) => Buffer.from(part, "base64").toString());
    expect(command.slice(-6, -2)).toEqual(["rex", "restore", "shell", vm.id]);
    expect(command.join(" ")).toContain(home);
    expect(command.join(" ")).not.toContain(login.token);
    shell.type("kept=alive; cat untracked\r");
    await shell.shown("only in the agent worktree");
    for (const socket of sockets) socket.destroy();
    await shell.shown("Reconnecting to VM Bridge");
    shell.type('echo "$kept-$((40+2))"\r');
    await shell.shown("alive-42");
    expect(shell.screen().match(/only in the agent worktree/g)).toHaveLength(1);

    expect((await bridge.vb(["sleep", vm.id])).code).toBe(0);
    const wakes = () => bridge.vms.events.filter((event) => event.startsWith("wake")).length;
    const before = wakes();
    bridge.vms.forgetMemory(vm.sandboxId!);
    shell.type("\x1b[I\x1b[O");
    const restored = pane(command);
    await restored.shown("Press Enter to reconnect");
    expect(wakes()).toBe(before);
    // The replacement shell appears in the middle of a line. Its suffix is a valid command by itself.
    shell.type("echo unsent-");
    await shell.shown("Press Tab to review");
    shell.type("echo tail-$((40+3))\r");
    await shell.shown("state=blocked");
    expect(shell.screen()).not.toContain("tail-43");
    shell.type("\t");
    await shell.shown("echo unsent-echo tail-");
    expect(Bun.stripANSI(shell.screen())).toContain("vm$ echo unsent-echo tail-");
    expect(shell.screen()).not.toContain("tail-43");
    shell.type("\r");
    await shell.shown("unsent-echo tail-43");

    restored.type("\r");
    await restored.shown("vm$ ");
    restored.type("cat untracked\r");
    await restored.shown("only in the agent worktree");

    // A multiline paste cannot be recovered as one line. No part should reach the replacement shell.
    expect((await bridge.vb(["sleep", vm.id])).code).toBe(0);
    bridge.vms.forgetMemory(vm.sandboxId!);
    shell.type("echo first-$((40+4))\recho second-$((40+5))\r");
    await shell.shown("Input paused");
    shell.type("echo third-$((40+6))\r");
    await shell.shown("Press Ctrl+C to resume typing");
    shell.type("\x03");
    await shell.shown("Input discarded");
    shell.type("echo fresh-$((40+7))\r");
    await shell.shown("fresh-47");
    expect(shell.screen()).not.toMatch(/first-44|second-45|third-46/);

    // The other pane had no unsent input when this VM woke.
    await restored.shown("this is a new shell");
    expect(restored.screen()).not.toContain("Input paused");
    restored.type("echo idle-$((40+8))\r");
    await restored.shown("idle-48");
  } finally {
    for (const child of children) child.kill();
    for (const socket of sockets) socket.destroy();
    proxy.close();
    await bridge.stop();
  }
}, 30_000);

test("a VM made from Rex opens its shell in the same pane, and only that shell is restored", async () => {
  const bridge = await localBridge();
  writeFileSync(join(bridge.dir, "rex"), `#!/bin/sh\necho "$@" >> "${bridge.dir}/calls"\n`, { mode: 0o755 });
  let screen = "";
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "../src/index.ts"), "rex", "new"], {
    cwd: bridge.dir,
    env: { PATH: process.env.PATH, HOME: bridge.dir, VMBRIDGE_HOME: join(bridge.dir, "cli"), REX_BIN_DIR: bridge.dir, TERM: "xterm-256color", REX_BLOCK: "test", OSC7577_TOKEN: "local-test" },
    terminal: { cols: 110, rows: 30, data: (_, bytes) => void (screen += Buffer.from(bytes).toString()) },
  });
  try {
    await until(() => screen.includes("vm$ "), 20_000);
    const vms = JSON.parse((await bridge.vb(["ls", "--json"])).out) as DeviceVm[];
    expect(vms).toHaveLength(1);
    expect(await Bun.file(join(bridge.dir, "calls")).text()).toBe(`window rename -- ${vms[0]!.name}\n`);
    const records = [...screen.matchAll(/:argv=([^:]+):cwd=/g)].map(([, argv]) => argv!.split(",").map((part) => Buffer.from(part, "base64").toString()));
    expect(records.map((argv) => argv.slice(-6, -2))).toEqual([["rex", "restore", "shell", vms[0]!.id]]);
    // Rex would keep the pane, with nothing running in it, if this were the pane's exit code.
    child.terminal!.write("exit 3\r");
    expect(await child.exited).toBe(0);
  } finally {
    child.kill();
    await bridge.stop();
  }
}, 30_000);
