import { toast } from "sonner";
import type { BridgeUpdate, Overview } from "@vmbridge/contracts";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Field, FieldContent, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field";
import { Item, ItemActions, ItemContent, ItemDescription, ItemTitle } from "@/components/ui/item";
import { Switch } from "@/components/ui/switch";
import { useAction } from "@/hooks/use-action";
import { api, loopback } from "./api.ts";
import { CopyButton } from "./CopyButton.tsx";
import { Section } from "./Page.tsx";

const installOnMac = "curl -fsSL https://raw.githubusercontent.com/vkpdeveloper/vmbridge/main/install.sh | sh -s menubar";

export function Updates({ overview }: { overview: Overview }) {
  return (
    <>
      <Release bridge={overview.bridge} automatic={overview.settings.autoUpdate} />
      <MenubarApp menubar={overview.bridge.menubar} />
    </>
  );
}

function Release({ bridge: { version, update, temporaryAddress }, automatic }: { bridge: Overview["bridge"]; automatic: boolean | null }) {
  const check = useAction();
  const install = useAction();
  const saving = useAction();
  const look = async () => {
    const { checked, available } = await api<{ checked: boolean; available: string | null }>("/update/check", { body: {} });
    if (!checked) throw new Error("Could not check for updates. Try again in a minute.");
    if (!available) toast.success("VM Bridge is up to date.");
  };
  const error = update ? (install.error ?? (update.installing ? null : update.error)) : check.error;
  return (
    <Section title="VM Bridge">
      <Item variant="outline">
        <ItemContent className="min-w-0">
          <ItemTitle>Version {version}</ItemTitle>
          {update && <ItemDescription>{updateText(update)}</ItemDescription>}
        </ItemContent>
        <ItemActions>
          {update ? (
            <UpdateAction update={update} action={install} />
          ) : (
            <Button variant="outline" size="sm" disabled={check.busy} onClick={() => void check.run(look)}>
              Check for updates
            </Button>
          )}
        </ItemActions>
      </Item>
      {error && <FieldError className="break-words">{error}</FieldError>}
      {automatic !== null && (
        <Field orientation="horizontal">
          <Switch
            id="auto-update"
            checked={automatic}
            disabled={saving.busy}
            onCheckedChange={(autoUpdate) => void saving.run(() => api("/settings", { method: "PUT", body: { autoUpdate } }))}
          />
          <FieldContent>
            <FieldLabel htmlFor="auto-update">Update automatically</FieldLabel>
            <FieldDescription>
              {temporaryAddress
                ? "Waits while your address is a random trycloudflare.com one, because a restart changes it."
                : "Waits until no command or terminal is running."}
            </FieldDescription>
            {saving.error && <FieldError>{saving.error}</FieldError>}
          </FieldContent>
        </Field>
      )}
    </Section>
  );
}

function MenubarApp({ menubar }: { menubar: Overview["bridge"]["menubar"] }) {
  const install = useAction();
  const mac = loopback ? "this Mac" : "the Mac VM Bridge runs on";
  const error = install.error ?? menubar?.error;
  return (
    <Section title="Menu bar app">
      {menubar && (
        <Item variant="outline">
          <ItemContent className="min-w-0">
            <ItemTitle>{menubar.installed ? `Installed on ${mac}` : `Install on ${mac}`}</ItemTitle>
            {menubar.installed && <ItemDescription>Updates together with VM Bridge.</ItemDescription>}
          </ItemContent>
          {!menubar.installed && (
            <ItemActions>
              <Button size="sm" disabled={install.busy || menubar.installing} onClick={() => void install.run(() => api("/menubar", { body: {} }))}>
                {menubar.installing ? "Installing..." : error ? "Try again" : "Install"}
              </Button>
            </ItemActions>
          )}
        </Item>
      )}
      {error && !menubar?.installing && <FieldError className="break-words">{error}</FieldError>}
      <Field>
        <FieldLabel>{menubar ? "On another Mac, run this in Terminal" : "On your Mac, run this in Terminal"}</FieldLabel>
        <div className="flex min-w-0 items-center gap-2 rounded-lg border bg-muted/30 py-1 pr-1 pl-3">
          <code className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground">{installOnMac}</code>
          <CopyButton value={installOnMac} label="Copy command" />
        </div>
      </Field>
    </Section>
  );
}

export const updateText = ({ version, installing }: BridgeUpdate) => (installing ? `Updating to ${version}...` : `VM Bridge ${version} is available`);

/** The way to a new release this runtime has. The page reloads once the new version runs (useLive). */
export function UpdateAction({ update, action }: { update: BridgeUpdate; action: ReturnType<typeof useAction> }) {
  if (update.how === "cloudflare") return <CloudflareUpdate version={update.version} />;
  if (update.how === "command") {
    return (
      <>
        <code className="font-mono text-xs text-muted-foreground">vmbridge update</code>
        <CopyButton value="vmbridge update" label="Copy command" />
      </>
    );
  }
  if (update.installing) return null;
  return (
    <Button size="sm" disabled={action.busy} onClick={() => void action.run(() => api("/update", { method: "POST", body: {} }))}>
      {action.error || update.error ? "Try again" : "Update"}
    </Button>
  );
}

/** A Worker deploys from the user's own copy of the repository, so the update is a commit there. */
function CloudflareUpdate({ version }: { version: string }) {
  const commands = [
    "git clone https://github.com/YOUR-NAME/YOUR-REPOSITORY.git vmbridge-worker",
    "cd vmbridge-worker",
    `git fetch --no-tags https://github.com/vkpdeveloper/vmbridge.git refs/tags/v${version}`,
    "git read-tree -u --reset FETCH_HEAD",
    "git checkout HEAD -- wrangler.jsonc",
    `git commit -m "VM Bridge ${version}"`,
    "git push",
  ].join("\n");
  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button size="sm" variant="outline">
          How to update
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Update to {version}</DialogTitle>
          <DialogDescription>
            This Worker deploys from your copy of VM Bridge on GitHub. Run these with your repository's address, keeping your wrangler.jsonc. Cloudflare
            deploys the push, and this page reloads within a few minutes.
          </DialogDescription>
        </DialogHeader>
        <div className="flex min-w-0 items-start rounded-lg border bg-muted/40">
          <pre className="min-w-0 flex-1 overflow-x-auto p-3 font-mono text-xs leading-relaxed">{commands}</pre>
          <div className="p-1">
            <CopyButton value={commands} label="Copy commands" />
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
