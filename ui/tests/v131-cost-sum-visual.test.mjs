// v1.3.1 (look-131, L-18): the cost cards of the Order panel say how their figure adds up. "costs $0.13" stood over "Hyperliquid fee $0.15":
// right (a cost is counted from the middle of the book; a Smart Maker saves half the spread) and it read as a mistake. In a real browser: the
// hint of each card shows the sum, its total is the figure on the card, its fee is the fee row under the button, and the written parts add up.
// The look of the card does not change: only its hint.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("cost-sum");
});

after(async () => {
  await desk?.stop();
});

const numbers = (text) => [...text.matchAll(/([+-]?)\$([\d,]+\.\d+)/g)].map((m) => (m[1] === "-" ? -1 : 1) * Number(m[2].replace(/,/g, "")));

const cards = () =>
  desk.page.evaluate(() =>
    [...document.querySelectorAll("[data-estimate-row]")].map((button) => {
      const made = button.querySelector("[data-ticket-made]");
      return { way: button.dataset.estimateRow, on: button.getAttribute("aria-pressed") === "true", words: made.innerText.replace(/\s+/g, " ").trim(), hint: made.title, card: button.title };
    }),
  );
const feeRows = () =>
  desk.page.evaluate(() => {
    const row = (which) => document.querySelector(`[data-fee="${which}"]`)?.innerText.replace(/\s+/g, " ").trim() ?? null;
    return { exchange: row("exchange"), kerf: row("kerf") };
  });

for (const side of ["Buy", "Sell"]) {
  test(`${side}: each cost card's hint is the sum of its figure: the fee, half the spread, the total on the card`, { skip }, async () => {
    await desk.open({ width: 1600, height: 900, desk: "modes", labs: false, coin: "BTC" });
    await desk.run(4);
    if (side === "Sell") await desk.press("^Sell$", "[data-ticket-form], [data-panel]");
    await desk.page.waitFor(() => [...document.querySelectorAll("[data-ticket-made]")].length === 2 && [...document.querySelectorAll("[data-ticket-made]")].every((el) => /\$\d/.test(el.innerText)), { what: "both cards with their figures" });
    const seen = await cards();
    assert.deepEqual(seen.map((card) => card.way), ["smart_maker", "taker"]);
    for (const card of seen) {
      const where = `${side} ${card.way}: "${card.words}" / "${card.hint}"`;
      // the figure on the card
      const figure = numbers(card.words);
      assert.equal(figure.length, 1, where);
      const written = numbers(card.hint);
      const total = written.at(-1);
      // the total of the sum is the card's figure ("earns $0.02" is a total of -$0.02)
      assert.equal(Math.abs(total), figure[0], where);
      assert.equal(total < 0, /^earns/.test(card.words), where);
      // the written parts add up to it
      const digits = (card.hint.match(/\$[\d,]+\.(\d+)/) ?? ["", "00"])[1].length;
      assert.ok(Math.abs(written.slice(0, -1).reduce((a, b) => a + b, 0) - total) < 0.5 / 10 ** digits, where);
      assert.match(card.hint, card.way === "taker" ? /^Fee \$[\d.]+, half the spread \+?\$[\d.]+(, total \$[\d.]+$|\n)/ : /^Fee \$[\d.]+, half the spread (saved -\$[\d.]+|\$0\.0+)(, total -?\$[\d.]+$|\n)/, where);
      // the card's own hint begins with the same sum, then says what the estimate is
      assert.ok(card.card.startsWith(`${card.hint}\nAn estimate, not a quote.`), `${where} / card "${card.card.slice(0, 120)}"`);
    }
    // the fee of the lit card is the fee under the button: the two figures the person compared
    const lit = seen.find((card) => card.on);
    assert.equal(lit.way, "smart_maker");
    const rows = await feeRows();
    const fee = numbers(lit.hint)[0];
    const under = numbers(rows.exchange ?? "")[0] + (numbers(rows.kerf ?? "")[0] ?? 0);
    assert.ok(Math.abs(fee - under) < 0.011, `${side}: the sum says a fee of $${fee}, the rows under the button say ${JSON.stringify(rows)}`);
    // the Smart Maker's cost is under its fee, and the hint says why
    assert.ok(numbers(lit.words)[0] < fee, `${side}: ${lit.words} under a fee of ${fee}`);
    assert.match(lit.hint, /half the spread saved -\$/);
    assert.deepEqual(desk.page.errors, []);
  });
}
