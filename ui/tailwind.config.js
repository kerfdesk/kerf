/** @type {import('tailwindcss').Config} */
// KERF design system (v1.2.1), colours from tokens (v1.2.3).
//
// Every colour is a CSS variable in src/theme/tokens.css (`--k-bid: 16, 185, 129`), and this file turns each one into a colour class:
// `--k-bid` is `text-bid`, `bg-bid`, `border-bid`, with the opacity modifiers (`bg-bid/15`) working because the variable holds channels. A token
// is added in tokens.css and nowhere else; no value is written here. There is no other palette: Tailwind's own (`slate-800`, `white`, `black`)
// is switched off, so a class that names one makes no style at all and tests/v123-no-raw-colors.test.mjs names the line.
//
// Depth: `canvas` is the page and shows through the gaps between panels; `panel` is a panel with the line `frame` around it; `elevated` is the head of a panel
//   and what stands over one (popovers, menus). A field (`input`) and a button (`ink-800`) are a step lighter than the panel, what is chosen (`seg-on`) one more.
//   Inside a panel there is no second frame: room, or the thin rule `line`.
//
// Text, three levels (all of them pass WCAG AA, 4.5:1, on every surface up to ink-750; on what is chosen a hint is lifted to `fg-dim`, index.css):
// * `fg` / `fg-strong`: numbers, prices, active tabs, the main value of a row;
// * `fg-dim`: the names of fields, descriptions;
// * `fg-faint`: secondary hints, units, the words of a separator. Never the only place something is said.
//   (`ink-500` itself is 3.8:1 on a panel: for separators, glyphs and disabled ink, not for text.)
//
// Meaning, one palette:
// * `bid` green: buy / long / profit / bids / funding received, and a switch that is on;
// * `ask` red: sell / short / loss / danger / asks / FLATTEN ALL;
// * `amber`: a refusal, a warning, paused, high RTT, view-only;
// * `accent`: information, selection and focus: a grey in the default look, a theme may give it a colour;
// * the KERF lime marks the logo, the active tab, the one primary action of a screen that has no side, and LIVE.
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
  // no capitals and no spaced letters: a label is told by its grey and its place. `uppercase` and `tracking-*` make no style at all, wherever they are written
  corePlugins: { textTransform: false, letterSpacing: false },
  content: ["./index.html", "./src/**/*.{ts,tsx}"],
  theme: {
    colors,
    gradientColorStops: { ...stops, transparent: "transparent" },
    // The type scale, by role. There is no `text-xs` or `text-[13px]`: a size says what the text is, and tests/v123-type-roles.test.mjs fails on any other.
    //   caption   captions only: table heads, field labels, tags, chips, segments (12 px, the size of the text: a label is told by its grey)
    //   read      everything that is read: hints, fee and slippage lines, table values, units, body, buttons
    //   value     a number or a value that leads a row or a card, a field's text, and the prose a newcomer reads once and carefully (the Connect Wallet wizard and page)
    //   title     the title of a card or a dialog
    //   hero-sm   a name or a figure that heads a screen's block      hero   the figure a card is about
    // The sizes are in index.css (--k-t-*, with --k-fs-step: 0px is the base of 12 px, 3px of 15). Each is multiplied by --k-fs, which a theme sets for the role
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
        // figures: prices, sizes, bps, timers, PnL. The font of the words with figures of one width (index.css sets tabular-nums), unless a theme names another
        mono: ['var(--k-font-numbers, Inter, "Segoe UI", system-ui, -apple-system, sans-serif)'],
        // code and addresses alone: a script, a command, a config, a wallet. JetBrains Mono is shipped with the desk (src/fonts.css); the rest of the stack is for a
        // character the shipped subsets do not have
        code: ['"JetBrains Mono"', '"IBM Plex Mono"', '"Cascadia Mono"', "Consolas", "ui-monospace", "monospace"],
        // everything else: Inter, shipped with the desk (src/fonts.css), served by the binary itself: no CDN, no request outside this origin
        sans: ['var(--k-font-labels, Inter, "Segoe UI", system-ui, -apple-system, sans-serif)'],
      },
      borderRadius: { card: "var(--k-radius-card, 10px)", ctl: "var(--k-radius-ctl, 7px)" },
      transitionDuration: { fast: "120ms" },
    },
  },
  plugins: [],
};
