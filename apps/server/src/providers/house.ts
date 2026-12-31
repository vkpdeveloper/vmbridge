import { createHash } from "node:crypto";
import { SandboxError, type ErrorCode } from "@opencoredev/sandbox-sdk";
import {
  createHttpClient,
  type CreateInput,
  type ExecInput,
  type ExecResult,
  type Fetch,
  type FileInfo,
  type HttpClient,
  type HttpFailure,
  type HttpRequest,
  type OutputChunk,
  type Provider,
  type SandboxInfo,
} from "@opencoredev/sandbox-sdk/provider";
import { sleep } from "../runtime.ts";
import { quote } from "../vm/runtime.ts";
import { houseUrl, personalAccount } from "./house-sign-in.ts";
import { signInOrKey } from "./oauth-sign-in.ts";
import { notFound, sdkDriver } from "./sdk.ts";
import { noCapacity, required, shape, type AccountCredentials, type ProviderDefinition, type ProviderState } from "./types.ts";

/**
 * House (house.dev) over its HTTP API (https://docs.house.dev/api), as a sandbox-sdk provider. A VM there is called a
 * house. It reads its token on every request, so a signed-in connection's tokens can refresh while it runs (see
 * oauth-sign-in.ts). An API key works the same way.
 *
 * A house's ID is its street address, such as `247-maple-st`, and a new house can get the address of a deleted one. So a
 * sandbox ID here is the address with the time the house was made, and every request carries both: House then refuses to
 * touch another house that has the address now.
 */

interface House {
  id: string;
  state: "provisioning" | "ready" | "stopping" | "stopped" | "error" | "deleted";
  created_at: string;
  purpose?: string;
}

interface Snapshot {
  id: string;
  state: "saving" | "ready" | "failed";
}

interface Command {
  id: string;
  state: "running" | "exited" | "killed" | "lost";
  exit_code?: number;
}

interface FileEntry {
  path: string;
  type: "file" | "directory" | "symlink" | "other";
  size: number;
  modified_at: string;
  mode: string;
}

/** House's machines. Plans allow `large` from $100 and `xlarge` from $250 a month. Free hours run `small` only. */
const machines = [
  { shape: shape(2, 4), size: "small" },
  { shape: shape(4, 8), size: "default" },
  { shape: shape(8, 16), size: "large" },
  { shape: shape(16, 32), size: "xlarge" },
];

/**
 * House stops a house nothing has used for this long, so that one is never left running, and billed, while VM Bridge is
 * down. Commands, busy agents and VM Bridge's own connection all count as use, so it never stops one at work.
 */
const idleStopSeconds = 30 * 60;

/** One request moves at most 10 MiB of a file. Larger ones go in parts. */
const partBytes = 8 * 1024 * 1024;
/** House takes a command line of up to 64 KiB. One near that goes up as a file. */
const inlineCommandBytes = 32 * 1024;
/** How often a running command's output is asked for: at first and after each output, then less and less often. */
const pollMs = { first: 100, most: 1_000 };
/** How long a command may stay silent before VM Bridge asks House whether it still runs. */
const silentMs = 5_000;
/** How long to wait when House allows no more starts this minute. Wakes count as starts, and free hours allow 5 a minute. */
const startLimitMs = 5_000;
/** House's codes for a wake that can work when asked again. */
const wakeAgain = new Set(["house_not_stopped", "still_stopped", "host_error", "start_rate_limited"]);
/** How long House may fail to answer while a command runs before that command is given up on. */
const unreachableMs = 60_000;

const purposePrefix = "VM Bridge: ";
/** House's limit on a house's purpose. */
const purposeChars = 200;

/**
 * What House's AI key proxy sets for each command when the person saved an AI key there. VMs use the sign-ins VM Bridge
 * gives them, so these are taken out: agents would otherwise run on the key saved in House.
 */
const houseAiVars = ["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "OPENAI_API_KEY", "OPENAI_BASE_URL", "OPENROUTER_API_KEY", "OPENROUTER_BASE_URL"];

/**
 * Runs `sh -c <command>` in `cwd` and writes everything it prints to `<dir>/log`, as it comes: `o <bytes>` or
 * `e <bytes>`, a newline and that much stdout or stderr, and at the end `x <exit code>`. House's API starts a command and
 * returns at once, so VM Bridge follows this file. Perl, because every Ubuntu has it, whatever the VM's user installs.
 * What the command left running in the background is not waited for.
 */
const recorder = `
use POSIX ();
my ($dir, $cwd, $command) = @ARGV;
my $umask = umask 077;
mkdir "/tmp/.sandbox-sdk";
mkdir $dir;
open(my $log, ">", "$dir/log") or exit 1;
umask $umask;
if (!defined $command) {
  local $/;
  open(my $file, "<", "$dir/command") or exit 1;
  $command = <$file>;
}
pipe(my $out, my $toOut);
pipe(my $err, my $toErr);
my $child = fork;
if (!$child) {
  open(STDIN, "<", -e "$dir/stdin" ? "$dir/stdin" : "/dev/null");
  open(STDOUT, ">&", $toOut);
  open(STDERR, ">&", $toErr);
  if (!chdir $cwd) {
    syswrite STDERR, "cd: $cwd: $!\\n";
    POSIX::_exit(1);
  }
  exec "/bin/sh", "-c", $command;
  POSIX::_exit(127);
}
close $toOut;
close $toErr;
$SIG{CHLD} = sub {};
my %from = (o => $out, e => $err);
my $status;
while (1) {
  $status = $? if !defined $status && waitpid($child, POSIX::WNOHANG()) > 0;
  my $ready = "";
  vec($ready, fileno $_, 1) = 1 for values %from;
  my $count = select($ready, undef, undef, defined $status ? 0 : 1);
  if ($count > 0) {
    for my $name (keys %from) {
      next unless vec($ready, fileno $from{$name}, 1);
      my $size = sysread $from{$name}, my $data, 65536;
      if ($size) { syswrite $log, "$name $size\\n$data" }
      elsif (defined $size) { close delete $from{$name} }
    }
  } elsif (defined $status) {
    last;
  }
}
syswrite $log, "x " . ($status & 127 ? 128 + ($status & 127) : $status >> 8) . "\\n";
`;

/** House's own code for a failed request, such as `no_capacity`. */
class HouseFailure extends Error {
  constructor(
    status: number,
    readonly code: string,
  ) {
    super(`HTTP ${status} ${code}`.trim());
  }
}

const failureCode = (error: unknown) => (error instanceof SandboxError && error.cause instanceof HouseFailure ? error.cause.code : undefined);

const codeOf = (failure: HttpFailure) => {
  if (failure.kind !== "status") return undefined;
  const code = (failure.body.json as { error?: { code?: unknown } } | undefined)?.error?.code;
  return typeof code === "string" && /^[a-z_]{1,64}$/.test(code) ? code : "";
};

/** Where House's own code says more than the HTTP status. */
const errorCodes: Record<string, ErrorCode> = {
  account_full: "quota",
  snapshot_limit: "quota",
  file_not_found: "file_not_found",
  house_replaced: "not_found",
  house_not_running: "unavailable",
  // Of a path in the house, not of the account.
  permission_denied: "invalid_argument",
  is_a_directory: "invalid_argument",
  not_a_directory: "invalid_argument",
  directory_not_empty: "invalid_argument",
  file_exists: "invalid_argument",
};

const fail = (message: string, code: ErrorCode = "provider", sandboxId?: string) => new SandboxError(message, { code, provider: "house", sandboxId });

/** A house's sandbox ID: its address and when it was made, in microseconds, which is as exact as House says it. */
function sandboxId(house: Pick<House, "id" | "created_at">) {
  const micros = (/\.(\d+)/.exec(house.created_at)?.[1] ?? "").padEnd(6, "0").slice(3, 6);
  return `${house.id}#${Date.parse(house.created_at)}${micros}`;
}

/** What a request about a house carries, from its sandbox ID. */
function reference(id: string) {
  const [address, micros] = id.split("#");
  if (!address || !micros || !/^\d{16}$/.test(micros)) throw fail("This is not a House VM of VM Bridge's.", "not_found", id);
  return { address, created_at: new Date(Number(micros.slice(0, -3))).toISOString().replace("Z", `${micros.slice(-3)}Z`) };
}

/** The key and labels of a VM, as its purpose, which the person sees in House's dashboard. */
function purposeOf(key: string | undefined, labels: Record<string, string>) {
  const { "sandbox-sdk": _, ...rest } = labels;
  const purpose = purposePrefix + new URLSearchParams([["key", key ?? ""], ...Object.entries(rest)]).toString();
  if (purpose.length > purposeChars) throw fail("VM labels are too long for a house's purpose.", "unsupported");
  return purpose;
}

function info(house: House): SandboxInfo {
  const [[, key] = [], ...labels] = house.purpose?.startsWith(purposePrefix) ? [...new URLSearchParams(house.purpose.slice(purposePrefix.length))] : [];
  return {
    id: sandboxId(house),
    ...(key ? { key } : {}),
    labels: { ...Object.fromEntries(labels), ...(key === undefined ? {} : { "sandbox-sdk": "1" }) },
    state: house.state === "ready" ? "running" : "stopped",
    createdAt: Date.parse(house.created_at),
  };
}

const labelled = (entry: SandboxInfo, labels: Record<string, string>) =>
  entry.key !== undefined && Object.entries(labels).every(([name, value]) => entry.labels[name] === value);

const fileInfo = (entry: FileEntry): FileInfo => ({
  path: entry.path,
  type: entry.type === "other" ? "file" : entry.type,
  size: entry.size,
  modifiedAt: Date.parse(entry.modified_at),
  mode: Number.parseInt(entry.mode, 8),
});

/** The smallest machine with what was asked for. */
function machineFor(size: CreateInput["size"]) {
  if (size === undefined) return machines[0]!;
  const wanted = typeof size === "string" ? machines[["small", "medium", "large"].indexOf(size)]!.shape : { vcpus: size.cpu, memoryGb: size.memoryMb / 1024 };
  const machine = machines.find((entry) => entry.shape.vcpus >= wanted.vcpus && entry.shape.memoryGb >= wanted.memoryGb);
  if (!machine) throw fail("House has no machine that large.", "unsupported");
  return machine;
}

/** House's `request_id` for a create, so that the same create sent again never starts a second house. */
const requestId = (key: string) => (/^[\w.:-]{1,100}$/.test(key) ? key : createHash("sha256").update(key).digest("hex"));

export interface HouseOptions {
  credentials: AccountCredentials;
  /** For tests. Default: the global `fetch`. */
  fetch?: Fetch;
}

type Request = Omit<HttpRequest<"api">, "sandboxId">;

export type HouseProvider = Provider<{ client: HttpClient<"api"> }, "pause" | "snapshot" | "snapshot-delete" | "size"> & {
  client: HttpClient<"api">;
  /** Refuses an API key that belongs to an organization. */
  checkKey(): Promise<void>;
  /** Every house the credentials reach. One without a key is not VM Bridge's, or its purpose was changed. */
  houses(): Promise<SandboxInfo[]>;
  /** Waits until a port's address has answered once. The answers after that are quick. */
  opened(preview: { url: string; headers?: Record<string, string> }): Promise<void>;
};

export function house(options: HouseOptions): HouseProvider {
  const { credentials } = options;
  const client = createHttpClient({
    provider: "house",
    label: "House",
    planes: {
      api: {
        baseUrl: `${houseUrl}/v1`,
        async auth() {
          const account = credentials.accountId();
          return { authorization: `Bearer ${await credentials.token()}`, ...(account ? { "x-house-org": account } : {}) };
        },
        refresh: () => credentials.refresh(),
      },
    },
    defaultPlane: "api",
    fetch: options.fetch,
    timeoutMs: 90_000,
    secrets: () => credentials.secretValues(),
    authHint: "Connect House again in Accounts and leave every permission on, or check the API key.",
    mapError: (failure) => errorCodes[codeOf(failure) ?? ""],
    cause: (failure) => (failure.kind === "status" ? new HouseFailure(failure.status, codeOf(failure) ?? "") : undefined),
  });

  /** A request about one house, by its sandbox ID. `path` is under `/houses/{id}`. */
  const of = (id: string, path: string, request: Omit<Request, "path">): HttpRequest<"api"> => {
    const { address, created_at } = reference(id);
    return { ...request, path: `/houses/{house}${path}`, params: { ...request.params, house: address }, query: { ...request.query, created_at }, sandboxId: id };
  };

  const get = async (id: string) => (await client.json(of(id, "", { method: "GET" }))) as unknown as House;

  async function houses() {
    const found: SandboxInfo[] = [];
    for (let page = 1; ; page++) {
      const listed = (await client.json({ method: "GET", path: "/houses", query: { all: true, limit: 200, page } })) as unknown as { houses: House[]; total: number };
      found.push(...listed.houses.map(info));
      if (!listed.houses.length || found.length >= listed.total) return found;
    }
  }

  const list = async (labels: Record<string, string>) => (await houses()).filter((entry) => labelled(entry, labels));

  /** Asks for a machine, and says so in the fleet's own words when House has no room for it. */
  async function machine<T>(request: Promise<T>, id?: string): Promise<T> {
    try {
      return await request;
    } catch (error) {
      if (failureCode(error) === "no_capacity") throw noCapacity("House has no room for a VM of this size right now.", "house", id);
      throw error;
    }
  }

  /** The API key House last said is one person's. */
  let ownKey: string | undefined;

  /**
   * What an organization's API key starts is open to everyone in the organization, and VMs hold the person's sign-ins.
   * The key itself does not show whose it is, so this asks House.
   */
  async function checkKey() {
    if (credentials.accountId() !== null) return;
    const key = await credentials.token();
    if (key === ownKey) return;
    const { accounts } = (await client.json({ method: "GET", path: "/connection" })) as unknown as { accounts: { org: boolean }[] };
    if (accounts.some((account) => account.org)) {
      throw fail("This API key belongs to a House organization, whose members could open your VMs and the sign-ins on them. Connect House instead, or use a key of your personal account.", "auth");
    }
    ownKey = key;
  }

  async function create(input: CreateInput): Promise<SandboxInfo> {
    if (input.network !== undefined && input.network !== "all") throw fail("VM Bridge does not limit internet access on House.", "unsupported");
    if (input.timeoutMs !== undefined || input.idleTimeoutMs !== undefined) throw fail("VM Bridge sets a House VM's timers itself.", "unsupported");
    const purpose = purposeOf(input.key, input.labels);
    const deadline = Date.now() + 5 * 60_000;
    const base = requestId(input.key ?? crypto.randomUUID());
    let made: House;
    for (let used = 0; ; ) {
      const request_id = used ? `${base}.${used}` : base;
      await checkKey();
      // Read for each try and sent with it, as the person can connect another account meanwhile.
      const account = credentials.accountId();
      try {
        made = (await machine(
          client.json({
            method: "POST",
            path: "/houses",
            headers: account ? { "x-house-org": account } : {},
            // House knows a repeated create by its `request_id`, so one whose answer was lost is sent again.
            idempotencyKey: request_id,
            body: {
              ...(input.from ? { from_snapshot: input.from } : { size: machineFor(input.size).size }),
              idle_stop_seconds: idleStopSeconds,
              request_id,
              // Not the person's default environment, whose repositories and variables VM Bridge did not ask for.
              environment: "none",
              // In an organization the other members could otherwise open the VM, which holds this person's sign-ins.
              ...(account && account !== personalAccount ? { private: true } : {}),
              ...(input.env && Object.keys(input.env).length ? { env: input.env } : {}),
            },
            timeoutMs: 4 * 60_000,
            detail: "message",
          }),
        )) as unknown as House;
        break;
      } catch (error) {
        const code = failureCode(error);
        if (Date.now() > deadline) throw error;
        // The house this ID started is deleted, as when a VM is created again after a failure.
        if (code === "request_used") used++;
        // Its first try still runs.
        else if (code === "request_pending") await sleep(2_000);
        else if (code === "start_rate_limited") await sleep(startLimitMs);
        else throw error;
      }
    }
    const id = sandboxId(made);
    try {
      // Again, before anything of the person's is on it: another key can have been saved while House made the VM.
      await checkKey();
      await Promise.all([
        client.request(of(id, "", { method: "PATCH", body: { purpose }, idempotencyKey: purpose })),
        // The SDK works in /workspace, which the house's user cannot make alone. A snapshot already has it.
        input.from ? undefined : shell(id, 'mkdir -p /workspace 2>/dev/null && [ -w /workspace ] || { sudo mkdir -p /workspace && sudo chown "$(id -u):$(id -g)" /workspace; }'),
      ]);
      return { ...info({ ...made, purpose }), id };
    } catch (error) {
      await destroy(id).catch(() => {});
      throw error;
    }
  }

  async function destroy(id: string) {
    const deadline = Date.now() + 60_000;
    for (;;) {
      try {
        return void (await client.request(of(id, "", { method: "DELETE" })));
      } catch (error) {
        if (notFound(error)) return;
        // Something else holds its disk for a moment, such as a snapshot or another delete.
        if (failureCode(error) !== "house_busy" || Date.now() > deadline) throw error;
        await sleep(1_000);
      }
    }
  }

  async function resume(id: string) {
    const deadline = Date.now() + 3 * 60_000;
    for (;;) {
      const { state } = await get(id);
      if (state === "ready") return;
      if (state === "error") throw fail("House could not start this VM again.", "provider", id);
      // A stop must finish before House accepts a resume.
      if (state === "stopped") {
        try {
          await machine(client.request(of(id, "/resume", { method: "POST", body: { idle_stop_seconds: idleStopSeconds }, detail: "message" })), id);
          return;
        } catch (error) {
          const code = failureCode(error) ?? "";
          // When it started meanwhile, or its answer was lost, the state says so.
          const again = wakeAgain.has(code) || (error instanceof SandboxError && error.code === "outcome_unknown");
          if (!again || Date.now() > deadline) throw error;
          if (code === "start_rate_limited") await sleep(startLimitMs);
        }
      }
      if (Date.now() > deadline) throw fail("House did not start this VM within 3 minutes.", "timeout", id);
      await sleep(1_000);
    }
  }

  async function pause(id: string) {
    try {
      await client.request(of(id, "/stop", { method: "POST" }));
    } catch (error) {
      // Already stopped, as by its own idle stop.
      if (failureCode(error) !== "house_not_running") throw error;
    }
  }

  async function deleteSnapshot(snapshotId: string) {
    try {
      await client.request({ method: "DELETE", path: "/snapshots/{snapshot}", params: { snapshot: snapshotId } });
      return true;
    } catch (error) {
      if (notFound(error)) return false;
      throw error;
    }
  }

  // Snapshots of a house VM Bridge started are its own, so only it and the person see them.
  async function snapshot(id: string) {
    const name = `vmbridge-base-${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
    let saved: Snapshot | undefined;
    try {
      saved = (await client.json(of(id, "/snapshots", { method: "POST", body: { name }, timeoutMs: 4 * 60_000, detail: "message" }))) as unknown as Snapshot;
      const deadline = Date.now() + 10 * 60_000;
      while (saved.state === "saving") {
        if (Date.now() > deadline) throw fail("House did not finish the snapshot within 10 minutes.", "timeout", id);
        await sleep(2_000);
        saved = (await client.json({ method: "GET", path: "/snapshots/{snapshot}", params: { snapshot: saved.id } })) as unknown as Snapshot;
      }
      if (saved.state === "failed") throw fail("House could not save the snapshot.", "provider", id);
      return { id: saved.id };
    } catch (error) {
      // By name when its answer was lost: House may have saved it all the same.
      await deleteSnapshot(saved?.id ?? name).catch(() => {});
      throw error;
    }
  }

  const upload = (id: string, path: string, data: Uint8Array, mode?: number) =>
    client.request(of(id, "/files", { method: "PUT", query: { path, ...(mode === undefined ? {} : { mode: mode.toString(8).padStart(4, "0") }) }, body: data, headers: { "content-type": "application/octet-stream" } }));

  const removePath = (id: string, path: string, recursive: boolean) => client.request(of(id, "/files", { method: "DELETE", query: { path, recursive } }));

  /** A part of a file, and the size of the whole. */
  async function part(id: string, path: string, offset: number, length: number, signal?: AbortSignal) {
    const response = await client.request(of(id, "/files", { method: "GET", query: { path, offset, length }, maxBytes: length + 1, signal }));
    return { data: response.body, size: Number(response.headers.get("x-file-size")) };
  }

  async function readRange(id: string, path: string, offset: number, length: number) {
    const parts: Uint8Array[] = [];
    for (let at = 0; at < length; ) {
      const { data } = await part(id, path, offset + at, Math.min(partBytes, length - at));
      if (!data.length) break;
      parts.push(data);
      at += data.length;
    }
    return parts.length === 1 ? parts[0]! : new Uint8Array(Buffer.concat(parts));
  }

  async function read(id: string, path: string) {
    const { data, size } = await part(id, path, 0, partBytes);
    if (size <= data.length) return data;
    const whole = Buffer.concat([data, await readRange(id, path, data.length, size - data.length)]);
    if (whole.length !== size) throw fail("The file changed while VM Bridge read it.", "unavailable", id);
    return new Uint8Array(whole);
  }

  async function write(id: string, path: string, data: Uint8Array, mode?: number) {
    if (mode !== undefined && (!Number.isSafeInteger(mode) || mode < 0 || mode > 0o7777)) throw fail("mode must be an integer from 0 to 0o7777", "invalid_argument", id);
    if (data.length <= partBytes) return void (await upload(id, path, data, mode));
    // Joined beside the file and moved over it, so a reader never sees half of it.
    const dir = `${path}.vmbridge-${crypto.randomUUID()}`;
    try {
      const parts = Array.from({ length: Math.ceil(data.length / partBytes) }, (_, index) => `${dir}/${index}`);
      for (const [index, name] of parts.entries()) await upload(id, name, data.subarray(index * partBytes, (index + 1) * partBytes), 0o600);
      const kept = mode === undefined ? `chmod --reference=${quote(path)} ${quote(`${dir}/whole`)} 2>/dev/null || chmod 644 ${quote(`${dir}/whole`)}` : `chmod ${mode.toString(8)} ${quote(`${dir}/whole`)}`;
      await shell(id, `cat -- ${parts.map(quote).join(" ")} > ${quote(`${dir}/whole`)} && { ${kept}; } && mv -fT -- ${quote(`${dir}/whole`)} ${quote(path)}`);
    } finally {
      await removePath(id, dir, true).catch(() => {});
    }
  }

  /** A short command of VM Bridge's own. */
  async function shell(id: string, command: string) {
    let said = "";
    const { exitCode } = await exec(id, { command, cwd: "/", env: {}, timeoutMs: 60_000, onChunk: ({ text }) => void (said += text) });
    if (exitCode !== 0) throw fail(`A command VM Bridge ran in the VM failed: ${said.trim().slice(0, 200) || `exit code ${exitCode}`}`, "provider", id);
  }

  /** Reads the recorder's file as it grows. Resolves with the exit code once the command ended. */
  class Output {
    private offset = 0;
    private rest = Buffer.alloc(0);
    private readonly decoders = { stdout: new TextDecoder(), stderr: new TextDecoder() };

    constructor(
      private readonly id: string,
      private readonly file: string,
      private readonly onChunk: (chunk: OutputChunk) => void,
    ) {}

    /** Reads on until nothing more comes, for a command that has ended. Returns the exit code the recorder wrote. */
    async last(signal?: AbortSignal): Promise<number | undefined> {
      for (;;) {
        const { grew, exitCode } = await this.next(signal);
        if (exitCode !== undefined) return exitCode;
        if (!grew) {
          this.finish();
          return undefined;
        }
      }
    }

    /** Passes on what came since the last read. `exitCode` once the command ended. */
    async next(signal?: AbortSignal): Promise<{ grew: boolean; exitCode?: number }> {
      let data: Uint8Array;
      try {
        ({ data } = await part(this.id, this.file, this.offset, partBytes, signal));
      } catch (error) {
        // The recorder has only just started.
        if (error instanceof SandboxError && error.code === "file_not_found") return { grew: false };
        throw error;
      }
      this.offset += data.length;
      this.rest = this.rest.length ? Buffer.concat([this.rest, data]) : Buffer.from(data);
      for (;;) {
        const line = this.rest.indexOf("\n");
        if (line < 0) return { grew: data.length > 0 };
        const [kind, value] = this.rest.toString("latin1", 0, line).split(" ");
        const number = Number(value);
        if (kind === "x") {
          this.finish();
          return { grew: true, exitCode: number };
        }
        const end = line + 1 + number;
        if (this.rest.length < end) return { grew: data.length > 0 };
        const stream = kind === "o" ? "stdout" : "stderr";
        this.pass(stream, this.decoders[stream].decode(this.rest.subarray(line + 1, end), { stream: true }));
        this.rest = this.rest.subarray(end);
      }
    }

    finish() {
      for (const stream of ["stdout", "stderr"] as const) this.pass(stream, this.decoders[stream].decode());
    }

    private pass(stream: OutputChunk["stream"], text: string) {
      if (text) this.onChunk({ stream, text });
    }
  }

  /** Follows a command until it ends. */
  async function follow(id: string, command: string, output: Output, signal: AbortSignal): Promise<ExecResult> {
    let wait = pollMs.first;
    let heardAt = Date.now();
    let failingSince: number | undefined;
    const state = async () => (await client.json(of(id, "/commands/{command}", { method: "GET", params: { command }, query: { output: false }, signal }))) as unknown as Command;
    for (;;) {
      try {
        const { grew, exitCode } = await output.next(signal);
        if (exitCode !== undefined) return { exitCode, timedOut: false };
        if (grew) {
          heardAt = Date.now();
          wait = pollMs.first;
          continue;
        }
        if (Date.now() - heardAt > silentMs) {
          heardAt = Date.now();
          const { state: now, exit_code } = await state();
          if (now === "lost") throw fail("The VM stopped while the command ran.", "provider", id);
          if (now !== "running") {
            // Its last output can have come just before it ended.
            return { exitCode: (await output.last(signal)) ?? exit_code ?? null, timedOut: false };
          }
        }
        failingSince = undefined;
      } catch (error) {
        const passing = error instanceof SandboxError && (error.code === "unavailable" || error.code === "timeout") && failureCode(error) !== "house_not_running";
        failingSince ??= Date.now();
        if (signal.aborted || !passing || Date.now() - failingSince > unreachableMs) throw error;
      }
      await sleep(wait);
      wait = Math.min(wait * 1.5, pollMs.most);
    }
  }

  async function start(id: string, body: { command: string; env: Record<string, string> }): Promise<string> {
    const request_id = crypto.randomUUID();
    const deadline = Date.now() + 60_000;
    for (;;) {
      try {
        // `private` keeps the command and its output, which can hold secrets, out of the history House shows.
        const started = await client.json(of(id, "/commands", { method: "POST", body: { ...body, private: true, request_id }, idempotencyKey: request_id }));
        return (started as unknown as Command).id;
      } catch (error) {
        if (failureCode(error) !== "request_pending" || Date.now() > deadline) throw error;
        await sleep(1_000);
      }
    }
  }

  async function exec(id: string, input: ExecInput): Promise<ExecResult> {
    const stopped: ExecResult = { exitCode: null, timedOut: true };
    if (input.signal?.aborted) return stopped;
    const dir = `/tmp/.sandbox-sdk/exec-${crypto.randomUUID()}`;
    const controller = new AbortController();
    let cancel = () => {};
    const cancelled = new Promise<"cancelled">((resolve) => {
      cancel = () => resolve("cancelled");
    });
    let isCancelled = false;
    void cancelled.then(() => (isCancelled = true));
    const timer = setTimeout(cancel, input.timeoutMs);
    input.signal?.addEventListener("abort", cancel, { once: true });

    let command: string | undefined;
    try {
      const inline = Buffer.byteLength(input.command) <= inlineCommandBytes;
      const files = { ...(inline ? {} : { command: input.command }), ...(input.stdin ? { stdin: input.stdin } : {}) };
      await Promise.all(Object.entries(files).map(([name, text]) => write(id, `${dir}/${name}`, new TextEncoder().encode(text), 0o600)));
      // Timed out or aborted while the files went up, so it never starts.
      if (isCancelled) return stopped;
      const unset = houseAiVars.filter((name) => !(name in input.env)).map((name) => `-u ${name}`);
      const line = ["exec env", ...unset, "perl -e", quote(recorder), quote(dir), quote(input.cwd), ...(inline ? [quote(input.command)] : [])].join(" ");
      command = await start(id, { command: line, env: input.env });

      const output = new Output(id, `${dir}/log`, input.onChunk);
      const following = follow(id, command, output, controller.signal);
      following.catch(() => {});
      const outcome = await Promise.race([following, cancelled]);
      if (outcome !== "cancelled") {
        command = undefined;
        return outcome;
      }
      controller.abort();
      await following.catch(() => {});
      await kill(id, command);
      command = undefined;
      // What it printed until then.
      await output.last().catch(() => {});
      output.finish();
      return stopped;
    } catch (error) {
      if (command) await kill(id, command);
      throw error;
    } finally {
      controller.abort();
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", cancel);
      // Not waited for: nothing depends on it, and only the VM's user can read it.
      void client.cleanup(of(id, "/files", { method: "DELETE", query: { path: dir, recursive: true } })).catch(() => {});
    }
  }

  /** Stops a command and everything it started. */
  async function kill(id: string, command: string) {
    const answer = (await client
      .cleanup(of(id, "/commands/{command}/kill", { method: "POST", params: { command } }))
      .then((response) => response.json())
      .catch(() => undefined)) as Command | undefined;
    if (!answer || answer.state === "running") throw fail("House could not confirm the command stopped. Delete the VM before trying again.", "outcome_unknown", id);
  }

  /** The first request to each port's host. */
  const opening = new Map<string, Promise<void>>();

  /**
   * A new port's first request takes about 5 seconds, while House gets a certificate for its address. So that request is
   * sent as soon as the link is known, while the server on the port still starts. Ends when it is answered or fails.
   */
  function opened({ url, headers }: { url: string; headers?: Record<string, string> }) {
    const { host } = new URL(url);
    const first =
      opening.get(host) ??
      (options.fetch ?? fetch)(url, { headers, redirect: "manual", signal: AbortSignal.timeout(30_000) }).then(
        (response) => void response.body?.cancel(),
        () => void opening.delete(host),
      );
    opening.set(host, first);
    return first;
  }

  return {
    name: "house",
    keyMode: "exact",
    capabilities: new Set(["pause", "snapshot", "snapshot-delete", "size"]),
    // A house is one Linux machine, so every command sees every process.
    procActivity: true,
    client,
    checkKey,
    houses,
    opened,

    create,
    find: async (key) => (await list({})).find((entry) => entry.key === key),
    connect: async (id) => info(await get(id)),
    list,
    destroy,
    exec,
    pause,
    resume,
    snapshot,
    deleteSnapshot,

    files: {
      writeCreatesParents: true,
      writeSupportsMode: true,
      listOrder: "name",
      read,
      readRange: (id, path, { offset, length }) => readRange(id, path, offset, length),
      write: (id, path, data, writeOptions) => write(id, path, data, writeOptions?.mode),
      stat: async (id, path) => fileInfo((await client.json(of(id, "/files/stat", { method: "GET", query: { path } }))) as unknown as FileEntry),
      async list(id, path) {
        const listed = (await client.json(of(id, "/files/list", { method: "GET", query: { path, limit: 1000 } }))) as unknown as { entries: FileEntry[]; truncated: boolean };
        if (listed.truncated) throw fail("House lists at most 1,000 entries of a folder.", "unsupported", id);
        return listed.entries.map(fileInfo);
      },
      mkdir: async (id, path) => void (await client.request(of(id, "/files/mkdir", { method: "POST", body: { path }, idempotencyKey: path }))),
      remove: async (id, path, { recursive }) => void (await removePath(id, path, recursive)),
    },

    // A private port's link carries a token, which goes in a header instead, so it is in no address.
    async previewUrl(id, port) {
      const shared = (await client.json(of(id, "/ports", { method: "POST", body: { port, audience: "private" }, idempotencyKey: String(port) }))) as { url?: unknown };
      if (typeof shared?.url !== "string") throw fail("House returned no link for the port.", "provider", id);
      const url = new URL(shared.url);
      const token = url.searchParams.get("house_token");
      if (!token) throw fail("House returned a private port link with no token.", "provider", id);
      url.searchParams.delete("house_token");
      const preview = { url: url.toString(), headers: { "House-Token": token } };
      void opened(preview);
      return preview;
    },

    native: () => ({ client }),
  };
}

export const houseProvider: ProviderDefinition = {
  id: "house",
  label: "House",
  website: "https://house.dev",
  fields: [{ key: "apiKey", label: "API key", kind: "secret", required: true, placeholder: "hk_...", keyOnly: true }],
  signIn: true,
  sleepOnDisconnect: true,
  features: {
    sleep: "stop",
    keepsDisk: true,
    keepsMemory: false,
  },
  sizes: machines.map((machine) => machine.shape),
  defaultSize: "2x4",
  idleMinutes: 30,
  page: (id) => `https://app.house.dev/dashboard/houses/${id.split("#")[0]}`,

  open(config) {
    if (!config.signIn?.connected()) required(config, "apiKey", "House API key");
    const provider = house({ credentials: signInOrKey("house", config) });
    return {
      ...sdkDriver({ id: "house", provider, sleep: "pause" }),
      // No base snapshots: a new VM is ready 4 to 5 seconds sooner without one, and the $20 plan cannot save any.
      snapshot: undefined,

      // OpenCode has 5 seconds to answer its first check, which a new port's first request can take alone.
      async preview(box, port) {
        const preview = await box.preview(port);
        await provider.opened(preview);
        return preview;
      },

      async verify() {
        await provider.checkKey();
        await provider.client.json({ method: "GET", path: "/houses", query: { limit: 1 } });
      },

      // With those that carry no labels: the person can change a house's purpose, where they are, in House's dashboard,
      // and a VM must not seem deleted then.
      states: async (labels) =>
        new Map<string, ProviderState>((await provider.houses()).filter((entry) => entry.key === undefined || labelled(entry, labels)).map((entry) => [entry.id, entry.state])),
    };
  },
};
