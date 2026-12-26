// A theme on the page, with no browser: what the plan of a theme file says (colours as channels, fonts quoted by the page, sizes kept in range, the one
// URL a fixed route), that a hostile value on the wire cannot become CSS text, what the contrast guard says and when the kill switches keep their own
// colours, that a message replaces the theme instead of patching it, and that the page's own tables (aliases, font stacks, the guard's colours in
// index.css) stay equal to the files they copy. The browser half is v123-theme-page.test.mjs.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import tailwind from "../tailwind.config.js";
import { FOLDS, tokenMap, transformSource } from "../scripts/tokenize-colors.mjs";
import { DEFAULT_SANS, applyPlan, familyValue, forgetApplied, planTheme } from "../src/theme/apply.ts";
import { ALIASES, DEFAULTS } from "../src/theme/defaults.ts";
import { chartToken, coloursOf, isToken } from "../src/theme/tokenKeys.ts";
import { readAnswer, receiveTheme, normalize, themeState } from "../src/theme/themeStore.ts";
import { theme } from "../src/theme/theme.ts";
import { layoutOf } from "../src/workspaceLayout.ts";
import { presetWorkspace, viewportClass } from "../src/workspaceTree.ts";

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tokensCss = readFileSync(path.join(UI, "src/theme/tokens.css"), "utf8");
const indexCss = readFileSync(path.join(UI, "src/index.css"), "utf8");

const plan = (file, rev = 7) => planTheme(file, rev);
const varOf = (p, token) => p.vars[`--k-${token}`];

test("colours: a token by its name is three channels, a [chart] key by its short name, and a name the desk does not have is said and left out", () => {
  const p = plan({ colors: { bid: "#A6E3A1", "ask-bg": "#abc", hotpink: "#ff69b4", "fg-faint": "#102030" }, chart: { up: "#010203", grid: "#0a0b0c", "wick-down": "#f3f5f6", nope: "#000000" } });
  assert.equal(varOf(p, "bid"), "166, 227, 161", "case and form do not matter");
  assert.equal(varOf(p, "ask-bg"), "170, 187, 204", "#rgb is doubled");
  assert.equal(varOf(p, "candle-up"), "1, 2, 3", "[chart] up is candle-up");
  assert.equal(varOf(p, "chart-grid"), "10, 11, 12", "[chart] grid is chart-grid");
  assert.equal(varOf(p, "wick-down"), "243, 245, 246");
  assert.equal(p.vars["--k-hotpink"], undefined);
  assert.equal(p.vars["--k-nope"], undefined);
  const said = p.notes.filter((n) => /no colour of that name/.test(n.text)).map((n) => n.key);
  assert.deepEqual(said.sort(), ["chart.nope", "colors.hotpink"]);
  // every variable the plan makes is a token the desk has (the strengths of the ladder's bars are numbers, not colours)
  for (const name of Object.keys(p.vars)) if (name.startsWith("--k-") && /^--k-[a-z0-9-]+$/.test(name) && !/^--k-(font|weight|size|fs|radius|gap|border|bg|vol-bar|depth-bar)/.test(name)) assert.ok(isToken(name.slice(4)), name);
  assert.equal(chartToken("up"), "candle-up");
  assert.equal(chartToken("bid"), null, "[chart] holds chart colours: bid is [colors]'s");
});

test("a colour with an alpha is used as its colour and said: a token is three channels", () => {
  const p = plan({ colors: { panel: "#1e1e2e80" } });
  assert.equal(varOf(p, "panel"), "30, 30, 46");
  assert.ok(p.notes.some((n) => n.key === "colors.panel" && /transparency/.test(n.text)));
  assert.deepEqual(coloursOf({ colors: { panel: "#1e1e2e80" } }).translucent, ["panel"]);
});

test("fonts: the page quotes every name that is not a generic word, appends the desk's own stack, drops what is not a plain name, and takes weights from the fixed set", () => {
  const p = plan({ fonts: { numbers: { family: ["JetBrains Mono", "monospace"], size_px: 12.5, weight: 500 }, labels: { family: ["Segoe UI", "system-ui"], size_px: 11 }, headings: { weight: 700, size_px: 14, family: ['x"; } body { display: none', "Fira Sans"] } } });
  assert.equal(p.vars["--k-font-numbers"], '"JetBrains Mono", monospace, Inter, "Segoe UI", system-ui, -apple-system, sans-serif');
  assert.equal(p.vars["--k-font-labels"], '"Segoe UI", system-ui, Inter, -apple-system, sans-serif');
  assert.equal(p.vars["--k-font-headings"], '"Fira Sans", Inter, "Segoe UI", system-ui, -apple-system, sans-serif', "the hostile name is dropped, the plain one is kept");
  assert.equal(p.vars["--k-weight-numbers"], "500");
  assert.equal(p.vars["--k-weight-headings"], "700");
  assert.equal(p.vars["--k-size-headings"], "14px");
  assert.equal(p.vars["--k-fs-numbers"], String(Math.round((12.5 / 13) * 1000) / 1000));
  assert.equal(p.vars["--k-fs-labels"], String(Math.round((11 / 12) * 1000) / 1000));
  assert.equal(p.attrs["data-f-numbers"], "1");
  assert.equal(p.attrs["data-w-headings"], "1");
  assert.equal(p.attrs["data-s-headings"], "1");
  // a weight outside the set and a family with nothing usable change nothing and say so
  const q = plan({ fonts: { numbers: { family: ["a;b", "x{y}", "url(x)"], weight: 450 } } });
  assert.equal(q.vars["--k-font-numbers"], undefined);
  assert.equal(q.vars["--k-weight-numbers"], undefined);
  assert.ok(q.notes.some((n) => n.key === "fonts.numbers.family"));
  assert.equal(familyValue(["Ünïcode Sans", "日本語 Font"], DEFAULT_SANS), '"Ünïcode Sans", "日本語 Font", Inter, "Segoe UI", system-ui, -apple-system, sans-serif', "letters of any script are plain names");
  assert.equal(familyValue("JetBrains Mono", DEFAULT_SANS), null, "a family is a list");
});

test("sizes and gaps are kept in the range the desk is made for, and the change is said", () => {
  const p = plan({ fonts: { numbers: { size_px: 9 }, labels: { size_px: 20 }, headings: { size_px: 20 } }, shape: { gap_px: 0, radius_card_px: 10, radius_control_px: 0 } });
  assert.equal(p.vars["--k-fs-numbers"], "0.8", "9 px of 12 is under the smallest scale");
  assert.equal(p.vars["--k-fs-labels"], "1.25", "20 px of 11 is over the largest");
  assert.equal(p.vars["--k-size-headings"], "18px");
  assert.equal(p.vars["--k-gap"], "2px");
  assert.equal(p.gap, 2, "the layout arithmetic gets the same gap");
  assert.equal(p.vars["--k-radius-card"], "10px");
  assert.equal(p.vars["--k-radius-ctl"], "0px");
  for (const key of ["fonts.numbers.size_px", "fonts.labels.size_px", "fonts.headings.size_px", "shape.gap_px"]) assert.ok(p.notes.some((n) => n.key === key), `${key} is said`);
  assert.equal(plan({}).gap, 6, "no theme: the desk's own gap");
});

test("borders, the background picture and the effects", () => {
  const p = plan({ borders: { width_px: 2, color: "#313244", gradient: ["#313244", "#45475a"] }, background: { image: "wall.png", dim: 0.4, blur_px: 8 }, panels: { opacity: 0.8 }, effects: { animations: false, price_flash: false } }, 1765320000123);
  assert.equal(p.vars["--k-border-width"], "2px");
  assert.equal(p.vars["--k-border-color"], "49, 50, 68");
  assert.equal(p.vars["--k-border-from"], "49, 50, 68");
  assert.equal(p.vars["--k-border-to"], "69, 71, 90");
  assert.equal(p.vars["--k-bg-image"], 'url("/api/theme/background?v=1765320000123")', "the one URL: the fixed route and the revision, never the name");
  assert.equal(p.vars["--k-bg-dim"], "0.4");
  assert.equal(p.attrs["data-bg"], "1");
  assert.equal(p.attrs["data-motion"], "off");
  assert.equal(p.attrs["data-flash"], "off");
  // a gradient border is an opaque layer of the panel: the opacity is not drawn with it, and the blur has nothing to see through, and both are said
  assert.equal(p.effects, null);
  assert.equal(p.vars["--k-panel-opacity"], undefined);
  assert.ok(p.notes.some((n) => n.key === "panels.opacity" && /not applied together with borders\.gradient/.test(n.text)));
  assert.ok(p.notes.some((n) => n.key === "background.blur_px" && /does nothing while the panels are opaque/.test(n.text)));
  // no image named: no background; a name that is no plain one is never read
  assert.equal(plan({ background: { dim: 0.5 } }).attrs["data-bg"], undefined);
  const odd = plan({ background: { image: '");} body{background:url(//evil)' } }, 5);
  assert.equal(odd.vars["--k-bg-image"], 'url("/api/theme/background?v=5")');
  assert.equal(plan({ background: { image: "a.png" } }, -1).attrs["data-bg"], undefined, "a revision that is no whole number takes no URL");
  assert.equal(plan({ background: { image: "a.png" } }, 1.5).attrs["data-bg"], undefined);
});

test("panel opacity and the blur behind the panels: off unless the file sets them, applied as numbers, kept to their bounds, and said where they could not be drawn", () => {
  // nothing asked, nothing applied
  for (const file of [{}, { panels: {} }, { panels: { opacity: 1 } }, { background: { image: "a.png", dim: 0.2 } }, { panels: { opacity: 1 }, background: { image: "a.png", blur_px: 0 } }]) {
    const p = plan(file);
    assert.equal(p.effects, null, JSON.stringify(file));
    for (const name of ["--k-panel-opacity", "--k-panel-blur"]) assert.equal(p.vars[name], undefined, `${name} ${JSON.stringify(file)}`);
    for (const name of ["data-panel-opacity", "data-panel-blur"]) assert.equal(p.attrs[name], undefined);
  }
  assert.deepEqual(plan({ panels: { opacity: 1 } }).notes, [], "an opaque panel asks for nothing and is told nothing");
  // opacity alone: the panels are translucent, there is no blur
  const opaque = plan({ panels: { opacity: 0.8 } });
  assert.equal(opaque.vars["--k-panel-opacity"], "0.8");
  assert.equal(opaque.attrs["data-panel-opacity"], "1");
  assert.equal(opaque.vars["--k-panel-blur"], undefined);
  assert.equal(opaque.attrs["data-panel-blur"], undefined);
  assert.deepEqual(opaque.effects, { opacity: 0.8, blur: 0 });
  assert.deepEqual(opaque.notes, []);
  // opacity and a picture and a blur: all three drawn
  const full = plan({ panels: { opacity: 0.72 }, background: { image: "wall.png", dim: 0.3, blur_px: 12 } });
  assert.equal(full.vars["--k-panel-opacity"], "0.72");
  assert.equal(full.vars["--k-panel-blur"], "12px");
  assert.equal(full.attrs["data-panel-blur"], "1");
  assert.deepEqual(full.effects, { opacity: 0.72, blur: 12 });
  assert.deepEqual(full.notes, []);
  // a blur needs something to see through (opacity below 1) and something to blur (a picture): said, and not drawn
  const noOpacity = plan({ background: { image: "wall.png", blur_px: 8 } });
  assert.equal(noOpacity.effects, null);
  assert.equal(noOpacity.vars["--k-panel-blur"], undefined);
  assert.ok(noOpacity.notes.some((n) => n.key === "background.blur_px" && /set panels\.opacity below 1/.test(n.text)));
  const noPicture = plan({ panels: { opacity: 0.8 }, background: { blur_px: 8 } });
  assert.equal(noPicture.vars["--k-panel-opacity"], "0.8", "the translucency stands");
  assert.equal(noPicture.vars["--k-panel-blur"], undefined);
  assert.ok(noPicture.notes.some((n) => n.key === "background.blur_px" && /has no background\.image/.test(n.text)));
  // bounds: the page does not trust the core's validation
  const low = plan({ panels: { opacity: 0.2 } });
  assert.equal(low.vars["--k-panel-opacity"], "0.5");
  assert.ok(low.notes.some((n) => n.key === "panels.opacity" && /shown as 0\.5/.test(n.text)));
  assert.equal(plan({ panels: { opacity: 0.8 }, background: { image: "w.png", blur_px: 99 } }).vars["--k-panel-blur"], "24px");
  assert.equal(plan({ panels: { opacity: 1.5 } }).effects, null, "above 1 is opaque");
  // a value that is not a number is not read at all
  for (const bad of ["0.5; x", "50%", NaN, Infinity, null, [0.5], { v: 0.5 }]) assert.equal(plan({ panels: { opacity: bad } }).effects, null, String(bad));
  assert.equal(plan({ panels: { opacity: 0.8 }, background: { image: "w.png", blur_px: "8px" } }).vars["--k-panel-blur"], undefined);
  // the page may leave the effects out (the frame-rate guard did): nothing is set, and no note says they were not applied
  const left = planTheme({ panels: { opacity: 0.8 }, background: { image: "w.png", blur_px: 12 } }, 3, { effects: false });
  assert.equal(left.effects, null);
  assert.deepEqual(Object.keys(left.vars).sort(), ["--k-bg-dim", "--k-bg-image"]);
  assert.deepEqual(left.notes, []);
  // and the stylesheet reads exactly these names, on the panels that have a background of their own
  for (const needle of [/:root\[data-panel-opacity\] \.panel:not\(\[data-ws-body\] > \.panel, \[data-ws-body\] > \[data-ws-solo\] > \.panel\) \{\s*background-color: rgba\(var\(--k-panel\), var\(--k-panel-opacity\)\);/, /:root\[data-panel-blur\] \.panel:not\([^)]*\) \{[^}]*backdrop-filter: blur\(var\(--k-panel-blur\)\);/, /:root\[data-bg\] :is\(\[data-cockpit-root\], \[data-popout\]\) \{\s*background-color: transparent;/]) assert.match(indexCss, needle);
});

test("a hostile theme on the wire cannot become CSS text: every value is a validated number, channels, a quoted plain name or the fixed URL", () => {
  const hostile = {
    name: "</style><script>alert(1)</script>",
    colors: { bid: "red; background: url(//evil)", ask: "#ff0000; } body { display: none", fg: ["#fff"], "x y": "#fff", "__proto__": "#fff", panel: { toString: "#fff" }, canvas: 7 },
    chart: { up: "#12345g", down: "rgb(0,0,0)" },
    fonts: { numbers: { family: ["a\nb", 'x"y', "@import url(//evil)", "Safe Name", "</style>"], size_px: "12; color: red", weight: "700" }, labels: { size_px: Infinity }, headings: { family: "Arial" } },
    shape: { radius_card_px: "4px; x", gap_px: NaN, radius_control_px: -3 },
    borders: { width_px: "1px solid red", color: "javascript:alert(1)", gradient: ["#000", "x"] },
    background: { image: "javascript:alert(1)", dim: "0.5; x", blur_px: "8px" },
    effects: { animations: "false", price_flash: 0 },
    "__proto__": { polluted: true },
  };
  const p = plan(hostile, 3);
  // names are the fixed ones
  const names = Object.keys(p.vars);
  for (const name of names) assert.match(name, /^--k-[a-z0-9-]+$/, name);
  assert.deepEqual(Object.keys(p.attrs).filter((n) => !/^data-[a-z-]+$/.test(n)), []);
  for (const [name, value] of Object.entries(p.vars)) {
    if (name === "--k-bg-image") continue;
    assert.doesNotMatch(value, /[;{}<>\\\n\r@]|url\(|expression|javascript/i, `${name}: ${value}`);
  }
  for (const value of Object.values(p.attrs)) assert.match(value, /^(?:1|off)$/);
  // the one value that may hold a URL is the fixed one
  assert.equal(p.vars["--k-bg-image"], 'url("/api/theme/background?v=3")', "a hostile image name is never read: the picture is the route's, whatever the name says");
  // what survived: the safe name of the family list, in quotes
  assert.equal(p.vars["--k-font-numbers"], '"Safe Name", Inter, "Segoe UI", system-ui, -apple-system, sans-serif');
  assert.equal(p.vars["--k-font-headings"], undefined);
  assert.equal(Object.prototype.polluted, undefined);
  // and no colour came out of a string that is not one
  assert.equal(varOf(p, "bid"), undefined);
  assert.equal(varOf(p, "ask"), undefined);
  assert.equal(varOf(p, "candle-up"), undefined);
});

test("the contrast guard: the theme is applied, a pair under 3:1 is named, bid and ask that look alike are said, and kill switches whose words fail keep the desk's colours", () => {
  const plain = plan({ colors: { fg: "#cdd6f4", "fg-faint": "#a6adc8", panel: "#1e1e2e", canvas: "#11111b", elevated: "#252637", input: "#181825" } });
  assert.deepEqual(plain.notes, [], "a readable theme has nothing to say");
  const faint = plan({ colors: { "fg-faint": "#1f2430", panel: "#1e1e2e", canvas: "#11111b" } });
  assert.equal(varOf(faint, "fg-faint"), "31, 36, 48", "the theme is applied all the same");
  assert.ok(faint.notes.some((n) => /^fg-faint on (canvas|panel|elevated|input): [\d.]+:1 \(3:1 needed\)/.test(n.text)), JSON.stringify(faint.notes));
  const alike = plan({ colors: { bid: "#a6e3a1", ask: "#a8e4a3" } });
  assert.ok(alike.notes.some((n) => /bid and ask look alike/.test(n.text)));
  // the words of FLATTEN ALL (sell-ink on sell): the desk's own red goes back on every red button
  const red = plan({ colors: { sell: "#a6e3a1", "sell-hover": "#a6e3a1", "sell-press": "#a6e3a1", "sell-ink": "#b0e8ab" } });
  for (const token of ["sell", "sell-hover", "sell-press", "sell-ink"]) assert.equal(varOf(red, token), DEFAULTS[token], `${token}: the desk's own`);
  assert.ok(red.notes.some((n) => n.key === "sell" && /FLATTEN ALL and the other red buttons keep the desk's own red/.test(n.text)));
  assert.equal(red.attrs["data-kill-safe"], undefined, "CANCEL ALL reads: no scoped fallback");
  // the words of CANCEL ALL (fg-strong on ink-700): the desk's own colours on the kill switches, for them alone
  const cancel = plan({ colors: { "fg-strong": "#101010", "ink-700": "#101010" } });
  assert.equal(cancel.attrs["data-kill-safe"], "1");
  assert.equal(varOf(cancel, "ink-700"), "16, 16, 16", "the theme keeps its colour everywhere else");
  assert.ok(cancel.notes.some((n) => n.key === "kill" && /CANCEL ALL keeps the desk's own colours/.test(n.text)));
  assert.equal(plan({ colors: { sell: "#c83642", "sell-ink": "#f3f5f6" } }).vars["--k-sell"], "200, 54, 66");
  assert.equal(plan({}).attrs["data-kill-safe"], undefined, "the default look needs no guard");
});

test("index.css: the guard's colours for the kill switches are the desk's own, as tokens.css has them", () => {
  const block = /:root\[data-kill-safe\] \[data-kill-switches\] \{([^}]*)\}/.exec(indexCss);
  assert.ok(block, "the block is there");
  const declared = [...block[1].matchAll(/--k-([a-z0-9-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]);
  assert.deepEqual(declared.map(([name]) => name).sort(), ["ctl", "fg-strong", "ink-550", "ink-600", "ink-650", "ink-700"]);
  for (const [name, value] of declared) assert.equal(value, DEFAULTS[name], `${name} in the guard is ${value}, the desk's own is ${DEFAULTS[name]}`);
});

test("a message replaces the theme: a key that is not in the new one goes back to the default, and a same message again changes nothing", () => {
  const set = new Map();
  const attrs = new Map();
  const root = {
    style: { setProperty: (n, v) => set.set(n, v), removeProperty: (n) => set.delete(n) },
    setAttribute: (n, v) => attrs.set(n, v),
    removeAttribute: (n) => attrs.delete(n),
  };
  forgetApplied();
  let repaints = 0;
  const stop = theme.onChange(() => (repaints += 1));
  applyPlan(plan({ colors: { bid: "#ff00ff", ask: "#00ff00" }, effects: { animations: false } }), root);
  assert.equal(set.get("--k-bid"), "255, 0, 255");
  assert.equal(attrs.get("data-motion"), "off");
  applyPlan(plan({ colors: { bid: "#0000ff" } }), root);
  assert.equal(set.get("--k-bid"), "0, 0, 255");
  assert.equal(set.has("--k-ask"), false, "ask was not in the second theme: it is the default again");
  assert.equal(attrs.has("data-motion"), false);
  applyPlan(plan({}), root);
  assert.equal(set.size, 0, "an empty theme is the default look");
  assert.equal(repaints, 3, "every theme repaints the charts");
  stop();
});

test("receiveTheme: only a theme message counts, a bad problem line is dropped, the same content twice repaints once, and an answer that is no JSON leaves the desk as it was", async () => {
  assert.equal(themeState.get().supported, false, "nothing arrived yet");
  assert.equal(receiveTheme({ ok: true }), false);
  assert.equal(receiveTheme("<!doctype html>"), false);
  assert.equal(receiveTheme(null), false);
  assert.equal(themeState.get().supported, false);
  assert.equal(await readAnswer(() => Promise.reject(new SyntaxError("Unexpected token <"))), false, "an older core answers its HTML page");
  assert.equal(await readAnswer(() => Promise.resolve({ some: "other json" })), false);
  assert.equal(themeState.get().supported, false);

  const message = {
    t: "theme",
    theme: { name: "Night" },
    problems: [{ level: "error", line: 7, key: "colors.bid", value: "sal\u202emon", why: "a colour is #rgb, #rrggbb or #rrggbbaa in quotes" }, "not a problem", { level: "banana", key: 5, why: null, line: -3 }],
    file: "C:\\Users\\me\\kerf-theme.toml",
    source: "file",
    rev: 12,
  };
  let repaints = 0;
  const stop = theme.onChange(() => (repaints += 1));
  assert.equal(receiveTheme(message), true);
  const state = themeState.get();
  assert.equal(state.supported, true);
  assert.equal(state.data.problems.length, 2, "what is no problem is dropped");
  assert.equal(state.data.problems[0].value, "salmon", "a bidi mark is taken out of a value for display");
  assert.equal(state.data.problems[1].level, "warning", "an unknown level is the milder one");
  assert.equal(state.data.problems[1].line, undefined);
  assert.equal(state.data.source, "file");
  assert.equal(repaints, 1);
  assert.equal(receiveTheme({ ...message }), true);
  assert.equal(repaints, 1, "the core says the same again after every hello: nothing is drawn again");
  assert.equal(receiveTheme({ ...message, rev: 13 }), true);
  assert.equal(repaints, 2, "a new revision is a new message");
  // a theme with no `theme` object is no message; a source that is not one of the two is the default
  assert.equal(normalize({ theme: {}, source: "elsewhere" }).source, "default");
  assert.equal(normalize({ source: "file" }), null);
  stop();
  receiveTheme({ theme: {}, problems: [], file: "", source: "default", rev: 14 });
});

test("the page's own tables equal the files they copy: aliases (tokens.css), the font stacks (tailwind.config.js), the codemod does not add an import for a comment", () => {
  // aliases: every `--k-name: var(--k-other)` of tokens.css, and no more
  const css = tokensCss.replace(/\/\*[\s\S]*?\*\//g, "");
  const fromCss = Object.fromEntries([...css.matchAll(/--k-([a-z0-9-]+)\s*:\s*var\(--k-([a-z0-9-]+)\)\s*;/g)].map((m) => [m[1], m[2]]));
  assert.deepEqual(ALIASES, fromCss, "defaults.ts ALIASES is what tokens.css says");
  // font stacks: tailwind has them as the fallback of the variable a theme sets
  const mono = tailwind.theme.extend.fontFamily.mono[0];
  const sans = tailwind.theme.extend.fontFamily.sans[0];
  assert.equal(mono, `var(--k-font-numbers, ${DEFAULT_SANS.join(", ")})`);
  assert.equal(sans, `var(--k-font-labels, ${DEFAULT_SANS.join(", ")})`);
  // the text scale: each size is the role's size of index.css (--k-t-<role>, with the page's step) times the variable, and 1 is what the default look has
  for (const [name, [size, line]] of Object.entries(tailwind.theme.fontSize)) {
    assert.equal(size, `calc(var(--k-t-${name}) * var(--k-fs, 1))`, name);
    assert.equal(line, `calc(var(--k-lh-${name}) * var(--k-fs, 1))`, name);
  }
  assert.equal(tailwind.theme.extend.borderRadius.card, "var(--k-radius-card, 10px)");
  assert.equal(tailwind.theme.extend.borderRadius.ctl, "var(--k-radius-ctl, 7px)");
  // the codemod: a file that only says "kerf-theme.toml" in a comment gets no import of the theme door
  const map = tokenMap(tokensCss);
  const run = transformSource("src/types.ts", '/** where kerf-theme.toml is (it may not exist), for display */\nexport const file = "";\n', { map });
  assert.equal(run.changed, false, "no literal mapped, nothing to import");
  const mapped = transformSource("src/x.ts", 'import { a } from "./a.ts";\nexport const f = "#ec616b";\n', { map });
  assert.match(mapped.text, /import \{ theme \} from/, "a file whose literal was mapped does get it");
  assert.ok(FOLDS);
});

test("the gap between panels: a theme's gap is the one the workspace lays its panels out with, and the default look has the gap it always had", () => {
  const root = presetWorkspace("scalper", viewportClass(768)).root;
  const rects = () => JSON.stringify(layoutOf(root, 1366, 700).stacks);
  const fake = { style: { setProperty() {}, removeProperty() {} }, setAttribute() {}, removeAttribute() {} };
  forgetApplied();
  applyPlan(plan({}), fake);
  const normal = rects();
  applyPlan(plan({ shape: { gap_px: 14 } }), fake);
  assert.notEqual(rects(), normal, "a wider gap moves the panels");
  const wide = layoutOf(root, 1366, 700).stacks;
  const total = Object.values(wide).reduce((sum, r) => sum + r.w * r.h, 0);
  const plain = (applyPlan(plan({}), fake), Object.values(layoutOf(root, 1366, 700).stacks).reduce((sum, r) => sum + r.w * r.h, 0));
  assert.ok(total < plain, "the panels of a theme with a wide gap cover less of the room");
  assert.equal(rects(), normal, "no theme: the same layout as before the theme");
});
