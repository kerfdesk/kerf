// The Bots screen takes every colour from the theme's tokens (owner 19.12): no hex, rgb(), rgba() or hsl() literal in src/components/bots/*, src/bots*.ts
// and the Connect a bot dialog. A colour is a token class (text-fg-faint, bg-bid/10), theme.css(name, alpha) in the DOM or theme.rgba(name, alpha) on a canvas,
// read at draw time, so a change of theme repaints the screen and its flow. The contrast of those tokens is held in every palette by v123-theme-palettes.

import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "src");
const FILES = [
  ...readdirSync(path.join(SRC, "components", "bots")).map((name) => path.join("components", "bots", name)),
  ...readdirSync(SRC).filter((name) => /^bots.*\.ts$/.test(name)),
  path.join("components", "ConnectBot.tsx"),
  "connectBot.ts",
];
// a literal colour: #rgb, #rrggbb, #rrggbbaa; rgb( or rgba( or hsl( with a number inside (rgb(var(--k-...)) is a token and passes)
const LITERAL = [/#[0-9a-fA-F]{3,8}\b(?![\w-])/g, /\b(?:rgba?|hsla?)\(\s*[\d.]/g];

test("the Bots screen has no colour of its own: no hex or rgb literal in its components and modules", () => {
  assert.ok(FILES.length >= 6, FILES.join(", "));
  const found = [];
  for (const file of FILES) {
    const lines = readFileSync(path.join(SRC, file), "utf8").split("\n");
    lines.forEach((line, i) => {
      // a GitHub anchor (#readme) or an issue number in a comment is not a colour: only a literal of 3, 4, 6 or 8 hex digits counts
      for (const re of LITERAL)
        for (const m of line.matchAll(re)) {
          const hex = m[0].startsWith("#") ? m[0].slice(1) : null;
          if (hex && ![3, 4, 6, 8].includes(hex.length)) continue;
          found.push(`${file}:${i + 1}: ${m[0]}`);
        }
    });
  }
  assert.deepEqual(found, []);
});

test("the test finds what it should: a hex colour, rgb() with numbers and rgba() with numbers", () => {
  const hits = (s) => LITERAL.some((re) => [...s.matchAll(re)].length > 0);
  assert.ok(hits('color: "#7cc4ff"'));
  assert.ok(hits("background: rgb(12, 14, 16)"));
  assert.ok(hits("rgba(0,0,0,.5)"));
  assert.ok(!hits("rgb(var(--k-bid))"));
  assert.ok(!hits("theme.css('side-sell', 0.12)"));
});
