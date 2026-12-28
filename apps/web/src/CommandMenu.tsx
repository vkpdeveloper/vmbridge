import { isValidElement, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { HugeiconsIcon } from "@hugeicons/react";
import { Add01Icon, ArrowLeft01Icon, ArrowRight01Icon, ComputerIcon, Plug01Icon } from "@hugeicons/core-free-icons";
import type { Overview, ProviderId, ProviderInfo, VmSize } from "@vmbridge/contracts";
import { Button } from "@/components/ui/button";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList, CommandShortcut } from "@/components/ui/command";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { useAction } from "@/hooks/use-action";
import { searchCommands, type Searchable } from "@/lib/command-search";
import { canWake, vmRank, vmStatus, vmTitle } from "@/lib/vm-status";
import { api } from "./api.ts";
import { ProviderLogo } from "./brand.tsx";
import { destinations, type Place, recentDestinations, type Route, vmLogs } from "./navigation.tsx";
import { hasSizes, SizeOption } from "./price.tsx";
import { sendEach } from "./Vms.tsx";

// On a Mac, Ctrl+K deletes to the end of the line in a text field.
const isMac = /Mac|iPhone|iPad/.test(navigator.userAgent);
const hint = "shrink-0 tracking-normal group-data-selected/command-item:text-muted-foreground";
const arrow = <HugeiconsIcon icon={ArrowRight01Icon} strokeWidth={1.75} />;

type Step = "home" | "providers" | { provider: ProviderId; size?: VmSize } | { wake: string };
type MenuProps = { overview: Overview; onGo: (place: Place) => void };

/** Keep history in this dashboard only, so signing out or reloading clears it. */
function useRecent(overview: Overview, route: Route) {
  const [recent, setRecent] = useState<string[]>([]);
  const next = recentDestinations(overview, route, recent);
  useEffect(() => {
    if (next.length === recent.length && next.every((id, index) => id === recent[index])) return;
    setRecent(next);
  }, [next, recent]);
  // Pressing Enter immediately should take you back to the previous destination.
  return next.slice(1);
}

export function CommandMenu({ overview, onGo, route }: MenuProps & { route: Route }) {
  const recent = useRecent(overview, route);
  const [open, setOpen] = useState(false);
  const [step, setStep] = useState<Step>("home");
  const picked = useRef(false);
  const create = useAction();
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() !== "k" || !(isMac ? event.metaKey : event.ctrlKey) || event.shiftKey || event.altKey) return;
      event.preventDefault();
      if (event.repeat || create.busy) return;
      // Leave a question awaiting an answer alone.
      if (!open && document.querySelector("[role=dialog], [role=alertdialog]")) return;
      picked.current = false;
      if (!open) setStep("home");
      setOpen(!open);
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [open, create.busy]);

  const go = (place: Place) => {
    picked.current = true;
    setOpen(false);
    onGo(place);
  };
  const change = (next: Step) => {
    create.setError(null);
    setStep(next);
  };
  // Resolve choices against the latest overview, even if setup changed while the menu was open.
  const waking = typeof step === "object" && "wake" in step;
  const selection = typeof step === "object" && "provider" in step ? step : undefined;
  const provider = selection && overview.providers.find((entry) => entry.id === selection.provider && entry.setup.state !== "building");
  const sized = provider && hasSizes(provider);
  const size = sized ? provider.sizes.find((entry) => entry.id === selection.size) : undefined;
  const confirm = provider && (!sized || size !== undefined);
  const shownSize = size ?? (provider && !provider.existingMachines && !provider.autoSize ? provider.sizes[0] : undefined);
  const back = () => {
    if (provider && size) change({ provider: provider.id });
    else change(provider ? "providers" : "home");
  };
  const action = provider?.existingMachines ? "Start VM" : "Create VM";
  const prompt = step === "home" ? "Search VMs, pages and actions" : provider ? "Choose a size" : "Choose a provider";

  return (
    <Dialog open={open} onOpenChange={(next) => !create.busy && setOpen(next)}>
      <DialogContent
        showCloseButton={false}
        aria-describedby={undefined}
        className="top-[min(25%,10rem)] max-h-[70dvh] translate-y-0 gap-0 overflow-hidden rounded-xl! p-0 sm:max-w-lg"
        onCloseAutoFocus={(event) => {
          if (!picked.current) return;
          const main = document.querySelector("main");
          if (!main) return;
          event.preventDefault();
          const target = main.querySelector<HTMLElement>('[data-command-focus], nav [aria-current="page"]') ?? main;
          target.focus({ preventScroll: true });
        }}
        onEscapeKeyDown={(event) => {
          if (step === "home") return;
          event.preventDefault();
          if (!create.busy) back();
        }}
        onKeyDownCapture={(event) => {
          // Holding Enter must never advance through a confirmation.
          if (event.key === "Enter" && event.repeat) event.preventDefault();
          if (step === "home" || event.key !== "Backspace" || event.nativeEvent.isComposing || create.busy) return;
          if (event.target instanceof HTMLInputElement && event.target.value) return;
          event.preventDefault();
          back();
        }}
      >
        <DialogTitle className="sr-only">{waking ? "Wake VM" : confirm ? action : prompt}</DialogTitle>
        {step !== "home" && (
          <div className="flex items-center gap-2 px-2 pt-2 text-sm">
            <Button variant="ghost" size="icon-sm" aria-label="Back" disabled={create.busy} onClick={back}>
              <HugeiconsIcon icon={ArrowLeft01Icon} strokeWidth={1.75} />
            </Button>
            {waking ? "Wake VM" : "New VM"}
            {provider && (
              <>
                <span className="text-muted-foreground">/</span>
                <ProviderLogo id={provider.id} className="size-4 rounded" />
                {provider.label}
              </>
            )}
          </div>
        )}
        {waking ? (
          <WakeConfirmation overview={overview} vmId={step.wake} onGo={go} />
        ) : confirm ? (
          <div className="flex flex-col gap-3 overflow-y-auto p-4">
            {shownSize && (
              <div className="flex flex-wrap items-center gap-x-2">
                <SizeOption size={shownSize} provider={provider} />
              </div>
            )}
            {create.error && (
              <p role="alert" className="text-sm break-words text-destructive">
                {create.error}
              </p>
            )}
            <Button
              autoFocus
              aria-disabled={create.busy}
              className="aria-disabled:opacity-50"
              onClick={() => {
                if (create.busy) return;
                void create.run(() => api("/vms", { body: { provider: provider.id, size: shownSize?.id } })).then((ok) => ok && go({ view: "canvas" }));
              }}
            >
              {action}
            </Button>
          </div>
        ) : (
          <Choices key={prompt} title={prompt} overview={overview} recent={step === "home" ? recent : undefined} provider={provider} onGo={go} change={change} />
        )}
      </DialogContent>
    </Dialog>
  );
}

function WakeConfirmation({ overview, vmId, onGo }: MenuProps & { vmId: string }) {
  const vm = overview.vms.find((entry) => entry.id === vmId);
  if (!vm || !canWake(vm)) {
    return (
      <p role="status" className="p-4 text-sm">
        This VM is no longer available to wake.
      </p>
    );
  }
  const title = vmTitle(vm, overview.projects);
  const wake = () => {
    onGo({ view: "canvas", vm: vm.id });
    void sendEach("wake", [vm]).then(([failure]) => {
      if (failure) toast.error(`Could not wake ${vm.name}`, { description: failure.reason, position: "top-center" });
    });
  };
  return (
    <div className="flex flex-col gap-3 overflow-y-auto p-4">
      <div className="flex items-center gap-2">
        <ProviderLogo id={vm.provider} className="size-5 shrink-0 rounded" />
        <div className="min-w-0 wrap-anywhere">
          <div className="font-medium">{title}</div>
          <div className="text-sm text-muted-foreground">
            {vm.providerLabel} · {title !== vm.name && `${vm.name} · `}
            {vm.id}
          </div>
        </div>
      </div>
      <Button autoFocus onClick={wake}>
        Wake VM
      </Button>
    </div>
  );
}

interface Choice extends Searchable {
  id: string;
  icon: ReactNode;
  hint?: ReactNode;
  content?: ReactNode;
  disabled?: boolean;
  onSelect: () => void;
}

type ChoiceProps = MenuProps & { change: (step: Step) => void };

function Choices({ title, recent, provider, ...props }: ChoiceProps & { title: string; recent?: string[]; provider?: ProviderInfo }) {
  const items = recent ? homeChoices(props) : provider ? sizeChoices(props, provider) : providerChoices(props);
  return <Search title={title} items={items} recent={recent} />;
}

function Search({ title, items, recent = [] }: { title: string; items: Choice[]; recent?: string[] }) {
  const [search, setSearch] = useState("");
  const list = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (list.current) list.current.scrollTop = 0;
  }, [search]);
  // Only live destinations can reappear here, even if the saved list is stale.
  const pinned = search.trim()
    ? []
    : recent.flatMap((id) => {
        const item = items.find((entry) => entry.id === id);
        return item && (!item.action || item.action === "logs") ? [item] : [];
      });
  const row = (item: Choice) => (
    <CommandItem key={item.id} value={item.id} className="data-[selected=true]:bg-accent" disabled={item.disabled} onSelect={item.onSelect}>
      {item.icon}
      {item.content ?? <span className="min-w-0 truncate">{item.label}</span>}
      <CommandShortcut className={hint}>{item.hint}</CommandShortcut>
    </CommandItem>
  );
  return (
    <Command label={title} shouldFilter={false}>
      <CommandInput autoFocus placeholder={title} onValueChange={setSearch} />
      <CommandList ref={list} className="max-h-[min(24rem,calc(70dvh-6rem))] p-1">
        <CommandEmpty>No matches.</CommandEmpty>
        {pinned.length > 0 && (
          <CommandGroup heading="Recent" className="mb-1 border-b p-0 pb-1">
            {pinned.map(row)}
          </CommandGroup>
        )}
        {searchCommands(items, search)
          .filter((item) => !pinned.includes(item))
          .map(row)}
      </CommandList>
    </Command>
  );
}

function homeChoices({ overview, onGo, change }: ChoiceProps): Choice[] {
  const vms = overview.vms.map((vm) => ({ vm, title: vmTitle(vm, overview.projects) }));
  vms.sort((a, b) => vmRank(a.vm) - vmRank(b.vm) || a.title.localeCompare(b.title, undefined, { numeric: true }));
  return [
    {
      id: "new",
      label: "New VM",
      keywords: "create launch start add provision",
      icon: <HugeiconsIcon icon={Add01Icon} strokeWidth={1.75} className="size-5" />,
      hint: arrow,
      onSelect: () => change("providers"),
    },
    ...vms.flatMap(({ vm, title }) => {
      const icon = <ProviderLogo id={vm.provider} className="size-5 rounded" />;
      const alias = title === vm.name ? undefined : vm.name;
      const keywords = [vm.id, vm.providerLabel, ...[...vm.sessions, ...vm.openCodeSessions].map((session) => session.title)].join(" ");
      const open = () => onGo({ view: "canvas", vm: vm.id });
      const status = vmStatus(vm, Date.now()).label;
      const choices: Choice[] = [
        { id: `vm:${vm.id}`, vmId: vm.id, label: title, alias, keywords, icon, hint: status, onSelect: open },
        {
          id: `logs:${vm.id}`,
          action: "logs",
          label: `Logs for ${title}`,
          alias: alias && `Logs for ${alias}`,
          keywords,
          icon,
          hint: title === vm.name ? vm.providerLabel : vm.name,
          onSelect: () => onGo(vmLogs(vm)),
        },
      ];
      if (canWake(vm)) {
        choices.push({
          id: `wake:${vm.id}`,
          vmId: vm.id,
          action: "wake",
          label: `Wake ${title}`,
          alias: alias && `Wake ${alias}`,
          // A session mentioning another VM must not make this one a wake target.
          keywords: `resume ${vm.id}`,
          icon,
          hint: status,
          onSelect: () => change({ wake: vm.id }),
        });
      }
      return choices;
    }),
    ...overview.providers.map((entry) => providerChoice(entry, change, true)),
    ...destinations(overview).map(({ label, icon, keywords, place, parent }) => ({
      id: `${place.view}/${place.tab ?? ""}`,
      label,
      keywords,
      icon: isValidElement(icon) ? icon : <HugeiconsIcon icon={icon} strokeWidth={1.75} className="size-5" />,
      hint: parent,
      onSelect: () => onGo(place),
    })),
  ];
}

function providerChoice(entry: ProviderInfo, change: ChoiceProps["change"], shortcut = false): Choice {
  const building = entry.setup.state === "building";
  return {
    id: `provider:${entry.id}`,
    action: shortcut ? "new" : undefined,
    label: shortcut ? `New VM on ${entry.label}` : entry.label,
    keywords: shortcut ? `create launch provision ${entry.id}` : entry.id,
    icon: <ProviderLogo id={entry.id} className="size-5 rounded" />,
    disabled: building,
    hint: building ? "Setting up" : entry.isDefault ? "Default" : arrow,
    onSelect: () => change({ provider: entry.id }),
  };
}

function providerChoices({ overview, onGo, change }: ChoiceProps): Choice[] {
  const providers = overview.providers.toSorted((a, b) => Number(b.isDefault) - Number(a.isDefault));
  return [
    ...providers.map((entry) => providerChoice(entry, change)),
    {
      id: "add",
      label: "Add a provider",
      keywords: "connect setup",
      icon: <HugeiconsIcon icon={Plug01Icon} strokeWidth={1.75} className="size-5" />,
      hint: "Accounts",
      onSelect: () => onGo({ view: "accounts", tab: "provider" }),
    },
  ];
}

function sizeChoices({ overview, change }: ChoiceProps, provider: ProviderInfo): Choice[] {
  const preferred = overview.settings.vmSizes[provider.id] ?? provider.defaultSize;
  const sizes = provider.sizes.toSorted((a, b) => Number(b.id === preferred) - Number(a.id === preferred));
  return sizes.map((size) => ({
    id: size.id,
    label: size.label,
    keywords: size.id,
    icon: <HugeiconsIcon icon={ComputerIcon} strokeWidth={1.75} className="size-5" />,
    content: (
      <span className="flex min-w-0 flex-wrap items-center gap-x-2">
        <SizeOption size={size} provider={provider} />
      </span>
    ),
    hint: size.id === preferred ? "Default" : arrow,
    onSelect: () => change({ provider: provider.id, size: size.id }),
  }));
}
