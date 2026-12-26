import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

// Safari before 16.4 and the window of KERF on macOS before 13.3 cannot read a look-behind: one of them anywhere in the
// code and the page does not open at all.
test("no look-behind in the code of the desk and of the site", () => {
  const found = [];
  const walk = (url) => {
    for (const entry of readdirSync(url, { withFileTypes: true })) {
      if (entry.isDirectory()) walk(new URL(`${entry.name}/`, url));
      else if (/\.(ts|tsx|js|mjs|html)$/.test(entry.name) && /\(\?<[!=]/.test(readFileSync(new URL(entry.name, url), "utf8"))) found.push(entry.name);
    }
  };
  walk(new URL("../src/", import.meta.url));
  walk(new URL("../../website/src/", import.meta.url));
  assert.deepEqual(found, []);
});
