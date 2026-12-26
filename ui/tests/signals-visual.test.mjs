// Order flow signals in a real browser, on the desk's simulated core: OBI and VPIN in the order book
// card's header, absorption badges on the book and the ladder, the Toxicity Guard in the Smart Maker
// form and on its task, Adaptive Slice in the Passive TWAP form and on its task, and on the candle
// chart the absorption markers, the open interest profile, the Whale VWAP, the delta on the volume
// profile's rows and the TPO from Hyperliquid's 30m candles, at 1920x1080, 1536x864 and 1280x720
// with no overflow and no Error Boundary.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { findBrowser, launch, serve } from "./browser.mjs";
import { probeLayout } from "./layout-probe.mjs";
import { obiShare } from "../src/book.ts";

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const browser = findBrowser();
const skip = browser ? false : "no Chrome, Chromium or Edge on this machine (set CHROME_PATH to run the browser tests)";
const VIEWPORTS = [
  [1920, 1080],
  [1536, 864],
  [1280, 720],
];
const CHART = "main [data-axis-rows]";

let out;
let server;
let page;

before(async () => {
  if (skip) return;
  out = mkdtempSync(path.join(os.tmpdir(), "kerf-signals-sandbox-"));
  const built = spawnSync(process.execPath, [path.join(UI, "node_modules/vite/bin/vite.js"), "build", "--config", "vite.sandbox.config.ts", "--outDir", out, "--emptyOutDir", "--logLevel", "error"], { cwd: UI, encoding: "utf8" });
  assert.equal(built.status, 0, `the sandbox build failed:\n${built.stdout}\n${built.stderr}`);
  server = await serve(out, { routes: { "/": "sandbox.html" } });
  page = await launch(browser, { width: 1920, height: 1080 });
});

after(async () => {
  await page?.close();
  await server?.close();
  if (out) rmSync(out, { recursive: true, force: true });
});

// helpers

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const frame = () => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))));

async function run(ticks) {
  await page.evaluate((n) => window.__KERF_SANDBOX__.run(n), ticks);
  await frame();
}

/** ticks of simulated time, in steps the page can keep up with */
async function runFor(ticks) {
  for (let left = ticks; left > 0; left -= 200) await run(Math.min(200, left));
}

/** runs the simulated clock, one tick at a time, until `test(desk)` (a function of the simulated desk, written in the page) is true; the ticks it took, or -1 */
const runUntil = (test, max = 8_000) =>
  page.evaluate(
    (source, limit) => {
      const sandbox = window.__KERF_SANDBOX__;
      const desk = sandbox.desk();
      const done = new Function("desk", `return (${source})(desk);`);
      for (let i = 0; i < limit; i += 1) {
        if (done(desk)) return i;
        sandbox.run(1);
      }
      return done(desk) ? limit : -1;
    },
    String(test),
    max,
  );

const post = (path_, body = {}) => page.evaluate((p, b) => window.__KERF_SANDBOX__.post(p, b), path_, body);
const state = () => page.evaluate(() => window.__KERF_SANDBOX__.desk().state());
const requests = (path_) => page.evaluate((p) => window.__KERF_SANDBOX__.requests.filter((r) => r.path.split("?")[0] === p), path_);
const clearRequests = () => page.evaluate(() => window.__KERF_SANDBOX__.requests.splice(0));
const stored = (key) => page.evaluate((k) => localStorage.getItem(k), key);
const text = (selector) => page.evaluate((s) => document.querySelector(s)?.innerText.replace(/\s+/g, " ").trim() ?? "", selector);

/** Opens the desk (a fixed market, the clock held), preferences already stored in the browser. */
async function openDesk({ width = 1920, height = 1080, prefs = {}, coin = "HYPE" } = {}) {
  page.errors.length = 0;
  page.requests.length = 0;
  await page.viewport(width, height);
  await page.goto(`${server.url}/?seed=42&frozen=1`);
  await page.evaluate((values) => {
    localStorage.clear();
    for (const [key, value] of Object.entries(values)) localStorage.setItem(key, value);
  }, prefs);
  await page.goto(`${server.url}/?seed=42&frozen=1`);
  await page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]').length === 4, { what: "the desk on its simulated core" });
  await run(8);
  if (coin !== "HYPE") await post("/api/select", { coin });
}

async function mainTab(name, words) {
  await page.click((n) => [...document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]')].find((b) => b.textContent.includes(n)), name);
  await page.waitFor((w) => document.querySelector("main").innerText.toUpperCase().includes(w), { args: [words], what: `the ${name} tab` });
}

const findButton = (pattern, scope) => {
  const re = new RegExp(pattern, "i");
  const root = scope ? document.querySelector(scope) : document;
  return [...(root?.querySelectorAll('button, [role="tab"], [role="menuitem"], [role="menuitemcheckbox"], [role="switch"]') ?? [])].filter((b) => b.offsetParent !== null && !b.disabled && re.test(b.textContent.trim())).sort((a, b) => a.textContent.length - b.textContent.length)[0];
};
const press = async (pattern, scope = "main") => {
  await page.click(findButton, pattern, scope);
  await frame();
};
const has = (pattern, scope = "main") => page.evaluate(`Boolean((${findButton})(${JSON.stringify(pattern)}, ${JSON.stringify(scope)}))`);

/** The Smart Maker tab with the candle chart on it. */
async function openChart(options) {
  await openDesk(options);
  await mainTab("Smart Maker & Ladder", "ORDER ENTRY");
  await press("^Candles$");
  await page.waitFor((selector) => Boolean(document.querySelector(selector)?.dataset.axisRows), { args: [CHART], what: "the candle chart" });
  await run(4);
}

async function typeInto(selector, value) {
  const found = await page.evaluate((s) => {
    const el = document.querySelector(s);
    if (!el) return false;
    el.focus();
    el.select();
    return true;
  }, selector);
  assert.ok(found, `no field: ${selector}`);
  if (value === "") await page.cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Delete", code: "Delete", windowsVirtualKeyCode: 46 });
  else await page.cdp("Input.insertText", { text: value });
  await frame();
}

async function key(name, extra = {}) {
  const codes = { Enter: 13, Escape: 27, k: 75 };
  await page.cdp("Input.dispatchKeyEvent", { type: "keyDown", key: name, code: name.length === 1 ? `Key${name.toUpperCase()}` : name, windowsVirtualKeyCode: codes[name], text: name === "Enter" ? "\r" : undefined, ...extra });
  await page.cdp("Input.dispatchKeyEvent", { type: "keyUp", key: name, code: name.length === 1 ? `Key${name.toUpperCase()}` : name, windowsVirtualKeyCode: codes[name], ...extra });
  await frame();
}

async function probe(where) {
  const defects = await page.evaluate(probeLayout);
  assert.deepEqual(defects, [], `${where}: the layout holds`);
  assert.deepEqual(page.errors, [], `${where}: no console error`);
  const boundary = await page.evaluate(() => /something went wrong|error boundary/i.test(document.body.innerText));
  assert.equal(boundary, false, `${where}: no panel tripped its Error Boundary`);
}

const chartSignals = () => page.evaluate((selector) => JSON.parse(document.querySelector(selector)?.dataset.chartSignals ?? "null"), CHART);
const cardHeight = () => page.evaluate(() => document.querySelector("aside section.panel:last-child").getBoundingClientRect().height);

// the order book card

test("the order book card: OBI and VPIN under the title at three sizes, in every view, with the card keeping its size", { skip }, async () => {
  for (const [width, height] of VIEWPORTS) {
    const at = `${width}x${height}`;
    await openDesk({ width, height });
    await page.waitFor(() => document.querySelector("[data-flow-signals]")?.dataset.vpin !== "", { what: "the signals" });
    await run(4);
    const strip = await text("[data-flow-signals]");
    assert.match(strip, /^OBI \d+% \d+% VPIN \d\.\d\d \d+\/10/, `${at}: ${strip}`);
    // the numbers on the strip are the core's, and the bar is the shares of the helper: the bids from the left, the asks from the right
    const read = await page.evaluate(() => {
      const el = document.querySelector("[data-flow-signals]");
      const bar = el.querySelector("[data-obi-bar]");
      const vpin = el.querySelector("[data-vpin-fill]");
      return { obi: Number(el.dataset.obi), vpin: Number(el.dataset.vpin), bid: parseFloat(bar.querySelector("[data-obi-bid-fill]").style.width), ask: parseFloat(bar.querySelector("[data-obi-ask-fill]").style.width), side: bar.dataset.obiSide, bar: bar.getBoundingClientRect().width, vpinFill: parseFloat(vpin.style.width), vpinTone: vpin.dataset.vpinFill };
    });
    const share = obiShare(read.obi);
    assert.ok(Math.abs(read.bid - share.bidPct) < 0.6 && Math.abs(read.ask - share.askPct) < 0.6, `${at}: the bar is ${read.bid}% / ${read.ask}%, the helper says ${share.bidPct}% / ${share.askPct}%`);
    assert.equal(read.side, share.side);
    assert.ok(Math.abs(read.vpinFill - read.vpin * 100) < 0.6, `${at}: the gauge is filled to ${read.vpinFill}% for VPIN ${read.vpin}`);
    assert.equal(read.vpinTone, read.vpin >= 0.8 ? "extreme" : read.vpin >= 0.6 ? "high" : "calm");
    assert.ok(read.bar >= 72, `${at}: a bar you can read: ${read.bar}px`);
    const micro = (await state()).micro;
    assert.equal(micro.coin, "HYPE");
    assert.ok(Math.abs(micro.vpin - read.vpin) < 0.01 && Math.abs(micro.obi - read.obi) < 0.01, `${at}: the strip shows the state's numbers`);
    // the same card and the same strip in the four views, at the same height
    const height0 = await cardHeight();
    for (const view of ["Book", "DOM", "Tape", "X-Ray"]) {
      await press(`^${view}$`, "aside");
      await run(2);
      assert.equal(await cardHeight(), height0, `${at}: the card keeps its height in ${view}`);
      assert.ok(await page.evaluate(() => Boolean(document.querySelector("[data-flow-signals]"))), `${at}: the strip is there in ${view}`);
      await probe(`${at} · ${view}`);
    }
  }
});

test("the strip says — until the desk has the numbers, and follows the market that is selected", { skip }, async () => {
  await openDesk();
  await page.evaluate(() => {
    window.__KERF_SANDBOX__.mangle = new Function("message", 'return message.t === "state" ? { ...message, micro: null } : message;');
  });
  await run(4);
  assert.equal(await text("[data-flow-signals]"), "OBI — VPIN — —", "no signals at all (a core before this feature, or before its first book)");
  assert.equal(await page.evaluate(() => document.querySelector("[data-flow-signals]").dataset.obi), "");
  await page.evaluate(() => {
    window.__KERF_SANDBOX__.mangle = new Function("message", 'return message.t === "state" && message.micro ? { ...message, micro: { ...message.micro, vpin: null, vpin_buckets: 3, obi: null } } : message;');
  });
  await run(4);
  assert.equal(await text("[data-flow-signals]"), "OBI — VPIN — 3/10", "five buckets are not full yet: VPIN has no value, and the count says how far it is");
  await page.evaluate(() => (window.__KERF_SANDBOX__.mangle = null));
  await post("/api/select", { coin: "ETH" });
  await run(8);
  assert.match(await text("[data-flow-signals]"), /^OBI \d+% \d+% VPIN \d\.\d\d \d+\/10/);
  assert.equal((await state()).micro.coin, "ETH");
  await probe("ETH");
});

test("an absorption is a badge on the row of its price, in the book and in the ladder, with its tooltip, and it is gone after a minute", { skip }, async () => {
  await openDesk({ prefs: { "kerf.domView": "book" } });
  // an absorption of each side, put on the touch the book shows now (the simulated touch moves every tick, so a real one is rarely on a row that is still there)
  await page.evaluate(() => {
    const sandbox = window.__KERF_SANDBOX__;
    let done = false;
    sandbox.mangle = (message) => {
      if (message.t !== "state" || done) return message;
      done = true;
      const market = sandbox.desk().byCoin.get("HYPE");
      const events = [
        { side: "ask", px: market.ask, hit_usd: 410_300, shown_usd: 120_000, at_ms: message.now - 2_000 },
        { side: "bid", px: market.bid, hit_usd: 96_000, shown_usd: 30_000, at_ms: message.now - 4_000 },
      ];
      return { ...message, micro: { ...message.micro, absorbing: "ask", absorptions: [...events, ...message.micro.absorptions] } };
    };
  });
  await run(2);
  await page.evaluate(() => (window.__KERF_SANDBOX__.mangle = null));
  // a badge of EACH side, not any two: the list of absorptions reaches the page at once and the book a frame later, so for a frame the
  // new list is drawn on the rows of the book from before - the bid one and one of the simulated market's own (two "bid", no "ask").
  // A loaded machine can read that frame (seen once in a whole run of the suite, v1.2.2).
  const sidesOn = (selector) => page.evaluate((s) => [...document.querySelectorAll(s)].map((el) => el.dataset.absorption), selector);
  await page.waitFor(
    () => {
      const sides = [...document.querySelectorAll("aside [data-absorption]")].map((el) => el.dataset.absorption);
      return sides.includes("ask") && sides.includes("bid");
    },
    { what: "a badge on each touch of the book", timeout: 5_000 },
  ).catch(async (error) => assert.fail(`${error.message}: the book shows ${JSON.stringify(await sidesOn("aside [data-absorption]"))}`));
  const badges = await page.evaluate(() =>
    [...document.querySelectorAll("aside [data-absorption]")].map((el) => {
      const row = el.closest(".group");
      return { side: el.dataset.absorption, title: el.title, text: el.innerText, cls: el.className, rowTitle: row.title, opacity: Number(el.style.opacity), price: row.querySelector("span.num")?.innerText };
    }),
  );
  const ask = badges.find((badge) => badge.side === "ask");
  const bid = badges.find((badge) => badge.side === "bid");
  assert.ok(ask && bid, JSON.stringify(badges.map((b) => b.side)));
  assert.equal(ask.text, "ABS");
  assert.match(ask.title, /^Absorption at the best ask [\d.,]+: resistance\nbuys hit \$410,300 into \$120,000 shown, and the level held\n\d+ s ago$/);
  assert.match(bid.title, /^Absorption at the best bid [\d.,]+: support\nsells hit \$96,000 into \$30,000 shown, and the level held\n\d+ s ago$/);
  assert.ok(/border-ask/.test(ask.cls) && /border-bid/.test(bid.cls), "the colour of the side that held (its border and tint; the word is in the text colour for contrast)");
  assert.ok(ask.opacity > 0.9 && ask.opacity <= 1, `a fresh one is strong: ${ask.opacity}`);
  assert.ok(ask.rowTitle.includes("Absorption at the best ask"), "the whole row says it too");
  // the badge stands clear of the price beside it: it was flush against the first digit of the price on a narrow book
  const gaps = await page.evaluate(() => [...document.querySelectorAll("aside [data-absorption]")].map((el) => { const price = el.closest(".group").querySelector("span.num"); return Math.round((price.getBoundingClientRect().left - el.getBoundingClientRect().right) * 10) / 10; }));
  assert.ok(gaps.length >= 2 && gaps.every((gap) => gap >= 3.5), `the badge is 4 px clear of the price: ${gaps}`);
  const best = await page.evaluate(() => window.__KERF_SANDBOX__.desk().byCoin.get("HYPE").ask);
  assert.ok(Math.abs(Number(ask.price.replace(/,/g, "")) - best) < 0.1);
  // the strip says which side took the flow
  assert.equal(await page.evaluate(() => document.querySelector("[data-flow-signals] [data-absorbing]")?.dataset.absorbing ?? null), "ask");
  await probe("book with badges");
  // the DOM ladder: the same badges on the rows of the prices
  await press("^DOM$", "aside");
  await run(1);
  await page.waitFor(
    () => {
      const sides = [...document.querySelectorAll("[data-ladder-row] [data-absorption]")].map((el) => el.dataset.absorption);
      return sides.includes("ask") && sides.includes("bid");
    },
    { what: "a badge of each side on the ladder", timeout: 5_000 },
  ).catch(async (error) => assert.fail(`${error.message}: the ladder shows ${JSON.stringify(await sidesOn("[data-ladder-row] [data-absorption]"))}`));
  const ladder = await page.evaluate(() => [...document.querySelectorAll("[data-ladder-row] [data-absorption]")].map((el) => ({ side: el.dataset.absorption, row: el.closest("[data-ladder-row]").dataset.ladderRow, title: el.title })));
  assert.ok(ladder.some((item) => item.side === "ask") && ladder.some((item) => item.side === "bid"), JSON.stringify(ladder));
  assert.ok(ladder.every((item) => item.title.startsWith("Absorption at the best")));
  await probe("ladder with badges");
  // a minute later they are gone: nothing on the rows is a minute old
  await runFor(520);
  const ages = await page.evaluate(() => [...document.querySelectorAll("aside [data-absorption]")].map((el) => el.title.split("\n").pop()));
  assert.ok(ages.every((age) => /^\d+ s ago$/.test(age) && Number.parseInt(age, 10) < 60), `badges older than a minute: ${ages.join(", ")}`);
});

// the tape's whale filter

test("TAPE: a minimum size with presets of $10k, $25k and $100k and a custom one, remembered, and the empty list says why", { skip }, async () => {
  for (const [width, height] of VIEWPORTS) {
    const at = `${width}x${height}`;
    // one row for every print (the grouped view, the default since v1.2.3, has a Fills column of its own and its rows are sweeps): the size and the notional are the cells this test reads
    await openDesk({ width, height, prefs: { "kerf.domView": "tape", "kerf.tape.grouping": "trade" } });
    await runFor(1_200);
    await page.waitFor(() => document.querySelectorAll("[data-whale-filter]").length === 1, { what: "the filter" });
    const sizes = () =>
      page.evaluate(() =>
        [...document.querySelectorAll("aside .grid.h-4")]
          .map((row) => row.querySelectorAll("span")[3]?.innerText ?? "")
          .filter((t) => /^\$/.test(t) && t !== "$ Notional")
          .map((t) => {
            const m = t.match(/^\$([\d.]+)([KM]?)$/);
            return m ? Number(m[1]) * (m[2] === "M" ? 1e6 : m[2] === "K" ? 1e3 : 1) : 0;
          }),
      );
    const all = await sizes();
    assert.ok(all.length >= 5 && Math.min(...all) < 10_000, `${at}: the tape lists small prints too (${all.slice(0, 8).join(", ")})`);
    assert.equal(await page.evaluate(() => document.querySelector("[data-whale-preset='all']").getAttribute("aria-pressed")), "true");
    await press("^25K$", "[data-whale-filter]");
    await run(2);
    assert.equal(await stored("kerf.whale.minUsd"), "25000", `${at}: remembered`);
    assert.equal(await page.evaluate(() => document.querySelector("[data-whale-preset='25000']").getAttribute("aria-pressed")), "true");
    assert.equal(await page.evaluate(() => document.querySelector("[data-whale-custom]").value), "25000");
    const big = await sizes();
    assert.ok(big.length > 0 && big.every((usd) => usd >= 25_000), `${at}: only prints of $25k or more: ${big.join(", ")}`);
    assert.match(await text("[data-whale-count]"), /^\d+\/\d+$/, `${at}: how many of the held prints pass`);
    await probe(`${at} · tape filtered`);
    // a custom size, typed
    await typeInto("[data-whale-custom]", "15000");
    assert.equal(await stored("kerf.whale.minUsd"), "15000");
    assert.equal(await page.evaluate(() => document.querySelectorAll("[data-whale-filter] [aria-pressed='true']").length), 0, `${at}: no preset is pressed for a size of its own`);
    const custom = await sizes();
    assert.ok(custom.length > 0 && custom.every((usd) => usd >= 15_000), `${at}: ${custom.join(", ")}`);
    // a size nobody printed
    await typeInto("[data-whale-custom]", "999999999");
    assert.match(await text("[data-whale-empty]"), /^No print of \$1000M or more among the last \d+ the tape holds$/);
    // All again
    await press("^All$", "[data-whale-filter]");
    assert.equal(await stored("kerf.whale.minUsd"), "");
    assert.ok((await sizes()).some((usd) => usd < 10_000));
  }
  // remembered across a reload
  await openDesk({ prefs: { "kerf.domView": "tape", "kerf.whale.minUsd": "100000" } });
  assert.equal(await page.evaluate(() => document.querySelector("[data-whale-preset='100000']").getAttribute("aria-pressed")), "true");
});

// the Smart Maker form: the Toxicity Guard

const MAKER_PREFS = { "kerf.open.maker-advanced": "1", "kerf.open.toxicity": "1" };

test("the Toxicity Guard: off by default and said so, with its four thresholds in a row that opens, at three sizes", { skip }, async () => {
  for (const [width, height] of VIEWPORTS) {
    const at = `${width}x${height}`;
    await openDesk({ width, height, prefs: MAKER_PREFS });
    await mainTab("Smart Maker & Ladder", "ORDER ENTRY");
    await page.waitFor(() => Boolean(document.querySelector("[data-toxicity-guard]")), { what: "the guard's switch" });
    await page.evaluate(() => document.querySelector("[data-toxicity-guard]").scrollIntoView({ block: "center" }));
    const off = await page.evaluate(() => {
      const el = document.querySelector("[data-toxicity-guard] [role=switch]");
      return { checked: el.getAttribute("aria-checked"), title: el.title, text: el.innerText.replace(/\s+/g, " ") };
    });
    assert.equal(off.checked, "false", `${at}: off by default`);
    assert.match(off.text, /^Toxicity Guard steps back on one-sided flow · the A\/B run did not show a clear edge$/);
    assert.equal(await page.evaluate(() => document.querySelector("[data-toxicity-guard] [data-toxicity-tag]").textContent), "Experimental - off by default", `${at}: its tag`);
    assert.match(off.title, /^Experimental - off by default\./);
    assert.match(off.title, /took 10-25% less of the adverse moves, but its 5 s markout was not better: -1\.46 bps with the guard against -1\.28 bps without/);
    assert.match(off.title, /does not improve them/);
    assert.equal(await page.evaluate(() => document.querySelectorAll("[data-toxicity-thresholds]").length), 0, "no thresholds while it is off");
    assert.match(await text("main"), /advanced execution/i);
    // on: the row of thresholds, open (the fold was left open), with the core's own values
    await press("^Toxicity Guard", "[data-toxicity-guard]");
    await page.waitFor(() => Boolean(document.querySelector("[data-toxicity-thresholds]")), { what: "the thresholds" });
    const fields = await page.evaluate(() => [...document.querySelectorAll("[data-toxicity-guard] label")].map((label) => [label.querySelector(".label").innerText.toLowerCase(), label.querySelector("input").value]));
    assert.deepEqual(fields, [["vpin high", "0.6"], ["vpin pause", "0.8"], ["book against", "0.3"], ["hold", "1.5"]]);
    assert.match(await text("[data-toxicity-help]"), /^Experimental - off by default\. When the flow turns one-sided .* did not show a clear edge: .* the first second of a move is its worst/i);
    assert.match(await text("[data-toxicity-help]"), /It changes which fills you get; it does not improve them\./);
    await probe(`${at} · the guard open`);
    // closed: the thresholds fold into one line
    await press("Thresholds", "[data-toxicity-guard]");
    assert.match(await text("[data-toxicity-thresholds]"), /^▸ Thresholds VPIN 0\.6 \/ 0\.8 · book 0\.3 · hold 1\.5 s$/i);
    assert.equal(await stored("kerf.open.toxicity"), "0");
    await probe(`${at} · the guard folded`);
  }
});

test("the Toxicity Guard is sent only when it is on, with the thresholds as typed; a setting the core would not take stops the start; a split order has none", { skip }, async () => {
  await openDesk({ prefs: MAKER_PREFS });
  await mainTab("Smart Maker & Ladder", "ORDER ENTRY");
  await page.waitFor(() => Boolean(document.querySelector("#maker-start")));
  await clearRequests();
  // off: no `toxicity` in the request at all
  await page.click(() => document.getElementById("maker-start"));
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/chase/start"), { what: "the start" });
  const plain = (await requests("/api/chase/start")).at(-1);
  assert.equal(plain.ok, true, plain.error);
  assert.ok(!("toxicity" in plain.body), "the core's default is off: nothing is sent");
  const task = (await state()).chases.at(-1);
  assert.equal(task.toxicity.enabled, false);
  assert.equal(await page.evaluate(() => document.querySelectorAll("[data-toxicity-badge]").length), 0, "a guard that is off has no badge");
  await post("/api/cancel-all", {});
  // on, with loose thresholds so that the simulated flow sets it off
  await press("^Toxicity Guard", "[data-toxicity-guard]");
  await page.waitFor(() => document.querySelectorAll("[data-toxicity-guard] input").length === 4, { what: "the four fields" });
  await typeInto("[data-toxicity-guard] label:nth-of-type(1) input", "0.3");
  await typeInto("[data-toxicity-guard] label:nth-of-type(2) input", "0.6");
  await typeInto("[data-toxicity-guard] label:nth-of-type(3) input", "0.05");
  await typeInto("[data-toxicity-guard] label:nth-of-type(4) input", "2");
  // a pause under the step back is refused in words, and the button says why
  await typeInto("[data-toxicity-guard] label:nth-of-type(2) input", "0.2");
  assert.match(await text("[data-toxicity-guard]"), /not under VPIN high/);
  assert.equal(await page.evaluate(() => document.getElementById("maker-start").title), "Toxicity Guard, VPIN pause: not under VPIN high.");
  await clearRequests();
  await page.click(() => document.getElementById("maker-start"));
  await frame();
  assert.equal((await requests("/api/chase/start")).length, 0, "nothing was sent");
  assert.match(await text("main"), /Toxicity Guard, VPIN pause: not under VPIN high\./);
  await typeInto("[data-toxicity-guard] label:nth-of-type(2) input", "0.6");
  // one press is one order: a button takes the next press 0.4 s after its answer
  await sleep(450);
  await page.click(() => document.getElementById("maker-start"));
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/chase/start"), { what: "the start with the guard" });
  const guarded = (await requests("/api/chase/start")).at(-1);
  assert.equal(guarded.ok, true, guarded.error);
  assert.deepEqual(guarded.body.toxicity, { enabled: true, vpin_high: 0.3, vpin_pause: 0.6, obi_against: 0.05, retreat_ticks: 1, hold_ms: 2000, vpin_release: 0.1, absorption_returns: true });
  // the task says it is on, and what it is doing; with these thresholds the simulated flow sets it off
  await page.waitFor(() => Boolean(document.querySelector("[data-toxicity-badge]")), { what: "the guard's badge" });
  assert.match(await page.evaluate(() => document.querySelector("[data-toxicity-badge]").dataset.toxicityBadge), /^(Armed|Retreat|Off book)$/);
  const moved = await runUntil((desk) => desk.state().chases.some((chase) => chase.toxicity.state !== "none"), 6_000);
  assert.ok(moved >= 0, "the guard held the order back at least once");
  await run(1);
  assert.match(await page.evaluate(() => document.querySelector("[data-toxicity-badge]").dataset.toxicityBadge), /^(Retreat|Off book)$/);
  assert.match(await page.evaluate(() => document.querySelector("[data-toxicity-badge]").closest(".panel").innerText.replace(/\s+/g, " ")), /\b(retreat|off book)\b/i, "the state chip of the task says it too");
  // the guard's line is in the body of the card: its + opens it (the badge of the header says the state on a folded card)
  await page.evaluate(() => document.querySelector("[data-toxicity-badge]").closest(".panel").querySelector('button[aria-expanded="false"]')?.click());
  await page.waitFor(() => document.querySelector("[data-toxicity-line]") !== null, { what: "the open card" });
  const line = await text("[data-toxicity-line]");
  assert.match(line, /^toxicity guard (retreat|off book) VPIN (\d\.\d\d|—) · book [+-]?\d\.\d\d \d+ retreats? · \d+ off the book · \d+ returns? on absorption$/i);
  assert.match(await page.evaluate(() => document.querySelector("[data-toxicity-badge]").title), /Toxicity Guard: /);
  await probe("the task with the guard");
  await post("/api/cancel-all", {});
  // a split order: the switch is disabled and says why, and nothing about the guard is sent
  await post("/api/cancel-all", {});
  await clearRequests();
  await page.evaluate(() => document.querySelector("[data-toxicity-guard]").scrollIntoView({ block: "center" }));
  const splitOk = await page.evaluate(() => Boolean([...document.querySelectorAll("main [role=switch]")].find((el) => /Split across/i.test(el.innerText))));
  if (splitOk) {
    await press("Split across", "main");
    await run(2);
    const gone = await page.evaluate(() => {
      const el = document.querySelector("[data-toxicity-guard] [role=switch]");
      return { disabled: el.getAttribute("aria-disabled"), text: el.innerText.replace(/\s+/g, " ") };
    });
    if (gone.disabled === "true") {
      assert.match(gone.text, /not used when the order is split across deployers/);
      await page.click(() => document.getElementById("maker-start"));
      await page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/chase/start"), { what: "the split start" });
      const split = (await requests("/api/chase/start")).at(-1);
      assert.equal(split.body.split, true);
      assert.ok(!("toxicity" in split.body), "a split order carries no guard");
    }
  }
});

// the Passive TWAP form: Adaptive Slice

const TWAP_PREFS = { "kerf.open.twap-advanced": "1" };

async function twapForm() {
  await mainTab("Smart Maker & Ladder", "ORDER ENTRY");
  await press("^Passive TWAP$");
  // v1.2.1: a short ticket (1280x720) does not print the line that says what the order type is, so the form is told by its own markup
  await page.waitFor(() => /Post-only slices spread over a set time/.test(document.querySelector('main [data-ticket="twap"] [data-form-what]')?.textContent ?? ""), { what: "the TWAP form" });
}

test("Adaptive Slice: off by default, its settings and a preview that follows the book, at three sizes", { skip }, async () => {
  for (const [width, height] of VIEWPORTS) {
    const at = `${width}x${height}`;
    await openDesk({ width, height, prefs: TWAP_PREFS });
    await twapForm();
    await page.evaluate(() => document.querySelector("[data-adaptive-slice]").scrollIntoView({ block: "center" }));
    const off = await page.evaluate(() => {
      const el = document.querySelector("[data-adaptive-slice] [role=switch]");
      return { checked: el.getAttribute("aria-checked"), text: el.innerText.replace(/\s+/g, " "), title: el.title };
    });
    assert.equal(off.checked, "false", `${at}: off by default`);
    assert.equal(off.text, "Adaptive Slice slices follow the book, the duration holds");
    assert.match(off.title, /never smaller than what the even schedule would have released by now/);
    assert.equal(await page.evaluate(() => document.querySelectorAll("[data-adaptive-preview]").length), 0);
    await press("^Adaptive Slice", "[data-adaptive-slice]");
    await page.waitFor(() => Boolean(document.querySelector("[data-adaptive-preview]")), { what: "the preview" });
    const fields = await page.evaluate(() => [...document.querySelectorAll("[data-adaptive-slice] label")].map((label) => [label.querySelector(".label").innerText.toLowerCase(), label.querySelector("input").value]));
    assert.deepEqual(fields, [["depth share", "25"], ["depth", "10"], ["min gap", "5"], ["max gap", "60"], ["max slice", ""], ["pace cap", "4"]]);
    // the pace cap sits beside the max slice, so the block is no taller for it, and it stays inside the block
    const rows = await page.evaluate(() => {
      const labels = [...document.querySelectorAll("[data-adaptive-slice] label")];
      const box = document.querySelector("[data-adaptive-slice]").getBoundingClientRect();
      const [slice, pace] = labels.slice(4).map((label) => label.getBoundingClientRect());
      return { sameRow: Math.abs(slice.top - pace.top) < 1, inside: labels.every((label) => label.getBoundingClientRect().right <= box.right + 0.5), suffix: labels[5].querySelector("span.pointer-events-none")?.textContent };
    });
    assert.deepEqual(rows, { sameRow: true, inside: true, suffix: "×" }, `${at}: the pace cap field`);
    // the preview says what limits the first slice: on a book this deep (a quarter of it is far more than $10,000 over 30 minutes) it is the pace cap
    const preview = await text("[data-adaptive-preview]");
    assert.match(preview, /^Slices follow the book: each is 25% of the size on your side within 10 bps, 5 to 60 s apart\. On this book the first one is about \$[\d,.]+, held to 4× the even pace \(\$[\d,.]+ shown, lean [+-]\d\.\d\), the next about \d+ s later\. The duration holds: a slice is raised when the even schedule \(\$[\d,.]+ each\) would be ahead of it\.$/, `${at}: ${preview}`);
    await probe(`${at} · adaptive open`);
    // folded, the tuning row says that Adaptive Slice is on
    await press("Advanced execution", "main");
    assert.match(await text("main"), /Adaptive 25%/, "the summary of the tuning row says it");
    await press("Advanced execution", "main");
    // a refused setting is said next to its field, and stops the start
    await typeInto("[data-adaptive-slice] label:nth-of-type(3) input", "2");
    assert.match(await text("[data-adaptive-slice]"), /5 s or more/);
    // and so is a pace cap outside 1 to 20
    await typeInto("[data-adaptive-slice] label:nth-of-type(6) input", "25");
    assert.match(await text("[data-adaptive-slice]"), /1 to 20 ×/);
    await probe(`${at} · adaptive with refused settings`);
  }
});

test("Adaptive Slice is sent only when it is on; the TWAP card shows what its last slice stood on, and when it was raised to keep the duration", { skip }, async () => {
  await openDesk({ prefs: TWAP_PREFS });
  await twapForm();
  await clearRequests();
  // off: the even schedule, nothing about it in the request
  await press("^Start Passive TWAP", "main");
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/twap/start"), { what: "the start" });
  const plain = (await requests("/api/twap/start")).at(-1);
  assert.equal(plain.ok, true, plain.error);
  assert.ok(!("adaptive" in plain.body));
  await post("/api/cancel-all", {});
  // on: a small share of the depth, so that the slices fall behind the schedule and are raised
  await press("^Adaptive Slice", "[data-adaptive-slice]");
  await page.waitFor(() => document.querySelectorAll("[data-adaptive-slice] input").length === 6);
  await typeInto("[data-adaptive-slice] label:nth-of-type(1) input", "0.2");
  await typeInto("[data-adaptive-slice] label:nth-of-type(5) input", "400");
  await press("^5m$", "main");
  await clearRequests();
  // one press is one order: a button takes the next press 0.4 s after its answer
  await sleep(450);
  await press("^Start Passive TWAP", "main");
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/twap/start"), { what: "the adaptive start" });
  const sent = (await requests("/api/twap/start")).at(-1);
  assert.equal(sent.ok, true, sent.error);
  assert.deepEqual(sent.body.adaptive, { depth_share: 0.002, depth_bps: 10, min_interval_ms: 5000, max_interval_ms: 60000, max_slice_usd: 400, pace_cap: 4 });
  // the core's answer echoes it, and the card has the block
  const first = await runUntil((desk) => desk.state().twaps[0]?.adaptive_last != null, 4_000);
  assert.ok(first >= 0, "a first slice");
  await run(2);
  assert.deepEqual((await state()).twaps[0].adaptive, sent.body.adaptive);
  // the block is in the body of the TWAP's card: its + opens it
  await page.evaluate(() => [...document.querySelectorAll(".task-card")].find((item) => /Passive TWAP/i.test(item.innerText))?.querySelector('button[aria-expanded="false"]')?.click());
  await page.waitFor(() => document.querySelector("[data-adaptive-last]") !== null, { what: "the open TWAP card" });
  const card = await text("[data-adaptive-last]");
  assert.match(card, /^Adaptive Slice · last slice depth \$[\d,]+ within 10 bps · urgency [+-]\d\.\d\d slice \$[\d,.]+ \(0\.2% of the depth\) · next gap \d+ s/i, card);
  assert.match(await page.evaluate(() => document.querySelector("[data-adaptive-last]").closest(".panel").innerText.replace(/\s+/g, " ")), /slices \d+ · adaptive/, "the card does not claim a count it does not know");
  // the duration holds: the slices were too small for the even schedule, and the card says so
  const raised = await runUntil((desk) => desk.state().twaps[0]?.adaptive_last?.held_to_schedule === true, 4_000);
  assert.ok(raised >= 0, "a slice raised to keep the duration");
  await run(2);
  assert.match(await text("[data-adaptive-last]"), /raised to keep the duration/i);
  await probe("the adaptive TWAP card");
});

// the candle chart

const CHART_PREFS = { "kerf.chart.analysis": "absorption,oiProfile,whaleVwap", "kerf.whale.minUsd": "10000" };

test("the chart: OBI and VPIN in the legend, absorption markers, the OI profile with its legend, totals and note, and the Whale VWAP, at three sizes", { skip }, async () => {
  for (const [width, height] of VIEWPORTS) {
    const at = `${width}x${height}`;
    await openChart({ width, height, prefs: CHART_PREFS });
    // the recording of the sandbox starts at the first tick: let it have a few minutes, and an absorption
    await runFor(2_400);
    const ticks = await runUntil((desk) => desk.state().micro?.absorptions?.length >= 1, 12_000);
    assert.ok(ticks >= 0);
    await run(4);
    await page.waitFor(() => /recorded/.test(document.querySelector("[data-flow-note]")?.innerText ?? ""), { what: "the OI note", timeout: 20_000 });
    await page.waitFor((selector) => {
      const s = JSON.parse(document.querySelector(selector)?.dataset.chartSignals ?? "null");
      return s?.oi?.rows > 0 && s?.whale?.prints > 0;
    }, { args: [CHART], what: "the OI profile and the Whale VWAP", timeout: 20_000 });
    const s = await chartSignals();
    // the OI profile: about sixty rows at most, the widest within the room, in the four kinds
    assert.ok(s.oi.rows >= 1 && s.oi.rows <= 61, `${at}: ${s.oi.rows} rows`);
    assert.ok(s.oi.widest > 20 && s.oi.widest <= 140.5, `${at}: the widest row is ${s.oi.widest} px`);
    assert.ok(s.oi.kinds.filter((n) => n > 0).length >= 2, `${at}: more than one kind: ${s.oi.kinds}`);
    const legend = await text("[data-chart-legend='oi']");
    assert.match(legend, /^OI profile new longs [\d.]+[KM]? new shorts [\d.]+[KM]? longs closing [\d.]+[KM]? shorts closing [\d.]+[KM]? net longs [+-]?[\d.]+[KM]? · net shorts [+-]?[\d.]+[KM]?$/, `${at}: ${legend}`);
    assert.equal(await page.evaluate(() => document.querySelectorAll("[data-chart-legend='oi'] i").length), 4, "a swatch for each kind");
    const colors = await page.evaluate(() => [...document.querySelectorAll("[data-chart-legend='oi'] i")].map((el) => el.style.backgroundColor));
    assert.equal(new Set(colors).size, 4, "four distinguishable colours");
    const note = await page.evaluate(() => document.querySelector("[data-flow-note]").innerText);
    assert.match(note, /OI profile: recorded (from \d\d:\d\d|for the whole range)/);
    // the Whale VWAP: its words, its size, its value
    const whale = await text("[data-chart-legend='whale']");
    assert.match(whale, /^VWAP of prints >= \$10k, recorded [\d.,]+ · \d+ prints?$/, `${at}: ${whale}`);
    assert.equal(s.whale.threshold, 10_000);
    assert.ok(s.whale.points > 1 && s.whale.runs >= 1);
    // the markers of the absorptions
    const markLegend = await text("[data-chart-legend='absorption']");
    assert.match(markLegend, /^Absorption ▲ bid held: support ▼ ask held: resistance (\d+ in view|none seen)/, markLegend);
    // the legend's readout of the flow
    const chips = await page.evaluate(() => {
      const el = document.querySelector("[data-chart-flow]");
      return { text: el.innerText.replace(/\s+/g, " "), obi: el.dataset.obi, vpin: el.dataset.vpin };
    });
    assert.match(chips.text, /^OBI [+-]?\d\.\d\d VPIN \d\.\d\d \d+\/10$/, `${at}: ${chips.text}`);
    await probe(`${at} · the chart with its flow layers`);
  }
});

test("the chart: absorption markers stand at the time and price of each event and say what they were; the OI profile names the row under the pointer", { skip }, async () => {
  await openChart({ prefs: CHART_PREFS });
  await runFor(2_400);
  await runUntil((desk) => desk.state().micro?.absorptions?.length >= 1, 12_000);
  await run(4);
  await page.waitFor((selector) => JSON.parse(document.querySelector(selector)?.dataset.chartSignals ?? "null")?.marks.length > 0, { args: [CHART], what: "a marker", timeout: 20_000 });
  const s = await chartSignals();
  const events = (await state()).micro.absorptions;
  // every marker is an event the desk reported, at its price
  for (const mark of s.marks) {
    assert.ok(["bid", "ask"].includes(mark.side));
    assert.equal(mark.up, mark.side === "bid");
    assert.ok(mark.x >= -10 && mark.y >= 0);
  }
  assert.ok(s.marks.some((mark) => events.some((event) => event.at_ms === mark.at && event.px === mark.px)), "the newest events are on the chart");
  // hovering a marker names the event
  const box = await page.evaluate((selector) => {
    const wrap = document.querySelector(selector);
    wrap.scrollIntoView({ block: "center" });
    const r = wrap.getBoundingClientRect();
    return { left: r.left, top: r.top };
  }, CHART);
  const mark = s.marks.at(-1);
  await page.mouse("mouseMoved", box.left + mark.x, box.top + mark.y);
  await sleep(150);
  await frame();
  const tip = (await chartSignals()).tip;
  assert.ok(tip && tip.length === 3, JSON.stringify(tip));
  assert.match(tip[0], /^Absorption at the best (bid|ask) [\d.]+: (support|resistance)$/);
  assert.match(tip[1], /hit \$[\d,]+ into \$[\d,]+ shown, and the level held$/);
  assert.match(tip[2], /ago$/);
  // an OI row: its prices, the four amounts and what traded there
  assert.ok((await chartSignals()).oi.rows > 0);
  // sweep the left edge from top to bottom until the tooltip of a row shows
  let rowTip = null;
  for (let y = 40; y < 280 && !rowTip; y += 5) {
    await page.mouse("mouseMoved", box.left + 12, box.top + y);
    await sleep(40);
    const t = (await chartSignals()).tip;
    if (t && /traded here/.test(t[t.length - 1])) rowTip = t;
  }
  assert.ok(rowTip, "a row of the OI profile names itself");
  assert.equal(rowTip.length, 6);
  assert.match(rowTip[0], /^[\d.]+ - [\d.]+$/);
  assert.deepEqual(rowTip.slice(1, 5).map((line) => line.replace(/ [\d.KM]+$/, "")), ["new longs", "new shorts", "longs closing", "shorts closing"]);
  await page.mouse("mouseMoved", box.left + 400, box.top + 10);
  await sleep(100);
});

test("the Whale VWAP and the OI profile say what the recording could not give: nothing before it, and the studies switch off cleanly", { skip }, async () => {
  await openChart({ prefs: { "kerf.chart.analysis": "oiProfile,whaleVwap" } });
  // before the recording has anything: the legend says what it waits for or finds
  await page.waitFor(() => Boolean(document.querySelector("[data-chart-legend='whale']")), { what: "the whale legend" });
  assert.match(await text("[data-chart-legend='whale']"), /^VWAP of prints >= \$25k, recorded /, "25k while no size is set");
  assert.equal(await stored("kerf.whale.minUsd"), null);
  // switched off from the Studies menu: no legend, no request for it, nothing drawn
  await page.click(() => document.querySelector("[data-studies-button]"));
  await page.waitFor(() => Boolean(document.querySelector("[data-studies-menu]")));
  const items = await page.evaluate(() => [...document.querySelectorAll("[data-studies-menu] [data-study]")].map((el) => [el.dataset.study, el.innerText.replace(/\s+/g, " ").replace(/^[✓·]\s*/, "").trim(), el.getAttribute("aria-checked")]));
  assert.deepEqual(
    items.filter(([id]) => ["oiProfile", "absorption", "whaleVwap"].includes(id)),
    [["oiProfile", "OI profile (net longs/shorts)", "true"], ["absorption", "Absorption", "false"], ["whaleVwap", "Whale VWAP", "true"]],
  );
  await page.click(() => document.querySelector('[data-study="whaleVwap"]'));
  await page.click(() => document.querySelector('[data-study="oiProfile"]'));
  await frame();
  assert.equal(await stored("kerf.chart.analysis"), "");
  await run(2);
  assert.equal(await page.evaluate(() => document.querySelectorAll("[data-chart-legend]").length), 0);
  const s = await chartSignals();
  assert.ok(!s.oi && !s.whale && s.marks.length === 0);
});

test("the delta of each row on the volume profile: small numbers over the bars, only where a row is tall enough", { skip }, async () => {
  let written = 0;
  for (const [width, height, flow] of [[1920, 1080, "vpvr"], [1536, 864, "vpvr"], [1280, 720, "vpvr"], [1920, 1080, "footprint,vpvr"], [1280, 720, "footprint,vpvr"]]) {
    const at = `${width}x${height} ${flow}`;
    await openChart({ width, height, prefs: { "kerf.chart.flow": flow } });
    await runFor(2_400);
    await page.waitFor((selector) => JSON.parse(document.querySelector(selector)?.dataset.chartProfileDeltas ?? "null")?.rowPx > 0, { args: [CHART], what: `the profile at ${at}`, timeout: 20_000 });
    const { rowPx, labels } = await page.evaluate((selector) => JSON.parse(document.querySelector(selector).dataset.chartProfileDeltas), CHART);
    const state_ = await page.evaluate((selector) => JSON.parse(document.querySelector(selector).dataset.flowState), CHART);
    // a pane with room (300 px and up) keeps rows of at least 8 px, the finest bucket of 1, 2, 5 ... ticks that gives them: the next one up can make them 2.5 times as
    // tall, so the upper bound is 21 px (it was 13 while the rule was 5 px and the chart 214 px tall); a short pane takes rows of about 5 px
    assert.ok(rowPx >= 4.9 && rowPx < 21, `${at}: rows of ${rowPx} px`);
    // the main views have room: the delta numbers are there, on every row that is tall enough, and the profile is not thinner than they need
    if (flow === "vpvr" && width >= 1536) {
      assert.ok(rowPx >= 8, `${at}: the profile of a chart with room has rows of ${rowPx} px, under the 8 px a number needs`);
      assert.ok(labels.length >= 1, `${at}: no number on rows of ${rowPx} px`);
    }
    // the rows are the ones the profile reads; a number only on a row that is tall enough
    if (rowPx < 8) assert.deepEqual(labels, [], `${at}: rows of ${rowPx} px carry no numbers`);
    else {
      assert.ok(labels.length >= 1, `${at}: ${labels.length} numbers on rows of ${rowPx} px`);
      written += 1;
      for (const label of labels) {
        assert.match(label.text, /^[+-][\d.]+[KM]?$/, label.text);
        assert.equal(label.tone, label.text.startsWith("+") ? "buy" : "sell");
      }
      assert.ok(state_.profileRows >= labels.length);
      // two numbers never share a row
      const ys = labels.map((label) => label.y).sort((a, b) => a - b);
      for (let i = 1; i < ys.length; i += 1) assert.ok(ys[i] - ys[i - 1] >= rowPx - 0.2, `${ys[i]} - ${ys[i - 1]} on rows of ${rowPx}`);
      await probe(`${at} · the volume profile with its numbers`);
    }
    await probe(`${at} · the volume profile`);
  }
  assert.ok(written >= 3, `rows tall enough for their numbers in ${written} of 5 views`);
});

test("TPO from Hyperliquid's 30m candles: asked for as soon as a chart is open on any market, on any timeframe, with the source said", { skip }, async () => {
  await openChart({ prefs: { "kerf.chart.analysis": "tpo" } });
  await page.waitFor(() => JSON.parse(document.querySelector("main [data-axis-rows]")?.dataset.chartAnalysis ?? "null")?.tpo?.sessions.length > 3, { what: "the sessions", timeout: 20_000 });
  const asked = (await requests("/api/script/bars")).filter((r) => r.body.interval === "30m");
  assert.ok(asked.length >= 1 && asked.every((r) => r.body.coin === "HYPE" && r.body.bars === 400 && r.ok), JSON.stringify(asked.map((r) => r.body)));
  assert.equal((await requests("/api/script/bars")).filter((r) => r.body.interval === "15m").length, 0, "no 15m candles any more");
  assert.equal(await page.evaluate(() => document.querySelector("[data-flow-notes]")?.innerText.replace(/\s+/g, " ") ?? ""), "TPO from Hyperliquid's 30m candles");
  // an hourly chart needs no note about being too coarse: the periods are Hyperliquid's own 30m ones
  await press("^1H$");
  await page.waitFor(() => /^TPO from Hyperliquid's 30m candles$/.test(document.querySelector("[data-flow-notes]")?.innerText.trim() ?? ""), { what: "the note on the hourly chart" });
  assert.ok(JSON.parse(await page.evaluate(() => document.querySelector("main [data-axis-rows]").dataset.chartAnalysis)).tpo.sessions.length > 3);
  // another market: its candles are asked for at once, and its profile is there when its chart is
  await clearRequests();
  await post("/api/select", { coin: "ETH" });
  await page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/script/bars" && r.body.coin === "ETH" && r.body.interval === "30m"), { what: "ETH's 30m candles" });
  await page.waitFor(() => JSON.parse(document.querySelector("main [data-chart-market='ETH'][data-axis-rows]")?.dataset.chartAnalysis ?? "null")?.tpo?.sessions.length > 3, { what: "ETH's sessions", timeout: 20_000 });
  await probe("TPO on ETH");
});

// the palette

test("palette: the three chart layers and the two guards are commands that switch what they name", { skip }, async () => {
  await openChart({ prefs: { "kerf.open.maker-advanced": "1" } });
  const run_ = async (query) => {
    await key("k", { modifiers: 2 });
    await page.waitFor(() => Boolean(document.querySelector('[role="listbox"][aria-label="Commands and markets"]')), { what: "the palette" });
    await page.evaluate(() => document.querySelector('input[placeholder^="Search"][placeholder*="command"]').focus());
    await page.cdp("Input.insertText", { text: query });
    await frame();
    await key("Enter");
    await run(1);
  };
  await run_("show absorption markers");
  assert.match((await stored("kerf.chart.analysis")) ?? "", /absorption/);
  await run_("show whale vwap");
  assert.match((await stored("kerf.chart.analysis")) ?? "", /whaleVwap/);
  await run_("show the oi profile");
  assert.match((await stored("kerf.chart.analysis")) ?? "", /oiProfile/);
  await page.waitFor(() => Boolean(document.querySelector("[data-chart-legend='oi']")), { what: "the OI legend after the command" });
  await run_("hide absorption markers");
  assert.doesNotMatch((await stored("kerf.chart.analysis")) ?? "", /absorption/);
  // the guards: the forms hold the switch
  await run_("turn the toxicity guard on");
  await page.waitFor(() => [...document.querySelectorAll('[role="status"] .toast-in')].some((t) => /Toxicity Guard on in the Smart Maker form \(Experimental - off by default\): the A\/B run did not show a clear edge/.test(t.innerText)), { what: "the toast" });
  assert.equal(await page.evaluate(() => document.querySelector("[data-toxicity-guard] [role=switch]")?.getAttribute("aria-checked") ?? "closed"), "true", "the form's own switch follows the command");
  await run_("turn adaptive slice on");
  await page.waitFor(() => [...document.querySelectorAll('[role="status"] .toast-in')].some((t) => /Adaptive Slice on in the Passive TWAP form/.test(t.innerText)), { what: "the toast of Adaptive Slice" });
  await run_("turn the toxicity guard off");
  await page.waitFor(() => [...document.querySelectorAll('[role="status"] .toast-in')].some((t) => /Toxicity Guard off in the Smart Maker form/.test(t.innerText)), { what: "the toast of the guard off" });
  assert.deepEqual(page.errors, []);
});
