// v1.2.3, the docs say the new position row (DR-05): `Close` and `50%` on the row, `25%` and `75%`, `Chase Exit` with its `+IOC` switch, `Reverse` and `Keep stop` in its `More` popover, one line per
// position from three open positions. The product's docs (docs/) and the site's docs pages (website/src) are read as text.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (file) => readFileSync(path.join(UI, file), "utf8");

test("the docs say the position row of the new desk: Close, Set stop and Protect on the row, the shares, BE, Chase Exit, +IOC, Reverse and Keep stop behind its dots, one line per position from three", () => {
  const features = read("../docs/features.md");
  assert.match(features, /From three open positions each position is\s+one line/);
  assert.match(features, /`Reverse` is in the row's `More` popover/);
  const site = read("../website/src/docs/data/features.ts");
  assert.match(features, /`Close` \(the whole position\), `Set stop` and\s+`Protect` stand on the row itself; its three dots, the row's `More` popover, hold `25%`, `50%` and `75%`/);
  assert.match(site, /`Close` \(the whole position, a reduce-only market close\), `Set stop` and `Protect` on the row itself/);
  assert.match(site, /three dots hold `25%`, `50%` and `75%`, `BE`, `Chase Exit` with its `\+IOC` switch, `Reverse` and `Keep stop`/);
  assert.doesNotMatch(site, /Each position row has `25%`, `50%`, `75%` and `100%`/);
  assert.doesNotMatch(site, /Chase Exit working - cancel/);
  assert.doesNotMatch(read("../docs/hotkeys.md"), /switch next to `\+IOC` in the positions table/);
});
