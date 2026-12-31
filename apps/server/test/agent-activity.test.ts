import { EventEmitter } from "node:events";
import { expect, test } from "bun:test";
import { openDatabase } from "../src/bun/sqlite.ts";
import type { Fleet } from "../src/fleet.ts";
import { Hub } from "../src/gateway/hub.ts";
import type { Wire } from "../src/gateway/types.ts";
import { Settings } from "../src/settings.ts";
import { Store } from "../src/store.ts";
import type { Traffic } from "../src/traffic.ts";
import { testEncryption } from "./key.ts";

const reported = (capabilities: Wire) => {
  const store = new Store(openDatabase(":memory:"), testEncryption);
  store.insertVm({ id: "vm1", provider: "boxd", name: "vm1", size: "2x8", state: "ready", createdAt: 0 });
  store.saveSnapshot("vm1", "config", { environment: { orchestrationProtocolVersion: 2, capabilities }, providers: [], settings: {} });
  const fleet = Object.assign(new EventEmitter(), { backend: () => undefined }) as unknown as Fleet;
  const hub = new Hub(store, new Settings(store.db), fleet, { record: () => {} } as unknown as Traffic, { get: () => null, lastDisk: () => null });
  return [hub.descriptor(), hub.config().environment];
};

test("phones are told no lock screen activity updates come, whatever a VM's T3 says", () => {
  // Phones start one unless the flag is exactly false, so leaving it out is not enough.
  for (const capabilities of [{}, { agentActivityPublishing: true }]) {
    for (const environment of reported(capabilities)) {
      expect(environment).toMatchObject({ capabilities: { agentActivityPublishing: false } });
    }
  }
});
