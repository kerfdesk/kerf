// KERF v1.2.0, brief B2 item 3: defaults that fit the real account. On a $13 account the ticket opened with NOTIONAL $ 1000 and the R:R Box with a risk
// of $50 (382 % of the equity). A default the person has NOT set by hand adapts to the account's equity; anything they typed or saved in Setup never does.
//   - the rules, on their own (no browser): `fitDefaultSize`, the tracker of the size field, `effectiveRisk`
//   - the ticket, on the sandbox with a mangled small equity ($13.11): $12 and one line of why; a typed value (also the factory $1000), a size saved in Setup,
//     and the sandbox's normal balance are left alone
//   - the R:R Box, on the sandbox in its unified profile with $13.11 of its own: 1 % of the equity (more, to reach $12, when the stop is far) and a line of why;
//     a risk the person typed is kept and marked `exceeds account equity`; a normal balance changes nothing
// KERF_SHOTS=<folder> saves a screenshot of each size. Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { pressTool } from "./chart-tools.mjs";
import { findButton, skip, sleep, startDesk } from "./desk-page.mjs";
import { DEFAULT_TRADING, fitDefaultSize, noteSizeField, recordSizeFit, resetSizeFit, sizeFieldUntouched, sizeFitNote, sizeFitNoteFor } from "../src/tradingDefaults.ts";
import { ADAPTED_RISK_PCT, DEFAULT_RISK, effectiveRisk, withEffectiveRisk } from "../src/riskBox.ts";

// ---- the rules, on their own

test("the size of a new ticket: the factory $1000 gives way only when the account cannot open it, to $12 or 1 % of what it can open, never above what is free", () => {
  const fit = (over) => fitDefaultSize({ usd: "1000", equity: 13.11, free: 9.08, leverage: 10, ...over });
  assert.equal(fit({}), 12, "the live case: $13.11, 10x, $9.08 free");
  assert.equal(fit({ free: null, leverage: 3 }), 12, "the free margin not read: the equity stands in for it");
  assert.equal(fit({ equity: 50 }), 12, "1 % of $500 is $5, under the floor");
  assert.equal(fit({ equity: 99.99 }), 12, "a cent short of carrying $1000 at 10x");
  assert.equal(fit({ equity: 100 }), null, "an account that can open exactly $1000 keeps it");
  assert.equal(fit({ equity: 150 }), null);
  assert.equal(fit({ equity: 20, free: 0.8 }), 8, "never above what is free: $0.80 at 10x is $8");
  assert.equal(fit({ free: 0.01 }), null, "a cent free is no size at all: the field is left alone");
  assert.equal(fit({ usd: "500" }), null, "only the factory default is ever replaced");
  assert.equal(fit({ usd: "1001" }), null);
  assert.equal(fit({ equity: null }), null, "the equity is not known");
  assert.equal(fit({ leverage: null }), null, "nor the leverage");
  assert.equal(fit({ leverage: 0 }), null);
  assert.equal(DEFAULT_TRADING.usd, "1000", "the factory default this rule is about");
  assert.equal(sizeFitNote(12, 13.11), "size set to $12: the $1,000 default exceeds this account ($13.11)");
});

test("the ticket remembers whether anyone but itself has touched the size field: a touched field is never adapted again, whatever it holds", () => {
  resetSizeFit();
  noteSizeField("1000");
  assert.equal(sizeFieldUntouched(), true, "the factory value is nobody's choice");
  recordSizeFit(12, "the note");
  noteSizeField("12");
  assert.equal(sizeFieldUntouched(), true, "the ticket's own value is not a choice either");
  assert.equal(sizeFitNoteFor("12"), "the note");
  assert.equal(sizeFitNoteFor("13"), "", "a note belongs to the value it was said about");
  noteSizeField("1000");
  assert.equal(sizeFieldUntouched(), false, "a person typed 1000 over it: theirs, though it is the factory value");
  assert.equal(sizeFitNoteFor("12"), "");
  resetSizeFit();
  noteSizeField("250");
  assert.equal(sizeFieldUntouched(), false, "a size from Setup is a choice");
  resetSizeFit();
});

test("the risk of a new R:R box: the factory $50 gives way to 1 % of the equity only on an account that cannot carry it, and a risk of the person's own never does", () => {
  const input = { equity: 13.11, byHand: false, entry: 100, stop: 99 };
  const eff = (risk, over = {}) => effectiveRisk(risk, { ...input, ...over });
  const small = eff(DEFAULT_RISK);
  assert.equal(small.adapted, true);
  assert.equal(small.risk.mode, "pct");
  assert.ok(small.risk.value >= ADAPTED_RISK_PCT && small.risk.value <= 1.2, `a 1 % stop needs 1.1 % of $13.11 for a $12 order: ${small.risk.value}`);
  assert.equal(eff(DEFAULT_RISK, { stop: 99.8 }).risk.value, 1, "a tight stop reaches $12 with 1 %: 1 % eq");
  const far = eff(DEFAULT_RISK, { stop: 96 });
  assert.ok(far.risk.value > 3 && far.risk.value <= 5, `a stop 4 % away needs more than 1 % to be a $12 order: ${far.risk.value}`);
  assert.equal(eff(DEFAULT_RISK, { stop: 70 }).risk.value, 1, "a stop so far that $12 would take more than 5 %: left at 1 %");
  // the cases where nothing changes
  assert.deepEqual(eff(DEFAULT_RISK, { equity: 100_000 }), { risk: DEFAULT_RISK, adapted: false, exceeds: false }, "the sandbox's virtual balance carries $50");
  assert.equal(eff(DEFAULT_RISK, { equity: 1000 }).adapted, false, "$50 is 5 % of $1000: it fits");
  assert.equal(eff(DEFAULT_RISK, { equity: 999 }).adapted, true);
  assert.equal(eff(DEFAULT_RISK, { equity: null }).adapted, false, "no equity read");
  assert.equal(eff(DEFAULT_RISK, { byHand: true }).adapted, false, "a risk was set by hand somewhere: the box keeps what it holds");
  const typed = eff({ mode: "usd", value: 50.5 });
  assert.deepEqual([typed.adapted, typed.risk.value], [false, 50.5], "$50.50 is not the factory value");
  assert.equal(typed.exceeds, true, "more than the whole equity: marked");
  assert.equal(eff({ mode: "usd", value: 5 }).exceeds, false);
  assert.equal(eff({ mode: "pct", value: 1 }).exceeds, false);
  // the box with its effective risk in it
  const box = { a: { t: 1, px: 100 }, b: { t: 2, px: 99 }, rr: { targets: [{ px: 102, share: 100 }], risk: { ...DEFAULT_RISK } } };
  const sized = withEffectiveRisk(box, { equity: 13.11, byHand: false });
  assert.equal(sized.drawing.rr.risk.mode, "pct");
  assert.deepEqual(box.rr.risk, DEFAULT_RISK, "the box that was handed in is not changed");
  assert.equal(withEffectiveRisk(box, { equity: 100_000, byHand: false }).drawing, box, "the same object while nothing changes");
});

// ---- the page

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v120-ticket-defaults");
});

after(async () => {
  await desk?.stop();
});

const SIZES = [
  [1280, 720],
  [1440, 900],
  [1920, 1080],
];
const SHOTS = process.env.KERF_SHOTS ? path.resolve(process.env.KERF_SHOTS) : null;
const shot = async (name) => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await desk.settled();
  await desk.page.screenshot(path.join(SHOTS, `${name}.png`));
};
const errors = () => desk.page.errors.filter((e) => !/favicon/i.test(e));
const GOT_IT = () => desk.page.evaluate(() => document.querySelectorAll("button").forEach((b) => /^got it$/i.test(b.textContent.trim()) && b.click()));
const SIZE_FIELD = '[data-ticket-group="size"] input';
const NOTE = "[data-size-fit-note]";

/** the account says `equity` and `free`: the page reads them of the core's state messages */
async function pretendAccount(equity, free) {
  await desk.page.evaluate(
    (e, f) => {
      window.__KERF_SANDBOX__.mangle = (message) => (message.t === "state" && message.session ? { ...message, session: { ...message.session, account_value: e, withdrawable: f } } : message);
    },
    equity,
    free,
  );
  await desk.run(4);
}

async function openWith(width, height, { equity = null, free = null, prefs = {} } = {}) {
  await desk.open({ width, height, prefs });
  await GOT_IT();
  if (equity !== null) await pretendAccount(equity, free);
  await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
  await desk.run(6);
}

const sizeValue = () => desk.page.evaluate((s) => document.querySelector(s)?.value ?? "", SIZE_FIELD);

for (const [width, height] of SIZES) {
  test(`${width}x${height}: on a $13.11 account the ticket opens with $12 and one line saying why, nothing is cut or covered`, { skip }, async () => {
    await openWith(width, height, { equity: 13.11, free: 9.08 });
    await desk.page.waitFor((s) => document.querySelector(s)?.value === "12", { args: [SIZE_FIELD], what: "the safe size in the field" });
    assert.equal(await desk.text(NOTE), "size set to $12: the $1,000 default exceeds this account ($13.11)");
    // the order the button names is the one the field holds
    assert.match(await desk.text("[data-action-order]"), /\$12\.00$/);
    // the note stays while the state streams in
    await desk.run(30);
    assert.equal(await sizeValue(), "12");
    assert.equal(await desk.count(NOTE), 1, "said once");
    await desk.probe(`${width}x${height}`);
    await shot(`ticket-small-${width}x${height}`);
    assert.deepEqual(errors(), []);
  });
}

test("a size the person typed is theirs: the factory value typed by hand stays, so does any other, and the note is gone", { skip }, async () => {
  await openWith(1920, 1080, { equity: 13.11, free: 9.08 });
  await desk.page.waitFor((s) => document.querySelector(s)?.value === "12", { args: [SIZE_FIELD], what: "the safe size" });
  // typing the very value the factory default has
  await desk.typeInto(SIZE_FIELD, "1000");
  await desk.run(20);
  assert.equal(await sizeValue(), "1000", "typed by hand: left alone though it is the factory value");
  assert.equal(await desk.count(NOTE), 0, "and nothing says it was replaced");
  // another market and back: still theirs
  await desk.post("/api/select", { coin: "BTC" });
  await desk.run(8);
  await desk.post("/api/select", { coin: "HYPE" });
  await desk.run(8);
  assert.equal(await sizeValue(), "1000");
  await desk.typeInto(SIZE_FIELD, "7");
  await desk.run(10);
  assert.equal(await sizeValue(), "7");
  assert.deepEqual(errors(), []);
});

test("a size saved in Setup is never replaced", { skip }, async () => {
  const saved = { "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { trading: { v: 1, sizing: "usd", usd: "250" } } }) };
  await openWith(1920, 1080, { equity: 13.11, free: 9.08, prefs: saved });
  await desk.run(30);
  assert.equal(await sizeValue(), "250", "the saved size");
  assert.equal(await desk.count(NOTE), 0);
  assert.deepEqual(errors(), []);
});

test("with the sandbox's own balance nothing changes: the account that can open $1000 keeps it, and so does one whose equity the page does not know", { skip }, async () => {
  await openWith(1920, 1080);
  await desk.run(30);
  assert.equal(await sizeValue(), "1000", "the sandbox as it opens (its account is not read)");
  assert.equal(await desk.count(NOTE), 0);
  await openWith(1920, 1080, { equity: 100_000, free: 100_000 });
  await desk.run(30);
  assert.equal(await sizeValue(), "1000", "a large balance");
  assert.equal(await desk.count(NOTE), 0);
  assert.deepEqual(errors(), []);
});

// ---- the R:R Box

const CHART = "main [data-axis-rows]";
const PANEL = "[data-draw-panel]";
const press = (pattern, scope = "main") => pressTool(desk.page, findButton, pattern, scope);
const chartRect = () =>
  desk.page.evaluate((selector) => {
    const wrap = document.querySelector(selector);
    wrap.scrollIntoView({ block: "center" });
    const r = wrap.getBoundingClientRect();
    return { left: r.left, top: r.top, width: r.width, height: r.height };
  }, CHART);
const markOf = () => desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().byCoin.get("HYPE").mid);
const setField = (label, value) =>
  desk.page.evaluate(
    (l, v, s) => {
      const input = [...document.querySelectorAll(`${s} input`)].find((el) => el.getAttribute("aria-label") === l);
      if (!input) throw new Error(`no field called ${l}`);
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, String(v));
      input.dispatchEvent(new Event("input", { bubbles: true }));
    },
    label,
    value,
    PANEL,
  );
const fieldValue = (label) => desk.page.evaluate((l, s) => [...document.querySelectorAll(`${s} input`)].find((el) => el.getAttribute("aria-label") === l)?.value ?? null, label, PANEL);
/** the $ / % eq switch of the panel */
const pressMode = (label) => desk.page.click((l, s) => [...document.querySelectorAll(`${s} button`)].find((b) => b.textContent.trim() === l), label, PANEL);
const planReady = () => desk.page.waitFor(() => /Est\. Max Loss/.test(document.querySelector("[data-rr-numbers]")?.innerText ?? ""), { what: "the plan's numbers in the box's panel" });

/** The desk on the candle chart with an R:R box placed; `equity` puts the sandbox in its unified profile with that much of its own (the core and the page agree on it). */
async function openBox(width, height, { equity = null } = {}) {
  await desk.open({ width, height });
  await GOT_IT();
  if (equity !== null) await desk.page.evaluate((e) => window.__KERF_SANDBOX__.desk().useUnifiedProfile(true, e), equity);
  await desk.run(6);
  await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
  await desk.press("^Candles$");
  await desk.page.waitFor((selector) => Boolean(document.querySelector(selector)?.dataset.axisRows), { args: [CHART], what: "the candle chart" });
  await desk.run(4);
  await press("^Long$");
  // the tool is armed (its button says so) before the chart is measured and clicked: arming it can move the page
  await desk.page.waitFor(() => [...document.querySelectorAll("main button")].find((b) => /^R:R$/.test(b.textContent.trim()))?.getAttribute("aria-pressed") === "true", { what: "the R:R tool armed" });
  await desk.settled();
  const box = await chartRect();
  await desk.page.mouse("mouseMoved", box.left + 300, box.top + (height < 800 ? 50 : 90));
  await desk.frame();
  await desk.page.mouse("mousePressed", box.left + 300, box.top + (height < 800 ? 50 : 90));
  await desk.page.mouse("mouseReleased", box.left + 300, box.top + (height < 800 ? 50 : 90));
  // the box is placed: its panel stands under the chart with the plan's numbers
  await desk.page.waitFor((panel) => document.querySelector(panel) !== null, { args: [PANEL], what: "the box's panel" });
  await planReady();
}

/** a button of the box's panel by its words, whether it is the one that is on */
const panelButtonOn = (label) => desk.page.waitFor((l, s) => [...document.querySelectorAll(`${s} button`)].find((b) => b.textContent.trim() === l)?.getAttribute("aria-pressed") === "true", { args: [label, PANEL], what: `the ${label} switch on` });
/** types into a field of the panel and waits until the field shows what was typed */
async function typeField(label, value) {
  await setField(label, value);
  await desk.page.waitFor((l, v, s) => [...document.querySelectorAll(`${s} input`)].find((el) => el.getAttribute("aria-label") === l)?.value === String(v), { args: [label, value, PANEL], what: `the ${label} field showing ${value}` });
}

const ADAPTED = "[data-rr-risk-adapted]";

for (const [width, height] of SIZES) {
  test(`${width}x${height}: on a $13.11 account a new R:R box is sized by 1 % of the equity, and says so`, { skip }, async () => {
    await openBox(width, height, { equity: 13.11 });
    assert.equal(await desk.text(ADAPTED), "risk 1% eq: the $50 default exceeds this account ($13.11)");
    assert.equal(await fieldValue("Risk"), "1");
    assert.equal(await desk.page.evaluate(() => [...document.querySelectorAll("[data-draw-panel] button")].find((b) => b.textContent.trim() === "% eq")?.getAttribute("aria-pressed")), "true", "the % eq switch is on");
    // the desk is asked for 1 % of the equity, not for $50
    const plan = (await desk.requests("/api/order/plan")).filter((r) => r.body.mode)[0];
    assert.equal(plan.body.mode, "risk_pct_equity");
    assert.equal(plan.body.value, 1);
    assert.match(await desk.text("[data-rr-numbers]"), /Risk \$0\.13 \(1\.00% eq\)/);
    assert.equal(await desk.count("[data-rr-exceeds]"), 0);
    await desk.probe(`${width}x${height}`);
    await shot(`rr-small-${width}x${height}`);
    assert.deepEqual(errors(), []);
  });
}

test("a risk the person typed is kept and, when it is more than the whole equity, marked `exceeds account equity` in amber; typing $50 over the factory $50 counts", { skip }, async () => {
  await openBox(1920, 1080, { equity: 13.11 });
  await desk.page.waitFor((line) => document.querySelectorAll(line).length === 1, { args: [ADAPTED], what: "the adapted-risk line" });
  assert.equal(await desk.count(ADAPTED), 1, "the factory risk was adapted");
  await pressMode("$");
  await panelButtonOn("$");
  await typeField("Risk", 50);
  await desk.page.waitFor(() => document.querySelector("[data-rr-exceeds]") !== null, { what: "the amber words" });
  assert.equal(await desk.text("[data-rr-exceeds]"), "exceeds account equity");
  await desk.page.waitFor((line) => document.querySelectorAll(line).length === 0, { args: [ADAPTED], what: "the adapted-risk line gone" });
  assert.equal(await desk.count(ADAPTED), 0, "the adapted-risk line is gone: the risk is theirs");
  assert.equal(await fieldValue("Risk"), "50", "$50, typed, is kept (it is the factory value, but by hand)");
  const color = await desk.page.evaluate(() => getComputedStyle(document.querySelector("[data-rr-exceeds]")).color);
  assert.notEqual(color, await desk.page.evaluate(() => getComputedStyle(document.querySelector("[data-rr-numbers]")).color), "in the warning colour");
  // the numbers are the ones of the typed risk (the plan of the earlier 1 % may still be on screen for a moment)
  await desk.page.waitFor(() => /Risk \$50\.00 \(381\.\d+% eq\) exceeds account equity/.test(document.querySelector("[data-rr-numbers]")?.innerText.replace(/\s+/g, " ") ?? ""), { what: "the numbers of the typed risk" });
  assert.match(await desk.text("[data-rr-numbers]"), /Risk \$50\.00 \(381\.\d+% eq\) exceeds account equity/);
  // and it is still theirs after the page streams on
  await desk.run(30);
  await desk.settled();
  await desk.page.waitFor((l, s) => [...document.querySelectorAll(`${s} input`)].find((el) => el.getAttribute("aria-label") === l)?.value === "50", { args: ["Risk", PANEL], what: "the Risk field still showing 50" });
  assert.equal(await fieldValue("Risk"), "50");
  assert.deepEqual(errors(), []);
});

test("a far stop: the box asks for more than 1 % so that the order reaches the exchange's minimum, and says what it chose", { skip }, async () => {
  await openBox(1920, 1080, { equity: 13.11 });
  const mark = await markOf();
  await setField("TP1", mark * 1.12);
  await setField("Stop", mark * 0.96);
  await setField("Entry", mark);
  await desk.page.waitFor(() => /^risk (\d+(\.\d)?)% eq:/.test(document.querySelector("[data-rr-risk-adapted]")?.textContent ?? "") && Number(/^risk ([\d.]+)%/.exec(document.querySelector("[data-rr-risk-adapted]").textContent)[1]) > 1, { what: "a share above 1 %" });
  const pct = Number(/^risk ([\d.]+)%/.exec(await desk.text(ADAPTED))[1]);
  assert.ok(pct > 3 && pct <= 5, `about 3.7 % for a stop 4 % away: ${pct}`);
  await planReady();
  const notional = Number(/notional \$([\d,.]+)/.exec(await desk.text("[data-rr-numbers]"))[1].replace(/,/g, ""));
  assert.ok(notional >= 10, `the order is over the exchange's minimum: $${notional}`);
  await desk.page.waitFor(() => document.querySelector("[data-rr-execute]")?.disabled === false, { what: "EXECUTE on" });
  assert.deepEqual(errors(), []);
});

test("with the sandbox's own balance the box keeps its $50 and says nothing of equity", { skip }, async () => {
  await openBox(1920, 1080);
  assert.equal(await fieldValue("Risk"), "50");
  assert.equal(await desk.count(ADAPTED), 0);
  assert.equal(await desk.count("[data-rr-exceeds]"), 0);
  assert.match(await desk.text("[data-rr-numbers]"), /Risk \$50\.00/);
  assert.deepEqual(errors(), []);
});

