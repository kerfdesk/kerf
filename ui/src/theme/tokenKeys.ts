// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Which token a key of a theme file names, and the colours a theme file gives the tokens. The core accepts any key of the form `[a-z][a-z0-9-]*` in
// `[colors]` and `[chart]` and passes it on (the core does not know the tokens); the names are the page's, so what is not one is reported here
// and left out. No DOM, no React: the page's applier (apply.ts), the contrast checks (contrast.ts) and the palette tests all read it.

import type { ThemeFile } from "../types.ts";
import { parseHex, type Rgb } from "./colorMath.ts";
import { DEFAULTS, type TokenName } from "./defaults.ts";

export const TOKEN_NAMES: ReadonlySet<string> = new Set(Object.keys(DEFAULTS));
export const isToken = (name: string): name is TokenName => TOKEN_NAMES.has(name);

/** The tokens of the chart and its overlays: what `[chart]` may name (by the full name, or without the `candle-` / `chart-` it starts with). */
export const CHART_TOKENS: ReadonlySet<string> = new Set(
  [...TOKEN_NAMES].filter((name) => /^(candle|wick|chart|series|avwap|profile|level|oi)-/.test(name) || ["pulse-grid", "band-line", "spark-up", "ghost", "whale"].includes(name)),
);

/** The token of `[colors] key`: any token, by its name. */
export function colorToken(key: string): TokenName | null {
  return isToken(key) ? key : null;
}

/** The token of `[chart] key`: a chart token by its name, or `up` for `candle-up`, `grid` for `chart-grid`. */
export function chartToken(key: string): TokenName | null {
  if (CHART_TOKENS.has(key)) return key as TokenName;
  for (const prefix of ["candle-", "chart-"]) if (CHART_TOKENS.has(prefix + key)) return (prefix + key) as TokenName;
  return null;
}

export interface ThemeColours {
  /** token -> its colour (the three channels), for every key of the file that names a token */
  colours: Partial<Record<TokenName, Rgb>>;
  /** tokens whose colour carried an alpha: a token is three channels, the alpha is dropped */
  translucent: TokenName[];
  /** keys that name no token: `colors.hotpink` */
  unknown: string[];
}

/** What a theme file says about the tokens. A later key of the same token wins (`[chart] up` after `[colors] candle-up`). */
export function coloursOf(file: Pick<ThemeFile, "colors" | "chart"> | undefined): ThemeColours {
  const out: ThemeColours = { colours: {}, translucent: [], unknown: [] };
  const take = (section: "colors" | "chart", map: Record<string, string> | undefined) => {
    if (!map || typeof map !== "object") return;
    for (const [key, text] of Object.entries(map)) {
      const token = section === "colors" ? colorToken(key) : chartToken(key);
      if (!token) {
        out.unknown.push(`${section}.${key}`);
        continue;
      }
      const parsed = typeof text === "string" ? parseHex(text) : null;
      if (!parsed) {
        out.unknown.push(`${section}.${key}`);
        continue;
      }
      out.colours[token] = [parsed[0], parsed[1], parsed[2]];
      if (parsed[3] < 1 && !out.translucent.includes(token)) out.translucent.push(token);
    }
  };
  take("colors", file?.colors);
  take("chart", file?.chart);
  return out;
}
