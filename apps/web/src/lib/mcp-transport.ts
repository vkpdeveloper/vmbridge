import type { McpTransport } from "@vmbridge/contracts";

/** Splits a command line into words as a shell does, with quotes and backslashes. Null when a quote never closes. */
export function splitCommand(line: string): string[] | null {
  const words: string[] = [];
  // Null between words, so `""` still counts as an empty word.
  let word: string | null = null;
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const char = line[i]!;
    const next = line[i + 1];
    if (quote) {
      if (char === quote) quote = null;
      else if (quote === '"' && char === "\\" && (next === '"' || next === "\\")) {
        word += next;
        i++;
      } else word += char;
    } else if (/\s/.test(char)) {
      if (word !== null) words.push(word);
      word = null;
    } else {
      word ??= "";
      if (char === '"' || char === "'") quote = char;
      else if (char === "\\" && next !== undefined) {
        word += next;
        i++;
      } else word += char;
    }
  }
  if (quote) return null;
  if (word !== null) words.push(word);
  return words;
}

/** Null when `address` is not a web address. */
export function addressTransport(address: string, headers: Record<string, string>): McpTransport | null {
  const url = URL.parse(address.trim());
  if (!url || !/^https?:$/.test(url.protocol)) return null;
  return { type: url.pathname.endsWith("/sse") ? "sse" : "http", url: url.href, headers };
}

/** Null when `line` has no program or a quote never closes. */
export function commandTransport(line: string, env: Record<string, string>): McpTransport | null {
  const [command, ...args] = splitCommand(line) ?? [];
  return command ? { type: "command", command, args, env } : null;
}
