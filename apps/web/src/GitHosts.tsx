import { useState } from "react";
import { toast } from "sonner";
import { HugeiconsIcon } from "@hugeicons/react";
import { LinkSquare02Icon } from "@hugeicons/core-free-icons";
import { gitHostKinds, gitHostNames, type GitHostAccount, type GitHostKind, type Overview } from "@vmbridge/contracts";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Item, ItemActions, ItemContent, ItemDescription, ItemFooter, ItemMedia, ItemTitle } from "@/components/ui/item";
import { useAction } from "@/hooks/use-action";
import { ConfirmButton } from "./Accounts.tsx";
import { ago, api } from "./api.ts";
import { HostIcon } from "./HostIcon.tsx";
import { Section } from "./Page.tsx";
import { Private } from "./Private.tsx";

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });
const soonMs = 7 * 24 * 60 * 60_000;

/** What git and T3 on a VM need, and what lists the repositories here. Bitbucket's names all end in `:bitbucket`. */
const scopes: Record<GitHostKind, string[]> = {
  gitlab: ["api", "write_repository"],
  bitbucket: ["read:user", "read:workspace", "read:repository", "write:repository", "read:pullrequest", "write:pullrequest"],
};

const gitlabTokens = (host: string) => `https://${host}/-/user_settings/personal_access_tokens`;
const bitbucketTokens = "https://id.atlassian.com/manage-profile/security/api-tokens";
/** The host's page for its tokens, to revoke one. */
export const tokensPage = (kind: GitHostKind, host: string) => (kind === "gitlab" ? gitlabTokens(host) : bitbucketTokens);

/** The host's form for a new token, with its scopes chosen. */
function newTokenPage(kind: GitHostKind, host: string) {
  if (kind === "gitlab") return `${gitlabTokens(host)}?${new URLSearchParams({ name: "VM Bridge", scopes: scopes.gitlab.join() })}`;
  const selectedScopes = JSON.stringify(scopes.bitbucket.map((scope) => `${scope}:bitbucket`));
  return `${bitbucketTokens}?${new URLSearchParams({ autofillToken: "", appId: "bitbucket", selectedScopes })}`;
}

type FormMode = { kind: GitHostKind; replaces?: GitHostAccount };

/** GitLab and Bitbucket accounts, one for each host. */
export function GitHosts({ overview }: { overview: Overview }) {
  const accounts = overview.gitHosts;
  const [form, setForm] = useState<FormMode | null>(null);
  const connectable = gitHostKinds.filter((kind) => kind === "gitlab" || !accounts.some((account) => account.kind === kind));
  return (
    <Section title="GitLab and Bitbucket">
      <p className="text-sm text-muted-foreground">Only VMs with a repository on a host get its token.</p>
      {accounts.map((account) => (
        <Account
          key={account.host}
          account={account}
          replacing={form?.replaces?.host === account.host}
          onReplace={() => setForm({ kind: account.kind, replaces: account })}
          onDone={() => setForm(null)}
        />
      ))}
      {form && !form.replaces ? (
        <TokenForm key={form.kind} mode={form} onDone={() => setForm(null)} />
      ) : (
        <div className="flex flex-wrap gap-2">
          {connectable.map((kind) => (
            <Button key={kind} variant="outline" size="lg" className="h-9 px-4" onClick={() => setForm({ kind })}>
              <HostIcon kind={kind} className="size-4" />
              Connect {gitHostNames[kind]}
            </Button>
          ))}
        </div>
      )}
    </Section>
  );
}

function Account({ account, replacing, onReplace, onDone }: { account: GitHostAccount; replacing: boolean; onReplace: () => void; onDone: () => void }) {
  const { kind, host, login, name, email, expiresAt, checkedAt, warning } = account;
  const action = useAction();
  const now = Date.now();
  return (
    <Item variant="outline">
      <ItemMedia>
        <span className="grid size-10 place-items-center rounded-lg bg-muted text-muted-foreground">
          <HostIcon kind={kind} className="size-5" />
        </span>
      </ItemMedia>
      <ItemContent>
        <ItemTitle className="flex flex-wrap items-center gap-2">
          <span className="break-all">{host}</span>
          {login !== email && <Badge variant="secondary">@{login}</Badge>}
        </ItemTitle>
        <ItemDescription className="flex flex-col gap-1">
          <span>
            Commits as {name} &lt;<Private>{email}</Private>&gt;
            {expiresAt !== null && (
              <>
                {" · "}
                <span className={expiresAt - now < soonMs ? "text-warning" : undefined}>Expires {dateFormat.format(expiresAt)}</span>
              </>
            )}
            {" · "}
            Checked {ago(checkedAt, now)}
          </span>
          {warning && <span className="text-warning">{warning}</span>}
          {action.error && <span className="text-destructive">{action.error}</span>}
        </ItemDescription>
      </ItemContent>
      <ItemActions>
        <Button variant="outline" size="sm" disabled={action.busy} onClick={() => void action.run(() => api("/git-hosts/check", { body: { host } }))}>
          Check
        </Button>
        <Button variant="outline" size="sm" disabled={action.busy} onClick={onReplace}>
          Replace
        </Button>
        <ConfirmButton
          label="Disconnect"
          title={`Disconnect ${host}?`}
          disabled={action.busy}
          onConfirm={() =>
            void action
              .run(() => api("/git-hosts", { method: "DELETE", body: { host } }))
              .then((ok) => ok && toast.success(`Token disconnected. Sleeping VMs drop it when they wake. Revoke it on ${gitHostNames[kind]} too.`))
          }
        >
          VMs can no longer push, open {kind === "gitlab" ? "merge" : "pull"} requests or clone private repositories on {host}. To connect again, you need a token.
        </ConfirmButton>
      </ItemActions>
      {replacing && (
        <ItemFooter className="border-t pt-3">
          <TokenForm mode={{ kind, replaces: account }} onDone={onDone} />
        </ItemFooter>
      )}
    </Item>
  );
}

function TokenForm({ mode: { kind, replaces }, onDone }: { mode: FormMode; onDone: () => void }) {
  const [address, setAddress] = useState(replaces?.host ?? "gitlab.com");
  const [email, setEmail] = useState(replaces?.email ?? "");
  const [token, setToken] = useState("");
  const action = useAction();
  const service = gitHostNames[kind];
  const host = URL.parse(address.includes("://") ? address : `https://${address.trim()}`)?.host || "gitlab.com";
  return (
    <form
      className={replaces ? "flex w-full flex-col gap-4" : "flex flex-col gap-6 rounded-xl border p-4 sm:p-5"}
      onSubmit={(event) => {
        event.preventDefault();
        void action
          .run(() => api("/git-hosts", { method: "PUT", body: { kind, host: address, email, token } }))
          .then((ok) => {
            if (!ok) return;
            toast.success(`${service} connected.`);
            onDone();
          });
      }}
    >
      {kind === "gitlab" && !replaces && (
        <Field>
          <FieldLabel htmlFor="git-host-address">GitLab address</FieldLabel>
          <Input id="git-host-address" className="h-9" autoComplete="off" spellCheck={false} required disabled={action.busy} value={address} onChange={(event) => setAddress(event.target.value)} />
          <FieldDescription>Or that of your own GitLab, on HTTPS and reachable from the internet.</FieldDescription>
        </Field>
      )}
      {kind === "bitbucket" && (
        <Field>
          <FieldLabel htmlFor="git-host-email">Atlassian account email</FieldLabel>
          <Input id="git-host-email" type="email" className="h-9" autoComplete="off" required disabled={action.busy} placeholder="you@example.com" value={email} onChange={(event) => setEmail(event.target.value)} />
        </Field>
      )}
      <Field>
        <FieldLabel htmlFor="git-host-token">
          {replaces ? "New token" : kind === "gitlab" ? "Personal access token" : "API token"}
        </FieldLabel>
        <Input id="git-host-token" type="password" className="h-9" autoComplete="off" autoFocus={Boolean(replaces)} disabled={action.busy} placeholder={kind === "gitlab" ? "glpat-..." : "ATATT..."} value={token} onChange={(event) => setToken(event.target.value)} />
        <FieldDescription>Scopes: {scopes[kind].join(", ")}.</FieldDescription>
      </Field>
      {action.error && <FieldError>{action.error}</FieldError>}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" size="lg" className="h-9 px-4" disabled={action.busy || !token.trim()}>
          {replaces ? "Replace" : "Connect"}
        </Button>
        <Button asChild variant="outline" size="lg" className="h-9 px-4">
          <a href={newTokenPage(kind, host)} target="_blank" rel="noreferrer">
            Create a token on {service}
            <HugeiconsIcon icon={LinkSquare02Icon} data-icon="inline-end" strokeWidth={1.75} />
          </a>
        </Button>
        <Button type="button" variant="ghost" size="lg" className="h-9" disabled={action.busy} onClick={onDone}>
          Cancel
        </Button>
      </div>
    </form>
  );
}
