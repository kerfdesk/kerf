// The design tokens (src/theme): tokens.css is the source, defaults.ts its copy for code with no page, tailwind.config.js makes a class of every token,
// theme.ts is the door canvases and charts read them through. And the codemod that moves literals into tokens (scripts/tokenize-colors.mjs).

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import tailwind from "../tailwind.config.js";
import { DEFAULTS } from "../src/theme/defaults.ts";
import { theme } from "../src/theme/theme.ts";
import { FOLDS, tokenMap, transformSource } from "../scripts/tokenize-colors.mjs";

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const css = readFileSync(path.join(UI, "src/theme/tokens.css"), "utf8");

/** The tokens of tokens.css: name -> { value: "R G B" | null, alias: name | null, hexNote: "#rrggbb" | null }. */
function parseTokens(text) {
  const out = new Map();
  for (const m of text.matchAll(/--k-([a-z0-9-]+)\s*:\s*([^;]+);\s*(?:\/\*\s*(#[0-9a-fA-F]{6})\b)?/g)) {
    const value = m[2].trim();
    const alias = value.match(/^var\(--k-([a-z0-9-]+)\)$/);
    out.set(m[1], { value: alias ? null : value, alias: alias ? alias[1] : null, hexNote: m[3] ?? null });
  }
  return out;
}
const tokens = parseTokens(css.replace(/\/\*(?!\s*#)[\s\S]*?\*\//g, ""));
const resolve = (name) => {
  const t = tokens.get(name);
  return t.alias ? resolve(t.alias) : t.value;
};

test("tokens.css: every token is three channels (or an alias of one that exists), and its hex note says what its channels are", () => {
  assert.ok(tokens.size >= 90, `the design has its tokens (${tokens.size})`);
  for (const [name, t] of tokens) {
    if (t.alias) assert.ok(tokens.has(t.alias), `--k-${name} follows --k-${t.alias}, which is not a token`);
    else {
      assert.match(t.value, /^\d{1,3}, \d{1,3}, \d{1,3}$/, `--k-${name} is "R, G, B"`);
      assert.ok(t.value.split(", ").every((n) => Number(n) <= 255), `--k-${name} is in 0..255`);
    }
    if (t.hexNote) {
      const hex = resolve(name).split(", ").map((n) => Number(n).toString(16).padStart(2, "0")).join("");
      assert.equal(t.hexNote.toLowerCase(), `#${hex}`, `the note of --k-${name} says ${t.hexNote}, its channels are #${hex}`);
    }
  }
  // two tokens with one value are one token and an alias: a value that is meant twice is said once
  const seen = new Map();
  for (const [name, t] of tokens) {
    if (t.alias) continue;
    assert.ok(!seen.has(t.value), `--k-${name} and --k-${seen.get(t.value)} are both ${t.value}: make one an alias of the other`);
    seen.set(t.value, name);
  }
});

test("defaults.ts holds the value of every token of tokens.css, aliases resolved (tokens.css is the source: change both)", () => {
  const names = [...tokens.keys()].sort();
  assert.deepEqual(Object.keys(DEFAULTS).sort(), names, "the same tokens");
  for (const name of names) assert.equal(DEFAULTS[name], resolve(name), `${name}: defaults.ts has ${DEFAULTS[name]}, tokens.css ${resolve(name)}`);
});

test("tailwind.config.js: every token is a colour class with the opacity modifiers working, and Tailwind's own palette is off", () => {
  const colors = tailwind.theme.colors;
  for (const name of tokens.keys()) assert.equal(colors[name], `rgba(var(--k-${name}), <alpha-value>)`, `${name} is a colour class`);
  // the class names the desk was written with
  for (const name of ["ink-950", "ink-850", "ink-800", "canvas", "panel", "elevated", "input", "line", "line-strong", "fg", "fg-strong", "fg-dim", "fg-faint", "bid", "ask", "ask-soft", "buy", "buy-hover", "buy-press", "buy-ink", "sell", "sell-hover", "sell-press", "sell-ink", "lime", "amber", "accent", "accent-soft", "sky", "link-blue", "link-lime", "link-amber", "link-violet"]) assert.ok(colors[name], `the class ${name} exists`);
  assert.equal(colors["ink-950"], colors.canvas);
  assert.equal(colors["ink-850"], colors.panel);
  for (const gone of ["white", "black", "slate", "red", "emerald"]) assert.equal(colors[gone], undefined, `${gone}: Tailwind's own palette is not there`);
  assert.equal(colors.transparent, "transparent");
});

test("theme.ts: with no page the defaults answer, in the forms the old literals had", () => {
  assert.equal(theme.color("bid"), "#21c392");
  assert.equal(theme.color("candle-up"), "#21c392", "an alias is the token it follows");
  assert.equal(theme.channels("ask"), "236,97,107");
  assert.equal(theme.rgba("bid", 0.55), "rgba(33,195,146,0.55)");
  assert.equal(theme.rgba("ask", (0.1 + 0.5 * 0.5).toFixed(3)), "rgba(236,97,107,0.350)");
  assert.equal(theme.css("bid"), "rgb(var(--k-bid))");
  assert.equal(theme.css("bid", 0.2), "rgba(var(--k-bid), 0.2)");
  assert.equal(theme.clear, "rgba(0,0,0,0)");
  assert.equal(theme.withChannels("1,2,3"), "rgb(1,2,3)");
  assert.equal(theme.withChannels("1,2,3", 0.5), "rgba(1,2,3,0.5)");
  assert.equal(theme.withAlpha("#c9aa7c", 0.7), "rgba(201,170,124,0.7)");
  assert.equal(theme.withAlpha("red", 0.7), "red", "what is not #rrggbb is left alone");
});

test("theme.ts: the page's variables answer, a change is read after theme.changed(), and every listener, memo and palette follows", () => {
  const vars = { "--k-bid": " 1, 2, 3", "--k-ask": "nonsense" };
  globalThis.document = { documentElement: {} };
  globalThis.getComputedStyle = () => ({ getPropertyValue: (name) => vars[name] ?? "" });
  try {
    theme.changed();
    assert.equal(theme.color("bid"), "#010203", "read from :root");
    assert.equal(theme.color("ask"), "#ec616b", "a value that is not a colour is the default");
    assert.equal(theme.color("fg"), "#f3f5f6", "a variable that is not set is the default");
    const shades = theme.memo(() => [theme.color("bid"), theme.rgba("bid", 1)]);
    const look = theme.palette({ up: "bid", down: "ask" });
    assert.deepEqual(shades(), ["#010203", "rgba(1,2,3,1)"]);
    let heard = 0;
    const stop = theme.onChange(() => (heard += 1));
    // a variable set on :root is not seen until the change is announced (the read is cached)...
    vars["--k-bid"] = "10, 20, 30";
    assert.equal(theme.color("bid"), "#010203");
    assert.equal(look.up, "#010203");
    const before = theme.version();
    theme.changed();
    // ... then everything that reads it does
    assert.equal(heard, 1);
    assert.equal(theme.version(), before + 1);
    assert.equal(theme.color("bid"), "#0a141e");
    assert.equal(look.up, "#0a141e", "a palette's property reads when it is asked");
    assert.deepEqual(shades(), ["#0a141e", "rgba(10,20,30,1)"], "a memo is made again after a change");
    stop();
    theme.changed();
    assert.equal(heard, 1, "a listener that was stopped is not called");
    // one that throws does not keep the others from hearing
    const quiet = console.warn;
    console.warn = () => {};
    let after = 0;
    const offBad = theme.onChange(() => {
      throw new Error("a drawing that fails");
    });
    const offGood = theme.onChange(() => (after += 1));
    theme.changed();
    console.warn = quiet;
    offBad();
    offGood();
    assert.equal(after, 1);
  } finally {
    delete globalThis.document;
    delete globalThis.getComputedStyle;
    theme.changed();
  }
  assert.equal(theme.color("bid"), "#21c392");
});

test("the codemod: a literal becomes the token of its value, where it stands decides how, and a second run changes nothing", () => {
  const map = tokenMap(css);
  const run = (file, text) => transformSource(file, text, { map });
  // a whole string, a template with an alpha expression, a class, an arbitrary value, a JSX attribute
  const ts = run("src/x.ts", 'import { a } from "./a.ts";\nexport const f = (x: number) => [`rgba(33,195,146,${x})`, "#ec616b", "rgba(112,118,127,0.22)", "rgba(0,0,0,0)", "bg-[#211e18] text-[#dec8a0]", "shadow-[inset_3px_0_0_#b6bbc1]", "shadow-[0_8px_24px_rgba(0,0,0,0.6)]"];\n');
  assert.ok(ts.changed);
  assert.match(ts.text, /theme\.rgba\("bid", x\)/);
  assert.match(ts.text, /theme\.color\("ask"\)/);
  assert.match(ts.text, /theme\.rgba\("ink-500", 0\.22\)/);
  assert.match(ts.text, /theme\.clear/);
  assert.match(ts.text, /bg-warn-bg text-warn-ink/);
  assert.match(ts.text, /shadow-\[inset_3px_0_0_rgb\(var\(--k-fg-dim\)\)\]/);
  assert.match(ts.text, /shadow-\[0_8px_24px_rgba\(var\(--k-shadow\),0\.6\)\]/);
  assert.match(ts.text, /import \{ theme \} from "\.\/theme\/theme\.ts";/, "the import is added, with the extension this file's own imports carry");
  assert.equal(run("src/x.ts", ts.text).changed, false, "idempotent");
  const tsx = run("src/components/Y.tsx", 'import { b } from "../b";\nexport const Y = () => <path fill="#21c392" d="M0" />;\n');
  assert.match(tsx.text, /fill=\{theme\.color\("bid"\)\}/);
  assert.match(tsx.text, /import \{ theme \} from "\.\.\/theme\/theme";/, "an extensionless file gets an extensionless import");
  assert.equal(tsx.react, true, "a component that reads in render is named");
  // a stylesheet
  const sheet = run("src/z.css", ".a { color: #f58d95; box-shadow: 0 0 0 2px rgba(182, 187, 193, 0.22); }\n.b { @apply border-[#d8ff6e] bg-[#393e45]/50; }\n/* #21c392 in a comment */\n");
  assert.match(sheet.text, /color: rgb\(var\(--k-ask-soft\)\)/);
  assert.match(sheet.text, /rgba\(var\(--k-fg-dim\), 0\.22\)/);
  assert.match(sheet.text, /@apply border-lime-hover bg-ink-650\/50;/);
  assert.match(sheet.text, /\/\* #21c392 in a comment \*\//, "a comment is left alone");
  // what it cannot place is said, not guessed
  const odd = run("src/w.ts", 'export const g = () => "#123456";\nexport const h = "x:#21c392;y";\n');
  assert.equal(odd.manual.length, 2);
  assert.match(odd.manual[0], /#123456 \(no token has this value\)/);
  // a module-level read is named
  assert.equal(run("src/m.ts", 'export const COLORS = { up: "#21c392" };\n').modulelevel.length, 1);
  // every fold names a token that exists
  for (const [key, fold] of Object.entries(FOLDS)) assert.ok(tokens.has(fold.token), `the fold of ${key} goes to ${fold.token}`);
});
