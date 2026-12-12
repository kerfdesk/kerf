/** @type {import('tailwindcss').Config} */
// KERF design system (v1.2.1), colours from tokens (v1.2.3).
//
// Every colour is a CSS variable in src/theme/tokens.css (`--k-bid: 16, 185, 129`), and this file turns each one into a colour class:
// `--k-bid` is `text-bid`, `bg-bid`, `border-bid`, with the opacity modifiers (`bg-bid/15`) working because the variable holds channels. A token
// is added in tokens.css and nowhere else; no value is written here. There is no other palette: Tailwind's own (`slate-800`, `white`, `black`)
// is switched off, so a class that names one makes no style at all and tests/v123-no-raw-colors.test.mjs names the line.
//
// Depth, three levels:
// * `canvas` shows through the 6 px gaps between cards;
// * `panel` is a card: a readable border (`line`), a light header (ink-800);
// * `elevated` is what stands over a card or inside it as a block of its own: popovers, menus, dialogs,
//   the cards of Setup. A field is an `input`: a step darker than its card, with the stronger border
//   (`line-strong`) and an accent ring while it (or anything inside it) has the focus.
//
// Text, three levels (all of them pass WCAG AA, 4.5:1, on every surface up to ink-700):
// * `fg` / `fg-strong`: numbers, prices, active tabs, the main value of a row;
// * `fg-dim`: the names of fields, descriptions;
// * `fg-faint`: secondary hints, units, the words of a separator. Never the only place something is said.
//   (`ink-500` itself is 4.0:1 on a card: for separators, glyphs and disabled ink, not for text.)
//
// Meaning, one palette:
// * `bid` emerald: buy / long / profit / bids / funding received;
// * `ask` coral red: sell / short / loss / danger / asks / FLATTEN ALL;
// * `amber`: warning / paused / high RTT / view-only;
// * `accent` sky: information, the active selection of a navigation (tab underline, selected row), focus;
// * the KERF lime marks the logo, the one primary action of a screen that has no side, and a switch that is ON.
//   The order ticket's action is never lime: it is the solid colour of its side (`btn-buy` / `btn-sell`).
// * every other control (segments, presets, filters) is graphite and white.
import { readFileSync } from "node:fs";

const tokens = readFileSync(new URL("./src/theme/tokens.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const names = [...new Set([...tokens.matchAll(/--k-([a-z0-9-]+)\s*:/g)].map((m) => m[1]))];
// the older names of the page and of a card
const variable = Object.fromEntries([...names.map((name) => [name, name]), ["ink-950", "canvas"], ["ink-850", "panel"]]);
const colors = Object.fromEntries(Object.entries(variable).map(([name, token]) => [name, `rgba(var(--k-${token}), <alpha-value>)`]));
// the stops of a gradient (`from-bid/25`) are custom properties, which no minifier rewrites, so they were always painted with the float alpha of the space form;
// the comma form above is painted with the 8-bit alpha of a hex colour, and a ladder's depth bar would move by a level. color-mix gives the stops the float alpha back.
const stops = Object.fromEntries(Object.entries(variable).map(([name, token]) => [name, `color-mix(in srgb, rgb(var(--k-${token})) calc(<alpha-value> * 100%), transparent)`]));
colors.transparent = "transparent";
colors.current = "currentColor";
colors.inherit = "inherit";

export default {
  content: ["./index.html", "./src/**/*.{ts,tsx}"],
  theme: {
    colors,
    gradientColorStops: { ...stops, transparent: "transparent" },
    // The type scale, by role. There is no `text-xs` or `text-[13px]`: a size says what the text is, and tests/v123-type-roles.test.mjs fails on any other.
    //   caption   uppercase captions only: table heads, field labels, tags, chips, segments (10 px, it does not follow the step)
    //   read      everything that is read: hints, fee and slippage lines, table values, units, body, buttons
    //   value     a number or a value that leads a row or a card, a field's text, and the prose a newcomer reads once and carefully (the Connect Wallet wizard and page: 12 px, the dialog has room)
    //   title     the title of a card or a dialog
    //   hero-sm   a name or a figure that heads a screen's block      hero   the figure a card is about
    // The sizes are in index.css (--k-t-*, with --k-fs-step: 0px is the base of 11 px, 1px the base of 12). Each is multiplied by --k-fs, which a theme sets for the role
    // of the element (index.css), 1 without one.
    fontSize: {
      caption: ["calc(var(--k-t-caption) * var(--k-fs, 1))", "calc(var(--k-lh-caption) * var(--k-fs, 1))"],
      read: ["calc(var(--k-t-read) * var(--k-fs, 1))", "calc(var(--k-lh-read) * var(--k-fs, 1))"],
      value: ["calc(var(--k-t-value) * var(--k-fs, 1))", "calc(var(--k-lh-value) * var(--k-fs, 1))"],
      title: ["calc(var(--k-t-title) * var(--k-fs, 1))", "calc(var(--k-lh-title) * var(--k-fs, 1))"],
      "hero-sm": ["calc(var(--k-t-hero-sm) * var(--k-fs, 1))", "calc(var(--k-lh-hero-sm) * var(--k-fs, 1))"],
      hero: ["calc(var(--k-t-hero) * var(--k-fs, 1))", "calc(var(--k-lh-hero) * var(--k-fs, 1))"],
    },
    extend: {
      // A theme (src/theme/apply.ts) sets --k-font-numbers / --k-font-labels, --k-fs (a text scale), --k-radius-card and --k-radius-ctl on :root; with none set
      // each value is what it was before themes (the fallback of var()), so the default look is the same pixels.
      fontFamily: {
        // data: prices, sizes, bps, timers, tickers, PnL, the book and the log. JetBrains Mono is shipped with the desk (src/fonts.css); the rest of the stack is
        // for a character the shipped subsets do not have (an arrow, a check mark) and for a theme that names no font
        mono: ['var(--k-font-numbers, "JetBrains Mono", "IBM Plex Mono", "Cascadia Mono", Consolas, ui-monospace, monospace)'],
        // everything else: Inter, shipped with the desk (src/fonts.css), served by the binary itself: no CDN, no request outside this origin
        sans: ['var(--k-font-labels, Inter, "Segoe UI", system-ui, -apple-system, sans-serif)'],
      },
      borderRadius: { card: "var(--k-radius-card, 6px)", ctl: "var(--k-radius-ctl, 4px)" },
      transitionDuration: { fast: "120ms" },
    },
  },
  plugins: [],
};
