import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { childEnv, compiled, isNewer, latestVersion, version } from "@vmbridge/server";
import { stopProcess } from "./process.ts";
import { downloadRelease } from "./release.ts";

/** The app in each release, for both kinds of Mac. apps/menubar/bundle.sh makes it. */
const releaseFile = "vmbridge-menubar-darwin.zip";
const appName = "VM Bridge.app";
const installedApp = () => join(homedir(), "Applications", appName);
/** Where the app finds the program that installed it, to update itself with. bundle.sh removes it for an app it builds. */
const programFile = () => join(homedir(), "Library", "Application Support", "dev.vmbridge.menubar", "program");

function run(command: string[]) {
  const result = Bun.spawnSync(command, { env: childEnv() });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString().trim() || `${command[0]} failed.`);
  return result.stdout.toString().trim();
}

/** What the app was built from, which most releases leave as it was. */
function sourceOf(app: string) {
  const plist = join(app, "Contents", "Info.plist");
  if (!existsSync(plist)) return null;
  const result = Bun.spawnSync(["plutil", "-extract", "VMBridgeSource", "raw", "-o", "-", plist], { env: childEnv() });
  return result.exitCode === 0 ? result.stdout.toString().trim() : null;
}

function processesOf(app: string) {
  const executable = join(app, "Contents", "MacOS", "VM Bridge");
  return run(["ps", "-axwwo", "pid=,comm="])
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.slice(line.indexOf(" ")).trim() === executable)
    .map((line) => Number.parseInt(line, 10));
}

/** Opens the installed app. False when macOS could not, which leaves it installed. */
const openApp = () => Bun.spawnSync(["open", installedApp()], { env: childEnv() }).exitCode === 0;
const notOpened = "The menu bar app is installed, but did not open. Open it from ~/Applications.";

/**
 * Installs the zipped app, ending the installed one if it runs. Changes nothing when that one was built from the same
 * source: macOS asks about the saved password again after the app changes.
 */
async function installApp(zipped: Uint8Array) {
  const app = installedApp();
  mkdirSync(dirname(app), { recursive: true });
  // Beside the installed app, so replacing it is a rename on the same disk.
  const work = mkdtempSync(join(dirname(app), ".vmbridge-menubar-"));
  try {
    const zip = join(work, releaseFile);
    writeFileSync(zip, zipped);
    run(["ditto", "-x", "-k", zip, work]);
    const next = join(work, appName);
    mkdirSync(dirname(programFile()), { recursive: true });
    writeFileSync(programFile(), process.execPath);
    const source = sourceOf(next);
    if (source && source === sourceOf(app)) return { changed: false, wasRunning: false };

    const running = processesOf(app);
    const old = join(work, "old.app");
    const replaces = existsSync(app);
    if (replaces) renameSync(app, old);
    try {
      renameSync(next, app);
    } catch (error) {
      if (replaces) renameSync(old, app);
      throw error;
    }
    for (const pid of running) await stopProcess(pid, "SIGTERM", 5_000);
    return { changed: true, wasRunning: running.length > 0 };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** Installs the app from the release this VM Bridge came from, and opens it. */
async function installAndOpen() {
  const { changed } = await installApp(await downloadRelease(version, releaseFile));
  if (!openApp()) throw new Error(notOpened);
  return changed;
}

/** For the dashboard's Install button. Undefined where the app can't be installed from a release. */
export const menubarInstall =
  process.platform === "darwin" && compiled
    ? {
        installed: () => existsSync(installedApp()),
        install: async () => void (await installAndOpen()),
      }
    : undefined;

/**
 * `vmbridge menubar`. The app runs it with `--update` and the release of a VM Bridge it follows on another machine. That
 * can be newer than the `vmbridge` here, so this takes the latest app, and does not open one that is up to date.
 */
export async function menubar({ update }: { update: string | undefined }) {
  if (process.platform !== "darwin") throw new Error("The menu bar app runs on macOS only.");
  if (!compiled) {
    return console.log(`VM Bridge ${version} runs from source here (with Bun). Build the app from it with \`apps/menubar/bundle.sh --install\`.`);
  }
  if (update) {
    if (!existsSync(installedApp())) throw new Error("The menu bar app is not installed. Install it with `vmbridge menubar`.");
    const latest = await latestVersion();
    // One on Cloudflare can run a release a few minutes before it is out.
    if (isNewer(update, latest)) throw new Error(`VM Bridge ${update} is not out yet.`);
    return replaceApp(latest);
  }
  console.log("Downloading the menu bar app...");
  if (!(await installAndOpen())) return console.log("The menu bar app was up to date already.");
  console.log("VM Bridge is in your menu bar. `vmbridge update` keeps it up to date.");
}

async function replaceApp(release: string) {
  const { changed, wasRunning } = await installApp(await downloadRelease(release, releaseFile));
  if (changed) console.log("Updated the menu bar app.");
  if (wasRunning && !openApp()) console.log(notOpened);
}

/** Updates the app where it is installed. VM Bridge itself is updated by now, so a failure here is only told. */
export async function updateMenubar(release: string) {
  if (process.platform !== "darwin" || !existsSync(installedApp())) return;
  try {
    await replaceApp(release);
  } catch (error) {
    console.log(`The menu bar app was not updated. ${error instanceof Error ? error.message : String(error)}`);
    console.log("Try again with `vmbridge menubar`.");
  }
}
