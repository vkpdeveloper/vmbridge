// VM Bridge's own releases on GitHub: the dashboard's update notice and `vmbridge update` both read them.

import { githubHeaders } from "./github.ts";
import type { Job } from "./jobs.ts";
import type { Settings } from "./settings.ts";

export const releaseRepo = "vkpdeveloper/vmbridge";

/** Checked at most this often in the background, since GitHub limits requests without a token to 60 an hour. */
export const releaseCheckMs = 6 * 60 * 60_000;

type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;

/** The latest release's version, such as 1.2.0, from its tag. GitHub leaves drafts and prereleases out of "latest". */
export async function latestVersion(fetcher: Fetcher = fetch): Promise<string> {
  const response = await fetcher(`https://api.github.com/repos/${releaseRepo}/releases/latest`, {
    headers: githubHeaders(),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`GitHub answered ${response.status} when asked for the latest release.`);
  const { tag_name: tag } = (await response.json()) as { tag_name?: unknown };
  if (typeof tag !== "string" || !parse(tag)) throw new Error("The latest release has no version tag.");
  return tag.replace(/^v/, "");
}

function parse(version: string) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([\w.]+))?$/.exec(version.trim());
  return match ? { numbers: [Number(match[1]), Number(match[2]), Number(match[3])], prerelease: match[4] !== undefined } : null;
}

/** Whether `candidate` is a later version than `current`. 1.2.0 is later than 1.2.0-beta.1; text that is not a version never is. */
export function isNewer(candidate: string, current: string): boolean {
  const next = parse(candidate);
  const now = parse(current);
  if (!next || !now) return false;
  for (let i = 0; i < 3; i++) {
    if (next.numbers[i] !== now.numbers[i]) return next.numbers[i]! > now.numbers[i]!;
  }
  return now.prerelease && !next.prerelease;
}

/** The SHA-256 a SHA256SUMS file lists for `file`, with lines like `<hash>  <file>` or `<hash> *<file>`. */
export function checksumFor(sums: string, file: string): string | null {
  for (const line of sums.split("\n")) {
    const match = /^([0-9a-fA-F]{64}) [ *](.+)$/.exec(line.trim());
    if (match?.[2] === file) return match[1]!.toLowerCase();
  }
  return null;
}

/** The public release link redirects to the tag. Checking just the redirect leaves GitHub's API quota for other work. */
async function dashboardVersion(fetcher: Fetcher) {
  const releases = `https://github.com/${releaseRepo}/releases/`;
  const response = await fetcher(releases + "latest", { method: "HEAD", redirect: "manual", signal: AbortSignal.timeout(10_000) });
  const location = response.headers.get("location");
  if (response.status < 300 || response.status >= 400 || !location) return null;
  const url = new URL(location, releases).href;
  const prefix = releases + "tag/";
  if (!url.startsWith(prefix)) return null;
  const tag = url.slice(prefix.length);
  return parse(tag) ? tag.replace(/^v/, "") : null;
}

export function releaseCheck(settings: Settings, current: string, changed: () => void, fetcher: Fetcher = fetch) {
  const available = () => {
    const latest = settings.get("latestRelease")?.version;
    return latest && isNewer(latest, current) ? latest : null;
  };
  const save = (version: string, checkedAt: number) => {
    const before = available();
    settings.set("latestRelease", { version, checkedAt });
    if (available() !== before) changed();
  };
  // Tabs can open or regain focus together. Share the check, including when GitHub is unreachable.
  let nextCheck = 0;
  let checked = Promise.resolve(false);
  /** False when GitHub could not be asked. */
  const refresh = () => {
    if (Date.now() < nextCheck) return checked;
    nextCheck = Date.now() + 10_000;
    checked = ask();
    return checked;
  };
  const ask = async () => {
    const latest = await dashboardVersion(fetcher).catch(() => null);
    // A redirect can announce a newer release. Only the API can withdraw one or advance its check time.
    const saved = settings.get("latestRelease");
    if (latest && isNewer(latest, saved?.version ?? current)) save(latest, saved?.checkedAt ?? 0);
    return latest !== null;
  };
  // Keep the menu bar app up to date even when the dashboard is closed.
  const job: Job = {
    name: "release check",
    everyMs: 60 * 60_000,
    run: async () => {
      const saved = settings.get("latestRelease");
      if (saved && Date.now() - saved.checkedAt < releaseCheckMs) return;
      const latest = await latestVersion(fetcher).catch(() => null);
      if (!latest) return;
      // Keep a newer version that the dashboard found while this request was in flight.
      const now = settings.get("latestRelease")?.version;
      if (now && now !== saved?.version && isNewer(now, latest)) return;
      save(latest, Date.now());
    },
  };
  return { job, available, refresh };
}
