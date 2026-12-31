/** A word or name as the person wants it written, and other ways a transcript can spell it. */
export interface CustomWord {
  term: string;
  aliases: string[];
}

// Chinese and Japanese are written without spaces, so a neighbor in those scripts still ends a word.
const wordCharacter = "[[\\p{L}\\p{M}\\p{N}_]--[\\p{scx=Han}\\p{scx=Hiragana}\\p{scx=Katakana}]]";
const escapePattern = (text: string) => text.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");
const spellingKey = (text: string) => text.replaceAll("’", "'").replace(/\s+/g, " ").trim().toLowerCase();

/** Writes the person's own words the way they spell them. */
export function applyCustomWords(text: string, words: CustomWord[]) {
  const terms = new Map<string, string>();
  for (const { term, aliases } of words) {
    for (const spelling of [term, ...aliases]) {
      const key = spellingKey(spelling);
      if (key && !terms.has(key)) terms.set(key, term.trim());
    }
  }
  if (!terms.size) return text;
  // The longest first, so a name wins over a shorter one it starts with.
  const spellings = [...terms.keys()].sort((a, b) => b.length - a.length).map((key) => escapePattern(key).replaceAll("'", "['’]").replaceAll(" ", "\\s+"));
  const pattern = new RegExp(`(?<!${wordCharacter})(?:${spellings.join("|")})(?!${wordCharacter})`, "giv");
  return text.replace(pattern, (match) => terms.get(spellingKey(match)) ?? match);
}

const hesitations = ["uh", "uhm", "umm", "uhh", "uhhh", "ehh", "ehm", "ahm", "hmm", "hm", "mmm", "хм", "ммм"];
/** Only when the person chose the language: "um" is a word in German and Portuguese. */
const hesitationsIn: Record<string, string[]> = { en: ["um", "ah", "eh"], de: ["äh", "ähm"], fr: ["euh"], pl: ["yyy", "yyyy", "eee", "eeee"] };

/** Leaves out sounds such as "uh", with the comma or the full stop that was only theirs. `keep` is a word to leave in. */
export function removeHesitations(text: string, language: string, keep = "") {
  const kept = new Set(spellingKey(keep).split(" "));
  const sounds = [...hesitations, ...(hesitationsIn[language] ?? [])].filter((sound) => !kept.has(sound));
  // Not inside a name such as hmm.ai or src/hmm, and not "uh-uh", which means no.
  const sound = `(?<![\\p{L}\\p{M}\\p{N}_'’.@/\\\\-])(?:${sounds.join("|")})(?![\\p{L}\\p{M}\\p{N}_'’@/\\\\-]|\\.[\\p{L}\\p{N}])`;
  // Several in a row go as one, so their commas do not add up.
  const pattern = new RegExp(`(,?)[^\\S\\r\\n]*${sound}(?:(?:,|[^\\S\\r\\n])+${sound})*(,|[.!?…]+)?`, "giu");
  return text
    .replace(pattern, (match, before: string, after = "", at: number) => {
      if (/(?:^|[.!?…\r\n])\s*$/.test(text.slice(0, at))) return "";
      const rest = text.slice(at + match.length);
      if (after && after !== ",") return after;
      return (before || after) && rest.trim() ? "," : "";
    })
    .replace(/[^\S\r\n]{2,}/g, " ")
    .replace(/([\r\n])[^\S\r\n]+/g, "$1")
    .trim();
}
