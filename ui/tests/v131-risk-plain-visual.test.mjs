// A size by risk in the plain ticket of the new desk (found on the real RC11, 24.12): Setup's "Size is given as" Risk $ or Risk % left the button off under
// "Add a stop-loss to size by risk.", the Stop switch beside it changed nothing (the size is counted from the plan's stop-loss, a price), and neither that
// field nor a way back to dollars was there: both stood in the advanced settings alone. Here the plain ticket does it by itself, to the order.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;
before(async () => {
  if (skip) return;
  desk = await startDesk("v131-risk-plain");
});
after(async () => {
  await desk?.stop();
});

const BUTTON = "[data-ticket-action] [data-ticket-send]";
const STOP = '[data-ticket] [data-price-field="maker-sl"]';

async function open(sizing, size) {
  await desk.open({ ...size, desk: "modes", labs: false, coin: "HYPE" });
  await desk.page.evaluate((s) => sessionStorage.setItem("kerf.formSize", JSON.stringify({ sizing: s, usd: "250", coins: "", risk: "25", riskPct: "1", market: "HYPE" })), sizing);
  await desk.page.cdp("Page.reload");
  await desk.page.waitFor(() => performance.getEntriesByType("navigation")[0]?.type === "reload" && Boolean(window.__KERF_SANDBOX__?.desk()) && document.readyState === "complete", { what: "the page loaded again" });
  await desk.run(8);
  await desk.page.waitFor((s) => document.querySelector(s) !== null, { args: [BUTTON], what: "the ticket" });
}

for (const [sizing, size] of [["risk", { width: 1440, height: 900 }], ["risk_pct", { width: 1280, height: 720 }]])
  test(`${sizing} in the plain ticket at ${size.width}x${size.height}: its stop-loss is there, and with it the order of the button goes`, { skip, timeout: 120_000 }, async () => {
    await open(sizing, size);
    assert.equal(await desk.exists("[data-ticket-advanced]"), false, "the plain ticket");
    assert.equal(await desk.page.evaluate((s) => document.querySelector(s).disabled, BUTTON), true, "no stop-loss yet");
    assert.match(await desk.text("[data-ticket-action]"), /Add a stop-loss to size by risk/);
    assert.equal(await desk.exists(STOP), true, "the field the words ask for");
    assert.equal(await desk.exists("[data-ticket-stop]"), false, "and no switch beside it that does nothing for the size");
    const wide = await desk.page.evaluate(() => { const f = document.querySelector("[data-ticket-form]") ?? document.querySelector("[data-ticket]"); return f.scrollWidth - f.clientWidth; });
    assert.ok(wide <= 1, `nothing is wider than the ticket (${wide} px)`);
    const mid = await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().byCoin.get("HYPE").mid);
    const stop = (mid * 0.98).toFixed(2);
    await desk.typeInto(STOP, stop);
    await desk.run(3);
    await desk.page.waitFor((s) => { const b = document.querySelector(s); return b && !b.disabled && /^Buy [\d.,]+ HYPE/.test(b.innerText); }, { args: [BUTTON], what: "the button with its size" });
    // the stop that sizes the order rests on the exchange when its switch says so
    const attach = () => [...document.querySelectorAll("[data-ticket-risk-stop] [role=switch]")].at(-1);
    if ((await desk.page.evaluate(`(${attach})()?.getAttribute("aria-checked")`)) !== "true") await desk.page.click(attach);
    await desk.run(1);
    await desk.clearRequests();
    const said = Number(/^Buy ([\d.,]+) HYPE/.exec(await desk.text(BUTTON))[1].replace(/,/g, ""));
    await desk.page.click((s) => document.querySelector(s), BUTTON);
    await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/chase/start"), { what: "the order" });
    const sent = await desk.requests("/api/chase/start");
    assert.equal(sent.length, 1, "one order");
    assert.ok(Math.abs(Number(sent[0].body.size) - said) < 0.011, `the button says ${said} HYPE, sent ${JSON.stringify(sent[0].body)}`);
    assert.equal(Number(sent[0].body.exchange_stop?.stop_px), Number(stop), JSON.stringify(sent[0].body.exchange_stop));
    assert.deepEqual(desk.page.errors, []);
  });

test("the plain ticket goes back to dollars, and its Stop switch comes back", { skip, timeout: 120_000 }, async () => {
  await open("risk", { width: 1440, height: 900 });
  await desk.page.click(() => [...document.querySelectorAll("[data-ticket] button")].find((b) => /^Notional \$$/.test(b.innerText.trim())));
  await desk.page.waitFor(() => document.querySelector("[data-ticket-size] input") !== null && document.querySelector("[data-ticket-stop]") !== null, { what: "the size in dollars and the Stop switch" });
  assert.equal(await desk.exists("[data-ticket-risk-stop]"), false);
  await desk.page.waitFor((s) => { const b = document.querySelector(s); return b && !b.disabled; }, { args: [BUTTON], what: "the button is on" });
  assert.deepEqual(desk.page.errors, []);
});
