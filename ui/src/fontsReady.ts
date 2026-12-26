// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The desk starts when its typefaces are in the page (src/fonts.css ships them). A canvas (the chart, the book's bars, the footprint) takes the
// family it is told at the moment it draws, and a face that is still on its way is the fallback for that one frame with no redraw to follow; the DOM would
// swap later and move every box whose width follows its text. So the first render waits here, for the two Latin files that index.html preloads: from
// this machine that is a few milliseconds, and the wait has a ceiling, so a file that cannot be read makes the desk start in the fallback font instead of not starting.

/** The longest the first render waits for the fonts. */
export const FONTS_WAIT_MS = 1500;

/** One weight of each family: both are variable fonts, so a single load fetches the Latin file for every weight (the Extended files come when a character needs them); Geologica is one small file, wanted by the card a person shares, which is a canvas too. */
const FACES = ['400 1em "Inter"', '400 1em "JetBrains Mono"', '700 1em "Geologica"'] as const;

/** Resolves when the shipped fonts are loaded, when they cannot be, or after `waitMs`: never rejects. */
export function fontsReady(waitMs: number = FONTS_WAIT_MS): Promise<void> {
  const fonts = typeof document === "undefined" ? undefined : document.fonts;
  if (!fonts || typeof fonts.load !== "function") return Promise.resolve();
  const loaded = Promise.all(FACES.map((face) => fonts.load(face))).then(
    () => undefined,
    () => undefined,
  );
  return Promise.race([loaded, new Promise<void>((resolve) => setTimeout(resolve, waitMs))]);
}
