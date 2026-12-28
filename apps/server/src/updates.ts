// Moving VM Bridge to a newer release: the Update button, automatic updates and the notification that there is one.

import type { BridgeUpdate } from "@vmbridge/contracts";
import type { Fleet } from "./fleet.ts";
import type { Job } from "./jobs.ts";
import { releaseCheckMs, type releaseCheck } from "./release.ts";
import type { Settings } from "./settings.ts";
import type { Store } from "./store.ts";

export interface UpdatesDeps {
  settings: Settings;
  store: Pick<Store, "vms">;
  fleet: Pick<Fleet, "emit" | "listenerCount" | "leased" | "moving">;
  release: Pick<ReturnType<typeof releaseCheck>, "available" | "refresh">;
  how: BridgeUpdate["how"];
  /** Whether a restart changes the address devices use, as with a random trycloudflare.com one. */
  temporaryAddress: () => boolean;
  /**
   * Installs `version`. When it works, this process is stopped before it settles. It settles with nothing installed when
   * `ready` is false once the download is done. Null where VM Bridge can't.
   */
  install: ((version: string, ready: () => boolean) => Promise<void>) | null;
}

export class Updates {
  /** An install is running. Another one asked for meanwhile does nothing. */
  private installing = false;
  private failed: { version: string; error: string; at: number } | null = null;

  constructor(private readonly deps: UpdatesDeps) {}

  /** Null where VM Bridge can't install a release itself. */
  get automatic() {
    return this.deps.install ? this.deps.settings.get("autoUpdate") : null;
  }

  get temporaryAddress() {
    return this.deps.temporaryAddress();
  }

  status(): BridgeUpdate | null {
    const version = this.deps.release.available();
    if (!version) return null;
    return { version, how: this.deps.how, installing: this.installing, error: this.failure(version)?.error ?? this.undone(version) };
  }

  /** Looks for a newer release now. False when GitHub could not be asked. */
  check() {
    return this.deps.release.refresh();
  }

  /** False when there is nothing to install, or VM Bridge can't. */
  install({ automatic = false } = {}) {
    const { fleet, release, install } = this.deps;
    const version = release.available();
    if (!install || !version) return false;
    if (this.installing) return true;
    this.installing = true;
    this.failed = null;
    // Work can start, or automatic updates be turned off, while the release downloads.
    void install(version, () => !automatic || this.mayRestart())
      .catch((error) => {
        this.failed = { version, error: error instanceof Error ? error.message : String(error), at: Date.now() };
      })
      .finally(() => {
        this.installing = false;
        fleet.emit("changed");
        this.notify();
      });
    fleet.emit("changed");
    return true;
  }

  readonly job: Job = {
    name: "automatic update",
    everyMs: 60_000,
    run: async () => {
      this.notify();
      const version = this.deps.release.available();
      // A release that did not start here would not start the next time either. The Update button still tries it.
      if (!version || this.undone(version) || !this.mayRestart()) return;
      // After a failure, such as no internet, it waits as long as between two checks.
      if (Date.now() - (this.failure(version)?.at ?? 0) < releaseCheckMs) return;
      this.install({ automatic: true });
    },
  };

  /** Tells about each release once, and once more when it could not be installed. */
  notify() {
    const { fleet, settings } = this.deps;
    const update = this.status();
    // With no dashboard or menu bar app connected, the next run tries again.
    if (!update || update.installing || !fleet.listenerCount("notice")) return;
    const notified = update.error ? `${update.version} failed` : update.version;
    const last = settings.get("updateNotified");
    if (last === notified || last === `${update.version} failed`) return;
    settings.set("updateNotified", notified);
    fleet.emit("notice", {
      tag: "update",
      title: update.error ? `VM Bridge ${update.version} was not installed` : `VM Bridge ${update.version} is available`,
      body: update.error ?? this.next(),
    });
  }

  private next() {
    if (this.automatic && !this.temporaryAddress) return "It installs by itself once no command or terminal is running.";
    if (this.deps.how === "command") return "Run `vmbridge update` to install it.";
    return "Open VM Bridge to update.";
  }

  /** The last install, if it was of `version` and failed. */
  private failure(version: string) {
    return this.failed?.version === version ? this.failed : null;
  }

  /** Why an update to `version` was undone. That restarted VM Bridge, so the reason comes from the database. */
  private undone(version: string) {
    const failed = this.deps.settings.get("failedUpdate");
    return failed?.version === version ? failed.reason : null;
  }

  /** Whether VM Bridge may restart unasked. No one may be there to give devices a new address. */
  private mayRestart() {
    return this.automatic === true && !this.temporaryAddress && this.quiet();
  }

  /** Whether a restart would cut nothing off. Agents work on their VMs, so they run on through it. */
  private quiet() {
    const { fleet, store } = this.deps;
    return store.vms().every((vm) => vm.state !== "provisioning" && vm.state !== "starting" && !fleet.leased(vm.id) && !fleet.moving(vm.id));
  }
}
