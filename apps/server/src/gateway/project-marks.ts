// Pinned and archived projects, which T3 keeps on the server that has the project. VM Bridge keeps them itself, by
// project ID: a repository can be on several VMs or none, a VM can be asleep, and a T3 from before `projectOrganization`
// drops both without an error. VMs are told, for their agents and as T3 refuses to move a thread to an archived project.
import { isDeepStrictEqual } from "node:util";
import { message } from "../fleet.ts";
import { primaryVm } from "../store.ts";
import type { Hub } from "./hub.ts";
import type { Row, Wire } from "./types.ts";

/** When a project was pinned and archived, as T3 has them on its row. Null once undone, and missing while nobody did either. */
export interface Marks {
  pinnedAt?: string | null;
  archivedAt?: string | null;
}

/** What a `project.update` calls each. */
const flags = { pinnedAt: "pinned", archivedAt: "archived" } as const;
const fields = ["pinnedAt", "archivedAt"] as const;

export class ProjectMarks {
  /** By project ID, which a client may pick: as a key of an object, `__proto__` would not be saved. */
  private readonly saved: Map<string, Marks>;
  /** By VM and project, while the VM is being told: the latest it reported meanwhile. */
  private readonly telling = new Map<string, Row | null>();
  /**
   * By VM and project, the project's `updatedAt` as T3 answered when last told. T3 reports each change twice, a little
   * later: taken for news, one overtaken by the next change would undo that.
   */
  private readonly told = new Map<string, string>();

  constructor(private readonly hub: Hub) {
    this.saved = new Map(Object.entries(hub.settings.get("projectMarks")));
  }

  /** What clients see over the project's row. */
  of(projectId: string): Marks {
    return this.saved.get(projectId) ?? {};
  }

  /** Whether a `project.update` pins or archives, or undoes it, and whether it does nothing else. */
  asked(update: Wire) {
    const { type, commandId: _, projectId: __, pinned, archived, ...rest } = update;
    const marks = type === "project.update" && [pinned, archived].some((value) => typeof value === "boolean");
    return { marks, only: marks && Object.values(rest).every((value) => value === undefined) };
  }

  /** Saves what a client asked for, `row` being the project as it sees it, and tells the awake VMs. */
  set(row: Row, update: Wire) {
    const marks = { ...this.of(row.id) };
    for (const field of fields) {
      const value = update[flags[field]];
      // Asked again, it keeps its time, as in T3.
      if (typeof value === "boolean") marks[field] = value ? ((row[field] as string | null | undefined) ?? new Date().toISOString()) : null;
    }
    this.save(row.id, marks);
    for (const vmId of this.hub.projectVms(row.id)) void this.tell(vmId, row.id);
  }

  /** A VM lists its projects as it connects. It may have slept through a change, or be back from an older copy. */
  listed(vmId: string, projects: Row[]) {
    for (const row of projects) {
      this.told.delete(`${vmId}/${row.id}`);
      this.compare(vmId, row);
    }
  }

  /**
   * A VM reports a change to a project, `before` being its row until then. An agent there can pin and archive too:
   * VM Bridge saves that when the VM is the project's primary, which its other VMs follow (see `Hub.followPrimaries`).
   */
  changed(vmId: string, row: Row, before: Row | undefined) {
    this.compare(vmId, row, before);
  }

  forget(projectId: string) {
    if (this.saved.delete(projectId)) this.hub.settings.set("projectMarks", Object.fromEntries(this.saved));
  }

  private save(projectId: string, marks: Marks) {
    this.saved.set(projectId, marks);
    this.hub.settings.set("projectMarks", Object.fromEntries(this.saved));
  }

  /** Whether a VM's T3 has pins and archives. An older one answers as if it did, and changes nothing. */
  private keeps(vmId: string) {
    return (this.hub.nativeConfig(vmId)?.environment?.capabilities as Wire | undefined)?.projectOrganization === true;
  }

  /** Saves what was changed on the VM, and tells it what else differs from what is saved. Returns whether it saved any. */
  private compare(vmId: string, row: Row, before?: Row): boolean {
    if (!this.keeps(vmId)) return false;
    const key = `${vmId}/${row.id}`;
    if (this.telling.has(key)) {
      this.telling.set(key, row);
      return false;
    }
    if (String(row.updatedAt) <= (this.told.get(key) ?? "")) return false;
    const project = this.hub.store.project(row.id);
    const primary = !project || primaryVm(project)?.vmId === vmId;
    const marks = this.of(row.id);
    const differs = fields.filter((field) => (row[field] != null) !== (marks[field] != null));
    const made = primary ? differs.filter((field) => marks[field] === undefined || (before && (before[field] != null) !== (row[field] != null))) : [];
    if (made.length) {
      this.save(row.id, { ...marks, ...Object.fromEntries(made.map((field) => [field, row[field] ?? null])) });
      for (const other of this.hub.projectVms(row.id)) if (other !== vmId) void this.tell(other, row.id);
    }
    if (differs.some((field) => !made.includes(field) && marks[field] !== undefined)) void this.tell(vmId, row.id);
    return made.length > 0;
  }

  /**
   * Gives an awake VM what is saved, again if that changes meanwhile. One asleep gets it as it connects, and one that
   * did not take it once it next reports the project.
   */
  private async tell(vmId: string, projectId: string) {
    const key = `${vmId}/${projectId}`;
    if (this.telling.has(key)) return;
    this.telling.set(key, null);
    let sent: Wire = {};
    /** The project as T3 answered the last send, unless that failed. */
    let answered: Row | undefined;
    for (;;) {
      const backend = this.hub.fleet.backend(vmId);
      const marks = this.of(projectId);
      const update = Object.fromEntries(fields.flatMap((field) => (marks[field] === undefined ? [] : [[flags[field], marks[field] !== null]])));
      if (!backend || !this.keeps(vmId) || isDeepStrictEqual(update, sent)) break;
      sent = update;
      answered = undefined;
      try {
        answered = await backend.call<Row>("projects.mutate", { type: "project.update", commandId: crypto.randomUUID(), projectId, ...update });
        this.told.set(key, String(answered.updatedAt));
      } catch (error) {
        console.warn(`[hub] could not pin or archive project ${projectId} on VM ${vmId}: ${message(error)}`);
      }
    }
    const latest = this.telling.get(key);
    this.telling.delete(key);
    // One newer than the answer is a change made on the VM since. Clients were last shown the shell before it was saved.
    if (latest && this.compare(vmId, latest, answered)) this.hub.showMarks();
  }
}
