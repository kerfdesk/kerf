// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Contrast of a look, token by token: which text sits on which surface, how the meaning colours (bid, ask, warning) differ from each other and from
// the surface they are drawn on, and what a person with red-green colour blindness sees. The pairs are the ones the desk really makes: text classes
// of the source against the surface classes that carry them (`text-bid` on `bg-bid/15` over a card, `text-buy-ink` on `bg-buy`, the three levels of
// grey text on every surface up to the active segment). Two readers:
//   - `auditLook(look, "palette")`: what a starter palette must meet (tests/v123-theme-palettes.test.mjs): WCAG AA, 4.5:1 for text, 3:1 for marks;
//   - `auditLook(look, "guard")`: what the desk checks on a theme a person wrote (apply.ts): the floors under which it shows a warning, and
//     the two kill switches that keep the desk's own colours when their words would not be readable: the red of FLATTEN ALL (every red button of the
//     desk, SELL included, since they are one token) and the graphite of CANCEL ALL (for those two buttons alone).
// No DOM, no React.

import {
  distance,
  mix,
  over,
  parseChannels,
  ratio,
  seenBy,
  VISIONS,
  type Rgb,
  type Vision,
} from "./colorMath.ts";
import { ALIASES, DEFAULTS, type TokenName } from "./defaults.ts";

/** A look: the colour of the tokens a theme set. A token not in it is its alias's colour, or the default. */
export type Look = Partial<Record<TokenName, Rgb>>;

/** The colour of a token in a look. */
export function colourOf(name: TokenName, look: Look): Rgb {
  const set = look[name];
  if (set) return set;
  const alias = ALIASES[name];
  if (alias) return colourOf(alias, look);
  return parseChannels(DEFAULTS[name]) ?? [255, 0, 255];
}

export interface Finding {
  group: string;
  /** the ink (or the mark) and what it is on, as `token` or `token/alpha over token` */
  fg: string;
  bg: string;
  ratio: number;
  min: number;
  vision: Vision;
  /** one line for a person: "fg-faint on ink-700: 3.9:1 (4.5:1 needed)" */
  text: string;
}

interface Pair {
  group: string;
  fg: TokenName;
  bg: TokenName;
  min: number;
  /** the background is `bg` at this opacity over `under` (a tint: `bg-bid/15`) */
  alpha?: number;
  under?: TokenName;
  /** the ink is `fg` at this opacity over the background (a mark with an alpha) */
  inkAlpha?: number;
}

/** The surfaces text sits on, from the page to the active segment of a control. */
export const TEXT_SURFACES: readonly TokenName[] = [
  "canvas",
  "ink-900",
  "panel",
  "bar",
  "ink-800",
  "ink-750",
  "ctl",
  "elevated",
  "input",
  "ink-700",
  "seg-on",
];
/** The surfaces of a card and of a popover: where a coloured word of a row is drawn. */
const CARDS: readonly TokenName[] = [
  "canvas",
  "ink-900",
  "panel",
  "bar",
  "ink-800",
  "elevated",
  "input",
];

const text = (
  group: string,
  fgs: readonly TokenName[],
  bgs: readonly TokenName[],
  min = 4.5,
): Pair[] => fgs.flatMap((fg) => bgs.map((bg) => ({ group, fg, bg, min })));
/** `fgs` are inks, each on the tint of `bg` (its own colour unless said) at each opacity over each surface. */
const tint = (
  group: string,
  fgs: readonly TokenName[],
  alphas: readonly number[],
  unders: readonly TokenName[],
  bg?: TokenName,
  min = 4.5,
): Pair[] =>
  fgs.flatMap((fg) =>
    alphas.flatMap((alpha) =>
      unders.map((under) => ({ group, fg, bg: bg ?? fg, min, alpha, under })),
    ),
  );

/** The least contrast of a panel's frame against the page behind it. */
export const FRAME_RATIO = 1.8;
const FRAME_FOCUS_RATIO = 3.2;

/**
 * The frames of a panel for a look that does not name them: the border it has (`line-strong`), moved toward its text a step at a time until the frame is
 * seen against its page. The palettes are derived by it, and a theme file written before the frames existed gets them too.
 */
export function framesOf(look: Look): { frame: Rgb; focus: Rgb } {
  const canvas = colourOf("canvas", look);
  const ink = colourOf("fg-faint", look);
  const reach = (from: Rgb, need: number): Rgb => {
    for (let t = 0; t < 1; t += 0.02) {
      const colour = mix(from, ink, t);
      if (ratio(colour, canvas) >= need + 0.01) return colour;
    }
    return ink;
  };
  const frame = reach(colourOf("line-strong", look), FRAME_RATIO);
  return { frame, focus: reach(frame, FRAME_FOCUS_RATIO) };
}

/** The surface of a button for a look that does not name it: between the hover of a row and what is chosen. */
export function ctlOf(look: Look): Rgb {
  return mix(colourOf("ink-750", look), colourOf("ink-700", look), 0.5);
}

/** The bar of the desk for a look that does not name it: between a panel and its head. */
export function barOf(look: Look): Rgb {
  return mix(colourOf("panel", look), colourOf("elevated", look), 0.5);
}

/** Every pair a palette is held to. */
export const PAIRS: readonly Pair[] = [
  // the three levels of grey text and the strong one, on every surface (tokens.css: "All pass WCAG AA on every surface up to ink-700")
  ...text("text", ["fg-strong", "fg", "fg-dim"], TEXT_SURFACES),
  // (the faintest grey is never on a button, `ctl`, nor on what is chosen, `seg-on` and `ink-700`: those hold the strong text, and index.css lifts a hint there to `fg-dim`)
  ...text(
    "text",
    ["fg-faint"],
    TEXT_SURFACES.filter((name) => name !== "seg-on" && name !== "ink-700" && name !== "ctl"),
  ),
  // a word in the colour of its meaning, on a card
  ...text(
    "meaning-text",
    ["bid", "ask", "amber", "accent", "sky", "side-sell"],
    CARDS,
  ),
  // the tags of the bots' orders on the book (Orders in flight): the side's word on the tint of its side over the stage
  ...tint("tint-text", ["bid", "side-sell"], [0.12], ["ink-900"]),
  // the book's rows: the best ask and an order of yours on the tint of a sale over the card
  ...tint("tint-text", ["side-sell"], [0.1], ["panel"]),
  ...tint("tint-text", ["side-sell-soft"], [0.2], ["panel"], "side-sell"),
  // a word on the tint of its own colour (a chip, an error line, a row of the book): `text-ask` on `bg-ask/10` over a card, on `bg-ask/[0.07]` over
  // the elevated card of Setup
  ...tint("tint-text", ["bid", "ask", "amber", "accent"], [0.1], ["panel"]),
  ...tint("tint-text", ["bid", "ask", "amber", "accent"], [0.07], ["elevated"]),
  // the warnings of Setup: an amber word on an amber card under the pointer (bg-amber/[0.08] and the hover over it, ≈ 0.15 over the elevated card)
  ...tint("tint-text", ["amber"], [0.15], ["elevated"]),
  // the calendar of Analytics (AnalyticsView.tsx): the number of a day of this month with fills is the strong white on the day's tint (0.14 flat, up to 0.26),
  // and the number and the net of the same kind of day in a neighbouring month are the dim grey on its weaker tint (OUTSIDE_TINT of that: 0.056 to 0.104).
  // A neighbouring day with no fills has no tile: its number is the faintest grey on the card, which the text pairs above hold
  ...tint(
    "calendar-day",
    ["fg-strong"],
    [0.26],
    ["canvas", "panel", "ink-900"],
    "bid",
  ),
  ...tint(
    "calendar-day",
    ["fg-strong"],
    [0.26],
    ["canvas", "panel", "ink-900"],
    "ask",
  ),
  ...tint(
    "calendar-day",
    ["fg-strong"],
    [0.14],
    ["canvas", "panel", "ink-900"],
    "neutral",
  ),
  ...tint(
    "calendar-day",
    ["fg-dim"],
    [0.11],
    ["canvas", "panel", "ink-900"],
    "bid",
  ),
  ...tint(
    "calendar-day",
    ["fg-dim"],
    [0.11],
    ["canvas", "panel", "ink-900"],
    "ask",
  ),
  ...tint(
    "calendar-day",
    ["fg-dim"],
    [0.06],
    ["canvas", "panel", "ink-900"],
    "neutral",
  ),
  // the bold number of a footprint cell with an imbalance (`text-fg` on `bg-bid/40`): 3.5:1, for a bold figure on a half-strength tint; and a row that
  // carries a warning tint
  ...tint("row-tint", ["fg"], [0.4], ["panel"], "bid", 3.5),
  ...tint("row-tint", ["fg"], [0.4], ["panel"], "ask", 3.5),
  ...tint("row-tint", ["fg", "fg-dim"], [0.1], ["panel", "elevated"], "amber"),
  // the figures of the order book imbalance bar (BookSignals.tsx): every figure is the strong white, on the fill of its side over the bar's graphite. The bid side
  // is 60% when it leads and 50% otherwise, the ask side 80% when it leads and 60% otherwise: the default emerald is only 3.5:1 under white at 80%
  ...tint("obi", ["fg-strong"], [0.5, 0.6], ["ink-700"], "obi-bid"),
  ...tint("obi", ["fg-strong"], [0.6, 0.8], ["ink-700"], "obi-ask"),
  // the tinted destructive button reads in the lighter red, on a tint that hover makes stronger
  ...tint(
    "tint-text",
    ["ask-soft"],
    [0.15, 0.25],
    ["panel", "elevated"],
    "ask",
  ),
  // the solid buttons, in every state: the ticket's buy and sell, the lime primary action, dark ink on amber and on an alert
  ...(["buy", "buy-hover", "buy-press"] as const).map((bg): Pair => ({
    group: "button",
    fg: "buy-ink",
    bg,
    min: 4.5,
  })),
  ...(["sell", "sell-hover", "sell-press"] as const).map((bg): Pair => ({
    group: "button",
    fg: "sell-ink",
    bg,
    min: 4.5,
  })),
  ...(["side-sell-fill", "side-sell-hover", "side-sell-press"] as const).map(
    (bg): Pair => ({
      group: "button",
      fg: "side-sell-ink",
      bg,
      min: 4.5,
    }),
  ),
  ...(["lime", "lime-hover", "lime-press", "amber", "ask"] as const).map(
    (bg): Pair => ({ group: "button", fg: "canvas", bg, min: 4.5 }),
  ),
  // a banner: the backing of an error line and of a warning
  // FLATTEN ALL and the Live chip in the desk's bar: words on a tint of their own colour
  { group: "button", fg: "ask-soft", bg: "ask", alpha: 0.14, under: "bar", min: 4.5 },
  { group: "button", fg: "lime", bg: "lime", alpha: 0.1, under: "bar", min: 4.5 },
  { group: "banner", fg: "ask-soft", bg: "ask-bg", min: 4.5 },
  { group: "banner", fg: "ask", bg: "ask-bg", min: 4.5 },
  { group: "banner", fg: "warn-ink", bg: "warn-bg", min: 4.5 },
  { group: "banner", fg: "amber", bg: "warn-bg", min: 4.5 },
  { group: "banner", fg: "fg", bg: "warn-bg", min: 4.5 },
  { group: "banner", fg: "fg-strong", bg: "accent-soft", min: 4.5 },
  // words on a coloured row: the selected row, the footprint and flow labels, the soft gain and loss reads on a dark tag
  ...text(
    "flow-text",
    [
      "flow-buy-ink",
      "flow-sell-ink",
      "imb-buy-ink",
      "imb-sell-ink",
      "delta-pos",
      "delta-neg",
      "gain-soft",
      "loss-soft",
    ],
    ["canvas", "ink-900", "panel", "ink-800"],
  ),
  // the ring of a focused control (index.css: one focus language, the `focus` token, 2 px): a mark of 3:1 on every surface it lands on, from the page to the
  // active segment (a ring is drawn on the card behind the control, or inside the control where a parent would clip it)
  ...text("focus", ["focus"], TEXT_SURFACES, 3),
  // marks (3:1: a bar, a candle, a line, a glyph): the meaning colours on the page and on a card
  ...text(
    "mark",
    [
      "bid",
      "ask",
      "side-sell",
      "amber",
      "accent",
      "lime",
      "sky",
      "candle-up",
      "candle-down",
      "wick-up",
      "wick-down",
      "ink-500",
    ],
    ["canvas", "panel"],
    3,
  ),
  ...text(
    "mark",
    [
      "series-blue",
      "series-sand",
      "series-mauve",
      "series-sage",
      "series-clay",
      "series-slate",
      "avwap-1",
      "avwap-2",
      "avwap-3",
      "avwap-4",
      "avwap-5",
      "profile-single",
      "level-pd",
      "level-va",
      "ghost",
      "whale",
      "oi-new-longs",
      "oi-new-shorts",
      "oi-longs-closing",
      "oi-shorts-closing",
    ],
    ["canvas", "panel"],
    3,
  ),
  // the lines of the desk: a card's border against the card, a field's border against the field, the grid of a chart against its pane
  // the frame of a panel is seen at once against the page, in every look (1.8:1), and the frame of the panel in focus more so
  { group: "line", fg: "frame", bg: "canvas", min: FRAME_RATIO },
  { group: "line", fg: "frame-focus", bg: "canvas", min: 3 },
  { group: "line", fg: "line", bg: "panel", min: 1.15 },
  { group: "line", fg: "line-strong", bg: "input", min: 1.3 },
  { group: "line", fg: "chart-grid", bg: "panel", min: 1.05 },
];

/** The least OKLab distance between the primary colour (`lime`) and the colour of the kill switch (`ask`) and of buy (`bid`) in a starter palette. */
export const PRIMARY_DISTANCE = 0.13;
/** The guard's floor for a theme a person wrote: the one bid and ask are held to (they only have to be possible to tell apart). */
const GUARD_ALIKE = { distance: 0.06, lightness: 1.15 };

/**
 * The pairs of meaning that must differ from each other: buy against sell, and a warning against both. `lightness`: the least WCAG ratio between
 * the two (a difference in lightness, so that it survives colour blindness); `distance`: the least distance in OKLab.
 */
const DISTINCT: readonly {
  a: TokenName;
  b: TokenName;
  lightness: number;
  distance: number;
  /** the least ratio as a red-green colour-blind person sees them */ cvd: number;
}[] = [
  { a: "bid", b: "ask", lightness: 1.3, distance: 0.1, cvd: 1.15 },
  // the warning colour is never the only sign of a warning (a banner has its words, a chip its label), so it is held to a little less
  { a: "bid", b: "amber", lightness: 1.2, distance: 0.08, cvd: 1.1 },
  { a: "ask", b: "amber", lightness: 1.2, distance: 0.08, cvd: 1.1 },
  // the primary colour (CONNECT WALLET, the logo, a switch that is on) is never taken for the kill switch or for buy. It is told by hue or by lightness, and the
  // two are one measure here: the distance in OKLab. 0.14: the default look is 0.26 or more away from both, the starter palettes that were left alone are
  // 0.17 or more, and the ones moved for it were 0.06 to 0.12 away (Nord, Catppuccin Mocha, Gruvbox Dark, Rose Pine). Nothing in lightness (1) or in
  // colour-blind sight (1) is asked: FLATTEN ALL and BUY have their words, and a hue-only difference is what a pastel palette has.
  { a: "lime", b: "ask", lightness: 1, distance: PRIMARY_DISTANCE, cvd: 1 },
  { a: "lime", b: "bid", lightness: 1, distance: PRIMARY_DISTANCE, cvd: 1 },
];

const label = (pair: Pair) =>
  `${pair.fg}${pair.inkAlpha ? `/${pair.inkAlpha}` : ""}`;
const backing = (pair: Pair) =>
  pair.alpha
    ? `${pair.bg}/${pair.alpha} over ${pair.under ?? "panel"}`
    : pair.bg;

function measure(pair: Pair, look: Look, vision: Vision): number {
  const fg = seenBy(vision, colourOf(pair.fg, look));
  let bg = seenBy(vision, colourOf(pair.bg, look));
  if (pair.alpha)
    bg = over(
      bg,
      pair.alpha,
      seenBy(vision, colourOf(pair.under ?? "panel", look)),
    );
  return ratio(fg, bg);
}

/** The pairs of a profile that fall under their minimum in this look. "palette": all of PAIRS and DISTINCT, in normal sight and in red-green colour blindness. "guard": see `guardPairs`. */
export function auditLook(
  look: Look,
  profile: "palette" | "guard" = "palette",
  /** pairs of meaning a palette makes one colour on purpose, as "a~b" (KERF Night: its primary is its buy colour, "lime~bid") */
  alike: readonly string[] = [],
): Finding[] {
  const out: Finding[] = [];
  const pairs = profile === "palette" ? PAIRS : GUARD_PAIRS;
  for (const pair of pairs) {
    const value = measure(pair, look, "normal");
    if (value + 1e-9 < pair.min) {
      out.push({
        group: pair.group,
        fg: label(pair),
        bg: backing(pair),
        ratio: value,
        min: pair.min,
        vision: "normal",
        text: `${label(pair)} on ${backing(pair)}: ${value.toFixed(1)}:1 (${pair.min}:1 needed)`,
      });
    }
  }
  if (profile === "guard") {
    // buy and sell must not be one colour (nothing more is asked of a theme a person wrote: it only has to be possible to tell them apart)
    const a = colourOf("bid", look);
    const b = colourOf("ask", look);
    if (
      distance(a, b) < GUARD_ALIKE.distance &&
      ratio(a, b) < GUARD_ALIKE.lightness
    )
      out.push({
        group: "distinct",
        fg: "bid",
        bg: "ask",
        ratio: ratio(a, b),
        min: 1.15,
        vision: "normal",
        text: `bid and ask look alike (${ratio(a, b).toFixed(1)}:1 apart)`,
      });
    // the primary colour against what FLATTEN ALL and BUY wear (the same floor: a theme only has to leave the three possible to tell apart)
    const primary = colourOf("lime", look);
    for (const [token, name] of [
      ["sell", "FLATTEN ALL"],
      ["buy", "BUY"],
    ] as const) {
      const other = colourOf(token, look);
      if (
        distance(primary, other) < GUARD_ALIKE.distance &&
        ratio(primary, other) < GUARD_ALIKE.lightness
      )
        out.push({
          group: "distinct",
          fg: "lime",
          bg: token,
          ratio: ratio(primary, other),
          min: 1.15,
          vision: "normal",
          text: `lime (the primary colour) and ${token} (${name}) look alike (${ratio(primary, other).toFixed(1)}:1 apart)`,
        });
    }
    return withoutAlike(out, alike);
  }
  for (const rule of DISTINCT) {
    for (const vision of VISIONS) {
      const a = seenBy(vision, colourOf(rule.a, look));
      const b = seenBy(vision, colourOf(rule.b, look));
      const lightness = ratio(a, b);
      const need = vision === "normal" ? rule.lightness : rule.cvd;
      if (lightness + 1e-9 < need)
        out.push({
          group: "distinct",
          fg: rule.a,
          bg: rule.b,
          ratio: lightness,
          min: need,
          vision,
          text: `${rule.a} against ${rule.b}${vision === "normal" ? "" : ` (${vision})`}: ${lightness.toFixed(2)}:1 apart (${need}:1 needed)`,
        });
      if (vision === "normal" && distance(a, b) + 1e-9 < rule.distance)
        out.push({
          group: "distinct",
          fg: rule.a,
          bg: rule.b,
          ratio: distance(a, b),
          min: rule.distance,
          vision,
          text: `${rule.a} and ${rule.b} look alike (distance ${distance(a, b).toFixed(2)}, ${rule.distance} needed)`,
        });
    }
  }
  // each meaning colour against the surface it is drawn on is in `mark` (3:1)
  return withoutAlike(out, alike);
}

/** The findings without the pairs a palette makes alike on purpose. */
function withoutAlike(out: Finding[], alike: readonly string[]): Finding[] {
  return alike.length
    ? out.filter(
        (f) =>
          !(
            f.group === "distinct" &&
            (alike.includes(`${f.fg}~${f.bg}`) ||
              alike.includes(`${f.bg}~${f.fg}`))
          ),
      )
    : out;
}

/** The strength of the red under the words of FLATTEN ALL in the desk's bar (`.btn-kill-tint`, index.css). */
export const FLATTEN_TINT = 0.14;

/** What the desk checks on a theme a person wrote: the main text on the main surfaces under 3:1, and the words of the two kill switches under 4.5:1. */
const GUARD_PAIRS: readonly Pair[] = [
  ...text(
    "text",
    ["fg-strong", "fg", "fg-dim", "fg-faint"],
    ["canvas", "panel", "elevated", "input"],
    3,
  ),
  // the ring of a focused control, on the same four
  ...text("focus", ["focus"], ["canvas", "panel", "elevated", "input"], 3),
  // CANCEL ALL: strong white on the surface of a button, at rest and under the pointer
  ...text("kill", ["fg-strong"], ["ctl", "ink-700", "ink-650", "bar"], 4.5),
  // FLATTEN ALL in the desk's bar at rest: the lighter red on a tint of the red (pressed once or held, it is the solid red below)
  { group: "kill", fg: "ask-soft", bg: "ask", alpha: FLATTEN_TINT, under: "bar", min: 4.5 },
  // FLATTEN ALL: the ink of a red button on the red, in every state
  ...(["sell", "sell-hover", "sell-press"] as const).map((bg): Pair => ({
    group: "sell",
    fg: "sell-ink",
    bg,
    min: 4.5,
  })),
];

/** The findings of the guard that concern a kill switch: CANCEL ALL ("kill") or the red buttons ("sell"). The desk puts its own colours back on them. */
export const isKillFinding = (finding: Finding): boolean =>
  finding.group === "kill" || finding.group === "sell";

// ---- the strength of the DOM ladder's bars

/** The strength of the traded-volume bars of the DOM ladder (`.dom-vol-buy` / `.dom-vol-sell`, index.css): the look the desk was released with. */
export const VOLUME_BAR_ALPHA = 0.45;
/** The strength of the depth bars behind the bid and ask sizes (`.dom-depth-bid` / `.dom-depth-ask`, index.css; they were `bg-bid/25` and `bg-ask/25`). */
export const DEPTH_BAR_ALPHA = 0.25;
/** The faintest a bar is made for a look whose colours cannot carry the figure on it at any strength (it is still a bar). */
export const VOLUME_BAR_FLOOR = 0.1;
export const DEPTH_BAR_FLOOR = 0.1;

/** The tints a row of the ladder puts under its bars (src/components/DomLadder.tsx): the best bid / best ask row, a row that carries an order of yours, and a row under the pointer with 1-click on. */
const ROW_TINT = { best: 0.07, own: 0.12, hover: 0.25 } as const;

/**
 * Every surface a figure of the ladder can have under its bar: the card; the tint of the best bid or best ask row, of a row with an order of yours and of the row under the
 * pointer in 1-click (each of either side's colour, over the card); the graphite of a row under the pointer with 1-click off or of a row being dropped on; and the spread's
 * own row. The figure is read on the worst of them, because a row is hovered and an order is placed on it while the figure is being read.
 */
function ladderSurfaces(look: Look): Rgb[] {
  const card = colourOf("panel", look);
  const sides = [colourOf("bid", look), colourOf("side-sell", look)];
  return [
    card,
    colourOf("ink-700", look),
    colourOf("ink-900", look),
    ...sides.flatMap((side) =>
      [ROW_TINT.best, ROW_TINT.own, ROW_TINT.hover].map((tintAlpha) =>
        over(side, tintAlpha, card),
      ),
    ),
  ];
}

/**
 * The largest strength, in steps of 0.01 from `cap` down, at which the figure on a bar (`fg`) reads at 4.5:1 on the bar of either side over every surface of
 * `ladderSurfaces`; the floor when none does. The theme file has no number for it: it follows from the colours, so a palette (or a theme a person wrote) with
 * pale ink and pale sides gets a lighter bar, and the default look keeps the strength it was released with.
 */
function barStrength(look: Look, cap: number, floor: number): number {
  const ink = colourOf("fg", look);
  const sides = [colourOf("bid", look), colourOf("side-sell", look)];
  const surfaces = ladderSurfaces(look);
  const reads = (alpha: number) =>
    sides.every((side) =>
      surfaces.every(
        (surface) => ratio(ink, over(side, alpha, surface)) + 1e-9 >= 4.5,
      ),
    );
  for (
    let hundredths = Math.round(cap * 100);
    hundredths > Math.round(floor * 100);
    hundredths -= 1
  )
    if (reads(hundredths / 100)) return hundredths / 100;
  return floor;
}

/** The strength of the traded-volume bars for a look (`--k-vol-bar`): `VOLUME_BAR_ALPHA`, or the largest below it at which the figure on the bar reads at 4.5:1 on every surface of the ladder. */
export const volumeBarAlpha = (look: Look): number =>
  barStrength(look, VOLUME_BAR_ALPHA, VOLUME_BAR_FLOOR);

/** The strength of the depth bars for a look (`--k-depth-bar`), by the same rule from `DEPTH_BAR_ALPHA`. */
export const depthBarAlpha = (look: Look): number =>
  barStrength(look, DEPTH_BAR_ALPHA, DEPTH_BAR_FLOOR);

/** The surfaces a figure of the ladder is read on, for the test that measures the rule on its own. */
export const ladderSurfacesOf = ladderSurfaces;
