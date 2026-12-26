import type { Backend } from "../vm/backend.ts";
import { str } from "./types.ts";

/** As long as T3 keeps a pasted key no message has named. */
const keepMs = 24 * 60 * 60_000;
/** T3's limit for one key. */
const maxLength = 4096;
const maxKeys = 500;
/** The path clients put in the message. T3's apps recognize one by its `/secrets/files/<32 hex digits>`. */
export const draftKeyFolder = "/vmbridge-draft/secrets/files/";
export const draftKeyPath = new RegExp(`${draftKeyFolder}[0-9a-f]{32}`, "g");

interface DraftKey {
  threadId: string;
  value: string;
  expiresAt: number;
  /** The file each VM it was given to keeps it in, so a retried message does not save it again. */
  files: Map<string, string>;
}

/**
 * Keys pasted into a thread that has no VM yet: its first message chooses one. Until then only this process has them.
 * They are never written to the database, so a restart loses them and the message says to paste them again.
 */
export class DraftKeys {
  private readonly keys = new Map<string, DraftKey>();

  /** Keeps a key and returns a path that stands for it until `handOver`. */
  hold(threadId: string, value: string) {
    if (!value.trim() || value.length > maxLength) throw new Error("A key must have 1 to 4,096 characters.");
    this.sweep();
    if (this.keys.size >= maxKeys) this.keys.delete(this.keys.keys().next().value!);
    const path = `${draftKeyFolder}${crypto.randomUUID().replaceAll("-", "")}`;
    this.keys.set(path, { threadId, value, expiresAt: Date.now() + keepMs, files: new Map() });
    return path;
  }

  /**
   * Saves the key on the VM a message goes to, as T3 does for a pasted key, and returns the file it is in there. The
   * message can be for another thread than the draft's: T3 starts one for each model a draft is sent to. Only whoever
   * pasted the key knows its path.
   */
  async handOver(path: string, vmId: string, backend: Backend, signal?: AbortSignal) {
    const key = this.keys.get(path);
    if (!key || key.expiresAt <= Date.now()) {
      throw new Error("VM Bridge no longer has a key pasted into this message. Remove it and paste it again.");
    }
    const saved = key.files.get(vmId);
    if (saved) return saved;
    const answer = await backend.call<{ file?: unknown }>("secrets.storePasted", { threadId: key.threadId, value: key.value }, 60_000, signal);
    const file = str(answer.file);
    if (!file) throw new Error(`The T3 server on VM ${vmId} did not say where it saved a pasted key.`);
    key.files.set(vmId, file);
    return file;
  }

  sweep() {
    for (const [path, key] of this.keys) if (key.expiresAt <= Date.now()) this.keys.delete(path);
  }
}
