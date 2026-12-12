// The desk's text sizes are roles, not pixels (design review DR-07). A size says what the text IS (a caption, something read, a value that leads, a title, a
// hero figure), tailwind.config.js has exactly those six (`text-caption`, `text-read`, `text-value`, `text-title`, `text-hero-sm`, `text-hero`), and src/index.css
// holds their pixels once (--k-t-*, with --k-fs-step the base of the page's text: 0px = 11, 1px = 12). This test walks ui/src and fails with file:line on:
//   - a Tailwind size class outside the roles (`text-2xs`, `text-xs`, `text-sm`, `text-base`, `text-lg`, `text-xl`...), with or without a variant or an `!`;
//   - an arbitrary size, `text-[13px]`, `text-[0.8rem]`;
//   - a `font-size` with a unit in a stylesheet or in a style string (`font-size: calc(10px * ...)`); `font-size: var(...)` is a theme's value and stands;
//   - a font shorthand or a canvas font with pixels in a string (`font:10px sans-serif`, `"9px " + FONT`), and a numeric `fontSize` (SVG `fontSize={10}`, a chart
//     library's `fontSize: 10`). What a canvas or an SVG draws takes its size from src/typeScale.ts, the one module that may say pixels.
// It also holds src/typeScale.ts to the numbers of index.css, and the config to its six roles. What must stay is listed in ALLOW with the reason; an entry that
// matches nothing any more fails the test too, so the list cannot rot.
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import config from "../tailwind.config.js";

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SRC = path.join(UI, "src");
const ROLES = ["caption", "hero", "hero-sm", "read", "title", "value"];

/** The code that draws text with a size of its own, and why. A file here may say pixels; a Tailwind size class is never allowed. */
const ALLOW = [
  { file: "src/typeScale.ts", why: "the one module that says the roles' pixels (and the charts') to code that draws text: canvases and SVG labels have no class" },
  { file: "src/analytics.ts", why: "the share card is an image of a fixed size (640 px wide, drawn on a canvas and copied or saved as a picture): its text is sized in the picture's pixels, not by the page's base" },
];

const SIZE_CLASS = /(?<![\w-])text-(?:[2-9]?xs|sm|base|lg|[2-9]?xl)(?![\w-])/g;
const ARBITRARY = /(?<![\w-])text-\[\s*(?:length:)?[\d.]+\s*[a-z%]*\s*\]/g;
const CSS_SIZE = /font-size\s*:\s*([^;}"'`]+)/g;
const UNIT = /\d(?:px|rem|em|pt|%)(?![\w-])/;
// a font shorthand or a canvas font: "9px sans-serif", "bold 8.5px ...", '9px "JetBrains Mono"', `font:10px/13px ${FONT}`, "9px " + FONT
const FONT_PX = /(?:font\s*[:=]\s*[`"']?|[`"'](?:(?:bold|italic|[1-9]00)\s+)*|,\s*[`"'])(\d*\.?\d+)px\b(?=\s+["'`]|\s*(?:\/\s*[\d.]+(?:px)?\s*)?(?:\$\{|[A-Z]|sans|mono|serif|system|ui-))/g;

function listFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) out.push(...listFiles(full));
    else if (/\.(ts|tsx|css)$/.test(name)) out.push(full);
  }
  return out;
}
const rel = (file) => path.relative(UI, file).replace(/\\/g, "/");

/** Every piece of text a file says, as [{ text, line, css }]: the strings of a script (a template's text pieces too), the lines of a stylesheet without its comments. */
function pieces(file, source) {
  const out = [];
  if (file.endsWith(".css")) {
    const blank = source.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));
    blank.split("\n").forEach((text, i) => out.push({ text, line: i + 1, css: true }));
    return out;
  }
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const lineOf = (node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
  const visit = (node) => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) out.push({ text: node.text, line: lineOf(node), quoted: node.getText(sf)[0] });
    else if (ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) out.push({ text: `${node.text}\${`, line: lineOf(node), quoted: "`" });
    // a number that is a font size: fontSize={10}, { fontSize: 10 }
    if ((ts.isJsxAttribute(node) || ts.isPropertyAssignment(node)) && node.name.getText(sf) === "fontSize") {
      const value = ts.isJsxAttribute(node) ? (node.initializer && ts.isJsxExpression(node.initializer) ? node.initializer.expression : undefined) : node.initializer;
      if (value && ts.isNumericLiteral(value)) out.push({ text: `fontSize=${value.text}`, line: lineOf(node), numeric: true });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

/** What is wrong in one file: [{ file, line, text, why }]. `pixels` is whether the file may say pixels (src/typeScale.ts, the share card). */
function hitsIn(file, source, pixels = false) {
  const hits = [];
  const add = (line, text, why) => hits.push({ file: rel(file), line, text, why });
  for (const piece of pieces(file, source)) {
    if (piece.numeric) {
      if (!pixels) add(piece.line, piece.text, "a font size in pixels (src/typeScale.ts: CHART_PX)");
      continue;
    }
    for (const m of piece.text.matchAll(SIZE_CLASS)) add(piece.line, m[0], "a size class outside the roles (text-caption, text-read, text-value, text-title, text-hero-sm, text-hero)");
    for (const m of piece.text.matchAll(ARBITRARY)) add(piece.line, m[0], "an arbitrary text size: pick a role");
    if (!pixels) {
      for (const m of piece.text.matchAll(CSS_SIZE)) if (UNIT.test(m[1])) add(piece.line, `font-size:${m[1].trim()}`, "a literal font-size: a role's class, or var(--k-t-<role>)");
      if (!piece.css) for (const m of `${piece.quoted ?? ""}${piece.text}${piece.quoted ?? ""}`.matchAll(FONT_PX)) add(piece.line, m[0], "a font in pixels: src/typeScale.ts (chartFont, CHART_PX)");
      if (piece.css) for (const m of piece.text.matchAll(/(?:^|[;{\s])font\s*:\s*[^;}]*?\d+(?:\.\d+)?(?:px|rem|em)\b/g)) add(piece.line, m[0].trim(), "a font shorthand with a size");
    }
  }
  return hits;
}

test("no text size outside the roles in ui/src: every size is text-caption, -read, -value, -title, -hero-sm or -hero (what is left is listed with its reason)", () => {
  const used = new Set();
  const failures = [];
  for (const file of listFiles(SRC)) {
    const name = rel(file);
    const entry = ALLOW.find((a) => a.file === name);
    for (const hit of hitsIn(file, readFileSync(file, "utf8"), Boolean(entry))) failures.push(`${hit.file}:${hit.line}: ${hit.text}  (${hit.why})`);
    if (entry) used.add(entry);
  }
  assert.deepEqual(failures, [], `text sizes outside the roles (map a size class with the table in design review DR-07, or give a canvas its size in src/typeScale.ts):\n  ${failures.slice(0, 60).join("\n  ")}`);
  assert.deepEqual(ALLOW.filter((a) => !used.has(a)).map((a) => a.file), [], "an allow-list entry names a file that is gone");
});

test("tailwind.config.js has the six roles and no other size: the defaults of Tailwind are replaced, not extended", () => {
  const sizes = config.theme.fontSize;
  assert.ok(sizes, "theme.fontSize replaces Tailwind's own scale (under `extend` the defaults xs, sm, base, lg, xl would stay)");
  assert.deepEqual(Object.keys(sizes).sort(), ROLES);
  assert.equal(config.theme.extend.fontSize, undefined, "no size under extend");
  for (const [role, [size, line]] of Object.entries(sizes)) {
    assert.ok(/--k-t-/.test(size) && /var\(--k-fs, 1\)/.test(size), `${role}: size from --k-t-* and the theme's --k-fs: ${size}`);
    assert.ok(/--k-lh-/.test(line), `${role}: line height from --k-lh-*: ${line}`);
  }
});

test("src/typeScale.ts and src/index.css say the same sizes, and the step is defined once at 0px", () => {
  const css = readFileSync(path.join(SRC, "index.css"), "utf8");
  const scale = readFileSync(path.join(SRC, "typeScale.ts"), "utf8");
  assert.equal([...css.matchAll(/--k-fs-step\s*:/g)].length, 1, "--k-fs-step is defined once in index.css");
  assert.match(css, /--k-fs-step:\s*0px;/, "and defaults to 0px (base 11)");
  // [typeScale.ts key, the role's name in index.css]
  for (const [key, role] of [["caption", "caption"], ["read", "read"], ["value", "value"], ["title", "title"], ["heroSm", "hero-sm"], ["hero", "hero"]]) {
    const rule = new RegExp(`--k-t-${role}\\s*:\\s*(calc\\()?(\\d+)px`).exec(css);
    assert.ok(rule, `--k-t-${role} in index.css`);
    assert.equal(Number(new RegExp(`\\b${key}:\\s*(\\d+)`).exec(scale)?.[1]), Number(rule[2]), `${role}: typeScale.ts has the pixels of index.css`);
    // a caption stays 10 px at every step; every other role is its base plus the step
    assert.equal(Boolean(rule[1]), role !== "caption", `${role} ${role === "caption" ? "does not follow" : "follows"} the step`);
    if (rule[1]) assert.match(css, new RegExp(`--k-t-${role}\\s*:\\s*calc\\(\\d+px \\+ var\\(--k-fs-step\\)\\)`), `${role}: base + step`);
  }
});

test("the detector itself: it finds what the desk had (a size class, an arbitrary size, a literal font-size, a canvas font, an SVG size) and leaves the roles alone", () => {
  const found = (name, source, pixels = false) => hitsIn(path.join(UI, name), source, pixels).map((h) => h.text).sort();
  assert.deepEqual(found("src/a.tsx", 'const a = <span className="text-2xs font-bold hover:text-xs !text-sm sm:text-lg text-[13px]" />;'), ["!text-sm".slice(1), "text-2xs", "text-[13px]", "text-lg", "text-xs"].sort());
  assert.deepEqual(found("src/a.css", ".a { @apply text-base; font-size: 10px; } .b { font-size: calc(10px * var(--k-fs, 1)); font: 11px/16px sans-serif; }"), ["font-size:10px", "font-size:calc(10px * var(--k-fs, 1))", "font: 11px", "text-base"].sort());
  assert.deepEqual(found("src/a.tsx", 'ctx.font = "9px " + FONT; const s = <text fontSize={10} />; const o = { fontSize: 11 }; const c = `font:10px sans-serif;color:red`;'), ['"9px', "font:10px", "fontSize=10", "fontSize=11"].sort());
  // what it leaves alone: the roles, a theme's size, a size by a variable, pixels that are not a font, and the pixel-saying modules
  assert.deepEqual(found("src/a.tsx", 'const a = "text-caption text-read text-value text-title text-hero-sm text-hero hover:text-fg text-left text-center text-ellipsis"; const o = { fontSize: size }; const w = "w-[10px] gap-[8px] padding: 0 9px margin: 4px auto";'), []);
  assert.deepEqual(found("src/a.css", ".a { @apply text-read; font-size: var(--k-size-headings); font-size: inherit; } /* font-size: 10px; text-xs */"), []);
  assert.deepEqual(found("src/typeScale.ts", 'const f = `${px}px ${family}`; const o = { fontSize: 10 }; ctx.font = "9px " + FONT;', true), []);
});
