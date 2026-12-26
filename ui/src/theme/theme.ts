// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The one door to the desk's colours for code that cannot use a class: a canvas, the chart library's options, an SVG attribute, an inline style.
// The values live in tokens.css as CSS variables on :root in channel form ("R G B"); this module reads them from the page's computed style,
// caches them, and drops the cache when a theme is applied (`theme.changed()`), after which every user that registered with `onChange`
// reads its colours again and repaints.
//
//   theme.color("bid")          "#10b981": a canvas fill, a chart option, an SVG attribute (the same string the old literal was)
//   theme.rgba("bid", 0.2)      "rgba(16,185,129,0.2)"
//   theme.css("bid", 0.2)       "rgba(var(--k-bid), 0.2)": a style string that follows the variable by itself (an inline style, a gradient)
//   theme.channels("bid")       "16,185,129": for a string that carries the three numbers on (a template that adds its own alpha)
//   theme.onChange(fn)          called after every `theme.changed()`; returns the function that stops it
//   theme.memo(fn)              fn's value, computed again after a change (a table of shades built from tokens)
//   theme.palette({ up: "bid" })  an object whose properties read the token when asked (a module-level look that must follow a theme)
//
// Read tokens when you DRAW, never when the module loads: a constant made at import keeps the colours of the first paint through every theme
// (tests/v123-no-raw-colors.test.mjs refuses a read at module level). With no page (the node tests) the defaults of defaults.ts answer.

import { DEFAULTS, type TokenName } from "./defaults.ts";

export type { TokenName };

type Channels = readonly [number, number, number];
type Listener = () => void;

const hex2 = (n: number) => n.toString(16).padStart(2, "0");

/** "16, 185, 129" (how tokens.css writes it), "16 185 129" or "16,185,129" as three numbers, or null when it is not a colour. */
function parseChannels(text: string): Channels | null {
  const parts = text.trim().split(/[\s,]+/).filter(Boolean);
  if (parts.length !== 3) return null;
  const numbers = parts.map(Number);
  return numbers.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) ? [numbers[0], numbers[1], numbers[2]] : null;
}

const defaults = new Map<string, Channels>();
for (const [name, text] of Object.entries(DEFAULTS)) {
  const parsed = parseChannels(text);
  if (parsed) defaults.set(name, parsed);
}

let version = 0;
const listeners = new Set<Listener>();
const read = new Map<string, Channels>();
const hexes = new Map<string, string>();
const joined = new Map<string, string>();

/** The tokens the code asked for since the page loaded (a test of which tokens a screen draws with). */
const asked = new Set<string>();

function channelsOf(name: string): Channels {
  const cached = read.get(name);
  if (cached) return cached;
  // (recorded when it is read from the page, not on every call: a canvas asks thousands of times a frame)
  asked.add(name);
  let value: Channels | null = null;
  if (typeof document !== "undefined" && typeof getComputedStyle === "function") {
    try {
      value = parseChannels(getComputedStyle(document.documentElement).getPropertyValue(`--k-${name}`));
    } catch {
      value = null;
    }
  }
  const out = value ?? defaults.get(name) ?? [255, 0, 255];
  read.set(name, out);
  return out;
}

function joinedOf(name: string): string {
  const cached = joined.get(name);
  if (cached !== undefined) return cached;
  const out = channelsOf(name).join(",");
  joined.set(name, out);
  return out;
}

function hexOf(name: string): string {
  const cached = hexes.get(name);
  if (cached) return cached;
  const [r, g, b] = channelsOf(name);
  const out = `#${hex2(r)}${hex2(g)}${hex2(b)}`;
  hexes.set(name, out);
  return out;
}

export const theme = {
  /** "#rrggbb" of a token as the page has it now. */
  color(name: TokenName): string {
    return hexOf(name);
  },
  /** "r,g,b" of a token. */
  channels(name: TokenName): string {
    return joinedOf(name);
  },
  /** "rgba(r,g,b,a)": the alpha is written as given (a number, or the text of one). */
  rgba(name: TokenName, alpha: number | string): string {
    return `rgba(${joinedOf(name)},${alpha})`;
  },
  /** "rgba(r,g,b,a)" of a token as an element sees it: a part of the page that sets its own tokens (the Bots screen's Night) draws a canvas with them. */
  rgbaAt(el: Element, name: TokenName, alpha: number | string = 1): string {
    const own = typeof getComputedStyle === "function" ? parseChannels(getComputedStyle(el).getPropertyValue(`--k-${name}`)) : null;
    return own ? `rgba(${own.join(",")},${alpha})` : theme.rgba(name, alpha);
  },
  /** The same colour as a CSS string that follows the variable on its own: for a style attribute or a gradient, where no repaint is wanted. */
  css(name: TokenName, alpha?: number | string): string {
    return alpha === undefined ? `rgb(var(--k-${name}))` : `rgba(var(--k-${name}), ${alpha})`;
  },
  /** "rgb(r,g,b)" or, with an alpha, "rgba(r,g,b,a)" from the three numbers of `theme.channels()` (or of a band that carries them). */
  withChannels(channels: string, alpha?: number | string): string {
    return alpha === undefined ? `rgb(${channels})` : `rgba(${channels},${alpha})`;
  },
  /** A colour of the form `#rrggbb` (a person's, a drawing's) at an opacity, for a canvas; anything else is returned as it is. */
  withAlpha(color: string, alpha: number): string {
    const hex = /^#([0-9a-f]{6})$/i.exec(color)?.[1];
    if (!hex) return color;
    const n = parseInt(hex, 16);
    return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${alpha})`;
  },
  /** Fully transparent: what a chart library is told when a layer has no colour. */
  clear: "rgba(0,0,0,0)",
  /** Counts the changes; a hook reads it to know when to draw again. */
  version(): number {
    return version;
  },
  /** Asks for `listener` to be called after every change of the theme. Returns the function that stops it. */
  onChange(listener: Listener): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
  /** A theme was applied, or a variable of :root was set: forget what was read and tell everyone who draws with it. */
  changed(): void {
    version += 1;
    read.clear();
    hexes.clear();
    joined.clear();
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch (error) {
        // one drawing that fails must not keep the others from repainting
        console.warn("theme listener failed", error);
      }
    }
  },
  /** `compute`'s value, made again after a change of the theme (and read, not made, at every other call). */
  memo<T>(compute: () => T): () => T {
    const slot = { value: undefined as unknown, at: -1 };
    return () => {
      if (slot.at !== version) {
        slot.value = compute();
        slot.at = version;
      }
      return slot.value as T;
    };
  },
  /** An object of live colours: each property reads its token when it is asked for (so a module-level look follows a theme). */
  palette<K extends string>(map: Record<K, TokenName>): { readonly [P in K]: string } {
    const out = {} as { [P in K]: string };
    for (const key of Object.keys(map) as K[]) Object.defineProperty(out, key, { enumerable: true, get: () => hexOf(map[key]) });
    return out;
  },
  /** The names asked for since the page loaded (for a test of what a screen draws with). */
  asked(): string[] {
    return [...asked].sort();
  },
};

// the sandbox's tests (and a person at the console) change a variable of :root and call this to see the desk repaint
if (typeof window !== "undefined") (window as unknown as { __KERF_THEME__?: typeof theme }).__KERF_THEME__ = theme;
