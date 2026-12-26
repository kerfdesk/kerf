// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The fuzzy fit of a query to a text, for the command palette and the Setup search: letters in order with a bonus for
// the start of a word and for letters that follow each other, and a typo of one transposed pair of letters still finds
// its word. The fit is a number: 0 is no fit, a higher number is a better one. Tiers: the whole text or the start of
// it or a word of it come first (src/commands.ts gives them 100 down to 30); a fuzzy fit is 11 to 48, a transposed
// word 20. No DOM and no React in here (tests/fuzzy.test.mjs).

/** The fewest letters a query needs to fit by letters in order. Under that it must be the start of a word or a part of the text. */
export const FUZZY_MIN = 3;

/** The best score of a fuzzy fit, and the worst. */
export const FUZZY_MAX = 48;
export const FUZZY_MIN_SCORE = 11;
/** What a word with one transposed pair of letters scores: under every exact fit, over the weakest fuzzy one. */
export const TRANSPOSED_SCORE = 20;
/** What a market symbol with one transposed pair of letters scores (BCT for BTC): a ticker typed with a slip beats any fuzzy fit of a command. */
export const TICKER_TYPO_SCORE = 49;

const isWordChar = (code: number) => (code >= 48 && code <= 57) || (code >= 97 && code <= 122);

/** Where each word of a lowercased text starts: the first letter, and every letter after a space, a dash, a colon, a slash... */
function wordStarts(text: string): boolean[] {
  const starts: boolean[] = new Array(text.length);
  let previousWord = false;
  for (let i = 0; i < text.length; i += 1) {
    const word = isWordChar(text.charCodeAt(i)) || text.charCodeAt(i) > 127;
    starts[i] = word && !previousWord;
    previousWord = word;
  }
  return starts;
}

/**
 * How well the letters of `query` fit `text` in order (both lowercased), 11 to 48, or 0 when they do not. The best
 * alignment is found, not the first: a letter at the start of a word is worth more than one inside it, and a letter right
 * after the one before it is worth more than one further on.
 */
export function subsequenceScore(text: string, query: string): number {
  const m = query.length;
  const n = text.length;
  if (m === 0 || m > n) return 0;
  const starts = wordStarts(text);
  // best[j]: the best score with the first j letters of the query matched, the last one at the current position
  // (a fresh row per position keeps it to O(n * m) time and O(m) space)
  let previous: number[] = new Array(m + 1).fill(-1);
  previous[0] = 0;
  // the best score of j letters matched somewhere before the current position, whatever their last position
  const anywhere: number[] = new Array(m + 1).fill(-1);
  anywhere[0] = 0;
  for (let i = 0; i < n; i += 1) {
    const row: number[] = new Array(m + 1).fill(-1);
    row[0] = 0;
    for (let j = 1; j <= m; j += 1) {
      if (text.charCodeAt(i) !== query.charCodeAt(j - 1)) continue;
      // a letter: 2, at the start of a word: 6; following the one before it: 6 more (a run of letters says more than scattered word starts)
      const own = starts[i] ? 6 : 2;
      let best = -1;
      if (anywhere[j - 1] >= 0) best = anywhere[j - 1] + own;
      if (previous[j - 1] >= 0 && j > 1) best = Math.max(best, previous[j - 1] + own + 6);
      if (j === 1 && previous[0] >= 0) best = Math.max(best, own);
      row[j] = best;
    }
    for (let j = 1; j <= m; j += 1) if (row[j] > anywhere[j]) anywhere[j] = row[j];
    previous = row;
  }
  const total = anywhere[m];
  if (total < 0) return 0;
  // 12 a letter is the most a letter can earn: a word start that follows the letter before it
  const ratio = Math.min(1, total / (m * 12));
  return FUZZY_MIN_SCORE + Math.floor(ratio * (FUZZY_MAX - FUZZY_MIN_SCORE));
}

/** Whether `query` is `word` (or the start of it) with one pair of neighbouring letters swapped. Both lowercased; `shortest` is the fewest letters a query may have. */
export function transposedFit(word: string, query: string, shortest: number = FUZZY_MIN + 1): boolean {
  if (query.length < shortest || query.length > word.length) return false;
  const head = word.length === query.length ? word : word.slice(0, query.length);
  let first = -1;
  for (let i = 0; i < query.length; i += 1) {
    if (head.charCodeAt(i) === query.charCodeAt(i)) continue;
    if (first < 0) first = i;
    else if (i === first + 1) {
      // the swapped pair: the second differing letter is the first of the word and the first is the second
      return head.charCodeAt(first) === query.charCodeAt(i) && head.charCodeAt(i) === query.charCodeAt(first) && head.slice(i + 1) === query.slice(i + 1);
    } else return false;
  }
  return false;
}

/** The words of a lowercased text, as the palette cuts a label: runs of letters and digits (a percent sign stays with its number). */
export function wordsOf(text: string): string[] {
  return text.split(/[^a-z0-9%]+/).filter((word) => word.length > 0);
}
