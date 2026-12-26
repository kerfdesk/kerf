// The README is one page (owner 23.12): at most 600 words, the details are in docs/. Every link of it leads to a file and a heading that are there, the
// two places where KERF takes a fee are named, and what it must not say it does not.
import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { slugOf } from "../../scripts/docs-bundle.mjs";
import { OTHER_FEES_CHECKED } from "../../website/src/otherFees.ts";

const root = new URL("../../", import.meta.url);
const read = (file) => fs.readFileSync(new URL(file, root), "utf8").replace(/\r\n/g, "\n");
const readme = read("README.md");

/** The words a reader sees: no comments, tags, addresses or marks. */
const wordsOf = (text) =>
  text
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/&nbsp;/g, " ")
    .split(/\s+/)
    .filter((word) => /[\p{L}\p{N}]/u.test(word));

/** The pictures of the README, taken from a running desk, and the width each one has. */
const PICTURES = { "docs/media/hero.png": 1600, "docs/media/bots.png": 900, "docs/media/trade.png": 900, "docs/media/review.png": 900, "docs/media/ai.png": 900 };

test("the README is at most 600 words", () => {
  const n = wordsOf(readme).length;
  assert.ok(n <= 600, `${n} words: move the details to docs/`);
  assert.ok(n > 200, `${n} words: the count does not read the page`);
  assert.equal(wordsOf('<!-- a b --><b>one</b> [two three](docs/x.md) https://x.y/z | --- | $0').length, 4, "the count reads what a person reads");
});

test("every link of the README leads to a file and a heading that are there", () => {
  const targets = [...readme.matchAll(/\]\(([^)\s]+)\)|(?:href|src)="([^"]+)"/g)].map((m) => m[1] ?? m[2]);
  assert.ok(targets.length > 20, `${targets.length} links`);
  const bad = [];
  for (const target of targets.filter((t) => !/^https:/.test(t))) {
    const [file, anchor] = target.split("#");
    if (!fs.existsSync(new URL(file, root))) { bad.push(target); continue; }
    if (!anchor) continue;
    const seen = new Map();
    const slugs = [...read(file).replace(/^```[\s\S]*?^```/gm, "").matchAll(/^#{1,6} (.+)$/gm)].map((m) => slugOf(m[1], seen));
    if (!slugs.includes(anchor)) bad.push(target);
  }
  assert.deepEqual(bad, []);
  for (const [file, width] of Object.entries(PICTURES)) {
    assert.match(readme, new RegExp(`src="${file}" width="${width}"`), `the place of ${file}`);
    const png = fs.readFileSync(new URL(file, root));
    assert.equal(png.readUInt32BE(16), width, `the width of ${file}`);
    assert.ok(png.length <= 400_000, `${file}: ${png.length} bytes`);
  }
});

test("the README and docs/fees.md name the same two paid places and the same rates of others", () => {
  const fees = read("docs/fees.md");
  for (const [name, text] of [["README.md", readme], ["docs/fees.md", fees]]) {
    assert.match(text, /Passive TWAP[^|\n]*on what its limit orders fill/, name);
    assert.match(text, /A bot asks KERF to work its order[^|\n]*on what the limit orders fill/, name);
    assert.match(text, /code `?KERF`?/, name);
    for (const rate of ["$1.00", "$1.50", "$5.00", OTHER_FEES_CHECKED]) assert.ok(text.includes(rate), `${name}: ${rate}`);
    assert.doesNotMatch(text, /cheapest|only free|free terminal|cannot both apply|builder fee and nothing else/i, name);
  }
  assert.doesNotMatch(readme, /open[- ]source/i);
});
