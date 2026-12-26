// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The look of the desk that a layout carries beside its panels: what makes a screen read the same on another desk and is nobody's
// secret. Density, the studies of the chart's Studies menu, the panel links (which panels follow one market) and the tape's own
// settings. Stored as the `look` block of a layout (additive: a layout of 1.2.2 has none and applies as it did). No DOM and no
// React in here, so it is tested on its own (tests/v123-layout-file.test.mjs). Erasable TypeScript only.

import { formatAnalysisChoice, parseAnalysisChoice } from "./analysis.ts";
import { formatLinks, parseLinks, type LinkState } from "./links.ts";

export const LOOK_DENSITIES = ["comfortable", "compact", "large"] as const;
export type LookDensity = (typeof LOOK_DENSITIES)[number];
export const TAPE_GROUPINGS = ["trade", "aggressor"] as const;
export type LookTapeGrouping = (typeof TAPE_GROUPINGS)[number];

export interface LayoutLook {
  density?: LookDensity;
  /** the studies on, as the Studies menu stores them ("tpo,oi"; empty: none) */
  studies?: string;
  /** which panels follow which colour, and the market of each colour */
  links?: LinkState;
  /** the tape's rows (one per print or per aggressor) and the size from which a print counts as a whale ("" for the automatic one) */
  tape?: { grouping?: LookTapeGrouping; whale_min_usd?: string };
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** A size typed as a plain number: digits and one decimal point, at most 12 characters, or empty. */
const WHALE_MIN = /^(?:\d{1,12}(?:\.\d{1,4})?)?$/;

/** The parts of a stored look that this page understands, never more; null when nothing in it is one. */
export function readLook(raw: unknown): LayoutLook | null {
  if (!isObject(raw)) return null;
  const look: LayoutLook = {};
  if (typeof raw.density === "string" && (LOOK_DENSITIES as readonly string[]).includes(raw.density)) look.density = raw.density as LookDensity;
  if (typeof raw.studies === "string" && raw.studies.length <= 400) look.studies = formatAnalysisChoice(parseAnalysisChoice(raw.studies));
  if (isObject(raw.links)) look.links = parseLinks(JSON.stringify({ choices: raw.links.choices, markets: raw.links.markets, own: raw.links.own }));
  if (isObject(raw.tape)) {
    const tape: NonNullable<LayoutLook["tape"]> = {};
    if (typeof raw.tape.grouping === "string" && (TAPE_GROUPINGS as readonly string[]).includes(raw.tape.grouping)) tape.grouping = raw.tape.grouping as LookTapeGrouping;
    if (typeof raw.tape.whale_min_usd === "string" && WHALE_MIN.test(raw.tape.whale_min_usd)) tape.whale_min_usd = raw.tape.whale_min_usd;
    if (Object.keys(tape).length > 0) look.tape = tape;
  }
  return Object.keys(look).length > 0 ? look : null;
}

/** A look as it is stored: a copy that shares nothing with the page's own objects, in a fixed order. */
export function captureLook(look: LayoutLook): LayoutLook {
  return readLook(JSON.parse(JSON.stringify(look))) ?? {};
}

/** The same look as the stored text of the page's own links (a look with no links is the default ones). */
export const linksText = (look: LayoutLook): string => formatLinks(look.links ?? { choices: {}, markets: {}, own: {} });
