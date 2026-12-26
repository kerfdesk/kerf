// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// What the market list says while it is not whole. A start no longer waits for every dex: the main dex and BTC show at once and the HIP-3 dexes and the spot markets
// join the list as they arrive, so for a moment (or, when a dex does not answer, for a while) the list lacks some. The core says which (`hello.dexs_missing`) and in a
// sentence (`hello.markets_note`: "Still reading the xyz dex", "The xyz dex did not answer, its markets are missing: asking again"), and the list shows both: the sentence
// where it shows its loading state and over its rows, one line per missing dex in the HIP-3 class, gone the moment the list is whole. No DOM and no React in here.

/** The line of a dex that is not in the list: "xyz: not loaded yet, retrying"; once the core has given up on it, where to read it again. */
export function missingDexLines(missing: readonly string[] | undefined | null, note: string | undefined | null): string[] {
  if (!missing || missing.length === 0) return [];
  const gaveUp = /refresh markets/i.test(note ?? "");
  return missing.map((dex) => (gaveUp ? `${dex}: not loaded - Refresh Markets reads it again` : `${dex}: not loaded yet, retrying`));
}

/** The core's note as the list shows it: a sentence with its full stop, or null while the list is whole. */
export function startNote(note: string | undefined | null): string | null {
  const text = (note ?? "").trim();
  if (text === "") return null;
  return /[.!?…]$/.test(text) ? text : `${text}.`;
}
