// A share of the account is for one order (v1.3.1, a newcomer's walk): Max bought with the whole account, the position was closed, and $94,867 still stood
// in the form under a live button. Once the order has gone the size is the one of before; a size typed since stands, and a refused order changes nothing.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;
before(async () => {
  if (skip) return;
  desk = await startDesk("v131-share-served");
});
after(async () => {
  await desk?.stop();
});

const SIZE = "[data-ticket-size] input";
const ACTION = "[data-ticket-action] button:not([data-ticket-earns]):not([aria-haspopup])";
const size = () => desk.page.evaluate((s) => document.querySelector(s).value, SIZE);
const is = (text, what) => desk.page.waitFor((s, t) => document.querySelector(s)?.value === t, { args: [SIZE, text], what });
const tab = (name) => desk.page.click((n) => document.querySelector(`[data-ticket-method-option="${n}"]`), name);
/** Max, or a share beside it; answers the dollars it came to. */
const share = async (pick) => {
  const was = await size();
  await desk.page.click(pick);
  await desk.page.waitFor((s, w, a) => document.querySelector(s).value !== w && !document.querySelector(a).disabled, { args: [SIZE, was, ACTION], what: "the share counted" });
  return size();
};
const max = () => share(() => document.querySelector("[data-size-max]"));
const send = async (path) => {
  await desk.run(2);
  await desk.page.waitFor((a) => !document.querySelector(a).disabled, { args: [ACTION], what: "a button that can be pressed" });
  await desk.clearRequests();
  await desk.page.click((s) => document.querySelector(s), ACTION);
  await desk.page.waitFor((p) => window.__KERF_SANDBOX__.requests.some((r) => r.path === p), { args: [path], what: path });
  await desk.run(2);
};
const open = async (kind) => {
  await desk.open({ width: 1440, height: 1000, desk: "modes", labs: false });
  await desk.run(4);
  await desk.typeInto(SIZE, "120");
  await tab(kind);
  await desk.frame();
};

for (const [kind, path] of [["taker", "/api/order/market"], ["maker", "/api/chase/start"], ["limit", "/api/order/limit"]])
  test(`${kind}: after an order of a share of the account the size is the one of before; a refused one changes nothing`, { skip }, async () => {
    await open(kind);
    // the sandbox takes no order over $250,000: Max is refused there, and a refused order leaves the size as it is
    const all = await max();
    assert.ok(Number(all) > 250_000, `the whole account: ${all}`);
    await send(path);
    assert.equal(await size(), all);
    // a tenth of it goes
    await desk.page.click(() => document.querySelector("[data-size-unit-switch]"));
    await desk.typeInto(SIZE, "10");
    await desk.page.waitFor((a) => !document.querySelector(a).disabled, { args: [ACTION], what: "10 % counted" });
    await desk.page.click(() => document.querySelector("[data-size-unit-switch]"));
    assert.ok(Number(await size()) > 1000 && Number(await size()) < 250_000);
    await send(path);
    await is("120", "the size of before the shares");
    assert.match(await desk.page.evaluate((a) => document.querySelector(a).innerText, ACTION), /Buy 1\.8\d HYPE/, "the button is an order of $120 again");
    assert.deepEqual(desk.page.errors, []);
  });

test("a size typed after Max stands once the order has gone", { skip }, async () => {
  await open("taker");
  await max();
  await desk.typeInto(SIZE, "250");
  await send("/api/order/market");
  assert.equal(await size(), "250");
});
