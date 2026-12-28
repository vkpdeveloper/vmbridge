import { defaultFilter } from "cmdk";

export interface Searchable {
  label: string;
  /** The same command using the VM's own name when its title is a repository. */
  alias?: string;
  /** Connect a VM's navigation row to its wake action, if available. */
  vmId?: string;
  keywords: string;
  /** Only show these shortcuts when the query asks for that action. */
  action?: "wake" | "logs" | "new";
}

function literalWords(text: string) {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function normalize(text: string) {
  return literalWords(text)
    .replace(/\b(?:log|sign)(?: me)? ?in(?:s|to)?\b/g, "signin")
    .replace(/\bvirtual machines?\b/g, "vm");
}

const filler = /^(go|open|show|find|take|where|how|do|can|i|me|my|to|the|a|an|please|in|on|for)$/;

function vmNames({ vmId, action, label, alias }: Searchable) {
  if (!vmId || action) return [];
  return alias ? [label, alias, vmId] : [label, vmId];
}

function ranked<T>(items: T[], score: (item: T) => number) {
  return items
    .map((item) => ({ item, score: score(item) }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score)
    .map((entry) => entry.item);
}

/** Rank visible names above synonyms. Keep the original order (including VM priority) within a tie. */
export function searchCommands<T extends Searchable>(items: T[], search: string) {
  const query = normalize(search);
  if (!query) return items.filter((item) => !item.action);
  const words = query.split(" ").filter((word) => !filler.test(word));
  const phrase = words.join(" ") || query;
  // Only a leading wake verb can start a VM. After "open", even "my" or "wake" can be the whole name.
  const input = search.trim().toLowerCase();
  const tokens = input.split(/\s+/);
  const prefix = tokens.map(literalWords);
  const start = prefix.findIndex((word) => word && !/^(please|can|could|would|you|i)$/.test(word));
  const verb = prefix[start];
  const argument = tokens.slice(start + 1).join(" ");
  const instruction = verb ? `${verb} ${argument}`.trim() : query;
  const command = instruction.replace(/^(?:open|show(?: me)?|go to|take me to|find) /, "");
  const fullName = literalWords(input);
  const parsedName = literalWords(command);
  const destination = normalize(command) || phrase;
  const actionPhrase = normalize(command.replace(/^logs? (?:for )?/, "logs for "));

  const requested = {
    wake: verb === "wake" || verb === "resume",
    logs: words.includes("logs") || words.includes("log"),
    new: words.some((word) => /^(new|create|launch|provision)$/.test(word)),
  };
  const namedWake = requested.wake && argument !== "";

  // A tab, its parent, a VM and its session titles can match words in any order.
  function matchesWords({ label, alias, keywords }: T) {
    const terms = normalize(`${label} ${alias ?? ""} ${keywords}`);
    return words.length > 0 && words.every((word) => terms.includes(word));
  }

  // A literal name like "open-api" wins over the parsed "api". Also preserve abbreviated
  // lookups such as "wake api" for "wake-api-server" before considering a wake shortcut.
  function navigationScore(item: T) {
    const names = vmNames(item);
    if (!names.length) return 0;
    if (names.some((name) => name.toLowerCase() === input)) return 4;
    const values = names.map(literalWords);
    if (values.includes(fullName)) return 3;
    if (values.includes(parsedName)) return 2;
    if (!namedWake) return 0;
    const fuzzy = Math.max(...values.map((name) => defaultFilter(name, parsedName)));
    if (fuzzy >= 0.08) return 1 + fuzzy;
    return matchesWords(item) ? 1 : 0;
  }

  // Resolve the name against all VMs before considering which ones can wake. An unavailable
  // or ambiguous target should open its details, never start another VM with a similar name.
  const wakeName = namedWake ? literalWords(verb === "wake" ? argument.replace(/^up /, "") : argument) : "";
  if (namedWake) {
    const navigation = ranked(items, navigationScore);
    if (!wakeName || (navigation[0] && navigationScore(navigation[0]) >= 2)) return navigation;
    // "wake up api" can name either "api" or "up api". Keep both interpretations until we know the target is unique.
    const names = new Set([wakeName, literalWords(argument)]);
    const matches = items.filter((item) => vmNames(item).some((name) => names.has(literalWords(name))));
    const vm = matches[0];
    if (vm && matches.length === 1) {
      const wake = items.find((item) => item.action === "wake" && item.vmId === vm.vmId);
      if (wake) return [...navigation, wake];
    }
    if (vm || navigation.length) return [...new Set([...navigation, ...matches])];
  }

  function score(item: T) {
    const priority = navigationScore(item);
    if (priority) return priority;
    const { label, alias, action, vmId } = item;
    if (action && !requested[action]) return 0;
    // Bare "wake" lists choices. Never use synonyms or fuzzy matching to start a VM.
    if (action === "wake") {
      if (!namedWake) return 0.96;
      return [label, alias].some((value) => value && literalWords(value) === `wake ${wakeName}`) ? 1 : 0;
    }
    const title = normalize(label);
    const alternate = alias && normalize(alias);
    if (title === query) return 1;
    if (alternate === query) return 0.99;
    const target = action ? actionPhrase : vmId && wakeName ? wakeName : destination;
    if (title === target) return 0.98;
    if (alternate === target) return 0.97;
    if (!action && title === phrase) return 0.96;
    if (title.startsWith(target)) return 0.95;
    if (title.includes(target) || (!action && title.includes(phrase))) return 0.9;

    if (matchesWords(item)) return 0.8;

    // An unfamiliar harness name should still find the sign-in page.
    if (words.includes("signin") && title.includes("signin")) return 0.7;

    // Keep cmdk's typo and abbreviation matching, without matching stray letters across unrelated aliases.
    const fuzzy = Math.max(defaultFilter(title, target), alternate ? defaultFilter(alternate, target) : 0);
    return fuzzy >= 0.08 ? fuzzy * 0.6 : 0;
  }

  return ranked(items, score);
}
