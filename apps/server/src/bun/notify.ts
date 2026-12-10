import type { Notice } from "../fleet.ts";

/**
 * Shows a notice in macOS's Notification Center, so it reaches the user with no dashboard open. The title and body go
 * to AppleScript as arguments, never inside the script, so no VM name can run as a script. Failures are ignored.
 */
export function notifyMac({ title, body }: Notice) {
  try {
    const child = Bun.spawn(["osascript", "-e", "on run argv", "-e", "display notification (item 2 of argv) with title (item 1 of argv)", "-e", "end run", title, body], {
      stdout: "ignore",
      stderr: "ignore",
    });
    void child.exited.catch(() => {});
  } catch {}
}
