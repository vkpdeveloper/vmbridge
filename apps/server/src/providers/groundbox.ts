import { groundboxNative } from "./groundbox-native.ts";
import { sdkDriver } from "./sdk.ts";
import { required, shape, type ProviderDefinition } from "./types.ts";

/** Groundbox (groundbox.dev). Sleep is a pause that saves memory, so T3 is still running after a wake. */
export const groundboxProvider: ProviderDefinition = {
  id: "groundbox",
  label: "Groundbox",
  website: "https://groundbox.dev",
  fields: [{ key: "apiKey", label: "API key", kind: "secret", required: true, placeholder: "gbx_..." }],
  features: { sleep: "pause", keepsDisk: true, keepsMemory: true, limitsInternet: true },
  // The most memory each may have, as the price is for the vCPUs alone.
  sizes: [shape(1, 4, { diskGb: 40 }), shape(2, 8, { diskGb: 40 }), shape(4, 16, { diskGb: 40 }), shape(8, 32, { diskGb: 80 }), shape(16, 64, { diskGb: 100 })],
  defaultSize: "2x8",
  open(config) {
    required(config, "apiKey", "Groundbox API key");
    // VMs already awake read the key saved now: they use a new key, and stop once it is removed.
    const provider = groundboxNative(() => required({ values: config.latest?.() ?? config.values }, "apiKey", "Groundbox API key"));
    const base = sdkDriver({
      id: "groundbox",
      provider,
      sleep: "pause",
      // Groundbox pauses a VM after this long without commands, file transfers or preview traffic, in case VM Bridge is
      // down. VM Bridge's ping on the T3 socket counts as traffic, so it never fires while VM Bridge holds the VM.
      create: { idleTimeoutMs: 60 * 60_000 },
      reachableHosts: provider.reachableHosts,
    });
    return { ...base, verify: provider.verify };
  },
};
