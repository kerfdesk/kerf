// v1.2.0, brief B1 items 1 and 2: the BE button prints the core's number, and no stale BE words.
//
//   1. Pure: `breakevenView` takes the level, the "in profit" test and the tooltip from `position.be` (the core's own figures) and
//      computes nothing; without it (an older core) the page's own computation stands in. `breakevenPreview` (the Auto-BE's line) names
//      the core's price for an open position. `beKey` is the identity (market + side + entry) a refusal or a preview is kept under.
//   2. In headless Chrome on the sandbox, at 1280x720 and 1920x1080: the tooltip of BE names the very price the click sets (the live
//      defect: it showed entry -/+ 10 bps while the core set entry -/+ 7.0 bps); the number of the live defect (63.130 / 7.0 bps) is
//      injected; a refused BE is not sent from the page; the preview route is not asked when the core sends `be`.
//   3. Short -> refused BE -> closed -> a new long on the same market: the long's tooltip has no word of the short, with the core's
//      `be` and with an older core's preview.
//
// KERF_SHOTS=<folder> saves screenshots. Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { fmtTickPx } from "../src/format.ts";
import { beKey, breakevenPreview, breakevenView, DEFAULT_PROTECT } from "../src/protect.ts";
import { CHART, openChart, read } from "./chart-drive.mjs";
import { skip, sleep, startDesk } from "./desk-page.mjs";

// ---- pure ----

const px = (value) => fmtTickPx(value, 3);
const LONG = { szi: "10", entry_px: 63.086, mark_px: 63.2 };

test("with position.be the tooltip names the core's price and the core's buffer, and nothing is computed", () => {
  const be = { stop_px: 63.13, buffer_bps: 7, ok: true, problem: null };
  const view = breakevenView({ ...LONG, be }, px, 99999);
  assert.equal(view.ok, true);
  assert.equal(view.source, "core");
  assert.equal(view.tip, "Move the exchange stop to breakeven: 63.130 (entry 63.086 + 7.0 bps fees and funding) - reduce-only trigger on Hyperliquid");
  // the page's own stop (a different number, 99999) never reaches the text
  assert.doesNotMatch(view.tip, /99,?999/);
  // the same for a short: the core's level is the one printed
  const short = breakevenView({ szi: "-10", entry_px: 62.5, mark_px: 62.3, be: { stop_px: 62.456, buffer_bps: 7.04, ok: true, problem: null } }, px, null);
  assert.equal(short.tip, "Move the exchange stop to breakeven: 62.456 (entry 62.500 + 7.0 bps fees and funding) - reduce-only trigger on Hyperliquid");
});

test("with position.be a position that is not far enough in profit is refused with the core's own words", () => {
  const problem = "the short is not far enough in profit for a breakeven stop: breakeven after fees is 62.515, the mark is 62.6 - a stop there would close it at once";
  const view = breakevenView({ szi: "-10", entry_px: 62.5, mark_px: 62.6, be: { stop_px: 62.515, buffer_bps: 7, ok: false, problem } }, px, 1);
  assert.equal(view.ok, false);
  assert.equal(view.source, "core");
  assert.equal(view.tip, `BE is not possible now: ${problem}`);
  assert.equal(view.why, view.tip);
  // the core says ok: false and no reason: the page says why it can tell, never "ok"
  const mute = breakevenView({ ...LONG, be: { stop_px: 63.13, buffer_bps: 7, ok: false, problem: null } }, px, null);
  assert.equal(mute.ok, false);
  assert.match(mute.tip, /^BE is not possible now: the long is not far enough in profit/);
  // no entry price yet
  const waiting = breakevenView({ ...LONG, be: { stop_px: null, buffer_bps: 0, ok: false, problem: null } }, px, null);
  assert.equal(waiting.ok, false);
  assert.match(waiting.tip, /waiting for the entry price/);
  // ok: true with no price is not a button that can send
  assert.equal(breakevenView({ ...LONG, be: { stop_px: null, buffer_bps: 0, ok: true, problem: null } }, px, null).ok, false);
});

test("without position.be (an older core) the page's own computation stands in, as in v1.1.4", () => {
  const profit = breakevenView({ ...LONG, mark_px: 63.5 }, px, 63.13);
  assert.equal(profit.ok, true);
  assert.equal(profit.source, "page");
  assert.equal(profit.tip, "Move the exchange stop to breakeven: 63.130 (entry 63.086 + round-trip fees) - reduce-only trigger on Hyperliquid");
  const below = breakevenView({ ...LONG, mark_px: 63.1 }, px, 63.13);
  assert.equal(below.ok, false);
  assert.match(below.tip, /^BE needs the long in profit beyond the round-trip fees: breakeven after fees is 63.130, the mark is 63.100$/);
  assert.equal(breakevenView(LONG, px, null).tip, "waiting for the entry price");
});

test("the Auto-BE line of an open position names the core's breakeven price; without one it is the page's own", () => {
  const draft = { ...DEFAULT_PROTECT, mode: "auto_be", offset: "" };
  const facts = { entry: 63.086, isLong: true, feeBps: 10, szDecimals: 2 };
  // the page's own line: 10 bps a side, 20 bps round trip
  assert.equal(breakevenPreview(draft, facts), "stop to $63.213 (entry $63.086 + fees)");
  // the core's: 7 bps, and nothing of the page's fees in it
  assert.equal(breakevenPreview(draft, { ...facts, core: { stop_px: 63.13, buffer_bps: 7 } }), "stop to $63.130 (entry $63.086 + fees)");
  // an offset of the Auto-BE's own goes on top of the core's price, in words
  assert.equal(breakevenPreview({ ...draft, offset: "5" }, { ...facts, core: { stop_px: 63.13, buffer_bps: 7 } }), "stop to breakeven $63.130 + 5 bps (entry $63.086 + fees + 5 bps)");
  // the core has no price yet: the page's line stays
  assert.equal(breakevenPreview(draft, { ...facts, core: { stop_px: null, buffer_bps: 0 } }), "stop to $63.213 (entry $63.086 + fees)");
  // no entry: the core's price is of no use, the formula in words stays
  assert.match(breakevenPreview(draft, { ...facts, entry: null, core: { stop_px: 63.13, buffer_bps: 7 } }), /^stop to entry \+ fees \(\+20\.0 bps from the entry\)$/);
});

test("a refusal and a preview are kept under market + side + entry: another side or another entry is another position", () => {
  const short = { coin: "HYPE", szi: "-10", entry_px: 63.086 };
  assert.equal(beKey(short), "HYPE|short|63.086");
  assert.equal(beKey({ coin: "HYPE", szi: "10", entry_px: 63.086 }), "HYPE|long|63.086");
  assert.notEqual(beKey(short), beKey({ ...short, szi: "-12", entry_px: 63.1 }));
  assert.equal(beKey({ ...short, szi: "-12" }), beKey(short), "the size is not the identity: a position trimmed keeps its entry");
  assert.notEqual(beKey(short), beKey({ ...short, coin: "BTC" }));
});

// ---- in the browser ----

const SIZES = [
  [1920, 1080],
  [1280, 720],
];
const SHOTS = process.env.KERF_SHOTS ? path.resolve(process.env.KERF_SHOTS) : null;
let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v120-be");
});

after(async () => {
  await desk?.stop();
});

const errors = () => desk.page.errors.filter((e) => !/favicon/i.test(e));
const shot = async (name) => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await desk.dismissToasts();
  await desk.settled();
  await desk.page.screenshot(path.join(SHOTS, `${name}.png`));
};
const sim = (code, ...args) => desk.page.evaluate(code, ...args);

/** a position on HYPE, opened with a market order; resolves with the state's own row */
async function openPosition(isBuy, usd = 1500) {
  await desk.post("/api/order/market", { coin: "HYPE", is_buy: isBuy, usd });
  await desk.run(30);
  const row = (await desk.state()).positions.find((p) => p.coin === "HYPE" && Number(p.szi) !== 0);
  assert.ok(row, "the position is open");
  assert.equal(Number(row.szi) > 0, isBuy);
  return row;
}

async function closePosition() {
  await desk.post("/api/positions/close", { coin: "HYPE", fraction: 1 });
  await desk.run(30);
  assert.equal((await desk.state()).positions.filter((p) => Number(p.szi) !== 0).length, 0, "the position is closed");
}

/**
 * The page gets this `be` for every position (the sandbox's own while `null`); `strip` takes the field away (an older core); `entry` forces
 * the entry price; `flip` shows every position on the other side from the next push on, in the same push (no flat moment between a
 * short and a long).
 */
const giveBe = (be, { strip = false, entry = null, flip = false } = {}) =>
  sim(
    (b, s, e, f) => {
      window.__beGiven = { be: b, strip: s, entry: e, flip: f };
      window.__KERF_SANDBOX__.mangle = (message) => {
        if (message.t !== "state" || !window.__beGiven) return message;
        const { be: given, strip: gone, entry: forced, flip: turned } = window.__beGiven;
        return {
          ...message,
          positions: message.positions.map((p) => {
            const next = forced != null ? { ...p, entry_px: forced } : { ...p };
            if (turned) next.szi = String(-Number(p.szi));
            if (gone) delete next.be;
            else if (given) next.be = given;
            return next;
          }),
        };
      };
    },
    be,
    strip,
    entry,
    flip,
  );

const beButton = () => sim(() => { const b = document.querySelector("[data-bottom-panel] [data-breakeven]"); return b ? { title: b.title, disabled: b.getAttribute("aria-disabled") === "true", source: b.dataset.breakevenSource } : null; });
const beTitle = async () => (await beButton())?.title ?? "";
const requestsTo = (route) => desk.requests(route);
const previewAsks = () => sim(() => window.__KERF_SANDBOX__.requests.filter((r) => r.path.startsWith("/api/positions/breakeven?")).length);

async function hoverBe() {
  const box = await sim(() => { const r = document.querySelector("[data-bottom-panel] [data-breakeven]").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; });
  await desk.page.mouse("mouseMoved", box.x + 60, box.y - 40);
  await desk.page.mouse("mouseMoved", box.x, box.y);
  await sleep(120);
}

async function openDesk(size) {
  const [width, height] = size;
  await desk.open({ width, height });
  await desk.bottomTab("^Positions");
}

for (const size of SIZES) {
  const [width, height] = size;
  const at = `${width}x${height}`;

  test(`${at}: the BE tooltip names the core's own price: the live defect (63.130 / 7.0 bps, not 10 bps) is injected, nothing is computed, the preview route is not asked`, { skip }, async () => {
    await openDesk(size);
    await openPosition(true);
    await desk.bottomTab("^Positions");
    // the core says: the stop goes to 63.130, 7.0 bps beyond an entry of 63.086, and the position is in profit enough
    await giveBe({ stop_px: 63.13, buffer_bps: 7.0, ok: true, problem: null }, { entry: 63.086 });
    await desk.run(2);
    await desk.page.waitFor(() => /63\.130/.test(document.querySelector("[data-bottom-panel] [data-breakeven]")?.title ?? ""), { what: "the core's price in the tooltip" });
    const be = await beButton();
    // (a price that stands alone says its currency, 5e5fe84)
    assert.equal(be.title, "Move the exchange stop to breakeven: $63.130 (entry $63.086 + 7.0 bps fees and funding) - reduce-only trigger on Hyperliquid");
    assert.equal(be.disabled, false, "the button is on");
    assert.equal(be.source, "core");
    // the old page computed entry + 10 bps a side: 63.086 -> 63.111 (long) - that number is nowhere
    assert.doesNotMatch(be.title, /63\.111|10(\.0)? bps/);
    // hovering asks the core for nothing: the figures are in the state
    await sim(() => window.__KERF_SANDBOX__.requests.splice(0));
    await hoverBe();
    assert.equal(await previewAsks(), 0, "no preview request when the core sends be");
    assert.equal((await beButton()).title, be.title);
    await shot(`be-${at}-core-ok`);
    assert.deepEqual(errors(), []);
    await closePosition();
    await giveBe(null);
  });

  test(`${at}: a refused BE says so in the core's words and sends nothing; the tooltip of a position in profit is the price the click sets`, { skip }, async () => {
    await openDesk(size);
    await openPosition(true);
    await giveBe(null);
    await desk.bottomTab("^Positions");
    await desk.page.waitFor(() => /BE is not possible now: the long is not far enough in profit/.test(document.querySelector("[data-bottom-panel] [data-breakeven]")?.title ?? ""), { what: "the core's refusal in the tooltip" });
    const refused = await beButton();
    assert.equal(refused.disabled, true, "off while the core says ok: false");
    const core = (await desk.state()).positions[0].be;
    assert.equal(core.ok, false);
    assert.equal(refused.title, `BE is not possible now: ${core.problem}`, "the core's words and nothing else");
    // a click is answered where it is pressed and sent nowhere
    await desk.clearRequests();
    await desk.page.click(() => document.querySelector("[data-bottom-panel] [data-breakeven]"));
    await desk.frame();
    assert.equal((await requestsTo("/api/positions/breakeven")).length, 0, "nothing is sent for a position the core says is not in profit");
    assert.match(await desk.text('[role="status"]'), /not far enough in profit/);
    await desk.dismissToasts();

    // the market runs 1.2% the position's way: the core says ok, with its own price; the tooltip names it and the click sets exactly it
    await sim(() => {
      const core = window.__KERF_SANDBOX__.desk();
      core.groups.get(core.byCoin.get("HYPE").group).u *= 1.012;
    });
    await desk.page.waitFor(
      () => {
        window.__KERF_SANDBOX__.run(5);
        return window.__KERF_SANDBOX__.desk().state().positions[0].be.ok === true;
      },
      { what: "the position in profit beyond the fees", timeout: 30_000 },
    );
    await desk.run(2);
    const now = (await desk.state()).positions[0];
    const szd = 2;
    const expected = `Move the exchange stop to breakeven: $${fmtTickPx(now.be.stop_px, szd)} (entry $${fmtTickPx(now.entry_px, szd)} + ${now.be.buffer_bps.toFixed(1)} bps fees and funding) - reduce-only trigger on Hyperliquid`;
    await desk.page.waitFor((text) => document.querySelector("[data-bottom-panel] [data-breakeven]")?.title === text, { args: [expected], what: "the tooltip of a position in profit", timeout: 10_000 });
    assert.equal((await beButton()).disabled, false);
    await shot(`be-${at}-profit`);
    await desk.clearRequests();
    await desk.page.click(() => document.querySelector("[data-bottom-panel] [data-breakeven]"));
    await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/positions/breakeven" && r.ok), { what: "the BE request" });
    assert.deepEqual((await requestsTo("/api/positions/breakeven")).at(-1).body, { coin: "HYPE" });
    await desk.page.waitFor(() => /exchange stop (set|moved) to breakeven/.test(document.querySelector('[role="status"]')?.innerText ?? ""), { what: "the toast of the click" });
    const toast = await desk.text('[role="status"]');
    // the toast names the price of the stop the core set: the one the tooltip said
    assert.ok(toast.includes(fmtTickPx(now.be.stop_px, szd)), `the toast names the price of the tooltip: ${toast}`);
    assert.deepEqual(errors(), []);
    await desk.dismissToasts();
    await closePosition();
  });

  test(`${at}: Protect's Auto-BE line names the core's breakeven price for an open position`, { skip }, async () => {
    await openDesk(size);
    await openPosition(true);
    await giveBe({ stop_px: 63.13, buffer_bps: 7.0, ok: true, problem: null }, { entry: 63.086 });
    await desk.run(2);
    await desk.page.waitFor(() => /63\.130/.test(document.querySelector("[data-bottom-panel] [data-breakeven]")?.title ?? ""), { what: "the injected be" });
    await desk.press("^Protect$", "[data-bottom-panel]");
    await desk.page.waitFor(() => document.querySelector("[data-protect-preview]") !== null, { what: "the Auto-BE preview" });
    assert.equal(await desk.text("[data-protect-preview]"), "stop to $63.130 (entry $63.086 + fees)");
    await shot(`be-${at}-protect`);
    assert.deepEqual(errors(), []);
    await desk.key("Escape");
    await giveBe(null);
    await closePosition();
  });

  test(`${at}: short -> refused BE -> closed -> a new long on the same market: the long's tooltip has no word of the short (the core's be)`, { skip }, async () => {
    await openDesk(size);
    await openPosition(false);
    await desk.bottomTab("^Positions");
    // the page's copy says ok for a moment, so the click reaches the core, which refuses (the short is not in profit): the refusal is remembered
    await giveBe({ stop_px: 60, buffer_bps: 7, ok: true, problem: null });
    await desk.run(2);
    await desk.page.waitFor(() => document.querySelector("[data-bottom-panel] [data-breakeven]")?.getAttribute("aria-disabled") !== "true", { what: "BE on" });
    await desk.page.click(() => document.querySelector("[data-bottom-panel] [data-breakeven]"));
    await desk.page.waitFor(() => /The last click on BE was refused/.test(document.querySelector("[data-bottom-panel] [data-breakeven]")?.title ?? ""), { what: "the refusal in the tooltip" });
    assert.match(await beTitle(), /short/i, "the refusal is about the short");
    await desk.dismissToasts();
    await giveBe(null);
    await closePosition();
    // a long on the same market
    await openPosition(true);
    await desk.bottomTab("^Positions");
    await desk.run(2);
    const title = await beTitle();
    assert.doesNotMatch(title, /short|refused/i, `nothing of the short is left: ${title}`);
    assert.match(title, /long|Move the exchange stop/);
    await shot(`be-${at}-new-long`);
    assert.deepEqual(errors(), []);
    await closePosition();
  });

  test(`${at}: a flip in one push (no flat moment between the short and the long) drops the refusal and the preview as well`, { skip }, async () => {
    await openDesk(size);
    await openPosition(false);
    await desk.bottomTab("^Positions");
    // the core's be: the click is refused for the short, and the refusal is remembered
    await giveBe({ stop_px: 60, buffer_bps: 7, ok: true, problem: null });
    await desk.run(2);
    await desk.page.waitFor(() => document.querySelector("[data-bottom-panel] [data-breakeven]")?.getAttribute("aria-disabled") !== "true", { what: "BE on" });
    await desk.page.click(() => document.querySelector("[data-bottom-panel] [data-breakeven]"));
    await desk.page.waitFor(() => /The last click on BE was refused/.test(document.querySelector("[data-bottom-panel] [data-breakeven]")?.title ?? ""), { what: "the refusal in the tooltip" });
    await desk.dismissToasts();
    // the same market is a long from the next push on (the market, the side and the entry of a position are what a refusal belongs to)
    await giveBe({ stop_px: 64.2, buffer_bps: 7, ok: true, problem: null }, { flip: true });
    await desk.run(2);
    await desk.page.waitFor(() => /^Move the exchange stop to breakeven/.test(document.querySelector("[data-bottom-panel] [data-breakeven]")?.title ?? ""), { what: "the long's own tooltip" });
    assert.doesNotMatch(await beTitle(), /short|refused/i, `the long the flip made carries nothing of the short: ${await beTitle()}`);

    // an older core: the preview of the short is kept for a moment, and does not follow the flip
    await giveBe(null, { strip: true });
    await desk.run(2);
    await desk.clearRequests();
    await hoverBe();
    await desk.page.waitFor(() => /BE is not possible now: the short is not far enough in profit/.test(document.querySelector("[data-bottom-panel] [data-breakeven]")?.title ?? ""), { what: "the preview of the short" });
    await giveBe(null, { strip: true, flip: true });
    await desk.run(2);
    await desk.page.waitFor(() => /BE needs the long|BE is not possible now: the long|^Move the exchange/.test(document.querySelector("[data-bottom-panel] [data-breakeven]")?.title ?? ""), { what: "the long's tooltip" });
    assert.doesNotMatch(await beTitle(), /short/i, `the short's preview is not on the long: ${await beTitle()}`);
    assert.deepEqual(errors(), []);
    await giveBe(null);
    await closePosition();
  });

  test(`${at}: the same with an older core (no be): the preview of the short is not shown on the new long`, { skip }, async () => {
    await openDesk(size);
    await openPosition(false);
    await giveBe(null, { strip: true });
    await desk.bottomTab("^Positions");
    await desk.run(2);
    assert.equal((await beButton()).source, "page", "no be from the core: the page's own computation");
    await desk.clearRequests();
    await hoverBe();
    await desk.page.waitFor(() => /BE is not possible now: the short is not far enough in profit/.test(document.querySelector("[data-bottom-panel] [data-breakeven]")?.title ?? ""), { what: "the core's preview of the short in the tooltip" });
    assert.ok((await previewAsks()) >= 1, "an older core is asked for its preview");
    await closePosition();
    await openPosition(true);
    await desk.bottomTab("^Positions");
    await desk.run(2);
    // before the pointer asks again: the short's preview is not on the long
    let title = await beTitle();
    assert.doesNotMatch(title, /short/i, `no word of the short on the new long, before the pointer is on it: ${title}`);
    await hoverBe();
    await desk.page.waitFor(() => /BE is not possible now: the long/.test(document.querySelector("[data-bottom-panel] [data-breakeven]")?.title ?? ""), { what: "the preview of the long" });
    title = await beTitle();
    assert.doesNotMatch(title, /short/i, title);
    assert.deepEqual(errors(), []);
    await giveBe(null);
    await closePosition();
  });
}

// ---- the positions row's Chase + IOC button: its reason is on screen, not only in a tooltip ----

for (const size of SIZES) {
  const [width, height] = size;
  const at = `${width}x${height}`;

  test(`${at}: Chase + IOC with a bad escalation is off and says why in words next to the button, in the positions row`, { skip }, async () => {
    await openDesk(size);
    await openPosition(true);
    await giveBe(null);
    await desk.bottomTab("^Positions");
    // v1.2.3: Chase Exit, its +IOC switch and its reason are in the row's More popover, which stays open for the whole walk (a switch and a field do not close it)
    await desk.page.click(() => document.querySelector("[data-bottom-panel] [data-more]"));
    await desk.page.waitFor(() => document.querySelector("[data-more-menu]") !== null, { what: "the popover" });
    const field = '[data-more-menu] input[aria-label^="Escalate"]';
    const state = () =>
      sim(() => {
        const group = document.querySelector("[data-more-menu]");
        const button = group.querySelector("[data-chase-exit]");
        const reason = group.querySelector("[data-chase-reason]");
        const box = group.getBoundingClientRect();
        const r = reason?.getBoundingClientRect();
        return {
          kind: button.dataset.chaseExit,
          disabled: button.disabled,
          title: button.title,
          reason: reason?.textContent.trim() ?? null,
          cut: reason ? reason.scrollWidth > reason.clientWidth + 1 : false,
          inside: r ? r.left >= box.left - 1 && r.right <= box.right + 1 : true,
          reasons: group.querySelectorAll("[data-chase-reason]").length,
        };
      });
    let now = await state();
    assert.equal(now.disabled, false, "a Chase Exit that can go is on");
    assert.equal(now.reason, null, "and has nothing to explain");
    // +IOC: the passive close that escalates; its escalation field starts with a good value
    await desk.press("^\\+IOC$", "[data-more-menu]");
    await desk.page.waitFor(() => document.querySelector('[data-more-menu] input[aria-label^="Escalate"]') !== null, { what: "the escalation field" });
    now = await state();
    assert.equal(now.kind, "ioc");
    assert.equal(now.disabled, false);
    assert.equal(now.reason, null);
    // the field emptied: the button is off, and the words next to it say why (the tooltip says the same)
    await desk.typeInto(field, "");
    await desk.page.waitFor(() => document.querySelector("[data-more-menu] [data-chase-reason]") !== null, { what: "the reason" });
    now = await state();
    assert.equal(now.disabled, true);
    assert.match(now.reason, /^Chase \+ IOC is off: enter the escalation in bps \(\d+ to \d+\)$/);
    assert.ok(now.title.includes(now.reason.replace(/^Chase \+ IOC is off: /, "")), "the tooltip has the same reason");
    assert.equal(now.reasons, 1);
    assert.equal(now.cut, false, "the words are not cut");
    assert.equal(now.inside, true, "and stay inside the close controls");
    await desk.probe(`${at} · the reason`, "[data-bottom-panel]");
    await shot(`be-${at}-chase-ioc-reason`);
    // a number outside the range says that
    await desk.typeInto(field, "100000");
    await desk.page.waitFor(() => /the escalation is \d+ to \d+ bps/.test(document.querySelector("[data-more-menu] [data-chase-reason]")?.textContent ?? ""), { what: "the range" });
    // a good one: on again, the words are gone
    await desk.typeInto(field, "25");
    await desk.page.waitFor(() => document.querySelector("[data-more-menu] [data-chase-reason]") === null, { what: "the reason gone" });
    now = await state();
    assert.equal(now.disabled, false);
    assert.deepEqual(errors(), []);
    await desk.press("^\\+IOC$", "[data-more-menu]");
    await closePosition();
  });
}

// ---- the BE on the chart's position line is the table's button: the same price ----

test("1920x1080: the BE on the chart's position line names the core's price too, the same as the table's", { skip }, async () => {
  await openChart(desk, { width: 1920, height: 1080 });
  await openPosition(true);
  // the entry stays where it is (a line off the chart's range has no button): the core's own price is what the tooltip must name
  const entry = (await desk.state()).positions[0].entry_px;
  await giveBe({ stop_px: 64.2, buffer_bps: 7.0, ok: true, problem: null });
  await desk.run(4);
  const s = await read(desk);
  const y = await sim((selector, label) => {
    const wrap = document.querySelector(selector);
    const row = JSON.parse(wrap.dataset.chartLineRows ?? "[]").find(([text]) => text.startsWith(label));
    return row ? wrap.getBoundingClientRect().top + row[1] : null;
  }, CHART, "ENTRY");
  assert.ok(y != null, "the position's entry line");
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: s.left + s.paneW * 0.45, y: y - 10 }).catch(() => {});
  await desk.page.waitFor(() => { const el = document.querySelector("[data-entry-cluster]"); return Boolean(el) && getComputedStyle(el).display !== "none"; }, { what: "the quick buttons" });
  const expected = `Move the exchange stop to breakeven: $64.200 (entry $${fmtTickPx(entry, 2)} + 7.0 bps fees and funding) - reduce-only trigger on Hyperliquid`;
  await desk.page.waitFor((text) => document.querySelector("[data-entry-cluster] [data-breakeven]")?.title === text, { args: [expected], what: "the chart's BE tooltip" });
  assert.equal(await sim(() => document.querySelector("[data-entry-cluster] [data-breakeven]").dataset.breakevenSource), "core");
  assert.equal(await previewAsks(), 0, "no preview request when the core sends be");
  assert.deepEqual(errors(), []);
  await giveBe(null);
  await closePosition();
});
