import type { Box } from "../providers/index.ts";
import { quote, root, runProgram, t3DataDir } from "./runtime.ts";

/** What T3's requests do not say of a VM's workflows, and VM Bridge needs before the VM may sleep. */
export interface WorkflowNeeds {
  /**
   * Runs a sleep would cut off: their own code runs, or an agent that is starting or on a linked machine. With when T3
   * last noted anything of the run or its steps.
   */
  running: { run: string; changedAt: number }[];
  /** When T3 goes on by itself, in milliseconds: a schedule by its trigger's ID, a run's sleep or timeout by the run's. */
  times: { trigger?: string; run?: string; at: number }[];
  /** What T3 only learns by asking: new issues and pull requests, and one, or an agent on a linked machine, a run waits on `since`. */
  polls: { trigger?: string; run?: string; since?: number }[];
  /** The secret half of each webhook's address, by the webhook's ID. */
  hooks: { id: string; token: string }[];
}

/**
 * Reads T3's own database, whose tables are in `110_Workflows.ts` in T3 Code. A schedule's next time and a webhook's
 * address are in no answer T3 gives clients.
 */
const script = `const fs = require("fs");
const file = process.argv[1];
const needs = { running: [], times: [], polls: [], hooks: [] };
if (fs.existsSync(file)) {
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(file, { readOnly: true });
  const all = (sql) => db.prepare(sql).all();
  const open = "run_id IN (SELECT run_id FROM workflow_runs WHERE ended_at IS NULL AND status != 'paused')";
  const time = (name, id, text) => { const at = Date.parse(text); if (Number.isFinite(at)) needs.times.push({ [name]: id, at }); };
  if (all("SELECT 1 FROM sqlite_master WHERE name = 'workflow_runs'").length) {
    const working = "SELECT run_id FROM workflow_runs WHERE ended_at IS NULL AND status = 'running' UNION SELECT run_id FROM workflow_steps WHERE status = 'running' AND (kind = 'step' OR (kind = 'agent' AND (thread_id IS NULL OR environment_id IS NOT NULL))) AND " + open;
    needs.running = all("SELECT r.run_id AS run, r.updated_at AS at, MAX(s.started_at) AS started, MAX(s.ended_at) AS ended FROM workflow_runs r LEFT JOIN workflow_steps s ON s.run_id = r.run_id WHERE r.run_id IN (" + working + ") GROUP BY r.run_id")
      .map(({ run, at, started, ended }) => ({ run, changedAt: Math.max(...[at, started, ended].map((text) => Date.parse(text) || 0)) }));
    for (const row of all("SELECT trigger_id AS id, next_at AS at FROM workflow_triggers")) {
      if (/\\/(every|daily):[^/]*$/.test(row.id)) time("trigger", row.id, row.at);
      else needs.polls.push({ trigger: row.id });
    }
    for (const row of all("SELECT run_id AS id, deadline AS at FROM workflow_waits WHERE deadline IS NOT NULL AND signalled_at IS NULL AND " + open)) time("run", row.id, row.at);
    for (const row of all("SELECT run_id AS id, detail AS at FROM workflow_steps WHERE kind = 'sleep' AND status = 'running' AND " + open)) time("run", row.id, row.at);
    for (const row of all("SELECT run_id AS id, opened_at AS at FROM workflow_waits WHERE watch_json IS NOT NULL AND (json_extract(watch_json, '$.agent') IS NULL OR json_extract(watch_json, '$.agent.turn.environment') IS NOT NULL) AND signalled_at IS NULL AND " + open)) needs.polls.push({ run: row.id, since: Date.parse(row.at) });
    needs.hooks = all("SELECT hook_id AS id, token FROM workflow_hooks");
  }
  db.close();
}
process.stdout.write(JSON.stringify(needs));`;

export async function readWorkflowNeeds(box: Box, dataDir = t3DataDir): Promise<WorkflowNeeds> {
  const program = `. ${root}/env\nnode -e ${quote(script)} ${quote(`${dataDir}/userdata/statev2.sqlite`)}`;
  return JSON.parse(await runProgram(box, program, "Reading its workflows", 20_000)) as WorkflowNeeds;
}

/** A webhook's ID in T3, from the names in its workflow (`hookId` in T3 Code's `Workflows.ts`). */
export const workflowHookId = (workflow: string, name: string) =>
  `wf-${[workflow, name].map((part) => encodeURIComponent(part).replaceAll(".", "%2E")).join(".")}`;

export const workflowsDir = `${t3DataDir}/workflows`;
