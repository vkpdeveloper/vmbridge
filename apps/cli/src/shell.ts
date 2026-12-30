// `vmbridge shell`: a shell on a VM, in this terminal. T3 on the VM runs it, and VM Bridge passes keys and output on.
import { notTyped, rexShellPrefix, shellThreadPrefix, type DeviceVm } from "@vmbridge/contracts";
import { signIn } from "./sign-in.ts";
import { wakeNamed } from "./vms.ts";
import { Connection, type Wire } from "./rpc-connection.ts";

interface RexShell {
  ready: (vm: DeviceVm) => void;
  directory: string;
  status: (state: "working" | "blocked" | "done" | "clear", text?: string) => void;
}

/** The longest text T3 takes at once, in UTF-16 units. */
const mostTyped = 65_536;
/** Switches off what a program cut short may have left on: mouse, focus and paste reports, key modes, colors, a hidden cursor. */
const usual = "\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?1004l\x1b[?2004l\x1b[?1l\x1b>\x1b[<u\x1b[>4m\x1b[0m\x1b[?25h";

const exitCode = ({ exitCode, exitSignal }: Wire) => (typeof exitSignal === "number" && exitSignal > 0 ? 128 + exitSignal : typeof exitCode === "number" ? exitCode : 1);

export async function openShell(names: string[], rex?: RexShell) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("vb shell needs a terminal for its keys and its screen. For a single command there is vb exec.");
  const vm = await wakeNamed("shell", names);
  rex?.ready(vm);
  process.exitCode = await show(vm, rex);
}

/** Shows a new shell on the VM until it ends, and answers its exit code. */
async function show(vm: DeviceVm, rex?: RexShell): Promise<number> {
  const { stdin, stdout } = process;
  const { url, token } = await signIn();
  const done = Promise.withResolvers<number>();
  let connection: Connection;
  let retry: Timer | undefined;
  let attempts = 0;
  let cursor: { sessionGeneration?: string; afterSequence?: number } | undefined;
  // Undefined accepts keys normally. Null blocks input that cannot be safely offered for review.
  let draft: string | null | undefined;
  let busy = false;
  const prefix = rex ? rexShellPrefix : shellThreadPrefix;
  const terminal = { threadId: `${prefix}${crypto.randomUUID()}`, terminalId: "shell" };
  const size = () => ({ cols: Math.min(stdout.columns || 80, 1000), rows: Math.min(stdout.rows || 24, 500) });
  /** The shell's process, once there is one. */
  let pid: number | null = null;
  /** Whether the VM takes keys now. */
  let connected = false;
  /** Keys not sent yet. They go one write at a time, so they stay in order and none is sent twice. */
  let typed = "";
  let sending: symbol | undefined;
  /** Whether a program has the terminal's other screen, and the end of the output, as a sequence can come in two pieces. */
  let otherScreen = false;
  let tail = "";

  const print = (text: string) => {
    const seen = tail + text;
    for (const [, end] of seen.matchAll(/\x1b\[\?1049([hl])/g)) otherScreen = end === "h";
    tail = seen.slice(-7);
    stdout.write(text);
  };
  const notice = (text: string) => stdout.write(`\r\n[${text.replace(/\p{Cc}/gu, "")}]\r\n`);
  const status = () => {
    if (draft === null) rex?.status("blocked", "Press Ctrl+C to discard input");
    else if (draft && /[\r\n]$/.test(draft)) rex?.status("blocked", "Press Tab to review the line");
    else rex?.status(busy ? "working" : "clear");
  };

  // A keystroke stream can cross a shell restart. Hold the rest of the line too, even after a pause.
  const hold = (text: string) => {
    if (text.length > mostTyped || !/^[^\p{Cc}]+(?:\r\n?|\n)?$/u.test(text)) {
      draft = null;
      notice("Input paused. Press Ctrl+C to discard it and start fresh.");
      return;
    }
    // This notice precedes the new prompt. A second one on Enter would push it off the input line.
    if (draft === undefined) notice("Line held. Press Tab to review or Ctrl+C to discard.");
    draft = text;
  };

  const send = () => {
    if (sending || !connected || !typed) return;
    let end = Math.min(typed.length, mostTyped);
    // Never half a character.
    if (end < typed.length && /[\ud800-\udbff]/.test(typed[end - 1]!)) end--;
    const write = Symbol();
    sending = write;
    // Only to this shell. Another in its place, after the VM lost its memory, must not get what was meant for it.
    connection.request("terminal.write", { ...terminal, data: typed.slice(0, end), ...(pid === null ? {} : { expectedPid: pid }) }, (frame) => {
      if (sending !== write) return;
      sending = undefined;
      const failure = connection.failure(frame);
      if (!failure) {
        typed = typed.slice(end);
        send();
      } else if (/nothing was sent/i.test(failure)) {
        // The keys woke it, and go out once its shell is back.
        connected = false;
        rex?.status("working", "Waking VM");
        notice(`Waiting for ${vm.name} to wake. Ctrl+C leaves.`);
      } else done.reject(new Error(`The shell on ${vm.name} is gone: ${failure}`));
    });
  };
  const resize = () => connected && connection.request("terminal.resize", { ...terminal, ...size() }, () => {});

  const receive = (event: Wire) => {
    if (cursor && typeof event.sequence === "number") cursor.afterSequence = event.sequence;
    if (event.type === "output") return print(String(event.data));
    if (rex && event.type === "activity" && event.hasRunningSubprocess !== busy) {
      busy = event.hasRunningSubprocess === true;
      if (draft === undefined) rex.status(busy ? "working" : "done");
    }
    if (event.type === "exited") return done.resolve(exitCode(event));
    if (event.type === "error") return done.reject(new Error(String(event.message)));
    if (event.type !== "snapshot" && event.type !== "restarted") return;
    // The shell is there: at the start, or back after the VM slept.
    const snapshot = event.snapshot as Wire;
    if (snapshot.status === "error") return done.reject(new Error(String(snapshot.error ?? `The shell did not start on ${vm.name}.`)));
    const generation = typeof snapshot.sessionGeneration === "string" ? snapshot.sessionGeneration : undefined;
    if (cursor && (event.type === "restarted" || cursor.sessionGeneration !== generation || pid !== snapshot.pid)) {
      notice(`${vm.name} did not keep its memory while it slept, so this is a new shell`);
      if (rex && draft === undefined && (sending || typed)) hold(sending ? "" : typed);
      sending = undefined;
      typed = "";
    }
    cursor = { sessionGeneration: generation, afterSequence: typeof snapshot.sequence === "number" ? snapshot.sequence : undefined };
    busy = snapshot.hasRunningSubprocess === true;
    status();
    if (typeof snapshot.pid === "number") pid = snapshot.pid;
    print(String(snapshot.history ?? ""));
    if (snapshot.status === "exited") return done.resolve(exitCode(snapshot));
    connected = true;
    resize();
    send();
  };

  const connect = () => {
    connection = new Connection(new URL("/ws", url), token);
    connection.use({
      open() {
        const { COLORTERM } = process.env;
        const cwd = `/vms/${vm.id}/${rex?.directory ?? "workspace"}`;
        const attach = { ...terminal, cwd, ...size(), ...(COLORTERM ? { env: { COLORTERM } } : {}), ...(cursor && { ...cursor, resume: true }) };
        connection.request("terminal.attach", attach, (frame) => {
          if (frame._tag === "Chunk") {
            attempts = 0;
            return (frame.values as Wire[]).forEach(receive);
          }
          done.reject(new Error(connection.failure(frame) || `The shell on ${vm.name} was closed.`));
        });
        // A reconnect must not wake an idle VM. Only explicit input should.
        if (typed && cursor) connection.request("terminal.write", { ...terminal, data: "" });
      },
      lost() {
        if (!rex || !cursor || attempts >= 5) return done.reject(new Error("Lost the connection to VM Bridge, so the shell was closed."));
        if (!attempts) notice("Reconnecting to VM Bridge. Ctrl+C leaves.");
        rex.status("working", "Reconnecting");
        // We cannot tell whether the VM received an outstanding write.
        if (sending) {
          typed = "";
          notice("Connection lost during input. Check the terminal before retrying.");
          hold("");
        }
        sending = undefined;
        connected = false;
        retry = setTimeout(connect, 250 * 2 ** attempts++);
      },
    });
  };
  connect();

  const decoder = new TextDecoder();
  const type = (bytes: Buffer) => {
    const keys = decoder.decode(bytes, { stream: true });
    if (!keys) return;
    if (rex && notTyped.test(keys)) {
      // A running program may need these replies. Never buffer them for another shell.
      if (connected && draft === undefined) connection.request("terminal.write", { ...terminal, data: keys, expectedPid: pid });
      return;
    }
    // Nothing on the VM can take it, and there is no other way out.
    if (!connected && keys.includes("\x03")) return done.resolve(130);
    const wake = !connected && cursor && !typed;
    if (draft !== undefined) {
      if (keys === "\x03") {
        draft = undefined;
        status();
        notice("Input discarded. Type a new command.");
        return;
      }
      if (draft === null) {
        if (/[\r\n]/.test(keys)) notice("Press Ctrl+C to resume typing.");
        return;
      }
      if (keys !== "\t") {
        hold(draft + keys);
        if (draft === null || /[\r\n]/.test(keys)) status();
        return;
      }
      // The user must supply a fresh Enter after seeing the line in the new shell.
      typed = draft.replace(/[\r\n]+$/, "");
      draft = undefined;
      status();
    } else {
      typed += keys;
    }
    if (wake) connection.request("terminal.write", { ...terminal, data: "" });
    send();
  };
  const signals = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 } as const;
  const ends = Object.entries(signals).map(([signal, code]) => [signal, () => done.resolve(code)] as const);
  const restore = () => {
    stdin.setRawMode(false);
    stdout.write((otherScreen ? "\x1b[?1049l" : "") + usual);
  };

  for (const [signal, end] of ends) process.on(signal, end);
  // However this process ends, a crash of its own too.
  process.on("exit", restore);
  stdout.on("resize", resize);
  stdin.setRawMode(true);
  // Raw mode still makes every new line start on the left. The VM's terminal did that where it was meant, and a program
  // that draws the screen moves straight down with it. Leaving raw mode puts this back too.
  Bun.spawnSync(["stty", "-opost"], { stdin: "inherit" });
  stdin.on("data", type);
  stdin.resume();
  try {
    return await done.promise;
  } finally {
    clearTimeout(retry);
    connection!.close();
    stdin.off("data", type);
    stdin.pause();
    stdout.off("resize", resize);
    process.off("exit", restore);
    for (const [signal, end] of ends) process.off(signal, end);
    restore();
  }
}
