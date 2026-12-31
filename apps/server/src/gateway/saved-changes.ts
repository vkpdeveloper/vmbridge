import type { Encryption } from "../encryption.ts";
import type { Sql } from "../sql.ts";
import type { Backend } from "../vm/backend.ts";
import type { Worktree } from "./files.ts";
import type { Wire } from "./types.ts";

/** The two parts T3 sends a VCS status in. */
interface Status {
  local: Wire & { workingTree: Wire & { files: Wire[] } };
  remote: Wire;
}

/** T3's `ReviewDiffPreviewSource`: one comparison, such as the uncommitted changes. */
interface Source extends Wire {
  kind: string;
  baseRef: string | null;
  diff: string;
  diffHash: string;
  truncated: boolean;
  files?: (Wire & { path: string; previousPath: string | null })[];
}

interface Preview extends Wire {
  sources: Source[];
}

/** Room for sealing the text under Durable Object SQL's 2 MB limit. */
const maxBytes = 1_400_000;
const fits = (text: string) => Buffer.byteLength(text) <= maxBytes;
/** A VM that goes away this long after its changes were saved, as when that sleep was called off, may have others by now. */
const staleMs = 5 * 60_000;

/** A status without its list of files, as T3 sends it to clients that ask for none. */
export const withoutFiles = ({ workingTree, ...local }: Status["local"]) => ({
  ...local,
  workingTree: { ...workingTree, files: [], filesOmitted: true, fileCount: workingTree.fileCount ?? workingTree.files.length },
});

/** A path as Git writes it in a patch: in quotes, byte by byte, once it has more than plain ASCII in it. */
function quoted(path: string) {
  if (/^[ !#-[\]-~]*$/.test(path)) return path;
  const bytes = [...Buffer.from(path)].map((byte) => {
    const char = String.fromCharCode(byte);
    if (byte >= 7 && byte <= 13) return `\\${"abtnvfr"[byte - 7]}`;
    return byte < 32 || byte > 126 ? `\\${byte.toString(8).padStart(3, "0")}` : /["\\]/.test(char) ? `\\${char}` : char;
  });
  return `"${bytes.join("")}"`;
}

/** What T3 answers for one file of a comparison, or nothing for a file it does not have. */
function patchOf(source: Source, path: string): Source[] {
  const file = source.files?.find((entry) => entry.path === path);
  if (!file) return [];
  const [before, after] = [`a/${file.previousPath ?? path}`, `b/${path}`];
  const header = `diff --git ${before} ${after}\n`;
  // Only after a line feed: `^` also matches after a carriage return, which a changed line can have in it.
  const patches = source.diff.split(/(?<=\n)(?=diff --git )/);
  // Two for a file that became a link, or a link that became a file.
  const own = patches.filter((patch) => patch.startsWith(header) || patch.startsWith(`diff --git ${quoted(before)} ${quoted(after)}\n`));
  // T3 cuts a diff at a size, so the last patch may not be whole, and later files have none. One that is only its header
  // shows as too large, where an empty one would show as failed.
  const truncated = source.truncated && (!own.length || own.at(-1) === patches.at(-1));
  if (!own.length && !truncated) return [];
  const mode = file.changeType === "new" || file.changeType === "deleted" ? `${file.changeType} file mode 100644\n` : "";
  return [{ ...source, diff: own.join("") || header + mode, diffHash: `${source.diffHash}:${path}`, truncated, files: [file] }];
}

/** The comparisons a `review.getDiffPreview` request is for, or undefined when they were not saved. */
function asked(sources: Source[], input: Wire): Source[] | undefined {
  if (input.commitSha !== undefined) return undefined;
  const files = (input.file ? [input.file] : input.files) as { path: string; sourceKind: string }[] | undefined;
  const kind = files?.[0]?.sourceKind ?? input.sourceKind;
  const wanted = sources.filter(
    (source) => (kind === undefined || source.kind === kind) && (source.kind !== "branch-range" || input.baseRef === undefined || input.baseRef === source.baseRef),
  );
  const found = files ? wanted.slice(0, 1).flatMap((source) => files.flatMap(({ path }) => patchOf(source, path))) : wanted;
  return found.length ? found : undefined;
}

/**
 * The VCS status and diff each checkout on a VM had as it went to sleep, as its T3 told them, so that work nobody
 * committed still shows while the VM sleeps. An awake VM is always asked instead. Paths are the VM's own.
 */
export class SavedChanges {
  private readonly capturing = new Map<string, Promise<void>>();

  constructor(
    private readonly db: Sql,
    private readonly encryption: Encryption,
  ) {}

  /**
   * Reads every checkout on a VM about to sleep, a few at a time, within `budgetMs`. What T3 does not tell by then is not
   * saved, and what was saved before goes first, as it may be wrong by now. A second sleep asked for meanwhile shares the
   * running read: one of its own would drop these rows, and the first sleep can end the connection before it has others.
   */
  capture(vmId: string, backend: Pick<Backend, "call">, checkouts: readonly Worktree[], budgetMs: number) {
    const running = this.capturing.get(vmId);
    if (running) return running;
    const capture = this.readAll(vmId, backend, checkouts, budgetMs).finally(() => this.capturing.delete(vmId));
    this.capturing.set(vmId, capture);
    return capture;
  }

  private async readAll(vmId: string, backend: Pick<Backend, "call">, checkouts: readonly Worktree[], budgetMs: number) {
    this.forget(vmId);
    const queue = [...checkouts];
    const signal = AbortSignal.timeout(budgetMs);
    const next = async (): Promise<void> => {
      const checkout = queue.shift();
      if (!checkout || signal.aborted) return;
      await this.read(vmId, checkout, (tag, payload) => backend.call(tag, { cwd: checkout.path, ...payload }, budgetMs, signal)).catch(() => {});
      return next();
    };
    await Promise.all([next(), next(), next(), next()]);
  }

  private async read(vmId: string, { projectId, path }: Worktree, ask: (tag: string, payload: Wire) => Promise<Wire | null>) {
    // `localOnly` reads git again, but asks no git host, which could take seconds.
    const status = await ask("vcs.refreshStatus", { localOnly: true });
    // A folder that is gone, or one with several repositories in it.
    if (status?.isRepo !== true) return;
    // Clients read the diff again when the status changes. Without `headSha`, it always does once the VM answers itself.
    const { hasUpstream, aheadCount, behindCount, aheadOfDefaultCount, pr, refsRevision: _, refsDigest: __, headSha: ___, ...rest } = status;
    const local = rest as Status["local"];
    const remote = { hasUpstream, aheadCount, behindCount, aheadOfDefaultCount, pr };
    let text = JSON.stringify({ local, remote });
    if (!fits(text)) text = JSON.stringify({ local: withoutFiles(local), remote });
    this.db.run("INSERT OR REPLACE INTO saved_changes (project_id, vm_id, path, status, saved_at) VALUES (?, ?, ?, ?, ?)", projectId, vmId, path, this.seal(text, vmId, path, "status"), Date.now());

    const preview = (await ask("review.getDiffPreview", {})) as Preview | null;
    if (!preview) return;
    let diff = JSON.stringify(preview);
    // As T3 answers when it cannot list every file.
    if (!fits(diff)) diff = JSON.stringify({ ...preview, sources: preview.sources.map(({ files: _, ...source }) => ({ ...source, truncated: true })) });
    if (fits(diff)) this.db.run("UPDATE saved_changes SET diff = ? WHERE vm_id = ? AND path = ?", this.seal(diff, vmId, path, "diff"), vmId, path);
  }

  status(vmId: string, { projectId, path }: Worktree) {
    return this.saved<Status>(vmId, projectId, path, "status");
  }

  /** T3's `review.getDiffPreview` answer, or undefined when what it asks for was not saved. */
  preview(vmId: string, { projectId, path }: Worktree, input: Wire): Preview | undefined {
    const preview = this.saved<Preview>(vmId, projectId, path, "diff");
    const sources = preview && asked(preview.sources, input);
    return sources && { ...preview, sources };
  }

  /** Drops what was saved of a VM, which has its own answers now. */
  forget(vmId: string) {
    this.db.run("DELETE FROM saved_changes WHERE vm_id = ?", vmId);
  }

  /** Drops what was saved too long before a VM went away to still be what it has. */
  forgetStale(vmId: string) {
    this.db.run("DELETE FROM saved_changes WHERE vm_id = ? AND saved_at < ?", vmId, Date.now() - staleMs);
  }

  /** Drops what was saved of checkouts other than these, as their threads are gone. */
  keepOnly(vmId: string, checkouts: readonly Worktree[]) {
    const kept = new Set(checkouts.map(({ path }) => path));
    for (const { path } of this.db.all<{ path: string }>("SELECT path FROM saved_changes WHERE vm_id = ?", vmId)) {
      if (!kept.has(path)) this.db.run("DELETE FROM saved_changes WHERE vm_id = ? AND path = ?", vmId, path);
    }
  }

  private seal(text: string, vmId: string, path: string, part: "status" | "diff") {
    return this.encryption.seal(text, `changes:${vmId}:${path}:${part}`);
  }

  private saved<T>(vmId: string, projectId: string, path: string, part: "status" | "diff"): T | undefined {
    const row = this.db.one<{ data: string | null }>(`SELECT ${part} AS data FROM saved_changes WHERE vm_id = ? AND path = ? AND project_id = ?`, vmId, path, projectId);
    if (!row?.data) return undefined;
    try {
      return JSON.parse(this.encryption.open(row.data, `changes:${vmId}:${path}:${part}`)) as T;
    } catch {
      return undefined;
    }
  }
}
