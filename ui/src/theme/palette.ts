// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Colours that are DATA, not the look of a theme: they are written into a person's saved drawings and layouts as plain hex, compared with what
// was saved, or stand for somebody else's brand. A theme does not change them (a drawing keeps the colour it was drawn in), so they are kept as
// literals here, the one place besides tokens.css where the linter lets a hex stand.

/** The muted tones a drawing can take (`name` is what is saved with the swatch's button): none is the brand colour, and green and red stay for direction and money. */
export const DRAWING_SWATCHES: readonly { name: string; color: string }[] = [
  { name: "blue", color: "#7aa2cf" },
  { name: "sand", color: "#c9aa7c" },
  { name: "mauve", color: "#c08fc4" },
  { name: "sage", color: "#8fc9b0" },
  { name: "clay", color: "#d19a7a" },
  { name: "slate", color: "#9aa7c7" },
  { name: "white", color: "#e2e8f0" },
];

/** The colour a drawing starts with, and the one each tool that has its own starts with. */
export const DRAWING_BASE_COLOR = "#7aa2cf";
export const DRAWING_TOOL_COLORS = {
  fib: "#c9aa7c",
  fibext: "#c08fc4",
  channel: "#8fc9b0",
  note: "#e2e8f0",
} as const;

/** A muted shade of each reference venue's brand colour, for the tag that stands for several reference quotes. */
export const VENUE_COLORS = {
  Binance: "#e0b43c",
  Coinbase: "#5b8def",
  Bybit: "#e8943a",
  OKX: "#e5e7eb",
} as const;

/** The colour of the plot a new KERF Script starts with (the text of the script, which a person edits). */
export const SCRIPT_SAMPLE_COLOR = "#4f8cff";
