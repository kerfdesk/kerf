// The L2 Replay Lab's honest caveat, checked against the source of the panel (a .tsx file: it is not loaded here, the browser
// test replay-lab-visual.test.mjs proves the two notes on the real page): one in the header and one under the markout bars, each
// with its test id and a longer tooltip, in the classes the other captions use, and the words say what the model does.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/components/ReplayLab.tsx");
const source = readFileSync(SRC, "utf8");
const constant = (name) => new RegExp(`const ${name}\\s*=\\s*"([^"]+)"`).exec(source)?.[1] ?? assert.fail(`${name} is not defined`);

test("the header carries the L2 approximation note, with a tooltip, outside the collapsed body", () => {
  assert.equal(constant("MODEL_NOTE"), "L2 approximation - not L3 FIFO matching");
  assert.match(constant("MODEL_NOTE_TITLE"), /not FIFO matching/);
  assert.match(constant("MODEL_NOTE_TITLE"), /recorded book/);
  const note = /<div className="([^"]+)" data-testid="l2lab-model-note" title=\{MODEL_NOTE_TITLE\}>\s*\{MODEL_NOTE\}/.exec(source);
  assert.ok(note, "the header note has its test id, its tooltip and its text");
  assert.match(note[1], /text-read text-fg-faint/);
  // it sits between the toggle button and the body that opens: shown whether the block is open or not
  const at = (needle) => source.indexOf(needle);
  assert.ok(at("data-replay-lab-toggle") < at('data-testid="l2lab-model-note"') && at('data-testid="l2lab-model-note"') < at("{lab.open && ("), "the note is outside the body that opens");
});

test("the markout bars carry the note of the queue model the result ran with (v1.1.4: only PESS. says upper bound)", () => {
  // the sentences live in replayLab.ts (pure, tested in v114-replay-lab.test.mjs); the panel takes the model from the result's own report
  assert.match(source, /const note = modelNote\(props\.report\.params\.cancel_model\)/);
  assert.match(source, /data-testid="l2lab-markout-note" data-queue-model=\{note\.tag\} title=\{note\.title\}/);
  assert.ok(!/MARKOUT_NOTE/.test(source), "no fixed upper-bound sentence left in the panel");
  const markout = source.slice(source.indexOf("function Markout("), source.indexOf("function FillTable("));
  assert.ok(markout.includes('data-testid="l2lab-markout-note"'), "the note is part of the markout block, under its bars");
  assert.ok(!markout.includes("lab.form") && !markout.includes("labCell"), "the note never reads the form or the queue control");
});

test("plain ASCII in the notes and no lime", () => {
  const notes = source.slice(source.indexOf("const MODEL_NOTE"), source.indexOf("function fail("));
  assert.ok(/^[\x20-\x7e\n]*$/.test(notes), "no dashes or quotes outside ASCII in the notes");
  assert.ok(!/lime/.test(source));
});
