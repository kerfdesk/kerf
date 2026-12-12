// v1.2.3, the Scripts tab when every request fails (the UI audit's "the same error sentence twice in the Scripts tab"): the library and the saved
// list are two reads that fail with the same words, and the tab says them once, in the library's error line; the saved list says it was not read
// either. When only the saved list fails, its own words stand. Every test fails on any pageerror / console.error. Needs Chrome, Chromium or Edge;
// skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v123-scripts-error-once");
});

after(async () => {
  await desk?.stop();
});

const SENTENCE = "simulated: the engine did not answer this request";

/** The core refuses the reads of the Scripts tab named in `paths` (HTTP 500 with `message`), from now on. */
const refuse = (paths, message) =>
  desk.page.evaluate(
    (list, words) => {
      const transport = window.__KERF_SANDBOX__.transport;
      const real = transport.fetch.bind(transport);
      transport.fetch = (path, init) => (list.includes(path.split("?")[0]) ? Promise.resolve({ status: 500, json: () => Promise.resolve({ ok: false, error: words }) }) : real(path, init));
    },
    paths,
    message,
  );

const library = () => desk.page.evaluate(() => ({ text: document.querySelector("[data-script-library]")?.innerText.replace(/\s+/g, " ") ?? "", errorLines: document.querySelectorAll("[data-script-library] [data-error-line]").length }));
const times = (text, words) => text.split(words).length - 1;

test("every read of the Scripts tab fails with one sentence: it is on the screen once", { skip }, async () => {
  await desk.open({ width: 1366, height: 768 });
  await refuse(["/api/script/library", "/api/scripts"], SENTENCE);
  await desk.bottomTab("^Scripts$");
  await desk.page.waitFor(() => document.querySelector("[data-script-library] [data-error-line]") !== null, { what: "the library's error" });
  await desk.page.waitFor(() => /not read either|did not answer/i.test(document.querySelector("[data-script-library]").innerText.replace(/\s+/g, " ").split(/my scripts/i)[1] ?? ""), { what: "the saved list's note" });
  const seen = await library();
  assert.equal(seen.errorLines, 1);
  assert.equal(times(seen.text, SENTENCE), 1, `the sentence is on the screen once: ${seen.text}`);
  assert.match(seen.text, /my scripts Not read either: same error as above\./i);
  assert.deepEqual(desk.page.errors.filter((e) => !/favicon/i.test(e) && !/500/.test(e)), []);
});

test("only the saved list fails: its own words stand under My scripts", { skip }, async () => {
  await desk.open({ width: 1366, height: 768 });
  await refuse(["/api/scripts"], "the folder of saved scripts could not be read");
  await desk.bottomTab("^Scripts$");
  await desk.page.waitFor(() => /the folder of saved scripts could not be read/.test(document.querySelector("[data-script-library]")?.innerText ?? ""), { what: "the saved list's own words" });
  const seen = await library();
  assert.equal(seen.errorLines, 0, "the library itself is fine");
  assert.equal(times(seen.text, "the folder of saved scripts could not be read"), 1);
  assert.doesNotMatch(seen.text, /Not read either/);
});
