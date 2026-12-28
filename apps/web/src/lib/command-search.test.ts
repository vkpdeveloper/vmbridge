import { expect, test } from "bun:test";
import { destinations, recentDestinations, settingsTabs } from "../navigation.tsx";
import { searchCommands, type Searchable } from "./command-search.ts";

const menu = destinations({ machine: true, capy: null });
const first = (query: string) => searchCommands(menu, query)[0]?.place;

test("different ways of asking to sign in lead to agents, unless a specific service matches", () => {
  for (const query of ["harness sign-in", "ADE SIGN IN", "some other tool login", "How do I sign in?", "log me in", "Claude auth"]) {
    expect(first(query)).toEqual({ view: "accounts", tab: "agents" });
  }
  expect(first("sign in to GitHub")).toEqual({ view: "accounts", tab: "github" });
  expect(first("provider login")).toEqual({ view: "accounts", tab: "provider" });
});

test("visible labels outrank related tabs and synonyms, including a misspelling", () => {
  expect(first("skills")).toEqual({ view: "skills" });
  expect(first("skils")).toEqual({ view: "skills" });
  expect(first("machine")).toEqual({ view: "skills", tab: "machine" });
  expect(first("open local skills")).toEqual({ view: "skills", tab: "machine" });
  expect(first("VMs")).toEqual({ view: "canvas" });
  expect(first("VM settings")).toEqual({ view: "settings", tab: "vms" });
  expect(first("budget")).toEqual({ view: "usage", tab: "costs" });
  expect(first("no such destination")).toBeUndefined();
});

test("every settings tab is reachable by name or by its contents", () => {
  for (const tab of settingsTabs) {
    expect(first(`settings ${tab.label}`)).toEqual({ view: "settings", tab: tab.id });
  }
  expect(first("environment variables")).toEqual({ view: "settings", tab: "env" });
  expect(first("pair a device")).toEqual({ view: "settings", tab: "devices" });
  expect(first("cloudflare tunnel")).toEqual({ view: "settings", tab: "addresses" });
});

test("only available tabs appear in the menu", () => {
  const hidden = destinations({ machine: false, capy: null }).map((entry) => entry.place.tab);
  expect(hidden).not.toContain("machine");
  expect(hidden).not.toContain("capy");
});

test("Recent resolves unavailable bookmarks and drops stale visits before trimming history", () => {
  const overview = { capy: null, machine: false, setup: { provider: true, github: true, agents: true }, vms: [{ id: "one" }] };
  const recent = ["accounts/capy", "skills/machine", "logs:gone", "vm:one", "accounts/agents", "settings/repos", "logs:one", "usage/costs"];
  expect(recentDestinations(overview, { view: "accounts", tab: "capy", vm: null }, recent)).toEqual(["accounts/agents", "vm:one", "settings/repos", "logs:one", "usage/costs"]);
  expect(recentDestinations(overview, { view: "skills", tab: "machine", vm: null }, [])).toEqual(["skills/installed"]);
  expect(recentDestinations(overview, { view: "settings", tab: "typo", vm: null }, [])).toEqual(["settings/vms"]);
});

test("VM titles beat session keywords and equal matches retain the original VM order", () => {
  const vms = [
    { label: "backend", keywords: "vm-1 Boat Deploy store front" },
    { label: "store-front", keywords: "vm-2 Boat" },
  ];
  expect(searchCommands(vms, "store front")[0]).toBe(vms[1]!);
  expect(searchCommands(vms, "boat deploy")[0]).toBe(vms[0]!);
  expect(searchCommands(vms, "Boat")).toEqual(vms);
});

test("contextual shortcuts appear for an action, not just a matching VM or provider", () => {
  const commands = [
    { label: "api-server", keywords: "instabox" },
    { label: "Wake api-server", action: "wake", keywords: "resume instabox" },
    { label: "Logs for api-server", action: "logs", keywords: "instabox" },
    { label: "New VM on Instabox", action: "new", keywords: "create launch provision" },
  ] satisfies Searchable[];
  for (const query of ["", "api-server", "instabox"]) {
    expect(searchCommands(commands, query)).toEqual([commands[0]!]);
  }
  for (const query of ["wake api-server", "wake up api server", "resume api-server"]) {
    expect(searchCommands(commands, query)[0]?.action).toBe("wake");
  }
  expect(searchCommands(commands, "logs api-server")[0]?.action).toBe("logs");
  expect(searchCommands(commands, "new vm on Instabox")[0]?.action).toBe("new");
  expect(searchCommands(commands, "create a virtual machine on Instabox")[0]?.action).toBe("new");
});

test("logs for a named VM beat logs for a session that mentions it", () => {
  const commands = [
    { label: "Logs for docs", action: "logs", keywords: "fix api-server" },
    { label: "Logs for api-server", action: "logs", keywords: "" },
  ] satisfies Searchable[];
  expect(searchCommands(commands, "logs api-server")[0]).toBe(commands[1]!);
  expect(searchCommands([...commands, ...menu], "show logs")[0]?.label).toBe("Logs");
});

test("an exact VM name beats a shared prefix even when the menu shows a repository title", () => {
  const commands = [
    { label: "vm-abc123-old", keywords: "" },
    { label: "backend", alias: "vm-abc123", keywords: "" },
    { label: "Wake vm-abc123-old", action: "wake", keywords: "resume" },
    { label: "Wake backend", alias: "Wake vm-abc123", action: "wake", keywords: "resume" },
    { label: "Logs for vm-abc123-old", action: "logs", keywords: "" },
    { label: "Logs for backend", alias: "Logs for vm-abc123", action: "logs", keywords: "" },
  ] satisfies Searchable[];
  const top = (query: string) => searchCommands(commands, query)[0]?.label;
  expect(top("vm-abc123")).toBe("backend");
  expect(top("open vm-abc123")).toBe("backend");
  expect(top("wake vm-abc123")).toBe("Wake backend");
  expect(top("please wake vm-abc123")).toBe("Wake backend");
  expect(top("resume vm-abc123")).toBe("Wake backend");
  expect(top("logs vm-abc123")).toBe("Logs for backend");
  expect(top("show logs vm-abc123")).toBe("Logs for backend");
});

test("VM names can be abbreviated even when a repository title is displayed", () => {
  const vm = { label: "backend", alias: "vm-abc123", keywords: "" };
  expect(searchCommands([vm], "vmabc123")).toEqual([vm]);
});

test("words inside a VM name survive command prefixes", () => {
  const commands = ["api", "my-api"].flatMap((name): Searchable[] => [
    { label: name, keywords: "" },
    { label: `Wake ${name}`, action: "wake", keywords: "resume" },
    { label: `Logs for ${name}`, action: "logs", keywords: "" },
  ]);
  const top = (query: string) => searchCommands(commands, query)[0]?.label;
  expect(top("logs my-api")).toBe("Logs for my-api");
  expect(top("show logs for my-api")).toBe("Logs for my-api");
  expect(top("wake my-api")).toBe("Wake my-api");
  expect(top("please wake my-api")).toBe("Wake my-api");
  expect(top("please, wake my-api")).toBe("Wake my-api");
  expect(top("please, resume my-api")).toBe("Wake my-api");
  expect(top("wake-my-api")).not.toBe("Wake my-api");
  expect(top("resume my-api")).toBe("Wake my-api");
  expect(top("open my-api")).toBe("my-api");
});

test("a wake command cannot fall through to a different VM if its target is already awake", () => {
  const awake = { label: "api", vmId: "one", keywords: "" };
  const other = { label: "Wake api-old", vmId: "two", action: "wake", keywords: "resume" } as const;
  expect(searchCommands([other, awake], "wake api")).toEqual([awake]);
  const renamed = { ...awake, label: "backend", alias: "api" };
  expect(searchCommands([other, renamed], "please resume api")).toEqual([renamed]);
  const wake = { label: "Wake backend", vmId: "one", action: "wake", keywords: "resume" } as const;
  expect(searchCommands([other, renamed, wake], "please wake api")).toEqual([wake]);
  expect(searchCommands([other, renamed, wake], "wake-api")).not.toContain(wake);
  const duplicate = { ...awake, vmId: "three" };
  expect(searchCommands([other, renamed, wake, duplicate], "wake api")).toEqual([renamed, duplicate]);
});

test("partial or unknown VM names never select a wake action", () => {
  const awake = { label: "backend", alias: "api-server", vmId: "one", keywords: "" };
  const sleeping = { label: "api-old", vmId: "two", keywords: "" };
  const wake = { label: "Wake api-old", vmId: "two", action: "wake", keywords: "resume" } as const;
  const commands = [awake, sleeping, wake];
  for (const query of ["wake api", "wake api-s", "resume api-ol", "please, wake api", "wake api-typo", "wake !!!"]) {
    expect(searchCommands(commands, query)).not.toContain(wake);
  }
  expect(searchCommands(commands, "wake api-s")).toContain(awake);
  expect(searchCommands(commands, "wake")).toContain(wake);
  expect(searchCommands(commands, "please, wake api-old")).toEqual([wake]);
  expect(searchCommands([{ ...wake, label: "Wake up-old" }], "wake up old")).toEqual([]);
  expect(searchCommands([{ ...wake, label: "Wake signin" }], "wake login")).toEqual([]);
});

test("explicit navigation keeps the entire VM name and cannot trigger wake", () => {
  const wake = { label: "Wake api", vmId: "one", action: "wake", keywords: "resume" } as const;
  for (const name of ["my", "wake", "resume", "wake api", "my api"]) {
    const vm = { label: name, vmId: "two", keywords: "" };
    for (const prefix of ["open", "please, open", "go to", "find"]) {
      const matches = searchCommands([wake, vm], `${prefix} ${name}`);
      expect(matches[0]).toBe(vm);
      expect(matches).not.toContain(wake);
    }
  }
  for (const query of ["wake", "resume"]) {
    const vm = { label: "backend", alias: query, vmId: "two", keywords: "" };
    expect(searchCommands([wake, vm], query)).toEqual([vm, wake]);
  }
});

test("wake up can be part of the command or the VM name", () => {
  const api = { label: "api", vmId: "one", keywords: "" };
  const upApi = { label: "up api", vmId: "two", keywords: "" };
  const wake = { label: "Wake api", vmId: "one", action: "wake", keywords: "resume" } as const;
  expect(searchCommands([wake, api, upApi], "wake up api")).toEqual([api, upApi]);
  expect(searchCommands([wake, api], "wake up api")).toEqual([wake]);
  expect(searchCommands([wake, api, upApi], "wake api")).toEqual([wake]);
});

test("a full VM name or alias that looks like a wake command opens only that VM", () => {
  const api = { label: "api", vmId: "one", keywords: "" };
  const wake = { label: "Wake api", vmId: "one", action: "wake", keywords: "resume" } as const;
  for (const name of ["wake api", "resume api", "wake up api", "please wake api"]) {
    const vm = { label: name, vmId: "two", keywords: "" };
    const repo = { ...vm, label: "backend", alias: name };
    expect(searchCommands([api, wake, vm], name)).toEqual([vm]);
    expect(searchCommands([api, wake, repo], name)).toEqual([repo]);
    expect(searchCommands([api, wake], name)).toEqual([wake]);
  }
});

test("explicit navigation to a VM outranks a competing logs shortcut", () => {
  const logs = { label: "Logs for api", action: "logs", keywords: "" } as const;
  const vm = { label: "logs api", vmId: "two", keywords: "" };
  const repo = { ...vm, label: "backend", alias: vm.label };
  expect(searchCommands([logs, vm], "open logs api")[0]).toBe(vm);
  expect(searchCommands([logs, repo], "open logs api")[0]).toBe(repo);
  expect(searchCommands([logs, vm], "logs api")).toContain(logs);
  expect(searchCommands([logs], "open logs api")[0]).toBe(logs);
});

test("the literal VM name wins over a name found by stripping a navigation prefix", () => {
  const api = { label: "api", vmId: "one", keywords: "" };
  for (const name of ["open-api", "show-api", "find-api", "open api", "go to api", "please open api"]) {
    const vm = { label: name, vmId: "two", keywords: "" };
    const repo = { ...vm, label: "backend", alias: name };
    expect(searchCommands([api, vm], name)[0]).toBe(vm);
    expect(searchCommands([api, repo], name)[0]).toBe(repo);
  }
});

test("bare wake lists actions first, while a named wake preserves competing VM lookups", () => {
  const api = { label: "api", vmId: "one", keywords: "" };
  const wake = { label: "Wake api", vmId: "one", action: "wake", keywords: "resume" } as const;
  for (const verb of ["wake", "resume"]) {
    const vm = { label: `${verb}-api-server`, vmId: "two", keywords: "" };
    const repo = { ...vm, label: "backend", alias: vm.label };
    expect(searchCommands([api, wake, vm], verb)[0]).toBe(wake);
    expect(searchCommands([api, wake, vm], `${verb} api`)).toEqual([vm, wake]);
    expect(searchCommands([api, wake, repo], `${verb} api`)).toEqual([repo, wake]);
    expect(searchCommands([api, wake, vm], `please ${verb} api`)).toEqual([vm, wake]);
    expect(searchCommands([api, wake, repo], `please, ${verb} api`)).toEqual([repo, wake]);
    expect(searchCommands([api, wake], `${verb} api`)).toEqual([wake]);
  }
});

test("a wake shortcut does not hide a matching session on another VM", () => {
  const api = { label: "api", vmId: "one", keywords: "" };
  const wake = { label: "Wake api", vmId: "one", action: "wake", keywords: "resume" } as const;
  for (const title of ["Wake API rollout", "fix wake timer API", "API wake timer"]) {
    const session = { label: "backend", vmId: "two", keywords: `two Instabox ${title}` };
    for (const query of ["wake api", "please wake api"]) {
      expect(searchCommands([api, wake, session], query)).toEqual([session, wake]);
    }
  }
});
