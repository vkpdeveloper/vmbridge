import type { Driver } from "../providers/index.ts";
import type { Box } from "../providers/types.ts";
import type { Backend } from "../vm/backend.ts";
import { maxUploadBytes } from "./attachments.ts";
import { peerChannel } from "./peer-channel.ts";

/** How to open a port on a VM: its own SSH forwards it where the provider has that, and T3 on the VM everywhere else. */
export type LoopbackHost = { sandboxId: string; reverse: NonNullable<Driver["reverse"]> } | { box: Box; backend: Backend };

/** Opens a port on a VM's loopback that VM Bridge answers, until `lifetime` ends. */
export async function openLoopback(host: LoopbackHost, port: number, receive: (request: Request) => Promise<Response>, lifetime: AbortController) {
  if ("box" in host) {
    await peerChannel(host.box, host.backend, { port, receive }, lifetime);
    return;
  }
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, maxRequestBodySize: maxUploadBytes, fetch: receive });
  lifetime.signal.addEventListener("abort", () => void server.stop(true), { once: true });
  const stop = await host.reverse(host.sandboxId, port, server.port!);
  if (lifetime.signal.aborted) stop();
  else lifetime.signal.addEventListener("abort", stop, { once: true });
}
