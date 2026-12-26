import { useState } from "react";
import { HugeiconsIcon } from "@hugeicons/react";
import { LinkSquare02Icon } from "@hugeicons/core-free-icons";
import type { CapyInfo, ProviderId } from "@vmbridge/contracts";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Item, ItemActions, ItemContent, ItemDescription, ItemMedia, ItemTitle } from "@/components/ui/item";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useAction } from "@/hooks/use-action";
import { ConfirmButton } from "./Accounts.tsx";
import { api } from "./api.ts";
import { ProviderLogo } from "./brand.tsx";
import { Section } from "./Page.tsx";

const states = {
  off: { label: "Off", className: "" },
  installing: { label: "Installing", className: "" },
  starting: { label: "Connecting", className: "" },
  running: { label: "Connected", className: "text-success" },
  failed: { label: "Not connected", className: "text-destructive" },
} satisfies Record<CapyInfo["state"], { label: string; className: string }>;

const sandboxStates = { running: "Running", asleep: "Asleep", deleting: "Deleting" };

/** Connects Capy (https://capy.ai), whose cloud threads then run in VMs at the user's own provider. */
export function Capy({ capy }: { capy: CapyInfo }) {
  const [token, setToken] = useState("");
  const [picked, setPicked] = useState<ProviderId | null>(null);
  const action = useAction();
  const { connected } = capy;
  const names = (all: CapyInfo["canUse"]) => new Intl.ListFormat("en", { type: "disjunction" }).format(all.map(({ label }) => label));
  const added = capy.canUse.filter((provider) => provider.added);
  const saved = added.find((provider) => provider.id === capy.provider)?.id;
  const provider = picked ?? saved ?? (connected ? undefined : added[0]?.id);

  return (
    <>
      <Section
        title="Capy"
        actions={
          connected && (
            <div className="flex items-center gap-2">
              <Badge variant="secondary" className={states[capy.state].className}>
                {states[capy.state].label}
              </Badge>
              <ConfirmButton label="Disconnect" title="Disconnect Capy?" disabled={action.busy} onConfirm={() => void action.run(() => api("/capy", { method: "DELETE" }))}>
                This deletes every Capy sandbox with its files. Ask the agents to push their work first.
              </ConfirmButton>
            </div>
          )
        }
      >
        <p className="text-sm text-muted-foreground">Each Capy thread runs in a VM of its own. You start them in Capy, and Capy puts them to sleep and deletes them.</p>
        {capy.error && <FieldError className="break-words">{capy.error}</FieldError>}
        {added.length === 0 ? (
          <p className="rounded-xl border p-3.5 text-sm">Add {names(capy.canUse)} under Providers first.</p>
        ) : (
          <form
            className="flex flex-col gap-6"
            onSubmit={(event) => {
              event.preventDefault();
              void action.run(() => api("/capy", { body: { token, provider } })).then((ok) => ok && setToken(""));
            }}
          >
            <Field>
              <FieldLabel htmlFor="capy-provider">Provider</FieldLabel>
              <Select value={provider ?? ""} onValueChange={(value) => setPicked(value as ProviderId)}>
                <SelectTrigger id="capy-provider" className="w-full data-[size=default]:h-9">
                  <SelectValue placeholder="Choose a provider" />
                </SelectTrigger>
                <SelectContent>
                  {capy.canUse.map(({ id, label, added }) => (
                    <SelectItem key={id} value={id} disabled={!added}>
                      <ProviderLogo id={id} className="size-4 shrink-0 rounded" />
                      {label}
                      {!added && " (not added)"}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
            <Field>
              <FieldLabel htmlFor="capy-token">Dock token</FieldLabel>
              <Input
                id="capy-token"
                type="password"
                autoComplete="off"
                value={token}
                placeholder={connected ? "Saved, paste a new one to replace it" : "capyk_..."}
                onChange={(event) => setToken(event.target.value)}
              />
              <FieldDescription>
                In Capy, add a dock and copy its token. You can skip the commands Capy shows.{" "}
                <a href="https://capy.ai/settings/org/docks" target="_blank" rel="noreferrer" className="inline-flex items-center gap-1">
                  Open Capy
                  <HugeiconsIcon icon={LinkSquare02Icon} className="size-3.5" />
                </a>
              </FieldDescription>
            </Field>
            {action.error && <FieldError>{action.error}</FieldError>}
            <Button type="submit" size="lg" className="h-9 self-start" disabled={action.busy || !provider || (connected ? !token.trim() && provider === saved : !token.trim())}>
              {connected ? "Save" : "Connect"}
            </Button>
          </form>
        )}
      </Section>
      {capy.sandboxes.length > 0 && (
        <Section title="Sandboxes">
          <div className="flex flex-col gap-2">
            {capy.sandboxes.map((sandbox) => (
              <Item key={sandbox.id} variant="outline">
                <ItemMedia>
                  <ProviderLogo id={sandbox.provider} className="size-9 rounded-lg" />
                </ItemMedia>
                <ItemContent>
                  <ItemTitle>{sandbox.name}</ItemTitle>
                  <ItemDescription>{sandbox.providerLabel}, {sandbox.sizeLabel}</ItemDescription>
                </ItemContent>
                <ItemActions>
                  <Badge variant="secondary">{sandboxStates[sandbox.state]}</Badge>
                </ItemActions>
              </Item>
            ))}
          </div>
        </Section>
      )}
    </>
  );
}
