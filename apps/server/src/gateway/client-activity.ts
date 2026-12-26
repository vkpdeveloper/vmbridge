import type { Hub } from "./hub.ts";
import { str, type Wire } from "./types.ts";

/**
 * Tells every awake VM's T3 that someone is looking at a client, and at which of that VM's folders and threads. T3 only
 * fetches from Git, checks agents and refreshes pull requests in the background for a client it heard from in the last
 * 2 minutes. A sleeping VM has none of that work, so it is not woken, and no VM's answer is waited for.
 */
export function reportActivity(hub: Hub, payload: Wire) {
  const { environmentId: _, scopes, ...report } = payload;
  for (const vmId of hub.fleet.connected()) {
    const own = ((scopes ?? []) as Wire[]).flatMap((scope) => {
      const threadId = str(scope.threadId);
      if (threadId) return hub.store.threadVm(threadId) === vmId ? [scope] : [];
      if (!str(scope.cwd)) return [scope];
      // Only a folder on this VM has another path there.
      const native = hub.into(scope, vmId);
      return native.cwd === scope.cwd ? [] : [native];
    });
    hub.fleet
      .backend(vmId)
      ?.call("server.reportClientActivity", { ...report, scopes: own }, 10_000)
      .catch(() => {});
  }
}
