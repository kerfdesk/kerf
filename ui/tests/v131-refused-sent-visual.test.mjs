// An order the exchange refuses a moment after the desk said it was sent (the screen audit of 1.3.0; TASK part R, point 13). PAPER refuses for margin
// in the exchange's words and at its pace: the page showed a green "HYPE: BUY ... at market" and the alarm "Not enough free margin for this order" at
// once, and a person read the first. One message must be left, the refusal. A refusal on another market takes nothing back.
// The desk's simulated core fills the order; the exchange's refusal is given to the page as the alert a real desk raises.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";
import { press } from "./key-press.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("refused-sent");
});

after(async () => {
  await desk?.stop();
});

const cards = () =>
  desk.page.evaluate(() => [...document.querySelectorAll("[data-toast-card]")].map((card) => ({ tone: card.getAttribute("data-toast-card"), text: card.innerText.replace(/\s+/g, " ").trim() })));

/** The alert a desk raises when the exchange answers an order of `coin` with these words. */
const refuse = (coin, message) =>
  desk.page.evaluate(
    (c, words) => {
      window.__refusals = (window.__refusals ?? 0) + 1;
      const id = 9_000_000 + window.__refusals;
      const was = window.__KERF_SANDBOX__.mangle;
      window.__KERF_SANDBOX__.mangle = (m) => {
        const made = was ? was(m) : m;
        return made.t === "state" ? { ...made, alerts: [{ id, t_ms: made.now, level: "critical", coin: c, message: words }, ...(made.alerts ?? []).filter((a) => a.id !== id)] } : made;
      };
    },
    coin,
    message,
  );

const MARGIN = "Insufficient margin to place order. asset=159";

test("an order refused for margin a moment after it was sent leaves one message, the refusal; a refusal on another market takes nothing back", { skip }, async () => {
  await desk.open({ width: 1440, height: 900, prefs: { "kerf.hotkeys": "on" } });
  await press(desk, "Ctrl+Shift+B");
  await desk.page.waitFor(() => [...document.querySelectorAll("[data-toast-card]")].some((card) => /at market/.test(card.innerText)), { what: "the card that says the order was sent" });
  const sent = (await cards()).filter((card) => /at market/.test(card.text));
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /^HYPE: buy [\d.,]+ at market, no worse than /i);
  assert.equal(sent[0].tone, "ok");

  // the exchange refuses an order on another market: the card of this one stays
  await refuse("ETH", "Order must have minimum value of $10. asset=1");
  await desk.run(4);
  await desk.page.waitFor(() => [...document.querySelectorAll("[data-toast-card]")].some((card) => /Alert · ETH/.test(card.innerText)), { what: "the refusal on the other market" });
  assert.equal((await cards()).filter((card) => /^HYPE: buy/i.test(card.text)).length, 1, "the other market's refusal takes nothing back");

  // and this market's: one message is left about it, the refusal
  await refuse("HYPE", MARGIN);
  await desk.run(4);
  await desk.page.waitFor(() => [...document.querySelectorAll("[data-toast-card]")].some((card) => /Alert · HYPE/.test(card.innerText)), { what: "the refusal of the order" });
  const after = await cards();
  assert.deepEqual(after.filter((card) => /^HYPE: buy/i.test(card.text)), [], `the card that said "sent" is gone (${after.map((card) => card.text).join(" | ")})`);
  const refusal = after.filter((card) => /Alert · HYPE/.test(card.text));
  assert.equal(refusal.length, 1);
  assert.equal(refusal[0].tone, "error");
  assert.match(refusal[0].text, /Not enough free margin for this order/);
});
