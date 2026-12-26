// The six starter palettes: each is a complete theme, each meets WCAG AA where its tokens meet (text on the surfaces it sits on, the meaning colours on a
// card and on their own tint, the words of every solid button) and its buy, sell and warning colours differ in lightness for everyone, the example files in
// examples/themes/ are the same themes, the licence of each is in THIRD_PARTY_NOTICES.md, and no palette trips the guard that warns about a theme a person wrote.
// The pairs are in src/theme/contrast.ts; src/theme/palettes.ts is written by scripts/derive-palettes.mjs.

import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { distance, luminance, over, parseChannels, parseHex, ratio } from "../src/theme/colorMath.ts";
import { DEPTH_BAR_ALPHA, DEPTH_BAR_FLOOR, PAIRS, PRIMARY_DISTANCE, VOLUME_BAR_ALPHA, VOLUME_BAR_FLOOR, auditLook, colourOf, depthBarAlpha, volumeBarAlpha } from "../src/theme/contrast.ts";
import { ALIASES, DEFAULTS } from "../src/theme/defaults.ts";
import { planTheme } from "../src/theme/apply.ts";
import { PALETTES } from "../src/theme/palettes.ts";
import { coloursOf } from "../src/theme/tokenKeys.ts";
import { parseToml } from "./v123-theme-toml.mjs";

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = path.resolve(UI, "..");
const EXAMPLES = path.join(ROOT, "examples", "themes");
const notices = readFileSync(path.join(ROOT, "THIRD_PARTY_NOTICES.md"), "utf8");

const IDS = ["catppuccin-mocha", "tokyo-night", "gruvbox-dark", "nord", "rose-pine", "dracula", "kerf-light", "kerf-night"];
// the palettes of other projects (MIT, credited in THIRD_PARTY_NOTICES.md); KERF Light (v1.3) is KERF's own, under its licence
const OWN = new Set(["kerf-light", "kerf-night"]);
const UPSTREAM = PALETTES.filter((p) => !OWN.has(p.id));

test("eight palettes, each with a name, an author and a source; six are other projects' under the MIT licence, KERF Light and KERF Night are KERF's own", () => {
  assert.deepEqual(PALETTES.map((p) => p.id), IDS);
  assert.equal(new Set(PALETTES.map((p) => p.name)).size, 8);
  for (const own of PALETTES.filter((p) => OWN.has(p.id))) {
    assert.equal(own.licence, "BSL 1.1");
    assert.equal(own.author, "KERF");
  }
  for (const p of PALETTES) {
    assert.ok(p.name.length > 0 && p.name.length <= 60, `${p.id}: a name the core keeps whole (60 characters)`);
    assert.equal(p.theme.name, p.name, `${p.id}: the theme says its own name`);
    assert.equal(p.theme.author, p.author);
    assert.match(p.source, /^https:\/\/github\.com\/[\w-]+\/[\w.-]+$/);
    if (!OWN.has(p.id)) assert.equal(p.licence, "MIT");
    assert.ok(p.blurb.length > 10 && p.blurb.length < 80);
  }
});

test("a palette is complete: every token of the desk that has a value of its own is set (aliases follow their target), every key is a token", () => {
  const exempt = new Set(["shadow"]);
  for (const p of PALETTES) {
    const { colours, unknown, translucent } = coloursOf(p.theme);
    assert.deepEqual(unknown, [], `${p.id}: every key names a token`);
    assert.deepEqual(translucent, [], `${p.id}: a token is three channels, no alpha`);
    const missing = Object.keys(DEFAULTS).filter((token) => !(token in colours) && !(token in ALIASES) && !exempt.has(token));
    assert.deepEqual(missing, [], `${p.id}: tokens with no colour (the default would show through)`);
    // the chart's colours are there
    for (const token of ["candle-up", "candle-down", "wick-up", "wick-down", "chart-grid", "chart-sep", "series-blue", "avwap-1", "oi-new-longs"]) assert.ok(colours[token], `${p.id}: ${token}`);
    // the sections: chart colours are in [chart], interface colours in [colors]
    assert.ok(Object.keys(p.theme.chart).length >= 30, `${p.id}: ${Object.keys(p.theme.chart).length} chart colours`);
    for (const value of [...Object.values(p.theme.colors), ...Object.values(p.theme.chart)]) assert.match(value, /^#[0-9a-f]{6}$/, `${p.id}: ${value} is the normal form the core writes`);
  }
});

test("contrast: every pair of src/theme/contrast.ts meets its minimum in every palette (text 4.5:1, marks 3:1), and bid, ask and warn differ in lightness, for red-green colour blindness too", () => {
  assert.ok(PAIRS.length >= 150, `the pair table is the desk's real combinations (${PAIRS.length})`);
  // the day numbers of Analytics' calendar (a faded one was 1.9:1 in the v1.2.3 audit): this month's with fills, a neighbouring month's on its weaker tint
  for (const [fg, alpha] of [["fg-strong", 0.26], ["fg-dim", 0.11]]) assert.ok(PAIRS.some((pair) => pair.group === "calendar-day" && pair.fg === fg && pair.alpha === alpha), `the calendar's ${fg} on a tint of ${alpha} is in the table`);
  for (const p of PALETTES) {
    const { colours } = coloursOf(p.theme);
    const short = auditLook(colours, "palette", p.alike).map((f) => f.text);
    assert.deepEqual(short, [], `${p.id}: pairs under their minimum`);
  }
});

test("the three meaning colours are a step apart in lightness (plain sight; the audit above also holds them apart as protan and deutan eyes see them)", () => {
  for (const p of PALETTES) {
    const { colours } = coloursOf(p.theme);
    const L = (t) => luminance(colours[t]);
    // buy lighter than sell by at least the audit's 1.3, so a row is told by its brightness too
    const lightness = (a, b) => (Math.max(L(a), L(b)) + 0.05) / (Math.min(L(a), L(b)) + 0.05);
    assert.ok(lightness("bid", "ask") >= 1.3, `${p.id}: bid against ask ${lightness("bid", "ask").toFixed(2)}`);
    assert.ok(lightness("bid", "amber") >= 1.2, `${p.id}: bid against warn ${lightness("bid", "amber").toFixed(2)}`);
    assert.ok(lightness("ask", "amber") >= 1.2, `${p.id}: ask against warn ${lightness("ask", "amber").toFixed(2)}`);
  }
});

test("the audit catches what it should: a palette with a faint grey, a red that melts into the card, or buy and sell of one brightness fails", () => {
  const nord = coloursOf(PALETTES.find((p) => p.id === "nord").theme).colours;
  assert.deepEqual(auditLook(nord, "palette"), [], "the palette as it ships");
  const faint = auditLook({ ...nord, "fg-faint": parseHex("#555b6e").slice(0, 3) }, "palette");
  assert.ok(faint.some((f) => f.fg === "fg-faint" && f.group === "text"), "a grey under 4.5:1 on a surface is found");
  const darkRed = auditLook({ ...nord, ask: parseHex("#7a2f36").slice(0, 3) }, "palette");
  assert.ok(darkRed.some((f) => f.fg === "ask" && f.group === "meaning-text"), "a red too dark for a card is found");
  const same = auditLook({ ...nord, bid: nord.ask }, "palette");
  assert.ok(same.some((f) => f.group === "distinct" && f.fg === "bid" && f.bg === "ask"), "buy and sell that are one colour are found");
  // red-green colour blindness: two colours of one brightness that only differ in hue are found as seen by a protan or deutan eye
  const hueOnly = auditLook({ ...nord, bid: parseHex("#7fae6b").slice(0, 3), ask: parseHex("#c4837a").slice(0, 3) }, "palette");
  assert.ok(hueOnly.some((f) => f.group === "distinct" && f.fg === "bid" && f.bg === "ask"), "bid and ask that differ in hue only are found");
  assert.ok(ratio(parseHex("#7fae6b").slice(0, 3), parseHex("#c4837a").slice(0, 3)) < 1.3);
});

test("the default look is judged by the same table and meets all of it", () => {
  const known = auditLook({}, "palette").map((f) => f.text);
  assert.deepEqual(known, []);
});

/**
 * The DOM ladder's bars, traded volume and depth: the side's colour at a strength over the row, with `fg` on top. The default look has them at 0.45 and 0.25 and reads at
 * 7:1 or better; a palette whose pale ink on pale sides would fall under 4.5:1 there gets lighter bars. The strength is not a key of the theme file (the file has colours
 * and the numbers the core validates): it is worked out from the colours (volumeBarAlpha and depthBarAlpha in src/theme/contrast.ts) and set as `--k-vol-bar` and
 * `--k-depth-bar` by planTheme. Measured here independently, on every surface a row of the ladder (src/components/DomLadder.tsx) has under its bars, for both sides: the card;
 * the tint of the best bid / best ask row (7 %), of a row with an order of yours (12 %) and of the row under the pointer in 1-click (25 %); the graphite of a hovered row with
 * 1-click off or of a row being dropped on (ink-700); and the spread row (ink-900).
 */
function surfacesOf(look) {
  const card = colourOf("panel", look);
  const tints = ["bid", "ask"].flatMap((side) => [0.07, 0.12, 0.25].map((a) => over(colourOf(side, look), a, card)));
  return [card, colourOf("ink-700", look), colourOf("ink-900", look), ...tints];
}
const worstBarRatio = (look, alpha) => Math.min(...["bid", "ask"].flatMap((side) => surfacesOf(look).map((surface) => ratio(colourOf("fg", look), over(colourOf(side, look), alpha, surface)))));

test("the DOM ladder's volume bars: 0.45 in the default look, in each palette the largest strength that reads at 4.5:1 on every surface of a row", () => {
  assert.equal(VOLUME_BAR_ALPHA, 0.45);
  assert.equal(volumeBarAlpha({}), 0.45, "the default look keeps the strength it was released with");
  assert.ok(worstBarRatio({}, 0.45) >= 4.5, `the default's figure on its bar: ${worstBarRatio({}, 0.45).toFixed(1)}:1`);
  assert.equal(planTheme({}, 1).vars["--k-vol-bar"], undefined, "no theme: nothing is set, the stylesheet's 0.45 stands");
  const strengths = {};
  for (const p of PALETTES) {
    const { colours } = coloursOf(p.theme);
    // the largest strength by a plain walk down from 0.45
    let expected = VOLUME_BAR_FLOOR;
    for (let hundredths = 45; hundredths > 10; hundredths -= 1) {
      if (worstBarRatio(colours, hundredths / 100) >= 4.5 - 1e-9) {
        expected = hundredths / 100;
        break;
      }
    }
    assert.equal(volumeBarAlpha(colours), expected, `${p.id}: the strength`);
    strengths[p.id] = expected;
    assert.ok(worstBarRatio(colours, expected) >= 4.5 - 1e-9, `${p.id}: the figure on its bar at ${expected}: ${worstBarRatio(colours, expected).toFixed(2)}:1`);
    if (expected < 0.45) assert.ok(worstBarRatio(colours, expected + 0.01) < 4.5, `${p.id}: ${expected + 0.01} would be too strong`);
    assert.ok(expected > VOLUME_BAR_FLOOR, `${p.id}: a real bar, not the floor`);
    // what the page is told
    const plan = planTheme(p.theme, 1);
    if (expected < 0.45) assert.equal(plan.vars["--k-vol-bar"], String(expected), `${p.id}: --k-vol-bar`);
    else assert.equal(plan.vars["--k-vol-bar"], undefined, `${p.id}: nothing to set`);
  }
  // every palette needs a lighter bar than the default: five of them fall under 4.5:1 on the bare card at 0.45 (the gate saw 3.35:1 to 4.34:1), Nord (4.73:1 there)
  // only where a buy bar lies over the tint of the best ask (4.4:1), which is a real row of the ladder; and over the tint of a hovered row every one of them does
  assert.deepEqual(
    Object.entries(strengths).filter(([, value]) => value < 0.45).map(([id]) => id),
    // KERF Light keeps the default strength: its dark figures read on a light bar
    // KERF Night's pale lime and sky take lighter bars too
    [...UPSTREAM.map((p) => p.id), "kerf-night"],
  );
  console.log(`volume bar strength: ${JSON.stringify(strengths)}`);
});

test("the DOM ladder's depth bars (behind the bid and ask sizes): 0.25 in the default look, in each palette the largest strength that reads at 4.5:1 on every surface of a row", () => {
  assert.equal(DEPTH_BAR_ALPHA, 0.25);
  assert.equal(depthBarAlpha({}), 0.25, "the default look keeps the strength it was released with");
  assert.ok(worstBarRatio({}, 0.25) >= 4.5, `the default's figure on its depth bar: ${worstBarRatio({}, 0.25).toFixed(1)}:1`);
  assert.equal(planTheme({}, 1).vars["--k-depth-bar"], undefined, "no theme: nothing is set, the stylesheet's 0.25 stands");
  const strengths = {};
  for (const p of PALETTES) {
    const { colours } = coloursOf(p.theme);
    let expected = DEPTH_BAR_FLOOR;
    for (let hundredths = 25; hundredths > 10; hundredths -= 1) {
      if (worstBarRatio(colours, hundredths / 100) >= 4.5 - 1e-9) {
        expected = hundredths / 100;
        break;
      }
    }
    assert.equal(depthBarAlpha(colours), expected, `${p.id}: the strength`);
    strengths[p.id] = expected;
    // a full-depth bar (the figure on it from end to end) reads at 4.5:1 or better, on every surface a row has
    assert.ok(worstBarRatio(colours, expected) >= 4.5 - 1e-9, `${p.id}: the figure on a full depth bar at ${expected}: ${worstBarRatio(colours, expected).toFixed(2)}:1`);
    if (expected < 0.25) assert.ok(worstBarRatio(colours, expected + 0.01) < 4.5, `${p.id}: ${expected + 0.01} would be too strong`);
    const plan = planTheme(p.theme, 1);
    if (expected < 0.25) assert.equal(plan.vars["--k-depth-bar"], String(expected), `${p.id}: --k-depth-bar`);
    else assert.equal(plan.vars["--k-depth-bar"], undefined, `${p.id}: nothing to set`);
  }
  // before this the depth bars were `bg-bid/25` in every look: at the hovered row (the tint of the side at 25 %, under a bar of 25 %) the figure read at 3.5:1 to 4.2:1 in
  // Catppuccin, Tokyo Night, Gruvbox, Rose Pine and Dracula
  assert.deepEqual(Object.entries(strengths).filter(([, value]) => value < 0.25).map(([id]) => id), ["catppuccin-mocha", "tokyo-night", "gruvbox-dark", "rose-pine", "dracula", "kerf-night"]);
  console.log(`depth bar strength: ${JSON.stringify(strengths)}`);
});

test("the DOM ladder's bars: the stylesheet's fallbacks are the default strengths, the ladder draws its depth bars with the classes that read the token, and a theme a person wrote with pale colours gets lighter bars too", () => {
  const css = readFileSync(path.join(UI, "src", "index.css"), "utf8");
  const fallbacks = [...css.matchAll(/rgba\(var\(--k-(bid|side-sell)\), var\(--k-vol-bar, ([0-9.]+)\)\)/g)].map((m) => [m[1], Number(m[2])]);
  assert.deepEqual(fallbacks, [["bid", VOLUME_BAR_ALPHA], ["side-sell", VOLUME_BAR_ALPHA]], "the two bars of index.css fall back to the default strength");
  const depth = [...css.matchAll(/\.dom-depth-(bid|ask) \{\s*background-color: rgba\(var\(--k-(bid|side-sell)\), var\(--k-depth-bar, ([0-9.]+)\)\);/g)].map((m) => [m[1], m[2], Number(m[3])]);
  assert.deepEqual(depth, [["bid", "bid", DEPTH_BAR_ALPHA], ["ask", "side-sell", DEPTH_BAR_ALPHA]], "the two depth bars of index.css fall back to the default strength, each in its own side's colour");
  // the ladder paints its depth bars with those classes and with no fixed strength of its own (a `bg-bid/25` would not follow the token)
  const ladder = readFileSync(path.join(UI, "src", "components", "DomLadder.tsx"), "utf8");
  assert.equal((ladder.match(/dom-depth-bid/g) ?? []).length, 1);
  assert.equal((ladder.match(/dom-depth-ask/g) ?? []).length, 1);
  assert.doesNotMatch(ladder, /absolute inset-y-\[2px\][^"]*bg-(bid|ask)\/\d+/, "no bar of the ladder has a strength of its own");
  // a pale theme of one's own: white ink, pale green and pink sides, a mid-grey card
  const theme = { colors: { fg: "#eff3f8", panel: "#383838", bid: "#99ee99", ask: "#ee9999" } };
  const { colours } = coloursOf(theme);
  const strength = volumeBarAlpha(colours);
  assert.ok(strength < 0.45 && strength > VOLUME_BAR_FLOOR, `a lighter bar: ${strength}`);
  assert.equal(planTheme(theme, 1).vars["--k-vol-bar"], String(strength));
  assert.equal(planTheme(theme, 1).vars["--k-depth-bar"], String(depthBarAlpha(colours)));
  assert.ok(depthBarAlpha(colours) < 0.25 && depthBarAlpha(colours) >= DEPTH_BAR_FLOOR, `lighter depth bars too: ${depthBarAlpha(colours)}`);
  // and the same file with the strength given by hand is no key of the file: it is reported as a colour that does not exist
  const said = planTheme({ colors: { "vol-bar": "#112233" } }, 1);
  assert.equal(said.vars["--k-vol-bar"], undefined);
  assert.ok(said.notes.some((n) => n.key === "colors.vol-bar"));
});

test("no palette trips the guard that warns about a theme a person wrote: no note, and the kill switches keep the palette's own colours", () => {
  for (const p of PALETTES) {
    const plan = planTheme(p.theme, 1);
    assert.deepEqual(plan.notes, [], `${p.id}: the page has nothing to say about it`);
    assert.equal(plan.attrs["data-kill-safe"], undefined, `${p.id}: CANCEL ALL and FLATTEN ALL read in the palette's colours`);
  }
});

test("examples/themes/*.toml are the built-in palettes, key for key", () => {
  const files = readdirSync(EXAMPLES).filter((name) => name.endsWith(".toml")).sort();
  assert.deepEqual(files, IDS.map((id) => `${id}.toml`).sort(), "one file per palette, and nothing else");
  for (const p of PALETTES) {
    const file = path.join(EXAMPLES, `${p.id}.toml`);
    assert.ok(existsSync(file), p.id);
    const text = readFileSync(file, "utf8");
    assert.ok(statSync(file).size < 16 * 1024, `${p.id}: a small file (${statSync(file).size} bytes; the desk reads 64 KiB)`);
    const read = parseToml(text);
    assert.deepEqual(Object.keys(read).sort(), ["author", "chart", "colors", "name"], `${p.id}: the sections`);
    assert.deepEqual(read, { name: p.theme.name, author: p.theme.author, colors: p.theme.colors, chart: p.theme.chart }, `${p.id}: the file and the built-in palette say the same`);
    // the credit is in the file too, for the person who copies it
    assert.match(text, new RegExp(`# Palette: ${p.name} by ${p.author.replace(/[()]/g, "\\$&")}, ${p.licence} licence`), `${p.id}: the file credits its palette`);
  }
});

test("THIRD_PARTY_NOTICES.md: each palette has its author, source, licence and the permission notice", () => {
  assert.match(notices, /## Starter colour palettes/);
  for (const p of UPSTREAM) {
    assert.ok(notices.includes(`| ${p.name} |`), `${p.name} is in the table`);
    assert.ok(notices.includes(p.source), `${p.name}: its source ${p.source}`);
    assert.ok(notices.includes(p.author), `${p.name}: its author ${p.author}`);
  }
  assert.match(notices, /Permission is hereby granted, free of charge/);
  assert.match(notices, /THE SOFTWARE IS PROVIDED "AS IS"/);
  for (const line of ["Copyright (c) 2021 Catppuccin", "Copyright (c) 2018-present Enkia", "Copyright (c) 2016-present Sven Greb", "Copyright (c) 2023 Rosé Pine", "Copyright (c) 2023 Dracula Theme"]) assert.ok(notices.includes(line), line);
  assert.ok(notices.includes("MIT/X11"), "Gruvbox's licence is said as the project says it");
});

// ---- v1.2.3 (design review DR-13, DR-01): the primary colour against the kill switch and buy; the focus ring

const hexOf = (p, token) => p.theme.colors[token];

test("the primary colour (lime: CONNECT WALLET, the logo, a switch that is on) is plainly told from FLATTEN ALL and from BUY: at least 0.13 in OKLab in the default look and in every starter palette", () => {
  assert.equal(PRIMARY_DISTANCE, 0.13);
  // measured here on its own, from the colours of the file and of the default (sell is ask in every palette, buy is bid)
  const looks = [["default", Object.fromEntries(["lime", "ask", "bid", "sell", "buy"].map((t) => [t, parseChannels(DEFAULTS[t] ?? DEFAULTS[ALIASES[t]])]))]];
  for (const p of PALETTES) {
    const { colours } = coloursOf(p.theme);
    looks.push([p.id, { lime: colours.lime, ask: colours.ask, bid: colours.bid, sell: colours.sell, buy: colours.buy ?? colours.bid }]);
  }
  const rows = [];
  for (const [id, c] of looks) {
    const kill = distance(c.lime, c.sell);
    const buy = distance(c.lime, c.buy);
    const ask = distance(c.lime, c.ask);
    rows.push(`${id}: sell ${kill.toFixed(3)}, ask ${ask.toFixed(3)}, buy ${buy.toFixed(3)}`);
    assert.ok(kill >= PRIMARY_DISTANCE && ask >= PRIMARY_DISTANCE, `${id}: the primary is ${kill.toFixed(3)} from FLATTEN ALL`);
    // KERF Night makes its primary its buy colour on purpose (owner 19.12): the one palette that says so
    const alike = PALETTES.find((p) => p.id === id)?.alike ?? [];
    if (alike.includes("lime~bid")) assert.equal(buy, 0, `${id}: the primary is the buy colour itself`);
    else assert.ok(buy >= PRIMARY_DISTANCE, `${id}: the primary is ${buy.toFixed(3)} from BUY`);
  }
  console.log(`primary distances (floor ${PRIMARY_DISTANCE}):\n  ${rows.join("\n  ")}`);
});

test("the palette table holds the pair, and the guard reports it for a theme a person wrote: a primary that looks like FLATTEN ALL or BUY is found, in a palette and in a user's theme", () => {
  const nord = coloursOf(PALETTES.find((p) => p.id === "nord").theme).colours;
  assert.deepEqual(auditLook(nord, "palette"), [], "the palette as it ships");
  const likeKill = auditLook({ ...nord, lime: nord.ask }, "palette");
  assert.ok(likeKill.some((f) => f.group === "distinct" && f.fg === "lime" && f.bg === "ask"), "a primary of the kill switch's colour is found");
  const likeBuy = auditLook({ ...nord, lime: nord.bid }, "palette");
  assert.ok(likeBuy.some((f) => f.group === "distinct" && f.fg === "lime" && f.bg === "bid"), "a primary of buy's colour is found");
  // the old Nord primary (nord15) was 0.063 from its red
  const old = auditLook({ ...nord, lime: parseHex("#b48ead").slice(0, 3) }, "palette");
  assert.ok(old.some((f) => f.fg === "lime" && f.bg === "ask"), "the old Nord primary fails");
  // a user's theme: the page only warns, through the notes the guard already writes
  const plan = planTheme({ colors: { lime: "#c83642" } }, 1);
  assert.ok(plan.notes.some((n) => n.key === "lime" && /lime \(the primary colour\) and sell \(FLATTEN ALL\) look alike/.test(n.text)), JSON.stringify(plan.notes));
  const plan2 = planTheme({ colors: { lime: "#21c392" } }, 1);
  assert.ok(plan2.notes.some((n) => n.key === "lime" && /and buy \(BUY\) look alike/.test(n.text)), JSON.stringify(plan2.notes));
  assert.deepEqual(planTheme({ colors: { lime: "#7aa2f7" } }, 1).notes, [], "a different colour: nothing to say");
  assert.deepEqual(planTheme({}, 1).notes, [], "no theme, no note");
});

test("the four primaries that moved are other colours of the same palette's own published set, and the link chip's Lime dot keeps the colour it had", () => {
  const upstream = {
    "catppuccin-mocha": { lime: "#b4befe", was: "#cba6f7" }, // Lavender; Mauve was the primary
    nord: { lime: "#81a1c1", was: "#b48ead" }, // nord9 (Frost); nord15 (Aurora purple) was the primary
    "rose-pine": { lime: "#c4a7e7", was: "#ebbcba" }, // Iris; Rose was the primary
    "gruvbox-dark": { lime: "#85a79a", was: "#8ec07c" }, // bright_blue #83a598, 2 % lighter to read on the bar of v1.3; bright_aqua was the primary
  };
  for (const [id, want] of Object.entries(upstream)) {
    const p = PALETTES.find((x) => x.id === id);
    assert.equal(hexOf(p, "lime"), want.lime, `${id}: the primary is the published colour, not a mix`);
    assert.equal(hexOf(p, "link-lime"), want.was, `${id}: the link chip's Lime dot is the colour the primary had`);
  }
  // the two that were fine are as they were
  assert.equal(hexOf(PALETTES.find((p) => p.id === "tokyo-night"), "lime"), "#bb9af7");
  assert.equal(hexOf(PALETTES.find((p) => p.id === "dracula"), "lime"), "#bd93f9");
  for (const id of ["tokyo-night", "dracula"]) assert.equal(hexOf(PALETTES.find((p) => p.id === id), "link-lime"), undefined, "a primary that did not move has no dot of its own");
});

test("the focus ring: the focus colour of every palette is 3:1 or more on every surface it lands on, the table has the pairs, and a faint one is found (also in a theme a person wrote)", () => {
  assert.ok(PAIRS.filter((pair) => pair.group === "focus").length >= 9, "the focus token on the nine surfaces of the table");
  for (const p of PALETTES) {
    const { colours } = coloursOf(p.theme);
    for (const surface of ["canvas", "ink-900", "panel", "ink-800", "ink-750", "elevated", "input", "ink-700", "seg-on"]) {
      assert.ok(ratio(colourOf("focus", colours), colourOf(surface, colours)) >= 3, `${p.id}: focus on ${surface}`);
    }
  }
  const nord = coloursOf(PALETTES.find((p) => p.id === "nord").theme).colours;
  assert.ok(auditLook({ ...nord, focus: nord.panel }, "palette").some((f) => f.group === "focus"), "a ring the colour of the card is found");
  const plan = planTheme({ colors: { focus: "#131a22" } }, 1);
  assert.ok(plan.notes.some((n) => n.key === "focus"), `a user's faint ring is reported: ${JSON.stringify(plan.notes)}`);
  assert.deepEqual(planTheme({ colors: { focus: "#f8fafc" } }, 1).notes, [], "a bright one is not");
});

// ---- v1.3 (owner 19.12): the side of a sale has tokens of its own; since 21.12 (owner) no palette gives them a colour of their own, KERF Night's sale is red too

test("the side of a sale (book asks, DOM, tape, X-Ray, the bots' flow, the SELL button) is the ask in the default look and in every palette, KERF Night included, so those look as they did", () => {
  const resolve = (colours, token) => colours[token] ?? (ALIASES[token] ? resolve(colours, ALIASES[token]) : parseChannels(DEFAULTS[token]));
  const same = { "side-sell": "ask", "side-sell-soft": "ask-soft", "side-sell-fill": "sell", "side-sell-hover": "sell-hover", "side-sell-press": "sell-press", "side-sell-ink": "sell-ink", "candle-down": "ask", "wick-down": "ask", "obi-ask": "obi-ask" };
  const looks = [["default", {}], ...PALETTES.map((p) => [p.id, coloursOf(p.theme).colours])];
  for (const [id, colours] of looks) {
    for (const [token, was] of Object.entries(same)) {
      const now = resolve(colours, token).join(",");
      const then = resolve(colours, was).join(",");
      // candles and the imbalance bar already had tokens of their own: they are held to what the file says (unchanged files: v123 example test)
      if (token === "obi-ask" || token.startsWith("candle") || token.startsWith("wick")) continue;
      assert.equal(now, then, `${id}: ${token} is ${was}`);
    }
  }
  // KERF Night: a sale is red, as a loss is (owner 21.12)
  const night = coloursOf(PALETTES.find((p) => p.id === "kerf-night").theme).colours;
  assert.equal(resolve(night, "side-sell").join(","), "255,92,92");
  assert.equal(resolve(night, "ask").join(","), "255,92,92");
  assert.equal(resolve(night, "candle-down").join(","), "255,92,92");
  assert.equal(resolve(night, "sell").join(","), "255,92,92", "FLATTEN ALL and the red buttons stay red");
  assert.equal(resolve(night, "side-sell-fill").join(","), "255,92,92", "the ticket's SELL is the sale's colour");
});

test("no palette leans on the main theme: every colour but the shadow, which is black in all of them, is its own, so new numbers in tokens.css change no other theme", () => {
  const alias = new Set(Object.keys(ALIASES));
  for (const palette of PALETTES) {
    const { vars } = planTheme(palette.theme, 1);
    assert.deepEqual(Object.keys(DEFAULTS).filter((token) => !alias.has(token) && !(`--k-${token}` in vars)), ["shadow"], palette.id);
  }
});
