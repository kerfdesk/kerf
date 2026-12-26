// The desk ships its two typefaces (v1.2.3): Inter for text and JetBrains Mono for numbers, as variable woff2 files in the Latin and Latin Extended subsets, served by the
// binary itself. Before this the stacks named them first and shipped neither, so the look depended on the machine. This test holds the parts that make that true without a
// browser (tests/v123-wide-fonts.test.mjs holds what the page then draws):
//   - the four files are woff2 (the signature), small, and each family has its two subsets, with no more;
//   - src/fonts.css declares exactly those files, with the unicode ranges of the subsets, `font-display: block`, from this origin only, and under the family names the
//     stacks and the canvases already use;
//   - the desk's page preloads the two Latin files, and the first render waits for the fonts (src/fontsReady.ts), in the desk and in the sandbox;
//   - the licence of each font (SIL OFL 1.1) is next to its file, and THIRD_PARTY_NOTICES.md names both fonts with their copyright lines and carries the text;
//   - the binary may serve them: a media type for woff2, `font-src 'self'` in its content security policy, and a build that never inlines a font as a data: URI.
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PRODUCT = path.resolve(UI, "..");
const FONTS = path.join(UI, "src/assets/fonts");
const read = (file) => readFileSync(file, "utf8");

const FILES = {
  "Inter": ["inter-latin-wght-normal.woff2", "inter-latin-ext-wght-normal.woff2"],
  "JetBrains Mono": ["jetbrains-mono-latin-wght-normal.woff2", "jetbrains-mono-latin-ext-wght-normal.woff2"],
};

// the typeface of the name: one static Latin face
const NAME = "geologica-700-sharp.woff2";

test("the four font files are woff2, each family has its Latin and Latin Extended subsets, and nothing else is in the folder but the face of the name and the licences", () => {
  const names = readdirSync(FONTS).sort();
  assert.deepEqual(names, [...Object.values(FILES).flat(), "OFL-Inter.txt", "OFL-JetBrainsMono.txt", NAME, "OFL-Geologica.txt"].sort());
  for (const file of Object.values(FILES).flat()) {
    const bytes = readFileSync(path.join(FONTS, file));
    assert.equal(bytes.subarray(0, 4).toString("latin1"), "wOF2", `${file} is a woff2 file`);
    assert.ok(bytes.length > 10_000 && bytes.length < 120_000, `${file} is ${bytes.length} bytes: a subset, not a whole family`);
  }
  // a family in one file per subset, never a static file per weight: the weights are the variable axis
  const total = Object.values(FILES).flat().reduce((sum, file) => sum + statSync(path.join(FONTS, file)).size, 0);
  assert.ok(total < 250_000, `the four files are ${total} bytes together`);
});

test("src/fonts.css declares those files and no others, under the names of the stacks, from this origin, with the subsets' unicode ranges", () => {
  const css = read(path.join(UI, "src/fonts.css")).replace(/\/\*[\s\S]*?\*\//g, "");
  const all = [...css.matchAll(/@font-face\s*\{([^}]*)\}/g)].map((m) => m[1]);
  const faces = all.filter((face) => !face.includes(NAME));
  assert.equal(all.length, 5, "and the one of the name");
  assert.equal(faces.length, 4, "four faces");
  const declared = [];
  for (const face of faces) {
    const family = /font-family:\s*"([^"]+)"/.exec(face)?.[1];
    const url = /url\("\.\/assets\/fonts\/([^"]+)"\)\s*format\("woff2"\)/.exec(face)?.[1];
    assert.ok(Object.keys(FILES).includes(family), `family ${family}`);
    assert.ok(FILES[family].includes(url), `${family} -> ${url}`);
    declared.push(url);
    assert.match(face, /font-display:\s*block/, `${url}: no fallback text to swap`);
    assert.match(face, /font-style:\s*normal/);
    assert.match(face, family === "Inter" ? /font-weight:\s*100 900/ : /font-weight:\s*100 800/, `${url}: the variable weight range`);
    // the Latin subset is Basic Latin and Latin-1 and the general punctuation (the middle dot, the dashes, the ellipsis, the bullet); Latin Extended is the rest of the Latin letters
    const range = /unicode-range:\s*([^;]+);/.exec(face)?.[1] ?? "";
    assert.ok(url.includes("-ext-") ? range.startsWith("U+0100-02BA") : range.startsWith("U+0000-00FF") && range.includes("U+2000-206F") && range.includes("U+2212"), `${url}: its unicode range`);
  }
  assert.deepEqual(declared.sort(), Object.values(FILES).flat().sort());
  assert.ok(!/url\(\s*["']?(https?:|\/\/|data:)/.test(css), "no remote and no inline font");
  assert.match(read(path.join(UI, "src/index.css")), /@import "\.\/fonts\.css";/, "index.css (the desk, the sandbox and the website's /demo) brings the faces in");
});

test("the desk's page preloads the two Latin files, and the first render of the desk and of the sandbox waits for the fonts", () => {
  const html = read(path.join(UI, "index.html"));
  const preloads = [...html.matchAll(/<link rel="preload" as="font" type="font\/woff2" crossorigin href="\/src\/assets\/fonts\/([^"]+)"/g)].map((m) => m[1]).sort();
  assert.deepEqual(preloads, [FILES.Inter[0], FILES["JetBrains Mono"][0]].sort(), "only the Latin files: the Extended ones come when a character needs them");
  assert.match(read(path.join(UI, "src/main.tsx")), /fontsReady\(\)/, "the desk's first render waits for the fonts");
  assert.match(read(path.join(UI, "src/demo/mount.tsx")), /fontsReady\(\)\.then\(/, "so does the sandbox's (and /demo's)");
  const ready = read(path.join(UI, "src/fontsReady.ts"));
  assert.match(ready, /FONTS_WAIT_MS = 1500/, "with a ceiling: a file that cannot be read does not stop the desk");
  assert.match(ready, /never rejects/);
});

test("each font has its licence next to it, and THIRD_PARTY_NOTICES.md names both with their copyright lines and carries the SIL Open Font License 1.1", () => {
  const inter = read(path.join(FONTS, "OFL-Inter.txt"));
  const mono = read(path.join(FONTS, "OFL-JetBrainsMono.txt"));
  assert.match(inter, /Copyright 2016 The Inter Project Authors \(https:\/\/github\.com\/rsms\/inter\)/);
  assert.match(mono, /Copyright 2020 The JetBrains Mono Project Authors \(https:\/\/github\.com\/JetBrains\/JetBrainsMono\)/);
  for (const text of [inter, mono]) assert.match(text, /SIL OPEN FONT LICENSE Version 1\.1/);
  const notices = read(path.join(PRODUCT, "THIRD_PARTY_NOTICES.md"));
  const section = notices.slice(notices.indexOf("## Inter and JetBrains Mono"), notices.indexOf("## KERF Script"));
  assert.ok(section.length > 3000, "a section of its own");
  assert.match(section, /Copyright 2016 The Inter Project Authors \(https:\/\/github\.com\/rsms\/inter\)/);
  assert.match(section, /Copyright 2020 The JetBrains Mono Project Authors \(https:\/\/github\.com\/JetBrains\/JetBrainsMono\)/);
  assert.match(section, /SIL OPEN FONT LICENSE Version 1\.1 - 26 February 2007/);
  assert.match(section, /PERMISSION & CONDITIONS/);
  for (const file of Object.values(FILES).flat()) assert.ok(section.includes(file), `${file} is listed`);
  // the licence text in the notices is the one of the packages, word for word
  const text = (s) => s.slice(s.indexOf("SIL OPEN FONT LICENSE Version 1.1")).replace(/\r\n/g, "\n").trimEnd();
  assert.ok(section.includes(text(inter)), "the same text as OFL-Inter.txt");
});

test("the binary may serve them: a media type for woff2, font-src 'self', and a build that does not inline a font", () => {
  const api = read(path.join(PRODUCT, "crates/kerf/src/api.rs"));
  assert.match(api, /"woff2" => "font\/woff2"/);
  assert.match(api, /font-src 'self'/);
  assert.ok(!/font-src[^;"]*(data:|https?:)/.test(api), "no other source for fonts");
  for (const config of ["vite.config.ts", "vite.sandbox.config.ts"]) assert.match(read(path.join(UI, config)), /assetsInlineLimit: \(file: string\) => \(file\.endsWith\("\.woff2"\) \? false : undefined\)/, `${config} never inlines a font (the policy has no data: for fonts)`);
});

test("the face of KERF's name: one small woff2 with its licence and its notice, loaded before the first render, and used only where KERF speaks for itself", () => {
  const bytes = readFileSync(path.join(FONTS, NAME));
  assert.equal(bytes.subarray(0, 4).toString("latin1"), "wOF2");
  assert.ok(bytes.length < 20_000, `${bytes.length} bytes`);
  const licence = read(path.join(FONTS, "OFL-Geologica.txt"));
  assert.match(licence, /Copyright 2020 The Geologica Project Authors/);
  assert.match(licence, /SIL OPEN FONT LICENSE Version 1\.1/);
  const notices = read(path.join(PRODUCT, "THIRD_PARTY_NOTICES.md"));
  const section = notices.slice(notices.indexOf("## Geologica"), notices.indexOf("## KERF Script"));
  for (const said of ["Copyright 2020 The Geologica Project Authors", "https://github.com/googlefonts/geologica", NAME, "OFL-Geologica.txt"]) assert.ok(section.includes(said), said);
  assert.match(read(path.join(UI, "src/fontsReady.ts")), /700 1em "Geologica"/, "the shared card is a canvas: it takes the face it is told at once");
  const used = [];
  const walk = (dir) => readdirSync(dir, { withFileTypes: true }).forEach((entry) => {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(file);
    else if (/\.(tsx?|css)$/.test(entry.name) && /kerf-says|\bGeologica,/.test(read(file))) used.push(entry.name);
  });
  walk(path.join(UI, "src"));
  assert.deepEqual(used.sort(), ["FirstQuestions.tsx", "StoppedScreen.tsx", "Tour.tsx", "analytics.ts", "fonts.css", "index.css"]);
});
