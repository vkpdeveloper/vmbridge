import {
  Analytics01Icon,
  ChartLineData01Icon,
  Coins01Icon,
  CommandLineIcon,
  ComputerIcon,
  DocumentCodeIcon,
  Download04Icon,
  File01Icon,
  FlowConnectionIcon,
  GitBranchIcon,
  GithubIcon,
  GlobalIcon,
  Key01Icon,
  LaptopIcon,
  MagicWand01Icon,
  Notification01Icon,
  Plug01Icon,
  Robot01Icon,
  ServerStack01Icon,
  Settings01Icon,
  UserAccountIcon,
} from "@hugeicons/core-free-icons";
import { parseAsString, parseAsStringLiteral, useQueryStates } from "nuqs";
import type { Overview, VmInfo } from "@vmbridge/contracts";
import { CapyLogo } from "./brand.tsx";
import type { Tab } from "./Page.tsx";

export const views = [
  { id: "canvas", label: "VMs", icon: FlowConnectionIcon, keywords: "virtual machines fleet canvas list dashboard home" },
  { id: "logs", label: "Logs", icon: File01Icon, keywords: "traffic requests events errors history" },
  { id: "usage", label: "Usage", icon: Analytics01Icon, keywords: "reports stats" },
  { id: "accounts", label: "Accounts", icon: UserAccountIcon, keywords: "connections integrations setup" },
  { id: "skills", label: "Skills", icon: MagicWand01Icon, keywords: "skills.sh" },
  { id: "settings", label: "Settings", icon: Settings01Icon, keywords: "preferences configuration" },
] as const;

export const usageTabs = [
  { id: "costs", label: "Costs", icon: Coins01Icon, keywords: "prices pricing spend spending budget limit billing money sales" },
  { id: "activity", label: "Activity", icon: ChartLineData01Icon, keywords: "analytics charts threads turns models awake time" },
] as const;

const accounts = [
  { id: "provider", label: "Providers", icon: Plug01Icon, keywords: "vm cloud hosting default add connect api keys sign-in" },
  { id: "github", label: "Git accounts", icon: GithubIcon, keywords: "github gitlab bitbucket git hub token pat apps connect sign-in" },
  {
    id: "agents",
    label: "Agent sign-in",
    icon: Robot01Icon,
    keywords: "agents harness ade ide ai auth authentication credentials profiles codex claude code opencode openai anthropic",
  },
  { id: "mcp", label: "MCP servers", icon: ServerStack01Icon, keywords: "model context protocol tools" },
  { id: "capy", label: "Capy", icon: <CapyLogo className="size-5" />, keywords: "capy.ai sandboxes" },
] as const;

const skills = [
  { id: "installed", label: "Installed", icon: MagicWand01Icon, keywords: "install add upload skills.sh" },
  { id: "machine", label: "This machine", icon: ComputerIcon, keywords: "local computer sync" },
  { id: "instructions", label: "Instructions", icon: DocumentCodeIcon, keywords: "agents.md claude.md rules prompts" },
] as const;

export const settingsTabs = [
  { id: "vms", label: "VMs", icon: ComputerIcon, keywords: "machine name pick size idle sleep after timeout t3 version feedback cards fleet agent access other" },
  { id: "repos", label: "Repositories", icon: GitBranchIcon, keywords: "repos projects rules setup scripts" },
  { id: "env", label: "Environment", icon: CommandLineIcon, keywords: "env variables secrets dotenv" },
  { id: "devices", label: "Devices", icon: LaptopIcon, keywords: "pair connect link qr clients browsers access sessions rex terminal" },
  { id: "notifications", label: "Notifications", icon: Notification01Icon, keywords: "alerts phone chat browser slack ntfy webhook" },
  { id: "addresses", label: "Addresses", icon: GlobalIcon, keywords: "url test connection network local tailscale https cloudflare tunnel domain" },
  { id: "updates", label: "Updates", icon: Download04Icon, keywords: "release upgrade version automatic menu bar app menubar" },
  { id: "password", label: "Password", icon: Key01Icon, keywords: "change reset security dashboard" },
] as const;

export function accountTabs({ capy }: Pick<Overview, "capy">) {
  return accounts.filter((entry) => entry.id !== "capy" || capy);
}

export function skillTabs({ machine }: Pick<Overview, "machine">) {
  return skills.filter((entry) => entry.id !== "machine" || machine);
}

/** A sidebar visit and a jump to its default tab are the same destination. */
export function defaultTabs({ setup }: Pick<Overview, "setup">) {
  return {
    accounts: setup.provider ? "agents" : "provider",
    usage: usageTabs[0].id,
    skills: skills[0].id,
    settings: settingsTabs[0].id,
  } as const;
}

export type View = (typeof views)[number]["id"];

interface ViewTabs {
  usage: (typeof usageTabs)[number]["id"];
  accounts: (typeof accounts)[number]["id"];
  skills: (typeof skills)[number]["id"];
  settings: (typeof settingsTabs)[number]["id"];
}

export type Place = {
  [V in View]: {
    view: V;
    tab?: V extends keyof ViewTabs ? ViewTabs[V] : never;
    vm?: V extends "canvas" | "logs" ? string : never;
    q?: V extends "logs" ? string : never;
  };
}[View];

/** The ID scopes events exactly. Keep the name filter for dashboards that only read q. */
export function vmLogs({ id, name }: Pick<VmInfo, "id" | "name">) {
  return { view: "logs", vm: id, q: name } as const;
}

export type Route = { view: View; tab: string | null; vm: string | null };

export const logParams = { vm: parseAsString, q: parseAsString.withDefault(""), within: parseAsString.withDefault("") };

/** Keep the current view in the URL. A new destination clears the previous tab and filters. */
export function useView() {
  const [route, setUrl] = useQueryStates({ view: parseAsStringLiteral(views.map((entry) => entry.id)), tab: parseAsString, ...logParams });
  return [route, (next: Place) => void setUrl({ view: next.view, tab: next.tab ?? null, q: next.q ?? null, vm: next.vm ?? null, within: null })] as const;
}

/** A bookmark may point at a tab that this bridge no longer offers. Match the page's fallback
 * and discard stale visits before limiting the history to the current place and four others. */
export function recentDestinations(overview: Pick<Overview, "machine" | "capy" | "setup"> & { vms: Pick<VmInfo, "id">[] }, { view, tab, vm }: Route, recent: string[]) {
  const tabs = { accounts: accountTabs(overview), skills: skillTabs(overview), usage: usageTabs, settings: settingsTabs };
  const available = new Set(["canvas/", "logs/"]);
  for (const [page, entries] of Object.entries(tabs)) {
    for (const entry of entries) available.add(`${page}/${entry.id}`);
  }
  for (const { id } of overview.vms) {
    available.add(`vm:${id}`);
    available.add(`logs:${id}`);
  }

  let current: string;
  if (view === "canvas" || view === "logs") {
    const target = view === "canvas" ? `vm:${vm}` : `logs:${vm}`;
    current = vm && available.has(target) ? target : `${view}/`;
  } else {
    const target = `${view}/${tab}`;
    current = available.has(target) ? target : `${view}/${defaultTabs(overview)[view]}`;
  }
  return [current, ...recent.filter((entry) => entry !== current && available.has(entry))].slice(0, 5);
}

/** The same destinations and visibility rules as the sidebar and each page's tabs. */
export function destinations(overview: Pick<Overview, "machine" | "capy">) {
  const entries: (Tab<string> & { keywords: string; place: Place })[] = [
    ...views.map((entry) => ({ ...entry, place: { view: entry.id } })),
    ...usageTabs.map((entry) => ({ ...entry, place: { view: "usage", tab: entry.id } as const })),
    ...accountTabs(overview).map((entry) => ({ ...entry, place: { view: "accounts", tab: entry.id } as const })),
    ...skillTabs(overview).map((entry) => ({ ...entry, place: { view: "skills", tab: entry.id } as const })),
    ...settingsTabs.map((entry) => ({ ...entry, place: { view: "settings", tab: entry.id } as const })),
  ];
  return entries.map(({ label, icon, keywords, place }) => {
    const parent = place.tab ? views.find((entry) => entry.id === place.view)?.label : undefined;
    return { label, icon, parent, keywords: parent ? `${parent} ${keywords}` : keywords, place };
  });
}
