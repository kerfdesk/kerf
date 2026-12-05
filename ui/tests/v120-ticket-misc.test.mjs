// KERF v1.2.0, brief B2 items 2 (the ticket's button), 4, 6 and 7:
//   - signed money that never prints a loss as `+$0.00` (`fmtMoneySigned`), and the price drift that is shown neutral while it is small
//   - the ticket's action button is disabled, and says so right under itself, for an order the exchange would refuse (margin, minimum)
//     (v1.2.1: really `disabled`, one short sentence: "Not enough margin: $9.08 free, $50.00 needed.", "Minimum order is $10.")
//   - in the risk modes without a stop-loss the sentence `Add a stop-loss to size by risk.` is printed once (under the button)
//   - the post-trade card of a Smart Maker task and of a Passive TWAP: `Fee Saved` and `Price vs Arrival` as two labelled figures, the total only as a small
//     `net` line, no headline that calls price drift "saved"
//   - the Shield chip is pinned in the always-visible header of ORDER ENTRY with the High RTT badge beside it, and still in view after the form is scrolled
//     (v1.2.1: the badge is in ORDER ENTRY once, the header's: the Execution group has none)
// KERF_SHOTS=<folder> saves a screenshot of each size. Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";
import { fmtBpsSigned, fmtMoneySigned, priceTone } from "../src/ticket.ts";

// ---- the figures, on their own

test("signed money: a small loss is never `+$0.00` or `-$0.00`, and the decimals grow only as far as a small figure needs", () => {
  assert.equal(fmtMoneySigned(1.234), "+$1.23");
  assert.equal(fmtMoneySigned(-1.234), "-$1.23");
  assert.equal(fmtMoneySigned(0.1), "+$0.10", "cents from ten cents up");
  assert.equal(fmtMoneySigned(0.05), "+$0.050", "a third decimal under ten cents, as the ticket's fees are written");
  assert.equal(fmtMoneySigned(0.0049), "+$0.005");
  assert.equal(fmtMoneySigned(-0.004), "-$0.004", "a loss of under half a cent keeps its sign and a digit more");
  assert.equal(fmtMoneySigned(0.004), "+$0.004");
  assert.equal(fmtMoneySigned(-0.0004), "-$0.0004");
  assert.equal(fmtMoneySigned(0.00001), "$0.00", "under a hundredth of a cent there is nothing to sign");
  assert.equal(fmtMoneySigned(0), "$0.00");
  assert.equal(fmtMoneySigned(-0.00001), "$0.00");
  assert.equal(fmtMoneySigned(-1234.5), "-$1,234.50");
  assert.equal(fmtMoneySigned(null), "—");
  assert.equal(fmtMoneySigned(Number.NaN), "—");
  for (const value of [-0.004, -0.0049, -0.0001, -0.049, -1e-7]) assert.doesNotMatch(fmtMoneySigned(value), /^\+/, `${value} is not a gain`);
  assert.equal(fmtBpsSigned(9.34), "+9.3 bps");
  assert.equal(fmtBpsSigned(-0.04), "0.0 bps", "never -0.0 bps");
  assert.equal(fmtBpsSigned(-2), "-2.0 bps");
});

test("the price against arrival is neutral while it is small: under a cent, or under two bps of what filled", () => {
  assert.equal(priceTone({ priceUsd: 0.011, filledUsd: 12 }), "good", "$0.011 on $12 is 9 bps: a move");
  assert.equal(priceTone({ priceUsd: 0.004, filledUsd: 12 }), "neutral", "under a cent");
  assert.equal(priceTone({ priceUsd: -0.004, filledUsd: 12 }), "neutral");
  assert.equal(priceTone({ priceUsd: 0.5, filledUsd: 10_000 }), "neutral", "$0.50 on $10 000 is half a basis point: over a cent, but not a move");
  assert.equal(priceTone({ priceUsd: 3, filledUsd: 10_000 }), "good", "3 bps");
  assert.equal(priceTone({ priceUsd: -0.5, filledUsd: 1_000 }), "bad", "5 bps against, over a cent");
  assert.equal(priceTone({ priceUsd: 0.3, filledUsd: 0 }), "neutral", "nothing filled: no bps to judge by");
});

// ---- the page

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v120-ticket-misc");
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

/** the core's state messages are rewritten by `edit` (a function of the message, shipped as text) */
const rewriteState = (edit) =>
  desk.page.evaluate((source) => {
    const edit = new Function(`return (${source})`)();
    window.__KERF_SANDBOX__.mangle = (message) => (message.t === "state" ? edit(message) : message);
  }, String(edit));

async function openTicket(width = 1920, height = 1080, { edit = null } = {}) {
  await desk.open({ width, height });
  await GOT_IT();
  if (edit) await rewriteState(edit);
  await desk.run(4);
  await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
  await desk.run(6);
}

// ---- the ticket's button

test("an order the exchange would refuse: the ticket's button is disabled, says why right under itself, and a click sends nothing", { skip }, async () => {
  await openTicket(1920, 1080, { edit: (m) => ({ ...m, session: { ...m.session, account_value: 13.11, withdrawable: 9.08 } }) });
  await desk.page.waitFor((s) => document.querySelector(s)?.value === "12", { args: [SIZE_FIELD], what: "the safe size" });
  const button = () => desk.page.evaluate(() => ({ off: document.getElementById("maker-start")?.disabled, refusal: document.querySelector("[data-ticket-refusal]")?.textContent ?? null }));
  assert.deepEqual(await button(), { off: false, refusal: null }, "$12 at 10x is $1.20 of margin: the order can go");
  // $500 at 10x takes $50 of margin; $9.08 is free
  await desk.typeInto(SIZE_FIELD, "500");
  await desk.page.waitFor(() => document.querySelector("[data-ticket-refusal]") !== null, { what: "the reason under the button" });
  assert.deepEqual(await button(), { off: true, refusal: "Not enough margin: $9.08 free, $50.00 needed." });
  const under = await desk.page.evaluate(() => {
    const b = document.getElementById("maker-start").getBoundingClientRect();
    const r = document.querySelector("[data-ticket-refusal]").getBoundingClientRect();
    return r.top >= b.bottom - 1;
  });
  assert.equal(under, true, "the line is under the button");
  await desk.clearRequests();
  await desk.page.click(() => document.getElementById("maker-start"));
  await desk.run(3);
  assert.deepEqual(await desk.requests("/api/chase/start"), [], "no order left");
  // under the exchange's minimum
  await desk.typeInto(SIZE_FIELD, "5");
  await desk.page.waitFor(() => /Minimum order/.test(document.querySelector("[data-ticket-refusal]")?.textContent ?? ""), { what: "the minimum" });
  assert.equal(await desk.text("[data-ticket-refusal]"), "Minimum order is $10.");
  // an order that can go: the line is gone
  await desk.typeInto(SIZE_FIELD, "20");
  await desk.page.waitFor(() => document.querySelector("[data-ticket-refusal]") === null, { what: "the line gone" });
  assert.equal(await desk.page.evaluate(() => document.getElementById("maker-start").disabled), false);
  assert.deepEqual(errors(), []);
});

// ---- one hint, not two

test("RISK % without a stop-loss price: the sentence `Add a stop-loss to size by risk.` is on the page once", { skip }, async () => {
  await openTicket(1920, 1080);
  const HINT = "Add a stop-loss to size by risk.";
  const occurrences = () => desk.page.evaluate((hint) => (document.querySelector("[data-ticket]").innerText.match(new RegExp(hint.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g")) ?? []).length, HINT);
  await desk.press("^Risk %", '[data-ticket-group="size"]');
  await desk.run(3);
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-ticket]").innerText.toLowerCase().includes("max risk")), true, "the form is in the risk mode");
  assert.equal(await occurrences(), 1, "RISK %");
  await desk.press("Risk \\$", '[data-ticket-group="size"]');
  await desk.run(3);
  assert.equal(await occurrences(), 1, "RISK $");
  // a stop-loss on the wrong side says its own sentence once, and the hint is gone
  // the stop-loss field of the plan
  await desk.page.evaluate(() => {
    const field = [...document.querySelectorAll('[data-ticket-group="protection"] label, [data-ticket-group="protection"] div')].find((el) => el.firstElementChild && /^stop-loss/i.test(el.firstElementChild.textContent.trim()) && el.querySelector("input"));
    const input = field.querySelector("input");
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, "999999");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await desk.run(3);
  assert.equal(await occurrences(), 0, "the stop is typed");
  const wrong = await desk.page.evaluate(() => (document.querySelector("[data-ticket]").innerText.match(/stop-loss must be below the entry/g) ?? []).length);
  assert.equal(wrong, 1, "a stop on the wrong side is said once");
  assert.deepEqual(errors(), []);
});

// ---- two honest figures

test("a Smart Maker task's card: Fee Saved and Price vs Arrival are two labelled figures, the total is a small net line, and a small loss reads `-$0.004`, not `+$0.00`", { skip }, async () => {
  await openTicket(1920, 1080);
  // resting well away from the touch, so the task is still working while the figures are put into its state; its + opens the card (compact until then)
  await desk.post("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 200, offset_ticks: 8 });
  await desk.run(4);
  await desk.page.click(() => document.querySelector('[data-chase-card] .panel-hd button[aria-expanded="false"]'));
  await rewriteState((m) => ({ ...m, chases: m.chases.map((c) => ({ ...c, savings: { ...c.savings, filled_sz: 0.5, filled_usd: 32, saved_usd: 0.008, saved_bps: 2.5, fee_saved_usd: 0.012, price_saved_usd: -0.004, builder_fee_usd: 0.002 } })) }));
  await desk.run(4);
  await desk.page.waitFor(() => document.querySelector("[data-chase-card] [data-savings-card]") !== null, { what: "the card" });
  const card = await desk.text("[data-chase-card] [data-savings-card]");
  assert.match(card, /Fee Saved\s*\+\$0\.012/i);
  assert.match(card, /Price vs Arrival\s*-\$0\.004/i);
  assert.match(card, /net \+\$0\.008 · \+2\.5 bps/);
  assert.doesNotMatch(card, /Saved vs Market Taker|Cost vs Market Taker/i, "no headline that calls the drift saved");
  assert.doesNotMatch(card, /\+\$0\.00(?!\d)/, "no loss printed as +$0.00");
  assert.equal(await desk.count("[data-chase-card] [data-savings-fee]"), 1);
  // the drift is neutral while small: the tone of the price figure is the plain text colour, the fee's is the gain colour
  const tones = await desk.page.evaluate(() => {
    const color = (s) => getComputedStyle(document.querySelector(s)).color;
    return { fee: color("[data-chase-card] [data-savings-fee]"), price: color("[data-chase-card] [data-savings-price]"), plain: color("[data-chase-card] [data-savings-net]") };
  });
  assert.notEqual(tones.fee, tones.price, "a guaranteed fee edge and a small drift do not share a colour");
  // a real move: coloured
  await rewriteState((m) => ({ ...m, chases: m.chases.map((c) => ({ ...c, savings: { ...c.savings, filled_sz: 0.5, filled_usd: 32, price_saved_usd: -0.2, fee_saved_usd: 0.012, saved_usd: -0.188, saved_bps: -58.7 } })) }));
  await desk.run(4);
  await desk.page.waitFor(() => /Price vs Arrival\s*-\$0\.20/i.test(document.querySelector("[data-chase-card] [data-savings-card]")?.innerText.replace(/\s+/g, " ") ?? ""), { what: "the move" });
  const moved = await desk.page.evaluate(() => getComputedStyle(document.querySelector("[data-chase-card] [data-savings-price]")).color);
  assert.notEqual(moved, tones.price, "a loss of 59 bps is no longer neutral");
  await desk.page.evaluate(() => document.querySelector("[data-chase-card]").scrollIntoView({ block: "center" }));
  await shot("savings-1920x1080");
  assert.deepEqual(errors(), []);
});

// v1.2.1: the session's fee savings are a row of Desk Health (the header's readout moved there)
const feeSavingsRow = async () => {
  await desk.page.click(() => document.querySelector("[data-desk-health]"));
  await desk.page.waitFor(() => document.querySelector('[data-health-row="fees"]') !== null, { what: "the Fee savings row of Desk Health" });
  const row = await desk.text('[data-health-row="fees"]');
  await desk.key("Escape");
  await desk.page.waitFor(() => document.querySelector('[data-health-row="fees"]') === null, { what: "Desk Health closed" });
  return row;
};

test("a Passive TWAP's card says the same two figures, and the session's Fee savings in Desk Health is untouched", { skip }, async () => {
  await openTicket(1920, 1080);
  const savingsBefore = await feeSavingsRow();
  await desk.post("/api/twap/start", { coin: "HYPE", is_buy: true, usd: 2000, duration_min: 10 });
  await desk.run(4);
  // the card is compact until its + is pressed
  await desk.page.click(() => document.querySelector('[data-task-list] .task-card button[aria-expanded="false"]'));
  await rewriteState((m) => ({ ...m, twaps: m.twaps.map((t) => ({ ...t, savings: { ...t.savings, saved_usd: -0.002, saved_bps: -1.5, price_saved_usd: -0.011, fee_saved_usd: 0.009, filled_usd: 14 } })) }));
  await desk.run(4);
  await desk.page.waitFor(() => document.querySelector("[data-savings-card]") !== null, { what: "the TWAP card" });
  const card = await desk.text("[data-savings-card]");
  assert.match(card, /Fee Saved\s*\+\$0\.009/i);
  assert.match(card, /Price vs Arrival\s*-\$0\.011/i);
  assert.match(card, /net -\$0\.002 · -1\.5 bps/);
  assert.doesNotMatch(card, /Saved vs Native|Cost vs Native/i);
  assert.match(savingsBefore, /^Fee savings/i);
  // the session's readout is the core's own figure (the TWAP's maker fills add to it): the card's rewritten figures never reach it
  const savingsAfter = await feeSavingsRow();
  assert.match(savingsAfter, /^Fee savings .* [+-]\$\d+\.\d\d$/, "the session's readout keeps its form");
  assert.doesNotMatch(savingsAfter, /0\.002|0\.009|0\.011/, "none of the card's own figures in it");
  assert.deepEqual(errors(), []);
});

// ---- the chip that never scrolls away

const RTT = (m) => ({ ...m, rtt: { ack_p50_ms: 980, ack_samples: 20, ws_p50_ms: null, ws_samples: 0, high: true, shown_ms: 980, text: "High RTT (~980 ms): Anti-Snipe & Smart Maker need a low-latency VPS (< 50 ms) to beat CEX impulses" } });

for (const [width, height] of SIZES) {
  test(`${width}x${height}: the Shield chip stays in view in the header of ORDER ENTRY after the form is scrolled to its end, and the High RTT badge sits beside it`, { skip }, async () => {
    await openTicket(width, height, { edit: RTT });
    await desk.page.waitFor(() => document.querySelector("[data-ticket-header] [data-rtt-badge]") !== null, { what: "the badge" });
    // the form scrolled to its bottom
    await desk.page.evaluate(() => {
      const form = document.querySelector("[data-ticket-form]");
      form.scrollTop = form.scrollHeight;
    });
    await desk.settled();
    const found = await desk.page.evaluate(() => {
      const rect = (el) => {
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
      };
      const form = document.querySelector("[data-ticket-form]");
      return {
        scrolled: form.scrollTop > 0 || form.scrollHeight <= form.clientHeight + 1,
        viewport: { w: document.documentElement.clientWidth, h: document.documentElement.clientHeight },
        panel: rect(document.querySelector("[data-ticket]")),
        header: rect(document.querySelector("[data-ticket-header]")),
        headerClips: document.querySelector("[data-ticket-header]").scrollWidth > document.querySelector("[data-ticket-header]").clientWidth + 1,
        chip: rect(document.querySelector("[data-ticket-header] [data-shield-chip]")),
        badge: rect(document.querySelector("[data-ticket-header] [data-rtt-badge]")),
        chipsInForm: document.querySelectorAll("[data-ticket-form] [data-shield-chip]").length,
        badgesInForm: document.querySelectorAll("[data-ticket-form] [data-rtt-badge]").length,
        badgeTitle: document.querySelector("[data-ticket-header] [data-rtt-badge]")?.getAttribute("title"),
        badgeText: document.querySelector("[data-ticket-header] [data-rtt-badge]")?.textContent,
      };
    });
    const { chip, badge, panel, header, viewport } = found;
    assert.ok(chip && badge && panel && header, "the chip, the badge, the panel and its header are there");
    assert.equal(found.scrolled, true, "the form was scrolled");
    const inside = (a, b) => a.left >= b.left - 0.5 && a.right <= b.right + 0.5 && a.top >= b.top - 0.5 && a.bottom <= b.bottom + 0.5;
    assert.ok(inside(chip, { left: 0, top: 0, right: viewport.w, bottom: viewport.h }), `the chip is inside the viewport: ${JSON.stringify(chip)}`);
    assert.ok(inside(chip, panel), `and inside the ORDER ENTRY panel: ${JSON.stringify([chip, panel])}`);
    assert.ok(inside(chip, header), "in its header");
    assert.ok(inside(badge, header), "the badge too");
    const overlap = chip.left < badge.right && badge.left < chip.right && chip.top < badge.bottom && badge.top < chip.bottom;
    assert.equal(overlap, false, "nothing overlaps");
    assert.ok(badge.left >= chip.right - 0.5 && badge.left - chip.right < 16 && Math.abs(badge.top - chip.top) < 6, `the badge is right beside the chip: ${JSON.stringify([chip, badge])}`);
    assert.equal(found.headerClips, false, "the header clips nothing");
    assert.equal(found.chipsInForm, 0, "the chip is not down in the form any more");
    assert.equal(found.badgesInForm, 0, "no second badge in the form: ORDER ENTRY has the header's only");
    assert.match(found.badgeText, /^High RTT ~980 ms$/);
    assert.match(found.badgeTitle, /^High RTT \(~980 ms\): Anti-Snipe & Smart Maker need a low-latency VPS/);
    await desk.probe(`${width}x${height}`);
    await shot(`header-chip-${width}x${height}`);
    assert.deepEqual(errors(), []);
  });
}

test("a fast link shows no badge anywhere, and the chip is where it always is", { skip }, async () => {
  await openTicket(1920, 1080);
  assert.equal(await desk.count("[data-rtt-badge]"), 0);
  assert.equal(await desk.count("[data-ticket-header] [data-shield-chip]"), 1);
  // an older core that sends no rtt: nothing shown, nothing thrown
  await rewriteState((m) => {
    const { rtt, ...rest } = m;
    return rest;
  });
  await desk.run(6);
  assert.equal(await desk.count("[data-rtt-badge]"), 0);
  assert.deepEqual(errors(), []);
});
