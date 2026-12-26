// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The quick filter of the Docs page: no React and no DOM in here, so Node can load it as it is.
//
// A query is split on white space into words. An entry (a feature, a table row, a step, a note) is shown when its text
// holds EVERY word, case-insensitive. The text of an entry is built with `plain`, the same way for the page that draws
// the entry and for the section list that counts it, so the two numbers cannot differ.

/** The words of a query: lower case, split on white space. Empty for an empty or blank query. */
export function parseQuery(query: string): string[] {
  return query.toLowerCase().split(/\s+/).filter(Boolean);
}

type Part = string | readonly (string | null | undefined)[] | null | undefined | false;

/** The text an entry is matched on: its parts joined, lower case, without the backticks of the page's mini markup. */
export function plain(...parts: Part[]): string {
  const flat: string[] = [];
  for (const part of parts) {
    if (!part) continue;
    if (typeof part === "string") flat.push(part);
    else for (const item of part) if (item) flat.push(item);
  }
  return flat.join(" ").replace(/`/g, "").replace(/\s+/g, " ").toLowerCase();
}

/** Whether a text holds every word. No words: everything matches. */
export function matches(words: readonly string[], text: string): boolean {
  return words.every((word) => text.includes(word));
}

/** How many of the texts match. */
export function countMatches(words: readonly string[], texts: readonly string[]): number {
  return words.length === 0 ? texts.length : texts.filter((text) => matches(words, text)).length;
}

// ---- the query in the address: `#q=<text>`, nothing else is written there ----

const HASH_KEY = "#q=";

/** The query an address carries (`/docs#q=scan%20doctor`), "" when its hash is anything else (an anchor, for example). */
export function queryFromHash(hash: string): string {
  if (!hash.startsWith(HASH_KEY)) return "";
  try {
    return decodeURIComponent(hash.slice(HASH_KEY.length)).slice(0, 200);
  } catch {
    return "";
  }
}

/** The hash that keeps a query in the address, "" for no query. */
export function hashForQuery(query: string): string {
  const trimmed = query.trim();
  return trimmed ? `${HASH_KEY}${encodeURIComponent(trimmed)}` : "";
}
