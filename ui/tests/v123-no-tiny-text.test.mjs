// No text under 10 px in the desk's source (design review DR-07, the cheap part). 67 % of the characters of the lively Clean desk were already 10 px, and
// another 3 % were 8 and 9 px: the ABS chip, MASTER / SUB, the chart credit, the calendar days, the "Smart Maker" line under BUY. The type scale itself
// (the roles, `text-caption` at 10 px and up) is tests/v123-type-roles.test.mjs's; this one keeps the floor under it. This test walks ui/src and fails with
// file:line on a size under 10 px in:
//   - a Tailwind size class with a pixel (or rem) value, `text-[9px]`, `text-[8.5px]`, `text-[0.5rem]`: `text-caption` is 10 px and follows the desk's font scale;
//   - an SVG `fontSize={9}`, a style object's `fontSize: 9`, a stylesheet's `font-size: 9px`;
//   - a CSS font shorthand in a string (`font:9px sans-serif`, `"9px " + FONT`, `FONT.replace(/^10px /, "9px ")`, a font constant of 8.5px).
// A size that must stay is listed in ALLOW with the reason; an entry that no longer matches anything fails the test too, so the list cannot rot.
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SRC = path.join(UI, "src");
const FLOOR = 10;

/** The chart's canvas labels are drawn at a share of the chart's font (SMALL_SCALE 0.9 in chartDesk.ts, the 0.9 of placeMarkouts in chartMarkers.ts) and their boxes are measured at that share. Their sizes are CHART_PX of src/typeScale.ts (the one module that says pixels, tests/v123-type-roles.test.mjs), and the two under the floor are named in the last test of this file. */
const ALLOW = [];

function listFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) out.push(...listFiles(full));
    else if (/\.(ts|tsx|css)$/.test(name)) out.push(full);
  }
  return out;
}

const px = (n) => Number(n);
/** Every size under the floor in one line of source, as the text that says it. */
function tinyIn(line) {
  const found = [];
  for (const m of line.matchAll(/text-\[(\d*\.?\d+)px\]/g)) if (px(m[1]) < FLOOR) found.push(m[0]);
  for (const m of line.matchAll(/text-\[(\d*\.?\d+)rem\]/g)) if (px(m[1]) * 16 < FLOOR) found.push(m[0]);
  for (const m of line.matchAll(/fontSize=\{(\d*\.?\d+)\}/g)) if (px(m[1]) < FLOOR) found.push(m[0]);
  for (const m of line.matchAll(/fontSize:\s*(\d*\.?\d+)\b(?!\s*\*)/g)) if (px(m[1]) < FLOOR) found.push(m[0]);
  for (const m of line.matchAll(/font-size:\s*(\d*\.?\d+)px/g)) if (px(m[1]) < FLOOR) found.push(m[0]);
  // a font shorthand or a font constant: "9px sans-serif", "bold 8.5px ...", '9px "JetBrains Mono"', "9px " + FONT, replace(/^10px /, "9px ")
  for (const m of line.matchAll(/(?:font\s*[:=]\s*[`"']?|[`"'](?:(?:bold|italic|[1-9]00)\s+)*|,\s*[`"'])(\d*\.?\d+)px\b(?=\s*(?:\/\s*[\d.]+(?:px)?\s*)?(?:["'`]|\$\{|[A-Za-z]|sans|mono|ui-))/g)) if (px(m[1]) < FLOOR) found.push(m[0]);
  return found;
}

test("no text under 10 px in ui/src: every size class, SVG font size and canvas font is the 10 px step or more (what is left is listed with its reason)", () => {
  const hits = [];
  for (const file of listFiles(SRC)) {
    const rel = path.relative(UI, file).replace(/\\/g, "/");
    readFileSync(file, "utf8")
      .split(/\r?\n/)
      .forEach((line, i) => {
        const trimmed = line.trim();
        if (trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*")) return;
        for (const text of tinyIn(line)) hits.push({ rel, line: i + 1, text, source: line });
      });
  }
  const allowed = ALLOW.map((a) => ({ ...a, used: false }));
  const loose = [];
  for (const hit of hits) {
    const entry = allowed.find((a) => a.file === hit.rel && hit.source.includes(a.has));
    if (entry) entry.used = true;
    else loose.push(`${hit.rel}:${hit.line}: ${hit.text}`);
  }
  assert.deepEqual(loose, [], "text under 10 px (use text-2xs, the 10 px step, or give the size in ALLOW with its reason)");
  assert.deepEqual(allowed.filter((a) => !a.used).map((a) => `${a.file}: ${a.has}`), [], "an entry of ALLOW that matches nothing any more");
});

test("the detector itself: it finds the sizes the desk had (8 and 9 px classes, an SVG size, a canvas font) and leaves 10 px and the scale alone", () => {
  for (const line of ['<span className="text-[9px] font-bold">', '<span className="text-[8.5px]">', "<text fontSize={9} />", "style={{ fontSize: 9 }}", "font-size: 9px;", "chip.style.cssText = `font:9px sans-serif;color:red`", 'ctx.font = "9px " + FONT', "const F = '8.5px \"JetBrains Mono\"'", 'x.replace(/^10px /, "9px ")', '<span className="text-[0.5rem]">']) {
    assert.ok(tinyIn(line).length > 0, `finds: ${line}`);
  }
  for (const line of ['<span className="text-2xs text-[10px] text-[11px]">', "<text fontSize={10} />", "style={{ fontSize: 11 }}", "font:10px/13px mono", 'const FONT = \'10px "JetBrains Mono"\'', "const x = 9; // not a font", 'const w = "w-[9px]"', "padding: 0 9px", "gap-[8px] h-[9px]"]) {
    assert.deepEqual(tinyIn(line), [], `leaves: ${line}`);
  }
});

test("the charts' canvas sizes under the floor are the two small tags of the chart, and no third one", () => {
  const scale = readFileSync(path.join(SRC, "typeScale.ts"), "utf8");
  const sizes = Object.fromEntries([...(/CHART_PX = \{([^}]*)\}/.exec(scale)?.[1] ?? "").matchAll(/(\w+):\s*([\d.]+)/g)].map((m) => [m[1], Number(m[2])]));
  assert.deepEqual(Object.keys(sizes).sort(), ["label", "place", "tag"]);
  assert.deepEqual(Object.keys(sizes).filter((name) => sizes[name] < FLOOR).sort(), ["place", "tag"], "the EX / LOC after an order's name (place) and the small tags of other layers and the fill markouts (tag)");
});
