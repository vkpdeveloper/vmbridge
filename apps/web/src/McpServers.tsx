import { useEffect, useState } from "react";
import { toast } from "sonner";
import { HugeiconsIcon } from "@hugeicons/react";
import { Add01Icon, Cancel01Icon, ServerStack01Icon } from "@hugeicons/core-free-icons";
import { type LocalMcpServer, mcpNamePattern, mcpOutcomes, type McpServerInfo, type Overview } from "@vmbridge/contracts";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Field, FieldContent, FieldDescription, FieldError, FieldGroup, FieldLabel, FieldTitle } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Item, ItemActions, ItemContent, ItemDescription, ItemFooter, ItemTitle } from "@/components/ui/item";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { useAction } from "@/hooks/use-action";
import { addressTransport, commandTransport, splitCommand } from "@/lib/mcp-transport";
import { ConfirmButton, FormButtons } from "./Accounts.tsx";
import { api } from "./api.ts";
import { Row, useList } from "./motion.tsx";
import { Section } from "./Page.tsx";

const programsNote = "Programs run on VM Bridge's computer, not on the VMs, and agents on every VM can use them.";

/** MCP servers the agents on every VM reach through VM Bridge. */
export function McpServers({ overview }: { overview: Overview }) {
  // Back from signing in to a server: VM Bridge says how it went in the address.
  useEffect(() => {
    const url = new URL(location.href);
    const outcome = url.searchParams.get("mcp");
    if (outcome === null) return;
    url.searchParams.delete("mcp");
    history.replaceState(history.state, "", url);
    // Only the words the dashboard knows: anyone can make a link with `?mcp=` in it.
    if (outcome === "connected") toast.success(mcpOutcomes.connected);
    else if (Object.hasOwn(mcpOutcomes, outcome)) toast.error(mcpOutcomes[outcome as keyof typeof mcpOutcomes]);
  }, []);
  return (
    <>
      <AddedServers servers={overview.mcp} machine={overview.machine} />
      {overview.machine && <LocalServers servers={overview.mcp} />}
    </>
  );
}

function AddedServers({ servers, machine }: { servers: McpServerInfo[]; machine: boolean }) {
  const [adding, setAdding] = useState(false);
  const action = useAction();
  const rows = useList(servers, (server) => server.name);
  const path = (server: McpServerInfo) => `/mcp/${encodeURIComponent(server.name)}`;

  const signIn = (server: McpServerInfo) =>
    void action.run(async () => {
      const { url } = await api<{ url: string }>(`${path(server)}/sign-in`, { body: {} });
      location.assign(url);
    });

  return (
    <Section
      title="MCP servers"
      actions={
        !adding && (
          <Button variant="outline" size="lg" className="h-9" onClick={() => setAdding(true)}>
            Add server
          </Button>
        )
      }
    >
      {rows.length === 0 && !adding && (
        <Empty className="border border-dashed">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <HugeiconsIcon icon={ServerStack01Icon} strokeWidth={1.75} />
            </EmptyMedia>
            <EmptyTitle>No MCP servers yet</EmptyTitle>
            <EmptyDescription>Add one here and agents on every VM can use it.</EmptyDescription>
          </EmptyHeader>
        </Empty>
      )}
      {rows.map((row) => {
        const server = row.item;
        return (
          <Row key={row.id} row={row}>
            <Item variant="outline">
              <ItemContent className="min-w-40">
                <ItemTitle className="line-clamp-none wrap-anywhere">{server.name}</ItemTitle>
                <ItemDescription className="line-clamp-none wrap-anywhere">{server.target}</ItemDescription>
                {server.state === "failed" && <ItemDescription className="line-clamp-none wrap-anywhere text-destructive">{server.error ?? "It did not answer."}</ItemDescription>}
              </ItemContent>
              <ItemActions>
                {server.state === "ready" && <Badge variant="secondary">{server.tools === 1 ? "1 tool" : `${server.tools ?? 0} tools`}</Badge>}
                {server.state === "checking" && <Badge variant="secondary">Checking</Badge>}
                {server.state === "sign-in" && (
                  <Button variant="outline" size="sm" disabled={action.busy} onClick={() => signIn(server)}>
                    Sign in
                  </Button>
                )}
                {server.state === "failed" && (
                  <Button variant="outline" size="sm" disabled={action.busy} onClick={() => void action.run(() => api(`${path(server)}/check`, { body: {} }))}>
                    Check again
                  </Button>
                )}
                <ConfirmButton
                  label="Remove"
                  title={`Remove ${server.name}?`}
                  disabled={action.busy}
                  onConfirm={() => void action.run(() => api(path(server), { method: "DELETE" })).then((ok) => ok && toast.success(`${server.name} removed.`))}
                >
                  Agents on every VM can no longer use it. To use it again, add it again.
                </ConfirmButton>
              </ItemActions>
            </Item>
          </Row>
        );
      })}
      {action.error && <FieldError className="wrap-anywhere">{action.error}</FieldError>}
      {adding && (
        <div className="rise">
          <ServerForm taken={servers.map((server) => server.name)} machine={machine} onDone={() => setAdding(false)} />
        </div>
      )}
    </Section>
  );
}

/** A header or variable being typed in. */
interface Pair {
  name: string;
  value: string;
}

const record = (pairs: Pair[]) => Object.fromEntries(pairs.filter((pair) => pair.name.trim()).map((pair) => [pair.name.trim(), pair.value]));

function ServerForm({ taken, machine, onDone }: { taken: string[]; machine: boolean; onDone: () => void }) {
  const [kind, setKind] = useState<"address" | "command">("address");
  const [name, setName] = useState("");
  const [address, setAddress] = useState("");
  const [headers, setHeaders] = useState<Pair[]>([]);
  const [line, setLine] = useState("");
  const [variables, setVariables] = useState<Pair[]>([]);
  const action = useAction();
  const key = name.trim();
  const nameProblem = !key
    ? null
    : !mcpNamePattern.test(key)
      ? "Use up to 40 letters, digits, hyphens and underscores."
      : taken.includes(key)
        ? "A server with this name is already added."
        : null;
  const transport = kind === "address" ? addressTransport(address, record(headers)) : commandTransport(line, record(variables));
  const unnamed = (kind === "address" ? headers : variables).some((pair) => pair.value && !pair.name.trim());

  return (
    <form
      className="flex flex-col gap-6"
      onSubmit={(event) => {
        event.preventDefault();
        void action.run(() => api("/mcp", { body: { name: key, transport } })).then((ok) => {
          if (!ok) return;
          toast.success(`${key} added.`);
          onDone();
        });
      }}
    >
      {machine && (
        <RadioGroup
          value={kind}
          onValueChange={(value) => {
            setKind(value as typeof kind);
            action.setError(null);
          }}
          className="grid grid-cols-2 gap-2"
        >
          {(["address", "command"] as const).map((id) => (
            <FieldLabel key={id} htmlFor={`mcp-kind-${id}`}>
              <Field orientation="horizontal">
                <FieldContent>
                  <FieldTitle>{id === "address" ? "Address" : "Command"}</FieldTitle>
                </FieldContent>
                <RadioGroupItem value={id} id={`mcp-kind-${id}`} />
              </Field>
            </FieldLabel>
          ))}
        </RadioGroup>
      )}
      <FieldGroup>
        <Field data-invalid={Boolean(nameProblem)}>
          <FieldLabel htmlFor="mcp-name">Name</FieldLabel>
          <Input id="mcp-name" className="h-9" autoComplete="off" spellCheck={false} placeholder="linear" value={name} onChange={(event) => setName(event.target.value)} />
          {nameProblem && <FieldError>{nameProblem}</FieldError>}
        </Field>
        {kind === "address" ? (
          <>
            <Field>
              <FieldLabel htmlFor="mcp-url">URL</FieldLabel>
              <Input id="mcp-url" className="h-9" inputMode="url" autoComplete="off" spellCheck={false} placeholder="https://mcp.linear.app/mcp" value={address} onChange={(event) => setAddress(event.target.value)} />
            </Field>
            <Pairs label="Headers" one="header" placeholder="Authorization" pairs={headers} onChange={setHeaders} />
          </>
        ) : (
          <>
            <Field data-invalid={splitCommand(line) === null}>
              <FieldLabel htmlFor="mcp-command">Command</FieldLabel>
              <Input id="mcp-command" className="h-9 font-mono" autoComplete="off" spellCheck={false} placeholder="npx -y @playwright/mcp" value={line} onChange={(event) => setLine(event.target.value)} />
              <FieldDescription>{programsNote}</FieldDescription>
              {splitCommand(line) === null && <FieldError>A quote is not closed.</FieldError>}
            </Field>
            <Pairs label="Variables" one="variable" placeholder="API_KEY" pairs={variables} onChange={setVariables} />
          </>
        )}
      </FieldGroup>
      {action.error && <FieldError className="wrap-anywhere">{action.error}</FieldError>}
      <FormButtons busy={action.busy} disabled={!key || nameProblem !== null || !transport || unnamed} label="Add" onCancel={onDone} />
    </form>
  );
}

/** Rows of a name and a secret value. */
function Pairs({ label, one, placeholder, pairs, onChange }: { label: string; one: string; placeholder: string; pairs: Pair[]; onChange: (pairs: Pair[]) => void }) {
  const change = (index: number, next: Partial<Pair>) => onChange(pairs.map((pair, at) => (at === index ? { ...pair, ...next } : pair)));
  return (
    <Field>
      <FieldTitle>{label}</FieldTitle>
      {pairs.map((pair, index) => (
        // On phones the value goes below the name, so neither is cut short.
        <div key={index} className="grid grid-cols-[minmax(0,1fr)_auto] gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]">
          <Input
            autoFocus
            aria-label={`Name of ${one} ${index + 1}`}
            className="h-9 font-mono"
            autoComplete="off"
            spellCheck={false}
            placeholder={placeholder}
            value={pair.name}
            onChange={(event) => change(index, { name: event.target.value })}
          />
          <Input
            aria-label={`Value of ${one} ${index + 1}`}
            className="h-9 max-sm:order-last max-sm:col-span-2"
            type="password"
            autoComplete="off"
            placeholder="Value"
            value={pair.value}
            onChange={(event) => change(index, { value: event.target.value })}
          />
          <Button
            type="button"
            variant="ghost"
            size="icon-lg"
            className="text-muted-foreground"
            aria-label={`Remove ${one} ${index + 1}`}
            onClick={() => onChange(pairs.filter((_, at) => at !== index))}
          >
            <HugeiconsIcon icon={Cancel01Icon} strokeWidth={1.75} />
          </Button>
        </div>
      ))}
      {/* A field stretches its children, so the button sits in one of its own. */}
      <div>
        <Button type="button" variant="outline" size="sm" onClick={() => onChange([...pairs, { name: "", value: "" }])}>
          <HugeiconsIcon icon={Add01Icon} data-icon="inline-start" strokeWidth={2} />
          Add {one}
        </Button>
      </div>
    </Field>
  );
}

/** Servers the agents on VM Bridge's own computer have and VM Bridge does not. */
function LocalServers({ servers }: { servers: McpServerInfo[] }) {
  const [local, setLocal] = useState<LocalMcpServer[]>([]);
  const [asking, setAsking] = useState<string | null>(null);
  const load = useAction();
  const action = useAction();
  const names = servers.map((server) => server.name).join();
  // Again after one is added or removed, as that changes which are left.
  useEffect(() => void load.run(async () => setLocal(await api<LocalMcpServer[]>("/mcp/local"))), [names]);
  const left = local.filter((server) => !server.added);

  const add = (server: LocalMcpServer, values: Record<string, string>) =>
    void action.run(() => api("/mcp", { body: { local: server.id, values } })).then((ok) => {
      if (!ok) return;
      setAsking(null);
      toast.success(`${server.name} added.`);
    });

  if (left.length === 0 && !load.error) return null;
  return (
    <Section title="On this computer">
      {left.some((server) => server.type === "command") && <p className="text-sm text-muted-foreground">{programsNote}</p>}
      {load.error && <FieldError>{load.error}</FieldError>}
      {left.map((server) => (
        <Item key={server.id} variant="outline">
          <ItemContent className="min-w-40">
            <ItemTitle className="line-clamp-none wrap-anywhere">{server.name}</ItemTitle>
            <ItemDescription className="line-clamp-none wrap-anywhere">
              {server.from.join(", ")} · {server.target}
            </ItemDescription>
          </ItemContent>
          {asking !== server.id && (
            <ItemActions>
              <Button
                variant="outline"
                size="sm"
                disabled={action.busy}
                onClick={() => {
                  if (server.needs.length === 0) return add(server, {});
                  action.setError(null);
                  setAsking(server.id);
                }}
              >
                Add
              </Button>
            </ItemActions>
          )}
          {asking === server.id && (
            <ItemFooter className="border-t pt-3">
              <NeedsForm server={server} busy={action.busy} onAdd={(values) => add(server, values)} onCancel={() => setAsking(null)} />
            </ItemFooter>
          )}
        </Item>
      ))}
      {action.error && <FieldError className="wrap-anywhere">{action.error}</FieldError>}
    </Section>
  );
}

/** Asks for the variables a server's settings name and VM Bridge does not have. */
function NeedsForm({ server, busy, onAdd, onCancel }: { server: LocalMcpServer; busy: boolean; onAdd: (values: Record<string, string>) => void; onCancel: () => void }) {
  const [values, setValues] = useState<Record<string, string>>({});
  return (
    <form
      className="flex w-full flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        onAdd(values);
      }}
    >
      {server.needs.map((name, index) => (
        <Field key={name}>
          <FieldLabel htmlFor={`mcp-need-${name}`} className="font-mono wrap-anywhere">
            {name}
          </FieldLabel>
          <Input
            id={`mcp-need-${name}`}
            className="h-9"
            type="password"
            autoComplete="off"
            autoFocus={index === 0}
            value={values[name] ?? ""}
            onChange={(event) => setValues({ ...values, [name]: event.target.value })}
          />
        </Field>
      ))}
      <FormButtons busy={busy} disabled={server.needs.some((name) => !values[name])} label="Add" onCancel={onCancel} />
    </form>
  );
}
