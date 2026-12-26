// v1.3.1 (look-131, the pass over e12a8bc): the Limit order that is sent is the one the button says, also when the press comes straight from
// the price field.
//
// The Limit price goes with the best one until a person sets it, and holds still while the cursor is in the field. A person clicks into the
// field, types nothing, looks; the market moves. The field and the button still say the price they looked at ("Buy 15.59 HYPE at $64.113",
// and under it "Fills now, at market price"). They press the button. The press took the cursor out of the field, the price went back to the
// best one of that moment, and the click sent that: an order at 64.026 that waits in the book, not the one the button said. For a Sell that
// closes a position it is the difference between out now and still in.
//
// Now a press of the order's button that takes the cursor out of the field sends the price that stood in it, and the price is the person's
// from then on (Best is not lit). Leaving the field any other way lets the price go with the market again, as before.
//
// The presses are real mouse presses (the focus moves as it does under a hand), not `element.click()`.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { skip, sleep, startDesk } from "./desk-page.mjs";

let desk;
before(async () => {
  if (skip) return;
  desk = await startDesk("v131-limit-held");
});
after(async () => {
  await desk?.stop();
});

const SHOTS = process.env.KERF_SHOTS ? path.resolve(process.env.KERF_SHOTS) : null;
const shot = async (name) => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await desk.page.screenshot(path.join(SHOTS, `${name}.png`));
};

const FIELD = "[data-limit-price] input";
const BUTTON = "[data-ticket-action] button";
const wait = (fn, what, args = []) => desk.page.waitFor(fn, { what, args });

/** A press of the mouse in the middle of an element, as a hand does it: the focus goes where the press lands. */
async function press(selector) {
  const at = await desk.page.evaluate((s) => {
    const el = document.querySelector(s);
    el.scrollIntoView({ block: "center" });
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  }, selector);
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: at.x, y: at.y });
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: at.x, y: at.y, button: "left", clickCount: 1 });
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: at.x, y: at.y, button: "left", clickCount: 1 });
}

const read = () =>
  desk.page.evaluate(
    (f, b) => ({
      price: document.querySelector(f).value,
      means: document.querySelector("[data-limit-means]").dataset.limitMeans,
      best: document.querySelector("[data-limit-best]").getAttribute("aria-pressed"),
      button: document.querySelector(b).innerText.replace(/\s+/g, " ").trim(),
      focused: document.activeElement === document.querySelector(f),
      mark: Number((document.querySelector("[data-market-strip]").innerText.match(/\$([\d,]+\.\d+)/) ?? [])[1]?.replace(/,/g, "")),
    }),
    FIELD,
    BUTTON,
  );
const sent = async () => (await desk.requests("/api/order/limit")).map((r) => r.body);
const priceOn = (button) => Number(button.replace(/,/g, "").match(/at \$([\d.]+)$/)[1]);

async function openLimit(sell) {
  await desk.open({ width: 1440, height: 900, desk: "modes", labs: false, coin: "HYPE" });
  await desk.run(4);
  await desk.page.click(() => document.querySelector('[data-ticket-method-option="limit"]'));
  await wait(() => document.querySelector("[data-limit-form]") !== null && document.querySelector("[data-limit-price] input").value !== "", "the Limit form with its price");
  if (sell) {
    await desk.page.click(() => [...document.querySelectorAll("[data-limit-form] button, [data-ws-body-kind='order'] button")].find((b) => /^Sell$/.test(b.innerText.trim())));
    await wait((b) => /^Sell /.test(document.querySelector(b).innerText.trim()), "the Sell side", [BUTTON]);
  }
  await desk.clearRequests();
}

/** The cursor goes into the field, nothing is typed, and the market runs until it is at least `far` away from the price in the field. */
async function holdWhileTheMarketMoves(far = 0.03) {
  await press(FIELD);
  await wait((f) => document.activeElement === document.querySelector(f), "the cursor in the price field", [FIELD]);
  await desk.frame();
  const held = await read();
  assert.equal(held.focused, true);
  let now = held;
  for (let i = 0; i < 40 && !(Math.abs(now.mark - Number(held.price)) >= far); i += 1) {
    await desk.run(25);
    await desk.frame();
    now = await read();
  }
  assert.ok(Math.abs(now.mark - Number(held.price)) >= far, `the market moved away from ${held.price}: it is at ${now.mark}`);
  assert.equal(now.price, held.price, "the number held still under the cursor");
  assert.equal(priceOn(now.button), Number(held.price), `the button says the price in the field: ${now.button}`);
  return now;
}

for (const sell of [false, true]) {
  const side = sell ? "Sell" : "Buy";
  test(`${side}: the cursor in the price field, the market moved, the button pressed: the order has the price the button said`, { skip, timeout: 240_000 }, async () => {
    await openLimit(sell);
    const before = await holdWhileTheMarketMoves();
    await shot(`limit-held-${side.toLowerCase()}-before-press-1440x900`);
    await press(BUTTON);
    await wait(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/order/limit"), "the order sent");
    await sleep(200);
    const bodies = await sent();
    assert.equal(bodies.length, 1, "one press, one order");
    assert.equal(bodies[0].is_buy, !sell);
    assert.equal(bodies[0].px, priceOn(before.button), `the button said "${before.button}" (${before.means === "fills" ? "fills now" : "waits in the book"}) and the order went at ${bodies[0].px}`);
    // the price is the person's now: it stays, and Best is not lit
    await desk.run(8);
    await desk.frame();
    const after = await read();
    assert.equal(Number(after.price), priceOn(before.button), "the price stays the one that was sent");
    assert.equal(after.best, "false", "Best is not lit: the price is set");
    assert.deepEqual(desk.page.errors, [], "no error on the page");
  });
}

test("leaving the field any other way lets the price go with the market again", { skip, timeout: 240_000 }, async () => {
  await openLimit(false);
  const before = await holdWhileTheMarketMoves();
  // a press on the panel's own ground, beside the controls: the cursor leaves the field, nothing is sent
  await press("[data-limit-means]");
  await wait((f) => document.activeElement !== document.querySelector(f), "the cursor out of the field", [FIELD]);
  await wait(() => document.querySelector("[data-limit-best]").getAttribute("aria-pressed") === "true", "Best lit again");
  await desk.frame();
  const after = await read();
  assert.notEqual(after.price, before.price, "the price went back to the best one");
  assert.equal(after.means, "waits");
  assert.equal((await sent()).length, 0, "nothing was sent");
  // and now the button says what it sends
  await press(BUTTON);
  await wait(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/order/limit"), "the order sent");
  const bodies = await sent();
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0].px, priceOn(after.button), after.button);
});
