// The release's text rules on the source tree (scripts/release-check.mjs): no Cyrillic letter and no transliteration of a Russian
// word anywhere git publishes, the English strings of the UI and the website included, the MCP client named neutrally, and the
// screens named as the desk shows them (no retired name; every list of Review's and Automation's pages names each page by its label),
// and the left of the desk bar drawn by the window's width alone (no level of the bar's fitting in it).
// The release archives and the binaries are checked by the same script before a tag (docs/testing.md).
import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { check, checkDemoNames, checkDeskBarLeft, checkDots, checkNames, dotsScope, pageLabels } from "../../scripts/release-check.mjs";

test("the published tree has no Cyrillic, no transliteration, no name of an assistant's maker and no retired name of a screen", () => {
  const found = check([]);
  assert.deepEqual(found.map((f) => `${f.rule} ${f.where}: ${f.text}`), []);
  // the rule of the names finds what it is for: a retired page, the old Automation tab, and not the TCA section still on screen
  const seen = [];
  checkNames("Review (Leak Audit, Execution Scorecard, journal)\nMCP / API\nthe Execution Leak Audit (TCA)", "docs/x.md", "prose", seen);
  assert.deepEqual(seen.map((f) => f.where), ["docs/x.md:1", "docs/x.md:1", "docs/x.md:2"]);
  assert.match(fs.readFileSync(new URL("../src/tca.ts", import.meta.url), "utf8"), /TCA_TITLE = "Execution Leak Audit \(TCA\)"/, "the exception of the rule is the TCA section's own title");
  assert.deepEqual(pageLabels().review, ["Results", "Costs", "Journal", "Replay"]);
});

test("the sandbox names its assistants itself: a program of somebody else in the demo's words is found", () => {
  const out = [];
  const other = ["r", "o", "s", "r", "u", "c"].reverse().join("");
  checkDemoNames(`const a = "${other}";\nthis.${other} = 0;\nconst b = "night-desk";\nconst c = "momentum-${["t", "p", "g"].reverse().join("")}";`, "ui/src/demo/x.ts", out);
  assert.deepEqual(out.map((f) => f.where), ["ui/src/demo/x.ts:1", "ui/src/demo/x.ts:4"]);
});

test("rule 4 finds a level of the bar's fitting in its left part: the wordmark, a mode's padding, the bar's padding, a level's rule in index.css", () => {
  const bar = fs.readFileSync(new URL("../src/components/desk/DeskBar.tsx", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const css = fs.readFileSync(new URL("../src/index.css", import.meta.url), "utf8");
  const run = (b, c) => {
    const out = [];
    checkDeskBarLeft(b, c, out);
    return out.map((f) => f.text.split(":")[0]);
  };
  assert.deepEqual(run(bar, css), [], "the tree as it is");
  // the four ways the modes moved before 21.12, each put back on its own
  const wordmark = bar.replace('className="deskbar-wordmark ', 'className="deskbar-wordmark group-[.fit-1]:hidden ');
  const tab = bar.replace('"deskbar-mode inline-flex', '"deskbar-mode group-[.fit-2]:px-2 inline-flex');
  const pad = bar.replace('className="deskbar group ', 'className="deskbar group [&.fit-1]:px-3 ');
  assert.notEqual(wordmark, bar);
  assert.notEqual(tab, bar);
  assert.notEqual(pad, bar);
  assert.deepEqual(run(wordmark, css), ["a level of the fitting in the bar's left part"]);
  assert.deepEqual(run(tab, css), ["a level of the fitting in a mode tab"]);
  assert.deepEqual(run(pad, css), ["the bar's padding follows a level"]);
  assert.deepEqual(run(bar, `${css}\nheader.deskbar.fit-3 button[data-desk-mode] { padding-left: 6px; }\n.deskbar.fit-1 { padding-inline: 12px; }`), ["a level's rule on the bar's left part", "a level's rule on the bar's padding"]);
  // a level's rule on what is right of the modes is what the levels are for
  assert.deepEqual(run(bar, `${css}\nheader.deskbar.fit-3 { column-gap: 6px; }\n.deskbar.fit-4 [data-session-counter] > :last-child { display: none; }`), []);
});

test("rule 5 finds an ellipsis written as three dots in the UI's words and a field's hint that ends in dots; notation, comments and tests are left alone (owner 22.12)", () => {
  const out = [];
  checkDots(
    [
      '<input placeholder="Search every setting: leverage, agent key, density..." />',
      '<input placeholder="oid, market, rule…" />',
      '{busy ? "Quitting..." : "Quit engine"}',
      "        Waiting for the order book...",
      '<span title="a read is on its way">...</span>',
      // what stays: notation, a spread, a comment, a word that trails off as "…"
      '<input placeholder="0x..." />',
      'const short = `${address.slice(0, 6)}...${address.slice(-4)}`;',
      'return { ...props, list: [...a] };',
      'const send = "bad_request: send {\\"theme\\": {...}}";',
      "// a comment may say Loading...",
      '{busy ? "Quitting…" : "Quit engine"}',
    ].join("\n"),
    "ui/src/x.tsx",
    out,
  );
  assert.deepEqual(out.map((f) => f.where), ["ui/src/x.tsx:1", "ui/src/x.tsx:2", "ui/src/x.tsx:3", "ui/src/x.tsx:4", "ui/src/x.tsx:5"], JSON.stringify(out));
  assert.equal(dotsScope("ui/src/components/SetupModal.tsx"), true);
  assert.equal(dotsScope("ui/tests/v120-quit.test.mjs"), false);
  assert.equal(dotsScope("ui/src/x.test.ts"), false);
  assert.equal(dotsScope("docs/hotkeys.md"), false);
});
