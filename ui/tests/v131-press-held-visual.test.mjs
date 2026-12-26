// The order that goes is the one the button was pressed on (v1.3.1; found on the real core by random presses, 23.12). The button of the ticket went
// down on "Sell 77 XRP at $0.77268"; before it was let go, 68 ms later, another window had taken the desk to kPEPE, and the release sold 15,286 kPEPE.
// And a Limit that goes with the best price sent a price a tick or more from the one under the finger. Here with a real mouse, press and release apart:
// the market changes in between, and nothing is sent, in words; the price moves in between, and the price that was pressed is sent.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;
before(async () => {
  if (skip) return;
  desk = await startDesk("v131-press-held");
});
after(async () => {
  await desk?.stop();
});

const BUTTON = "[data-ticket-action] [data-ticket-send]";
const ENTRY = ["/api/order/market", "/api/order/limit", "/api/chase/start", "/api/twap/start"];
const words = () => desk.text(BUTTON);
const entries = async () => (await Promise.all(ENTRY.map((route) => desk.requests(route)))).flat();
const at = () =>
  desk.page.evaluate((selector) => {
    const r = document.querySelector(selector).getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  }, BUTTON);

async function open(way) {
  await desk.open({ width: 1440, height: 900, desk: "modes", labs: false, coin: "HYPE" });
  await desk.run(6);
  await desk.page.click((w) => document.querySelector(`[data-ticket-method-option="${w}"]`), way);
  await desk.page.waitFor((s) => { const b = document.querySelector(s); return b && !b.disabled && /HYPE/.test(b.innerText); }, { args: [BUTTON], what: `the button of ${way}` });
  await desk.clearRequests();
}

for (const way of ["taker", "maker", "limit", "twap"])
  test(`${way}: the market changes under the press, and the release sends nothing and says so; the next press sends the new market's order`, { skip, timeout: 120_000 }, async () => {
    await open(way);
    const where = await at();
    await desk.page.mouse("mouseMoved", where.x, where.y);
    await desk.page.mouse("mousePressed", where.x, where.y);
    await desk.post("/api/select", { coin: "BTC" });
    await desk.run(4);
    await desk.page.waitFor((s) => { const b = document.querySelector(s); return b && !b.disabled && /BTC/.test(b.innerText); }, { args: [BUTTON], what: "the button on BTC" });
    await desk.page.mouse("mouseReleased", where.x, where.y);
    await desk.page.waitFor(() => /You pressed Buy HYPE, and the form went to Buy BTC under the press: nothing was sent\./.test(document.querySelector("[data-ticket]").innerText), { what: "the words" });
    assert.deepEqual((await entries()).map((r) => `${r.path} ${JSON.stringify(r.body)}`), [], "nothing was sent");
    // a press that begins and ends on one order goes as ever (after the guard's half second for a second press on the same place)
    await new Promise((resolve) => setTimeout(resolve, 700));
    const now = await at();
    await desk.page.mouse("mousePressed", now.x, now.y);
    await desk.page.mouse("mouseReleased", now.x, now.y);
    await desk.page.waitFor((routes) => window.__KERF_SANDBOX__.requests.some((r) => routes.includes(r.path)), { args: [ENTRY], what: "the order" });
    assert.deepEqual((await entries()).map((r) => r.body.coin), ["BTC"], "one order, of the market on the button");
    assert.deepEqual(desk.page.errors, []);
  });

test("Limit with the best price: the price under the finger is the price that goes, however the book moves until the release", { skip, timeout: 120_000 }, async () => {
  await open("limit");
  const price = (text) => Number(/at \$?([\d.,]+)/.exec(text)[1].replace(/,/g, ""));
  const where = await at();
  await desk.page.mouse("mouseMoved", where.x, where.y);
  await desk.page.mouse("mousePressed", where.x, where.y);
  const pressed = price(await words());
  const best = () => desk.page.evaluate(() => Number(window.__KERF_SANDBOX__.desk().book?.("HYPE")?.bids?.[0]?.[0] ?? 0));
  const was = await best();
  for (let i = 0; i < 40; i += 1) await desk.run(2);
  assert.equal(price(await words()), pressed, "the button keeps its price while it is down");
  await desk.page.mouse("mouseReleased", where.x, where.y);
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/order/limit") || document.querySelector("[data-limit-question]") !== null, { what: "the order, or the question about its price" });
  const sent = await desk.requests("/api/order/limit");
  if (sent.length) assert.equal(sent[0].body.px, pressed, `sent at the price that was pressed (the best bid went from ${was} to ${await best()})`);
  // let go, the price goes with the market again
  await desk.run(4);
  await desk.page.waitFor(() => document.querySelector("[data-limit-best]")?.getAttribute("aria-pressed") === "true", { what: "the price with the market" });
  assert.deepEqual(desk.page.errors, []);
});

// Max and a percent are counted by the core. Its answer came while the button was down: "Buy 1.45 HYPE" was pressed, and $91,557 went (23.12).
for (const way of ["taker", "maker", "limit"])
  test(`${way}: the size that Max asked for comes under the press, and nothing is sent; the next press sends what the button says`, { skip, timeout: 120_000 }, async () => {
    await open(way);
    const size = () => desk.page.evaluate(() => document.querySelector("[data-ticket-size] input").value);
    const small = await size();
    // the core takes its time over the answer
    await desk.page.evaluate(() => {
      const box = window.__KERF_SANDBOX__;
      const real = box.transport.fetch.bind(box.transport);
      box.transport.fetch = (path, init) => (path === "/api/size-pct" ? new Promise((resolve) => (window.__answer = () => resolve(real(path, init)))) : real(path, init));
    });
    await desk.page.click(() => document.querySelector("[data-size-max]"));
    const where = await at();
    await desk.page.mouse("mouseMoved", where.x, where.y);
    await desk.page.mouse("mousePressed", where.x, where.y);
    const asked = await desk.page.evaluate(() => typeof window.__answer === "function" && (window.__answer(), true));
    if (asked) {
      await desk.page.waitFor((was) => document.querySelector("[data-ticket-size] input").value !== was, { args: [small], what: "the size of Max" });
      await desk.page.mouse("mouseReleased", where.x, where.y);
      await desk.page.waitFor(() => /The order changed under your press: nothing was sent\./.test(document.querySelector("[data-ticket]").innerText), { what: "the words" });
      assert.deepEqual((await entries()).map((r) => `${r.path} ${JSON.stringify(r.body)}`), [], "nothing was sent");
    } else assert.fail("Max asked the core nothing: this test needs its question");
    assert.deepEqual(desk.page.errors, []);
  });

// A size by risk at Market: the button showed one plan, and the press asked the core for another and sent that (23.12, on the real core:
// "Buy 49,428 kPEPE at market" bought 50,047). Here every plan asked for after the press begins is a tenth larger.
for (const risk of [true, false])
  test(`Ladder ${risk ? "by risk: the total the button says as it goes down goes with it, as the most the grid may come to" : "in dollars: no such limit goes with it"}`, { skip, timeout: 120_000 }, async () => {
    await desk.open({ width: 1440, height: 900, desk: "modes", labs: false, coin: "HYPE" });
    await desk.run(6);
    await desk.page.click(() => document.querySelector('[data-ticket-method-option="more"]'));
    await desk.page.waitFor(() => document.querySelector('[data-ticket-algo="ladder"]') !== null, { what: "the menu" });
    await desk.page.click(() => document.querySelector('[data-ticket-algo="ladder"]'));
    await desk.page.waitFor(() => document.querySelector("[data-ticket]").dataset.ticket === "ladder", { what: "the ladder's form" });
    if (risk) {
      const sizing = () => [...document.querySelectorAll("[data-ticket] button")].find((b) => /risk/i.test(b.innerText) && b.hasAttribute("aria-pressed"));
      await desk.page.waitFor(sizing, { what: "the sizing switch" });
      await desk.page.click(sizing);
    }
    await desk.page.waitFor((s) => { const b = document.querySelector(s); return b && !b.disabled && /^Place ladder · \d+ orders · \$/.test(b.innerText); }, { args: [BUTTON], what: "the button with its total" });
    // every total the core counts for the form, as it is counted: the button writes it rounded
    await desk.page.evaluate(() => {
      window.__totals = [];
      const later = { by: 1 };
      window.__KERF_SANDBOX__.mangleAnswer = (path, data) => {
        if (path !== "/api/ladder/preview" || !data?.risk) return data;
        const total_usd = data.risk.total_usd * later.by + 0.123456;
        window.__totals.push(total_usd);
        return { ...data, risk: { ...data.risk, total_usd } };
      };
      window.__later = later;
    });
    if (risk) await desk.page.waitFor(() => window.__totals.length > 1, { timeout: 10_000, what: "two looks at the grid" });
    await desk.clearRequests();
    const where = await at();
    await desk.page.mouse("mouseMoved", where.x, where.y);
    await desk.page.mouse("mousePressed", where.x, where.y);
    const held = await desk.page.evaluate(() => { window.__later.by = 1.2; return { total: window.__totals.at(-1), seen: window.__totals.length }; });
    const said = await words();
    // the grid is counted again under the press: the button says a larger one by the release
    if (risk) await desk.page.waitFor((n, was, s) => window.__totals.length > n && document.querySelector(s).innerText !== was, { args: [held.seen, said, BUTTON], timeout: 10_000, what: "another total on the button" });
    await desk.page.mouse("mouseReleased", where.x, where.y);
    await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/ladder/start"), { what: "the ladder sent" });
    const sent = await desk.requests("/api/ladder/start");
    assert.equal(sent.length, 1, "one grid");
    if (risk) assert.equal(sent[0].body.max_total_usd, held.total, `the button said ${said}`);
    else assert.equal("max_total_usd" in sent[0].body, false, JSON.stringify(sent[0].body));
    assert.deepEqual(desk.page.errors, []);
  });

test("Market with a size by risk: the size on the button is the size that goes, whatever the core counts at the press", { skip, timeout: 120_000 }, async () => {
  await desk.open({ width: 1440, height: 900, desk: "modes", labs: false, coin: "HYPE" });
  await desk.page.evaluate(() => sessionStorage.setItem("kerf.formSize", JSON.stringify({ sizing: "risk", usd: "250", coins: "", risk: "25", riskPct: "1", market: "HYPE" })));
  await desk.page.cdp("Page.reload");
  await desk.page.waitFor(() => performance.getEntriesByType("navigation")[0]?.type === "reload" && Boolean(window.__KERF_SANDBOX__?.desk()) && document.readyState === "complete", { what: "the page loaded again" });
  await desk.run(8);
  await desk.page.click(() => document.querySelector('[data-ticket-method-option="more"]'));
  await desk.page.waitFor(() => document.querySelector("[data-ticket-advanced-item]") !== null, { what: "the menu" });
  await desk.page.click(() => document.querySelector("[data-ticket-advanced-item]"));
  await desk.page.click(() => document.querySelector('[data-ticket-method-option="taker"]'));
  if (!(await desk.exists('[data-price-field="maker-sl"]'))) await desk.press("^Plan");
  await desk.page.waitFor(() => document.querySelector('[data-price-field="maker-sl"]') !== null, { what: "the stop-loss field" });
  await desk.typeInto('[data-price-field="maker-sl"]', "60");
  await desk.run(3);
  await desk.page.waitFor((s) => { const b = document.querySelector(s); return b && !b.disabled && /Buy [\d.,]+ HYPE at market/.test(b.innerText.replace(/\s+/g, " ")); }, { args: [BUTTON], what: "the button with its size" });
  await desk.clearRequests();
  const where = await at();
  await desk.page.mouse("mouseMoved", where.x, where.y);
  const said = Number(/Buy ([\d.,]+) HYPE/.exec(await words())[1].replace(/,/g, ""));
  await desk.page.evaluate(() => {
    window.addEventListener("pointerdown", () => {
      window.__KERF_SANDBOX__.mangleAnswer = (path, data) => (path === "/api/order/plan" ? { ...data, size: String(Number(data.size) * 1.1), size_coins: Number(data.size_coins ?? data.size) * 1.1 } : data);
    }, { capture: true, once: true });
  });
  await desk.page.mouse("mousePressed", where.x, where.y);
  await desk.page.mouse("mouseReleased", where.x, where.y);
  await desk.page.waitFor((routes) => window.__KERF_SANDBOX__.requests.some((r) => routes.includes(r.path)), { args: [ENTRY], what: "the order" });
  const sent = await entries();
  assert.equal(sent.length, 1, "one order");
  assert.ok(Math.abs(Number(sent[0].body.size) - said) < 0.011, `the button says ${said} HYPE, sent ${JSON.stringify(sent[0].body)}`);
  assert.deepEqual(desk.page.errors, []);
});
