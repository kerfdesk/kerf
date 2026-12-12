// v1.2.3, the start no longer waits for every HIP-3 dex: the main dex and BTC show at once and the dexes join the list as they arrive. The core says what is missing
// (`hello.dexs_missing`, `hello.markets_note`: "Still reading the xyz dex", "The xyz dex did not answer, its markets are missing: asking again") and the market list shows it: the
// sentence where it shows "Loading markets..." and over its rows, one line per missing dex in the HIP-3 class ("xyz: not loaded yet, retrying"), gone when the list is whole.
// Every browser test fails on any pageerror or console.error. Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";
import { missingDexLines, startNote } from "../src/marketsNote.ts";

describe("the words, on their own", () => {
  test("a missing dex says it is not loaded yet; once the core has given up, where to read it again; a whole list says nothing", () => {
    assert.deepEqual(missingDexLines(["xyz"], "Still reading the xyz dex"), ["xyz: not loaded yet, retrying"]);
    assert.deepEqual(missingDexLines(["aaa", "bbb"], "The aaa, bbb dexes did not answer, their markets are missing: asking again"), ["aaa: not loaded yet, retrying", "bbb: not loaded yet, retrying"]);
    assert.deepEqual(missingDexLines(["xyz"], "The xyz dex did not answer, its markets are missing: Refresh Markets reads them again"), ["xyz: not loaded - Refresh Markets reads it again"]);
    assert.deepEqual(missingDexLines([], "x"), []);
    assert.deepEqual(missingDexLines(undefined, null), []);
    assert.equal(startNote("Still reading the xyz dex"), "Still reading the xyz dex.");
    assert.equal(startNote("The list did not answer."), "The list did not answer.");
    assert.equal(startNote(""), null);
    assert.equal(startNote(null), null);
    assert.equal(startNote(undefined), null);
  });
});

let desk;
before(async () => {
  if (skip) return;
  desk = await startDesk("v123-start-note");
});
after(async () => {
  await desk?.stop();
});

const errors = () => desk.page.errors.filter((e) => !/favicon/i.test(e));

/** What the core sends of a list that is not whole (hello.dexs_missing, hello.markets_note), put into the hello the page gets. */
const tell = (missing, note) =>
  desk.page.evaluate(
    (list, words) => {
      const box = window.__KERF_SANDBOX__;
      box.mangle = (m) => (m.t === "hello" ? { ...m, dexs_missing: list, markets_note: words } : m);
      const core = box.desk();
      core.send(core.hello());
    },
    missing,
    note,
  );
const marketList = () =>
  desk.page.evaluate(() => ({
    note: document.querySelector("[data-markets-note]")?.textContent.replace(/\s+/g, " ").trim() ?? null,
    lines: [...document.querySelectorAll("[data-dex-missing]")].map((el) => el.textContent.replace(/\s+/g, " ").trim()),
    names: [...document.querySelectorAll("[data-dex-missing]")].map((el) => el.dataset.dexMissing),
    rows: document.querySelectorAll("[data-market-row]").length,
  }));

test("a list that is not whole says what is missing: the core's sentence over the rows, a line per missing dex in the HIP-3 class, and nothing once it is whole", { skip, timeout: 120_000 }, async () => {
  await desk.open({ width: 1600, height: 900, labs: false });
  assert.deepEqual(await marketList().then((l) => [l.note, l.lines]), [null, []], "a whole list says nothing");
  await tell(["xyz"], "Still reading the xyz dex");
  await desk.run(2);
  await desk.page.click(() => document.querySelector('[data-market-class="hip3"]'));
  await desk.frame();
  const partial = await marketList();
  assert.equal(partial.note, "Still reading the xyz dex.");
  assert.deepEqual(partial.lines, ["xyz: not loaded yet, retrying"]);
  assert.deepEqual(partial.names, ["xyz"]);
  assert.ok(partial.rows > 0, "the markets that are loaded are listed");
  // the Crypto class has the sentence and no line of a dex
  await desk.page.click(() => document.querySelector('[data-market-class="crypto"]'));
  await desk.frame();
  assert.deepEqual(await marketList().then((l) => [l.note, l.lines]), ["Still reading the xyz dex.", []]);
  // the core gave up on it: where to read it again
  await tell(["xyz"], "The xyz dex did not answer, its markets are missing: Refresh Markets reads them again");
  await desk.page.click(() => document.querySelector('[data-market-class="hip3"]'));
  await desk.frame();
  assert.deepEqual((await marketList()).lines, ["xyz: not loaded - Refresh Markets reads it again"]);
  // the core's sentence is long (it says what to press): it wraps and is read whole, it is not cut to one line with an ellipsis
  const note = await desk.page.evaluate(() => {
    const el = document.querySelector("[data-markets-note]");
    return { cut: el.scrollWidth > el.clientWidth + 1, text: el.textContent };
  });
  assert.equal(note.cut, false, "the note is not cut");
  assert.match(note.text, /Refresh Markets reads them again\.$/, "and its last words are on the screen");
  // the list is whole: nothing is left of either
  await tell([], null);
  await desk.run(2);
  assert.deepEqual(await marketList().then((l) => [l.note, l.lines]), [null, []]);
  assert.deepEqual(errors(), []);
});

test("while the list is still empty the note stands where it says Loading markets...", { skip, timeout: 120_000 }, async () => {
  await desk.open({ width: 1600, height: 900, labs: false });
  await desk.page.evaluate(() => {
    const box = window.__KERF_SANDBOX__;
    box.mangle = (m) => (m.t === "hello" ? { ...m, dexs_missing: ["xyz"], markets_note: "Still reading the xyz dex" } : m.t === "markets" ? { ...m, markets: [] } : m);
    const core = box.desk();
    core.send(core.hello());
    core.send(core.marketsMessage());
  });
  await desk.page.waitFor(() => document.querySelector('[data-empty-state="markets"]') !== null, { what: "the empty list" });
  const empty = await desk.page.evaluate(() => ({ title: document.querySelector('[data-empty-state="markets"] .empty-title')?.textContent, hint: document.querySelector('[data-empty-state="markets"] .empty-hint')?.innerText.replace(/\s+/g, " ").trim(), note: document.querySelector("[data-markets-note]")?.textContent }));
  assert.equal(empty.title, "Loading markets...");
  assert.equal(empty.hint, "They appear here as soon as Hyperliquid answers. Still reading the xyz dex.");
  assert.equal(empty.note, "Still reading the xyz dex.");
  assert.deepEqual(errors(), []);
});
