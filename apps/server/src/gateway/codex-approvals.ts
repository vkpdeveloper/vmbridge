// Tools of T3's own MCP servers that Codex may use in a project without asking. T3 remembers one on the VM where the
// user picked "always allow", and takes no approval from a client, so VM Bridge lists them all and passes on what the
// user revokes.
import { isDeepStrictEqual } from "node:util";
import type { Backend } from "../vm/backend.ts";
import type { Hub } from "./hub.ts";
import type { ServerConfig, Wire } from "./types.ts";

const held = (config: ServerConfig | undefined) => (config?.settings?.codexMcpToolApprovals ?? []) as Wire[];

/** Every approval a VM remembers, without those it is still to be told are revoked. */
export function codexApprovals(hub: Hub): Wire[] {
  const pending = hub.settings.get("approvalRevokes");
  const listed: Wire[] = [];
  for (const vm of hub.store.vms()) {
    if (vm.state === "gone") continue;
    for (const approval of held(hub.nativeConfig(vm.id))) {
      const revoked = pending.some((entry) => entry.vmId === vm.id && isDeepStrictEqual(entry.approval, approval));
      if (!revoked && !listed.some((entry) => isDeepStrictEqual(entry, approval))) listed.push(approval);
    }
  }
  return listed;
}

/** Revokes approvals on every VM that remembers one: now on the awake ones, and on the others as they connect. */
export async function revokeApprovals(hub: Hub, approvals: Wire[]) {
  const pending = hub.settings.get("approvalRevokes");
  for (const vm of hub.store.vms()) {
    for (const approval of held(hub.nativeConfig(vm.id))) {
      if (approvals.some((entry) => isDeepStrictEqual(entry, approval))) pending.push({ vmId: vm.id, approval });
    }
  }
  hub.settings.set("approvalRevokes", pending);
  await Promise.all(
    hub.fleet.connected().map(async (vmId) => {
      const backend = hub.fleet.backend(vmId);
      if (backend) await sendRevokes(hub, vmId, backend);
    }),
  );
}

/** Tells a VM what was revoked while it slept. Never throws: what fails stays pending for its next connection. */
export async function sendRevokes(hub: Hub, vmId: string, backend: Backend) {
  const mine = hub.settings.get("approvalRevokes").filter((entry) => entry.vmId === vmId);
  if (!mine.length) return;
  try {
    const patch = { revokeCodexMcpToolApprovals: mine.map((entry) => entry.approval) };
    const settings = await backend.call<Wire>("server.updateSettings", { patch }, 15_000);
    const sent = (entry: { vmId: string; approval: Wire }) => mine.some((other) => isDeepStrictEqual(other, entry));
    hub.settings.set("approvalRevokes", hub.settings.get("approvalRevokes").filter((entry) => !sent(entry)));
    hub.noteSettings(vmId, settings);
  } catch (error) {
    console.warn(`[hub] could not revoke Codex tool approvals on VM ${vmId}: ${error instanceof Error ? error.message : "unknown error"}`);
  }
}
