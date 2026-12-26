// Derives the six starter palettes (src/theme/palettes.ts) and their example files (examples/themes/*.toml) from the palettes' own published colours.
//
//   node scripts/derive-palettes.mjs            prints, per palette, which colours were moved to meet their contrast and what is still under its minimum
//   node scripts/derive-palettes.mjs --write    writes src/theme/palettes.ts and examples/themes/*.toml
//
// A palette is a set of ROLES (which colour is the page, the card, the grey text, buy, sell, the warning ...), each one a colour copied from the
// upstream project (its `source` file has the hex) or a mix of two of them in OKLab (a step between two surfaces the palette does not name, a
// brighter tint of its text). Every other token of the desk is derived from the roles by the same rules for all six (`derive`). A role that
// leaves a pair under its minimum contrast (src/theme/contrast.ts: PAIRS) is moved toward white, a step at a time, until it passes; the steps are
// printed and written next to the palette, so a palette says which of its colours is not the upstream one any more and by how much.
//
// The result is data, written as literals. Editing the TOML file or src/theme/palettes.ts by hand is fine; running this tool again writes them
// from the roles below. tests/v123-theme-palettes.test.mjs holds the two copies equal and every palette to its contrast.

import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { luminance, mix, over, parseHex, ratio, toHex } from "../src/theme/colorMath.ts";
import { auditLook, ctlOf, framesOf } from "../src/theme/contrast.ts";
import { chartToken, CHART_TOKENS } from "../src/theme/tokenKeys.ts";

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = path.resolve(UI, "..");

const rgb = (hex) => {
  const p = parseHex(hex);
  if (!p) throw new Error(`not a colour: ${hex}`);
  return [p[0], p[1], p[2]];
};
const WHITE = rgb("#ffffff");
const BLACK = rgb("#000000");

/**
 * The palettes. A role is a hex string, or [hexA, hexB, t]: `a` mixed toward `b` by t. `copy` is the licence text's copyright line.
 * Every hex below is from the upstream source named in `palette`, except the ones marked `derived` in a comment.
 */
export const PALETTES = [
  {
    id: "catppuccin-mocha",
    name: "Catppuccin Mocha",
    author: "Catppuccin",
    blurb: "Soft pastels on a deep blue-grey.",
    source: "https://github.com/catppuccin/catppuccin",
    palette: "https://github.com/catppuccin/palette (palette.json, flavour mocha)",
    licence: "MIT",
    roles: {
      canvas: "#11111b", // crust
      panel: "#1e1e2e", // base
      seg: "#313244", // surface0
      edge: "#45475a", // surface1
      mute: "#6c7086", // overlay0
      pale: "#bac2de", // subtext1
      fg: "#cdd6f4", // text
      fgStrong: ["#cdd6f4", "#ffffff", 0.35], // derived: text, brighter
      fgDim: "#bac2de", // subtext1
      fgFaint: "#a6adc8", // subtext0
      bid: "#a6e3a1", // green
      ask: "#f38ba8", // red
      amber: "#fab387", // peach
      accent: "#74c7ec", // sapphire
      // the primary colour is told from FLATTEN ALL and BUY by 0.13 in OKLab (contrast.ts: PRIMARY_DISTANCE): mauve is 0.125 from the red, lavender 0.164 and 0.189
      lime: "#b4befe", // lavender
      linkLime: "#cba6f7", // mauve (the link chip's "Lime" dot keeps the colour it had: lavender is its "Violet" dot)
      sky: ["#9399b2", "#74c7ec", 0.3], // derived: overlay2 toward sapphire
      linkBlue: "#89b4fa", // blue
      linkViolet: "#b4befe", // lavender
      orange: "#fab387",
      yellow: "#f9e2af",
      green: "#a6e3a1",
      teal: "#94e2d5",
      cyan: "#89dceb", // sky
      blue: "#89b4fa",
      purple: "#cba6f7",
      pink: "#f5c2e7",
    },
  },
  {
    id: "tokyo-night",
    name: "Tokyo Night",
    author: "Enkia",
    blurb: "Deep navy with soft blue, teal and coral.",
    source: "https://github.com/tokyo-night/tokyo-night-vscode-theme",
    palette: "https://github.com/tokyo-night/tokyo-night-vscode-theme (themes/tokyo-night-color-theme.json)",
    licence: "MIT",
    roles: {
      canvas: "#13131a", // list.hoverBackground
      panel: "#1a1b26", // editor.background
      seg: ["#1a1b26", "#363b54", 0.55], // derived: editor background toward ansiBlack
      edge: "#363b54", // terminal.ansiBlack
      mute: "#787c99", // foreground
      pale: "#9aa5ce",
      fg: "#c0caf5",
      fgStrong: ["#c0caf5", "#ffffff", 0.4], // derived: text, brighter
      fgDim: "#a9b1d6", // editor.foreground
      fgFaint: "#9aa5ce",
      bid: "#73daca", // terminal.ansiGreen
      ask: "#f7768e", // terminal.ansiRed
      amber: "#e0af68", // terminal.ansiYellow
      accent: "#7aa2f7", // terminal.ansiBlue
      lime: "#bb9af7", // terminal.ansiMagenta
      sky: ["#787c99", "#7aa2f7", 0.3], // derived
      linkBlue: "#7dcfff", // terminal.ansiCyan
      linkViolet: "#9d7cd8",
      orange: "#ff9e64",
      yellow: "#e0af68",
      green: "#9ece6a",
      teal: "#73daca",
      cyan: "#7dcfff",
      blue: "#7aa2f7",
      purple: "#bb9af7",
      pink: ["#bb9af7", "#f7768e", 0.5], // derived
    },
  },
  {
    id: "gruvbox-dark",
    name: "Gruvbox Dark",
    author: "Pavel Pertsev (morhetz)",
    blurb: "Warm retro browns with bright olive, red and orange.",
    source: "https://github.com/morhetz/gruvbox",
    palette: "https://github.com/morhetz/gruvbox (colors/gruvbox.vim, the dark0_hard background)",
    licence: "MIT",
    roles: {
      canvas: "#1d2021", // dark0_hard
      panel: "#282828", // dark0
      seg: "#3c3836", // dark1
      edge: "#504945", // dark2
      mute: "#7c6f64", // dark4
      pale: "#bdae93", // light3
      fg: "#ebdbb2", // light1
      fgStrong: "#fbf1c7", // light0
      fgDim: "#d5c4a1", // light2
      fgFaint: "#bdae93", // light3
      bid: "#b8bb26", // bright_green
      ask: "#fb4934", // bright_red
      amber: "#fe8019", // bright_orange
      accent: "#83a598", // bright_blue
      // aqua is 0.077 from the olive green of buy: bright_blue is 0.211 from the red and 0.160 from buy (it is also this palette's accent)
      lime: "#83a598", // bright_blue
      linkLime: "#8ec07c", // bright_aqua (the link chip's "Lime" dot keeps the colour it had)
      sky: ["#928374", "#83a598", 0.3], // derived: gray toward bright_blue
      linkBlue: "#83a598",
      linkViolet: "#d3869b", // bright_purple
      orange: "#fe8019",
      yellow: "#fabd2f", // bright_yellow
      green: "#b8bb26",
      teal: "#8ec07c",
      cyan: "#8ec07c",
      blue: "#83a598",
      purple: "#d3869b",
      pink: ["#d3869b", "#fb4934", 0.4], // derived
    },
  },
  {
    id: "nord",
    name: "Nord",
    author: "Sven Greb",
    blurb: "Cool arctic greys with frost blue and muted aurora colours.",
    source: "https://github.com/nordtheme/nord",
    palette: "https://github.com/nordtheme/nord (src/nord.scss)",
    licence: "MIT",
    roles: {
      canvas: ["#2e3440", "#000000", 0.45], // derived: nord0, darker
      panel: ["#2e3440", "#000000", 0.2], // derived: nord0, a little darker (the red and the green of the aurora read on it)
      seg: "#3b4252", // nord1
      edge: "#4c566a", // nord3
      mute: ["#4c566a", "#d8dee9", 0.45], // derived: nord3 toward nord4
      pale: "#d8dee9", // nord4
      fg: "#e5e9f0", // nord5
      fgStrong: "#eceff4", // nord6
      fgDim: "#d8dee9", // nord4
      fgFaint: ["#d8dee9", "#4c566a", 0.3], // derived
      bid: "#a3be8c", // nord14
      ask: "#bf616a", // nord11
      amber: "#ebcb8b", // nord13
      accent: "#88c0d0", // nord8
      // nord15 is 0.063 from the red of FLATTEN ALL: nord9 is 0.132 from it and 0.137 from buy
      lime: "#81a1c1", // nord9
      linkLime: "#b48ead", // nord15 (the link chip's "Lime" dot keeps the colour it had)
      sky: "#81a1c1", // nord9
      linkBlue: "#81a1c1",
      linkViolet: ["#b48ead", "#81a1c1", 0.4], // derived
      orange: "#d08770", // nord12
      yellow: "#ebcb8b",
      green: "#a3be8c",
      teal: "#8fbcbb", // nord7
      cyan: "#88c0d0",
      blue: "#81a1c1",
      purple: "#b48ead",
      pink: ["#b48ead", "#bf616a", 0.5], // derived
    },
  },
  {
    id: "rose-pine",
    name: "Rose Pine",
    author: "Rosé Pine",
    blurb: "Dusky purple-black with rose, gold and foam.",
    source: "https://github.com/rose-pine/rose-pine-theme",
    palette: "https://github.com/rose-pine/palette (palette.json, main) and https://github.com/rose-pine/neovim (lua/rose-pine/palette.lua, highlight_med)",
    licence: "MIT",
    roles: {
      canvas: ["#191724", "#000000", 0.35], // derived: base, darker
      panel: "#191724", // base
      seg: "#26233a", // overlay
      edge: "#403d52", // highlight_med
      mute: "#6e6a86", // muted
      pale: "#908caa", // subtle
      fg: "#e0def4", // text
      fgStrong: ["#e0def4", "#ffffff", 0.35], // derived: text, brighter
      fgDim: ["#e0def4", "#908caa", 0.5], // derived: text toward subtle
      fgFaint: "#908caa", // subtle
      bid: "#9ccfd8", // foam
      ask: "#eb6f92", // love
      amber: "#f6c177", // gold
      accent: "#c4a7e7", // iris
      // rose is a pink as the red (love) is, and as pale as the foam of buy (0.109): iris is 0.156 from love and, with foam a step lighter, 0.131 from buy
      lime: "#c4a7e7", // iris (it is also this palette's accent)
      linkLime: "#ebbcba", // rose (the link chip's "Lime" dot keeps the colour it had)
      sky: ["#6e6a86", "#9ccfd8", 0.35], // derived
      linkBlue: ["#31748f", "#9ccfd8", 0.5], // derived: pine toward foam
      linkViolet: "#c4a7e7",
      orange: ["#f6c177", "#eb6f92", 0.4], // derived: gold toward love (the palette has no orange)
      yellow: "#f6c177",
      green: ["#31748f", "#9ccfd8", 0.6], // derived: pine toward foam (the palette has no green)
      teal: "#9ccfd8",
      cyan: "#9ccfd8",
      blue: ["#31748f", "#9ccfd8", 0.35], // derived
      purple: "#c4a7e7",
      pink: "#ebbcba",
    },
  },
  {
    id: "dracula",
    name: "Dracula",
    author: "Dracula Theme",
    blurb: "Dark slate with vivid green, red, orange and purple.",
    source: "https://github.com/dracula/dracula-theme",
    palette: "https://github.com/dracula/dracula-theme (README, Color Palette)",
    licence: "MIT",
    roles: {
      canvas: ["#282a36", "#000000", 0.35], // derived: background, darker
      panel: "#282a36", // background
      seg: "#44475a", // current line / selection
      edge: ["#44475a", "#6272a4", 0.45], // derived
      mute: "#6272a4", // comment
      pale: ["#f8f8f2", "#6272a4", 0.35], // derived
      fg: "#f8f8f2", // foreground
      fgStrong: ["#f8f8f2", "#ffffff", 0.6], // derived
      fgDim: ["#f8f8f2", "#6272a4", 0.25], // derived: foreground toward comment
      fgFaint: ["#f8f8f2", "#6272a4", 0.45], // derived
      bid: "#50fa7b", // green
      ask: "#ff5555", // red
      amber: "#ffb86c", // orange
      accent: "#8be9fd", // cyan
      lime: "#bd93f9", // purple
      sky: ["#6272a4", "#8be9fd", 0.4], // derived
      linkBlue: ["#bd93f9", "#8be9fd", 0.5], // derived
      linkViolet: "#ff79c6", // pink
      orange: "#ffb86c",
      yellow: "#f1fa8c",
      green: "#50fa7b",
      teal: ["#50fa7b", "#8be9fd", 0.5], // derived
      cyan: "#8be9fd",
      blue: ["#bd93f9", "#8be9fd", 0.4], // derived
      purple: "#bd93f9",
      pink: "#ff79c6",
    },
  },
  {
    // KERF's own light palette: the same meanings as its dark look (lime the primary, green buy, red sell, amber the warning), on paper. A
    // light palette turns every rule around: a hover or a tint goes toward black, and a colour that is short of its contrast is darkened.
    id: "kerf-light",
    name: "KERF Light",
    author: "KERF",
    blurb: "KERF on a light page: dark text, the same lime, green, red and amber.",
    source: "https://github.com/kerfdesk/kerf",
    palette: "KERF's own colours (no upstream palette)",
    licence: "BSL 1.1",
    light: true,
    roles: {
      canvas: "#e8ebef",
      panel: "#f9fafb",
      seg: "#dfe3e8",
      edge: "#b6bdc7",
      mute: "#7a8391",
      pale: "#2e3540",
      fg: "#141920",
      fgStrong: "#05070a",
      fgDim: "#363e49",
      fgFaint: "#545d6a",
      bid: "#0a8a59",
      ask: "#d03535",
      amber: "#b05c00",
      accent: "#0b78b8",
      lime: "#6fb000",
      linkLime: "#6fb000",
      sky: "#52708f",
      linkBlue: "#2563eb",
      linkViolet: "#7c3aed",
      orange: "#c2560c",
      yellow: "#9a7400",
      green: "#15803d",
      teal: "#0f766e",
      cyan: "#0e7490",
      blue: "#1d4ed8",
      purple: "#7e22ce",
      pink: "#be185d",
    },
  },
  {
    id: "kerf-night",
    name: "KERF Night",
    author: "KERF",
    blurb: "Near black, lime for a buy, red for a sale.",
    source: "https://github.com/kerfdesk/kerf",
    palette: "KERF's own colours, the look of the Bots screen (no upstream palette)",
    licence: "BSL 1.1",
    // the owner's values (19.12): no role is moved; its primary is its buy colour on purpose
    fixed: true,
    alike: ["lime~bid"],
    exact: { canvas: "#06070a", panel: "#0a0c0f", "ink-900": "#08090c", elevated: "#0e1116", input: "#08090c", line: "#1a1d23", "line-strong": "#2a2f37" },
    // line: the owner's #171a20 is 1.10:1 on the panel, under the 1.15:1 a card's border is held to; #1a1d23 is the nearest that passes
    roles: {
      canvas: "#06070a",
      panel: "#0a0c0f",
      seg: "#1b1f26",
      edge: "#343a44",
      mute: "#5d6570",
      pale: "#c7ccd3",
      fg: "#e8eaed",
      fgStrong: "#ffffff",
      fgDim: "#c7ccd3",
      fgFaint: "#8a919c",
      bid: "#d4f54b",
      ask: "#ff5c5c",
      // a sale is red, as in every other palette (owner 21.12): no `side` of its own; sky stays an accent only where it is not a side of a trade
      amber: "#f2c14e",
      accent: "#9db4ff",
      lime: "#d4f54b",
      linkLime: "#d4f54b",
      sky: "#7cc4ff",
      linkBlue: "#6ea8fe",
      linkViolet: "#b39dff",
      orange: "#ff9f5a",
      yellow: "#e6c35c",
      green: "#8fd16a",
      teal: "#5fd3bc",
      cyan: "#5bc8e6",
      blue: "#7ca6ff",
      purple: "#c08cff",
      pink: "#ff7fb6",
    },
  },
];

// ---- the derivation ----

const role = (colours, name) => {
  const c = colours[name];
  if (!c) throw new Error(`the palette has no role ${name}`);
  return c;
};

/** The colour of every role of a palette: `shift` moves a role toward white (positive) or toward black (negative) by a fraction (what the fit decides). */
export function rolesOf(spec, shift = {}) {
  // a light palette: "up", where contrast is, is black
  const [up, down] = spec.light ? [BLACK, WHITE] : [WHITE, BLACK];
  const out = {};
  Object.defineProperty(out, "up", { value: up, enumerable: false });
  for (const [name, value] of Object.entries(spec.roles)) {
    const base = typeof value === "string" ? rgb(value) : mix(rgb(value[0]), rgb(value[1]), value[2]);
    const by = shift[name] ?? 0;
    out[name] = by > 0 ? mix(base, up, by) : by < 0 ? mix(base, down, -by) : base;
  }
  return out;
}

/** Every token of the desk, from the roles: the same rules for all palettes. Returns { token: rgb }; aliases and black overlays are left to follow. */
export function derive(r) {
  const m = (a, b, t) => mix(a, b, t);
  const t = {};
  const { canvas, panel, seg, edge, mute, pale, fg, fgStrong, fgDim, fgFaint, bid, ask, amber, accent, lime, sky } = r;
  // toward the text: white on a dark palette, black on a light one
  const WHITE = r.up ?? [255, 255, 255];
  // surfaces: the page, a card and what is on it, in even steps
  t.canvas = canvas;
  t.input = m(canvas, panel, 0.33);
  t["ink-900"] = m(canvas, panel, 0.5);
  t.panel = panel;
  t["ink-800"] = m(panel, seg, 0.22);
  t.elevated = m(panel, seg, 0.4);
  t.bar = m(panel, seg, 0.2);
  t["ink-750"] = m(panel, seg, 0.5);
  t["ink-700"] = seg;
  // the border of a card: the step toward the strong border that makes it visible against the card
  t.line = m(panel, seg, 0.92);
  for (let k = 0; ratio(t.line, panel) < 1.18 && k < 10; k += 1) t.line = m(seg, edge, k * 0.1);
  t["ink-650"] = m(seg, edge, 0.5);
  t["line-strong"] = m(seg, edge, 0.62);
  t["ink-600"] = edge;
  t["ink-550"] = m(edge, mute, 0.4);
  t["ink-500"] = mute;
  t["ink-300"] = pale;
  t["seg-on"] = m(seg, t["ink-650"], 0.35);
  t["seg-on-line"] = m(edge, t["ink-550"], 0.5);
  // text
  t["fg-strong"] = fgStrong;
  t.fg = fg;
  t["fg-dim"] = fgDim;
  t["fg-faint"] = fgFaint;
  // meaning
  t.bid = bid;
  t.ask = ask;
  // the lighter red of the tinted destructive button: lifted until it reads on the tint that hover makes stronger, over a card and over a popover
  t["ask-soft"] = m(ask, fgStrong, 0.3);
  for (let k = 0.3; k < 0.95; k += 0.05) {
    t["ask-soft"] = m(ask, fgStrong, k);
    if ([panel, m(panel, seg, 0.4)].every((under) => ratio(t["ask-soft"], over(ask, 0.25, under)) >= 4.6)) break;
  }
  t["ask-bg"] = m(panel, ask, 0.09);
  t["buy-hover"] = m(bid, WHITE, 0.22);
  t["buy-press"] = m(bid, canvas, 0.1);
  t["buy-ink"] = canvas;
  // the side of a sale: the ask unless the palette gives it a colour of its own (`side`), apart from a loss
  const side = r.side ?? ask;
  t.sell = ask;
  t["sell-hover"] = m(ask, WHITE, 0.12);
  t["sell-press"] = m(ask, canvas, 0.1);
  t["sell-ink"] = canvas;
  if (r.side) {
    t["side-sell"] = side;
    t["side-sell-fill"] = side;
    t["side-sell-soft"] = m(side, fgStrong, 0.2);
    t["side-sell-hover"] = m(side, WHITE, 0.12);
    t["side-sell-press"] = m(side, canvas, 0.1);
    t["side-sell-ink"] = canvas;
  }
  t.lime = lime;
  // the fills of the order book imbalance bar carry light figures at 60% and 80%: the colour of each side is darkened until they read
  for (const [token, base] of [["obi-bid", bid], ["obi-ask", side]]) {
    for (let k = 0; k <= 0.85; k += 0.05) {
      t[token] = m(base, canvas, k);
      if (ratio(fg, over(t[token], 0.6, seg)) >= 4.6 && ratio(fgStrong, over(t[token], 0.8, seg)) >= 4.6) break;
    }
  }
  t["lime-hover"] = m(lime, WHITE, 0.3);
  t["lime-press"] = m(lime, canvas, 0.1);
  t.amber = amber;
  t["amber-hover"] = m(amber, WHITE, 0.3);
  t["warn-bg"] = m(panel, amber, 0.12);
  t["warn-ink"] = m(amber, WHITE, 0.42);
  t.accent = accent;
  t["accent-soft"] = m(panel, accent, 0.14);
  t.sky = sky;
  t["link-blue"] = r.linkBlue;
  t["link-violet"] = r.linkViolet;
  // the link chip's "Lime" dot follows the primary colour unless the palette keeps the one it had (a palette whose primary moved off a colour that a
  // link dot of its own already has: two dots of one colour would tell two link groups apart by nothing)
  if (r.linkLime) t["link-lime"] = r.linkLime;
  t.neutral = m(fgFaint, fgDim, 0.35);
  t.bright = m(fg, fgDim, 0.3);
  t.focus = fgStrong;
  t.hazard = m(amber, r.orange, 0.5);
  // chart
  t["candle-up"] = bid;
  t["candle-down"] = side;
  t["wick-up"] = bid;
  t["wick-down"] = side;
  t["chart-grid"] = m(panel, seg, 0.5);
  t["chart-sep"] = m(panel, seg, 0.85);
  t["chart-credit"] = m(edge, t["ink-550"], 0.5);
  t["chart-stale"] = m(t["ink-550"], mute, 0.5);
  t["chart-ladder"] = m(fgDim, mute, 0.25);
  t["chart-fired"] = m(amber, panel, 0.5);
  t["pulse-grid"] = m(seg, edge, 0.45);
  t["band-line"] = t["ink-550"];
  t["spark-up"] = m(bid, WHITE, 0.12);
  t["gain-soft"] = m(bid, WHITE, 0.35);
  t["loss-soft"] = m(ask, WHITE, 0.35);
  t["flow-buy-ink"] = m(bid, WHITE, 0.72);
  t["flow-sell-ink"] = m(side, WHITE, 0.62);
  t["imb-buy-ink"] = m(bid, WHITE, 0.6);
  t["imb-sell-ink"] = m(side, WHITE, 0.68);
  t["delta-pos"] = m(bid, WHITE, 0.38);
  t["delta-neg"] = m(ask, WHITE, 0.42);
  t["series-blue"] = r.blue;
  t["series-sand"] = m(r.yellow, r.orange, 0.3);
  t["series-mauve"] = r.purple;
  t["series-sage"] = m(r.green, r.teal, 0.5);
  t["series-clay"] = r.orange;
  t["series-slate"] = m(r.blue, fgDim, 0.5);
  t["avwap-1"] = r.teal;
  t["avwap-2"] = r.pink;
  t["avwap-3"] = r.yellow;
  t["avwap-4"] = m(r.blue, r.purple, 0.3);
  t["avwap-5"] = m(r.orange, r.pink, 0.4);
  t["profile-single"] = r.cyan;
  t["profile-letter"] = m(fgDim, r.blue, 0.3);
  t["profile-ib-letter"] = m(r.yellow, r.orange, 0.5);
  t["level-pd"] = m(r.yellow, r.orange, 0.5);
  t["level-va"] = m(r.blue, fgDim, 0.4);
  t.ghost = m(fgDim, r.blue, 0.2);
  t.whale = r.orange;
  t["oi-new-longs"] = m(r.green, r.teal, 0.3);
  t["oi-new-shorts"] = ask;
  t["oi-longs-closing"] = r.yellow;
  t["oi-shorts-closing"] = r.blue;
  return t;
}

/** The roles a failing token is moved by (a role is moved toward white until its pairs pass). */
const OWNER = { "fg-strong": "fgStrong", "fg-dim": "fgDim", "fg-faint": "fgFaint", "ink-500": "mute", "link-blue": "linkBlue", "link-violet": "linkViolet", fg: "fg", accent: "accent", sky: "sky", lime: "lime", "lime-hover": "lime", "lime-press": "lime", "ask-soft": "ask", "warn-ink": "amber" };
const MEANING = ["bid", "ask", "amber"];
const MAX_SHIFT = 0.6;
const SHORT_WEIGHT = Number(process.env.SHORT_WEIGHT ?? 0.4);

/** The tokens of a palette: derived from its roles, then the values it gives exactly (`exact`: KERF Night's surfaces, as the owner set them). */
const tokensOf = (spec, shift) => {
  const tokens = derive(rolesOf(spec, shift));
  for (const [token, value] of Object.entries(spec.exact ?? {})) tokens[token] = rgb(value);
  // the frame of a panel: seen against the page in every look
  tokens.ctl = ctlOf(tokens);
  const frames = framesOf(tokens);
  tokens.frame = frames.frame;
  tokens["frame-focus"] = frames.focus;
  return tokens;
};
const audit = (spec, shift) => auditLook(tokensOf(spec, shift), "palette", spec.alike);

/** Moves the greys and the quiet colours (not bid, ask, amber) toward white, a step at a time, until their pairs pass. */
function fitQuiet(spec, shift) {
  for (let pass = 0; pass < 40; pass += 1) {
    const moved = new Set();
    for (const f of audit(spec, shift)) {
      // two colours too close are not cured by lightening one of them toward white (the primary colour would end up nearly white): the roles are chosen to differ
      // (lime), and the meaning colours are moved by fitMeaning
      if (f.group === "distinct") continue;
      // the dark ink of the primary button on the primary colour in each state: it is the colour (the background) that is lifted
      const name = OWNER[f.fg] ?? (f.group === "button" && /^lime/.test(f.bg) ? "lime" : undefined);
      if (name && (shift[name] ?? 0) < MAX_SHIFT) moved.add(name);
    }
    if (moved.size === 0) return;
    for (const name of moved) shift[name] = Math.round(((shift[name] ?? 0) + 0.02) * 100) / 100;
  }
}

/**
 * Searches the three meaning colours together: each may move toward black or white, and the combination that leaves the fewest pairs short with the
 * least total movement wins (moving all three up the same way is what a one-at-a-time nudge does, and it flattens a palette).
 */
function fitMeaning(spec, shift) {
  const steps = [];
  for (let v = -0.2; v <= 0.5001; v += 0.05) steps.push(Math.round(v * 100) / 100);
  let best = null;
  for (const a of steps) {
    for (const b of steps) {
      for (const c of steps) {
        const trial = { ...shift, bid: a, ask: b, amber: c };
        const left = audit(spec, trial);
        // a pair left short weighs as much as moving a colour by this much: a palette is kept as it is unless a move buys a pair
        const cost = Math.abs(a) + Math.abs(b) + Math.abs(c) + left.length * SHORT_WEIGHT;
        if (!best || cost < best.cost) best = { trial, left: left.length, cost };
      }
    }
  }
  // then the neighbourhood of the best, in steps of one hundredth, until nothing nearby is cheaper
  for (let again = true; again; ) {
    again = false;
    for (const da of [-0.01, 0, 0.01]) {
      for (const db of [-0.01, 0, 0.01]) {
        for (const dc of [-0.01, 0, 0.01]) {
          if (da === 0 && db === 0 && dc === 0) continue;
          const r2 = (v) => Math.round(v * 100) / 100;
          const trial = { ...shift, bid: r2(best.trial.bid + da), ask: r2(best.trial.ask + db), amber: r2(best.trial.amber + dc) };
          const left = audit(spec, trial);
          const cost = Math.abs(trial.bid) + Math.abs(trial.ask) + Math.abs(trial.amber) + left.length * SHORT_WEIGHT;
          if (cost < best.cost - 1e-9) {
            best = { trial, left: left.length, cost };
            again = true;
          }
        }
      }
    }
  }
  Object.assign(shift, best.trial);
}

/**
 * Builds a palette: the roles as the upstream has them, then the least movement that meets every pair. Returns the tokens, the shifts that were
 * needed (negative: toward black, positive: toward white) and what is still short.
 */
export function build(spec) {
  const shift = {};
  // a palette with `fixed` keeps its roles as given (KERF Night: the owner's values); the audit still has to pass
  if (!spec.fixed) {
    for (let round = 0; round < 2; round += 1) {
      fitQuiet(spec, shift);
      fitMeaning(spec, shift);
    }
    fitQuiet(spec, shift);
  }
  const tokens = tokensOf(spec, shift);
  return { tokens, shift, left: auditLook(tokens, "palette", spec.alike) };
}

// ---- the files ----

const hex = (rgbValue) => toHex(rgbValue);

/** The wire form of a palette: [colors] and [chart], the way the core writes a file. */
export function themeOf(spec, tokens) {
  const colors = {};
  const chart = {};
  for (const [token, value] of Object.entries(tokens)) {
    if (CHART_TOKENS.has(token)) {
      const short = token.replace(/^(candle|chart)-/, "");
      chart[chartToken(short) === token ? short : token] = hex(value);
    } else colors[token] = hex(value);
  }
  const sorted = (o) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  return { name: spec.name, author: spec.author, colors: sorted(colors), chart: sorted(chart) };
}

/** The same text the core writes for this theme (crates/kerf/src/theme.rs: to_toml), with the palette's credit under the header. */
export function tomlOf(spec, theme) {
  const q = (s) => `"${s}"`;
  const lines = [
    "# KERF theme. The desk repaints when this file is saved.",
    "# Every key is optional: a key that is missing keeps the default look.",
    '# Colours are "#rgb", "#rrggbb" or "#rrggbbaa".',
    `# Palette: ${spec.name} by ${spec.author}, ${spec.licence} licence. Colours from ${spec.palette}.`,
    spec.licence === "MIT" ? `# See THIRD_PARTY_NOTICES.md for the licence text.` : `# See LICENSE for the licence text.`,
    "",
    `name = ${q(theme.name)}`,
    `author = ${q(theme.author)}`,
    "",
    "# Interface colours, by token name.",
    "[colors]",
    ...Object.entries(theme.colors).map(([k, v]) => `${k} = ${q(v)}`),
    "",
    "# Chart colours, by name.",
    "[chart]",
    ...Object.entries(theme.chart).map(([k, v]) => `${k} = ${q(v)}`),
  ];
  return `${lines.join("\n")}\n`;
}

function tsOf(results) {
  const out = [];
  out.push("// The starter palettes (seven dark, one light): data, written by scripts/derive-palettes.mjs from each palette's own published colours (the roles and the upstream");
  out.push("// source of each are in that script). Setup > Appearance writes one of them to kerf-theme.toml; examples/themes/*.toml hold the same seven and a");
  out.push("// test keeps the two equal. A palette is a complete theme: every token of tokens.css that has a value of its own is set, the chart's too.");
  out.push("// The only place besides tokens.css and defaults.ts where the linter lets a colour literal stand (src/theme/).");
  out.push("");
  out.push('import type { ThemeFile } from "../types.ts";');
  out.push("");
  out.push("export interface Palette {");
  out.push("  /** the file name under examples/themes/ and the id the page asks for */");
  out.push("  id: string;");
  out.push("  name: string;");
  out.push("  author: string;");
  out.push("  /** one line for the Appearance list */");
  out.push("  blurb: string;");
  out.push("  /** where the colours come from, and the licence they are under (THIRD_PARTY_NOTICES.md has the notice) */");
  out.push("  source: string;");
  out.push("  licence: string;");
  out.push("  /** pairs of meaning the palette makes one colour on purpose (\"lime~bid\"): the audit does not hold them apart */");
  out.push("  alike?: readonly string[];");
  out.push("  theme: ThemeFile;");
  out.push("}");
  out.push("");
  out.push("export const PALETTES: readonly Palette[] = [");
  for (const { spec, theme, shift } of results) {
    const moved = Object.entries(shift).filter(([, v]) => v !== 0);
    out.push("  {");
    out.push(`    id: ${JSON.stringify(spec.id)},`);
    out.push(`    name: ${JSON.stringify(spec.name)},`);
    out.push(`    author: ${JSON.stringify(spec.author)},`);
    out.push(`    blurb: ${JSON.stringify(spec.blurb)},`);
    out.push(`    source: ${JSON.stringify(spec.source)},`);
    out.push(`    licence: ${JSON.stringify(spec.licence)},`);
    if (spec.alike) out.push(`    alike: ${JSON.stringify(spec.alike)},`);
    if (moved.length) out.push(`    // moved to meet its contrast (+ toward white, - toward black): ${moved.map(([k, v]) => `${k} ${v > 0 ? "+" : ""}${Math.round(v * 100)}%`).join(", ")}`);
    out.push("    theme: {");
    out.push(`      name: ${JSON.stringify(theme.name)},`);
    out.push(`      author: ${JSON.stringify(theme.author)},`);
    for (const section of ["colors", "chart"]) {
      out.push(`      ${section}: {`);
      for (const [k, v] of Object.entries(theme[section])) out.push(`        ${/^[a-z]+$/.test(k) ? k : JSON.stringify(k)}: ${JSON.stringify(v)},`);
      out.push("      },");
    }
    out.push("    },");
    out.push("  },");
  }
  out.push("];");
  out.push("");
  return out.join("\n");
}

function main() {
  const write = process.argv.includes("--write");
  const results = PALETTES.map((spec) => {
    const built = build(spec);
    return { spec, ...built, theme: themeOf(spec, built.tokens) };
  });
  for (const { spec, shift, left } of results) {
    const moved = Object.entries(shift).filter(([, v]) => v !== 0);
    console.log(`\n${spec.name}: ${moved.length ? `moved ${moved.map(([k, v]) => `${k} ${v > 0 ? "+" : ""}${Math.round(v * 100)}%`).join(", ")}` : "no role moved"}`);
    for (const f of left) console.log(`  STILL SHORT  ${f.text}`);
  }
  if (!write) return;
  const examples = path.join(ROOT, "examples", "themes");
  mkdirSync(examples, { recursive: true });
  for (const { spec, theme } of results) writeFileSync(path.join(examples, `${spec.id}.toml`), tomlOf(spec, theme));
  writeFileSync(path.join(UI, "src", "theme", "palettes.ts"), tsOf(results));
  console.log(`\nwrote src/theme/palettes.ts and ${results.length} files in examples/themes/`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
