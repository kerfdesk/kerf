// v1.2.3: the words of the first screen. A newcomer meets these terms before anything else; each one that is on screen has a hover explanation (a title
// that says more than the word itself), in the Classic page and in the CLEAN workspace a first start opens. The explanations live in src/glossary.ts and were
// written against the code that computes each number; this test is the guard that keeps a new term from arriving without one.
// Every test fails on any pageerror or console.error. Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";
import * as glossary from "../src/glossary.ts";

let desk;
before(async () => {
  if (skip) return;
  desk = await startDesk("v123-first-screen-words");
});
after(async () => {
  await desk?.stop();
});

/**
 * The terms of the first screen: [name, the regular expression of the words an element's own text holds]. `must`: the ones that are on this
 * screen for sure (so the scan cannot pass by finding nothing).
 */
const TERMS = [
  ["OBI", "^OBI$"],
  ["VPIN", "^VPIN$"],
  ["depth", "^depth ±10 bps$"],
  ["fund", "\\bfund [-+]?\\d"],
  ["mark - oracle", "^mark - oracle$"],
  ["Mark - Oracle", "^Mark - Oracle$"],
  ["spread", "^spread$"],
  ["Tick / Lot / Max", "^Tick\\b.*\\bLot\\b"],
  ["Cross", "·\\s*(Cross|Isolated)$"],
  ["Margin", "^Margin$"],
  ["Perp pulse", "^Perp pulse\\b"],
  ["HIP-3 Guard", "^HIP-3 Guard\\b"],
  ["Shield", "^Shield\\b"],
  ["IOC", "^\\+IOC$"],
  ["DOM", "^DOM$"],
  ["TWAP", "^TWAP$"],
  ["bps (fees)", "\\bbps$"],
  ["Smart Maker (the button's engine)", "^Smart Maker$"],
];

/** Runs in the page: every visible element whose own text matches a term, and the title that is on it or on what holds it. */
const SCAN = `((terms) => {
  const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth && getComputedStyle(el).visibility !== "hidden"; };
  const own = (el) => [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.data).join(" ").replace(/\\s+/g, " ").trim();
  const veiled = (el) => el.closest("[aria-modal=true], [data-overlay]") !== null;
  const found = [];
  for (const el of document.querySelectorAll("body *")) {
    if (!visible(el) || veiled(el)) continue;
    const text = own(el);
    if (!text || text.length > 60) continue;
    for (const [name, source] of terms) {
      if (!new RegExp(source, "i").test(text)) continue;
      // the nearest title that says more than the words themselves (a title that only repeats the text is no explanation, and a title further up may be)
      let title = null;
      let repeated = null;
      for (let n = el; n; n = n.parentElement) {
        const t = n.getAttribute("title");
        if (!t) continue;
        if (t.trim().toLowerCase() === text.toLowerCase()) repeated = repeated ?? t;
        else {
          title = t;
          break;
        }
      }
      found.push({ name, text, title: title ?? repeated });
    }
  }
  return found;
})`;

async function scan() {
  await desk.settled();
  return desk.page.evaluate(`${SCAN}(${JSON.stringify(TERMS)})`);
}

/** A title explains a term when it says more than the word, in at least a short sentence. */
const explains = (found) => found.title !== null && found.title.length >= 24 && found.title.trim().toLowerCase() !== found.text.trim().toLowerCase();

function check(where, found, must) {
  const names = new Set(found.map((f) => f.name));
  for (const name of must) assert.ok(names.has(name), `${where}: "${name}" is on the first screen (found: ${[...names].join(", ")})`);
  const bare = found.filter((f) => !explains(f));
  assert.deepEqual(bare.map((f) => `${f.name}: "${f.text}" has ${f.title === null ? "no title" : `the title "${f.title}"`}`), [], `${where}: every term of the first screen has a hover explanation`);
}

test("the glossary: each explanation is one or two plain sentences with no placeholder and none of the words the desk avoids", () => {
  const all = Object.entries(glossary).flatMap(([name, value]) => {
    if (typeof value === "string") return [[name, value]];
    if (typeof value === "function") return [[`${name}()`, value(110002, false)], [`${name}(spot)`, value(110002, true)]].filter(([, v]) => typeof v === "string" || typeof v === "undefined");
    return [];
  });
  assert.ok(all.length >= 14, "the glossary holds its terms");
  for (const [name, words] of all) {
    if (typeof words !== "string") continue;
    assert.ok(words.length >= 40 && words.length <= 260, `${name}: ${words.length} characters`);
    assert.ok(/\.$/.test(words), `${name}: ends with a full stop`);
    assert.doesNotMatch(words, /—| – |robust|seamless|leverage the|undefined|\[object/i, name);
    const sentences = words.split(/(?<=\.)\s+/).filter(Boolean);
    assert.ok(sentences.length <= 4, `${name}: ${sentences.length} sentences`);
  }
  // spot has no leverage: its tip does not promise one
  assert.doesNotMatch(glossary.tickLotTip(5, true), /Max/);
  assert.match(glossary.tickLotTip(5, false), /Max: the highest leverage this market allows\./);
});

test("the Classic first screen: every term on it has a hover explanation", { skip }, async () => {
  await desk.open({ width: 1600, height: 900, labs: false });
  await desk.run(30);
  check("classic", await scan(), ["OBI", "VPIN", "Cross", "Margin", "Mark - Oracle", "Tick / Lot / Max", "HIP-3 Guard", "Perp pulse", "Smart Maker (the button's engine)"]);
  assert.deepEqual(desk.page.errors, []);
});

test("the CLEAN first screen (what a first start opens): every term on it has a hover explanation", { skip }, async () => {
  await desk.open({ width: 1600, height: 900, firstRun: true, labs: false });
  await desk.page.waitFor(() => document.querySelector("[data-cockpit-switch]")?.dataset.cockpit === "clean", { what: "CLEAN" });
  await desk.run(30);
  for (let i = 0; i < 3 && (await desk.has("^Got it$", "body")); i += 1) await desk.press("^Got it$", "body");
  const found = await scan();
  check("clean", found, ["Cross", "Margin", "Tick / Lot / Max", "Smart Maker (the button's engine)"]);
  // a fresh folder has the Pro switch off: the advanced microstructure terms (OBI, VPIN) are not on the first screen at all
  assert.deepEqual(found.filter((f) => f.name === "OBI" || f.name === "VPIN"), [], "a first start shows no OBI or VPIN: they are Pro metrics");
  assert.deepEqual(desk.page.errors, []);
});

test("the empty Execution log defines its own word: a markout is how the price moved after a fill", { skip }, async () => {
  await desk.open({ width: 1600, height: 900, labs: false });
  await desk.run(8);
  await desk.bottomTab("^Execution log");
  const hint = await desk.text("[data-empty-state=log] .empty-hint");
  assert.match(hint, /markout: how the price moved 5 s and 30 s after\.$/);
});

test("after a first order the log's own words explain themselves: Engine, Action, Order / event (Alo, oid), Decide and Sign (microseconds)", { skip }, async () => {
  await desk.open({ width: 1600, height: 900, labs: false });
  await desk.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 100 });
  await desk.run(10);
  await desk.bottomTab("^Execution log");
  const heads = await desk.page.evaluate(() => Object.fromEntries([...document.querySelectorAll("[data-bottom-panel] thead th")].map((th) => [th.textContent.trim(), th.getAttribute("title")])));
  assert.match(heads.Engine ?? "", /Which part of the desk acted/);
  assert.match(heads.Action ?? "", /PLACE, MODIFY or CANCEL an order, a FILL, a SHIELD .*VERDICT/);
  assert.match(heads["Order / event"] ?? "", /Alo: add liquidity only, a post-only order that never takes\. oid: the exchange's order id\./);
  assert.match(heads.Decide ?? "", /microseconds \(µs\)/);
  assert.match(heads.Sign ?? "", /microseconds \(µs\)/);
  assert.deepEqual(desk.page.errors, []);
});
