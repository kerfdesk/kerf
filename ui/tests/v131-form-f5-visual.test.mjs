// A reload of the tab gives the order form back whole (v1.3.1, a newcomer's walk): Limit and $100 were the Smart Maker and $1,000 after F5, and with one
// switch of a form lost a reduce-only order could open a position. In a real browser, on every tab of the ticket: a form set at random, F5, the same form
// on the same button, and the same order goes. The price of a limit order is not kept, it is the best one again.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, sleep, startDesk } from "./desk-page.mjs";

let desk;
before(async () => {
  if (skip) return;
  desk = await startDesk("v131-form-f5");
});
after(async () => {
  await desk?.stop();
});

const ACTION = "[data-ticket-action] button:not([data-ticket-earns]):not([aria-haspopup])";
const ready = () => desk.page.waitFor((s) => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelector(s) !== null, { args: [ACTION], what: "the desk and its ticket" });
const open = async () => {
  await desk.open({ width: 1440, height: 1400, desk: "modes", labs: false });
  await desk.run(8);
};
const reload = async () => {
  await desk.page.cdp("Page.reload");
  await desk.page.waitFor(() => performance.getEntriesByType("navigation")[0]?.type === "reload" && document.readyState === "complete", { what: "the page loaded again" });
  await ready();
  await desk.run(8);
  await complete();
};
const tab = async (name) => {
  if (["maker", "taker", "limit", "twap"].includes(name)) return desk.page.click((n) => document.querySelector(`[data-ticket-method-option="${n}"]`), name);
  await desk.page.click(() => document.querySelector('[data-ticket-method-option="more"]'));
  await desk.page.waitFor((n) => document.querySelector(`[data-ticket-algo="${n}"]`) !== null, { args: [name], what: "the menu of orders" });
  await desk.page.click((n) => document.querySelector(`[data-ticket-algo="${n}"]`), name);
  await desk.page.waitFor((n) => document.querySelector("[data-ticket]").dataset.ticket === n, { args: [name], what: name });
};
const TYPED = "[data-ticket-form] input:not([type=range]):not([type=checkbox]):not(:disabled)";
const CHOICE = "[data-ticket-form] [role=switch]:not(:disabled), [data-ticket-form] .seg:not(:disabled), [data-ticket-form] [data-ticket-side] button";
/** Every field and choice of the form, and what the button says. `price`: the limit order's own field, which goes with the market. */
const form = () =>
  desk.page.evaluate(
    (action) => ({
      kind: [document.querySelector("[data-ticket]").dataset.ticket, document.querySelector("[data-ticket]").dataset.ticketMethod].join(" "),
      typed: [...document.querySelectorAll("[data-ticket-form] input")].map((e) => (e.type === "checkbox" ? e.checked : e.dataset.priceField === "limit-px" ? "" : e.value)),
      chosen: [...document.querySelectorAll("[data-ticket-form] :is([aria-checked],[aria-pressed],.seg)")].map((e) => `${e.getAttribute("aria-label") ?? e.innerText.trim()}: ${e.getAttribute("aria-checked") ?? e.getAttribute("aria-pressed") ?? e.classList.contains("seg-on")}`),
      // (a limit order goes with the best price, which has moved on meanwhile)
      button: document.querySelector(action).innerText.replace(/\s+/g, " ").replace(document.querySelector("[data-ticket]").dataset.ticket === "limit" ? / at \$[\d.,]+/ : "", "").trim(),
      off: document.querySelector(action).disabled,
    }),
    ACTION,
  );
function dice(seed) {
  let s = seed;
  return (n) => ((s = (s * 48271) % 2147483647), s % n);
}
const NUMBERS = ["0.5", "3", "15", "25", "60", "120", "250", "400"];
/** The same presses for the same seed. A field of a limit order's price is left alone. */
async function play(seed, steps) {
  const roll = dice(seed);
  for (let i = 0; i < steps; i += 1) {
    if (roll(3) > 0) {
      const at = roll(97);
      await desk.page.click(({ s, at }) => { const all = [...document.querySelectorAll(s)]; return all[at % all.length] ?? null; }, { s: CHOICE, at });
    } else {
      const [at, text] = [roll(97), NUMBERS[roll(NUMBERS.length)]];
      const found = await desk.page.evaluate(({ s, at }) => { const all = [...document.querySelectorAll(s)].filter((e) => e.dataset.priceField !== "limit-px"); const e = all[at % all.length]; e?.focus(); e?.select?.(); return Boolean(e); }, { s: TYPED, at });
      if (found) await desk.page.cdp("Input.insertText", { text });
      await desk.page.evaluate(() => document.activeElement?.blur());
    }
    await desk.frame();
  }
}
/** The prices a form cannot go without, and a size that is an order: typed last, over what the dice have left there. */
const NEEDS = { entry: { "entry-level": "66" }, iceberg: { "iceberg-px": "63" }, ladder: { "ladder-start": "63.5", "ladder-end": "62" } };
async function complete(name) {
  for (const [id, text] of Object.entries(NEEDS[name] ?? {})) {
    await desk.page.evaluate((id) => { const e = document.querySelector(`[data-price-field="${id}"]`); e.focus(); e.select(); }, id);
    await desk.page.cdp("Input.insertText", { text });
    await desk.page.evaluate(() => document.activeElement?.blur());
  }
  // the core's own count of the form (a ladder's total, a level's preview) comes a moment after the last key
  await sleep(900);
  await desk.run(2);
  await desk.frame();
}

/** What goes when the button is pressed: every request with an order in it. */
async function sent() {
  await desk.clearRequests();
  await desk.page.click((s) => document.querySelector(s), ACTION);
  await desk.run(2);
  const went = await desk.page.evaluate(() => window.__KERF_SANDBOX__.requests.filter((r) => /\/(start|market|limit|place|chase|order|preview)$/.test(r.path) || /^\/api\/(order|chase|ladder|twap|entry|iceberg)/.test(r.path)).filter((r) => !/preview|impact/.test(r.path)).map((r) => [r.path, r.body]));
  return went;
}

for (const name of ["maker", "taker", "limit", "twap", "ladder", "entry", "iceberg"])
  test(`${name}: a form set at random is the same after F5, and the same order goes`, { skip, timeout: 240_000 }, async () => {
    let orders = 0;
    // a form shaken for long is a wide one, a form shaken a little is one that can go
    for (const [seed, steps] of [[11, 9], [42, 9], [77, 3], [1234, 2]]) {
      await open();
      await tab(name);
      await play(seed, steps);
      await complete(name);
      const was = await form();
      await reload();
      const now = await form();
      assert.deepEqual(now, was, `seed ${seed}`);
      if (process.env.F5_SAY && now.off) console.log(name, seed, now.button, await desk.page.evaluate(() => document.querySelector("[data-ticket-action]").innerText));
      if (now.off) continue;
      const after = await sent();
      // the same form on a page that was not reloaded, at the same moment of the market
      await open();
      await tab(name);
      await play(seed, steps);
      await complete(name);
      const without = await sent();
      if (name === "limit") for (const [, body] of [...after, ...without]) (delete body.px, delete body.price, delete body.limit_px);
      assert.deepEqual(after, without, `seed ${seed}: the order`);
      orders += after.length;
    }
    if (process.env.F5_SAY) console.log(name, "orders", orders);
    assert.ok(orders > 0, "an order went");
    assert.deepEqual(desk.page.errors, []);
  });
