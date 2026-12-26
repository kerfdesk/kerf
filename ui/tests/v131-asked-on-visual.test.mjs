// An order asked about on Paper is never sent on Live (v1.3.1): the desk goes to another mode or account while the question is open, or while the
// core is asked for the size, and nothing leaves.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;
before(async () => {
  if (skip) return;
  desk = await startDesk("v131-asked-on");
});
after(async () => {
  await desk?.stop();
});

const wait = (fn, what, args = []) => desk.page.waitFor(fn, { what, args });
const field = (id) => desk.page.evaluate((i) => document.querySelector(`[data-price-field="${i}"]`)?.value ?? null, id);
const LIVE = { exec_mode: "live", mode: "live", network: "mainnet", sandbox: false };
/** the desk's `hello` says this from now on */
const become = async (patch) => {
  await desk.page.evaluate((p) => {
    const box = window.__KERF_SANDBOX__;
    box.mangle = (message) => (message.t === "hello" ? { ...message, ...p } : message);
    box.desk().send(box.desk().hello());
  }, patch);
  await desk.run(3);
};
const dialog = () => desk.page.evaluate(() => document.querySelector("[role=dialog]")?.innerText.replace(/\s+/g, " ") ?? null);
const page = () => desk.page.evaluate(() => document.body.innerText.replace(/\s+/g, " "));
const askFar = async () => {
  // a button that has just answered takes no press for 0.4 s (pressGuard.ts)
  await new Promise((done) => setTimeout(done, 500));
  await desk.page.click(() => document.querySelector("[data-ticket-action] button"));
  await wait(() => document.querySelector("[data-limit-question]") !== null, "the question");
};
const limitDesk = async () => {
  await desk.open({ width: 1440, height: 900, desk: "modes", labs: false, coin: "HYPE" });
  await desk.run(4);
  await desk.page.click(() => document.querySelector('[data-ticket-method-option="limit"]'));
  await wait(() => (document.querySelector('[data-price-field="limit-px"]')?.value ?? "") !== "", "the form with its price");
  await desk.typeInto('[data-price-field="limit-px"]', "90");
  await desk.run(1);
};

test("a limit order asked about on Paper: the desk goes Live, the question closes and nothing is sent", { skip }, async () => {
  await limitDesk();
  await askFar();
  await desk.clearRequests();
  await become(LIVE);
  assert.equal(await dialog(), null, "the question of the Paper desk is gone");
  assert.match(await page(), /the desk is Live now, nothing was sent/);
  assert.deepEqual(await desk.requests("/api/order/limit"), []);
  // asked again on Live it is a question of Live, and holds
  await askFar();
  await desk.run(3);
  assert.match(await dialog(), /Buy at \$90/);
  // another account of the same mode ends it too
  await become({ ...LIVE, account: `0x${"ab".repeat(20)}` });
  assert.equal(await dialog(), null);
  assert.deepEqual(await desk.requests("/api/order/limit"), []);
});

test("the same desk connected again: the question stays, and its button sends the order", { skip }, async () => {
  await limitDesk();
  await askFar();
  await desk.clearRequests();
  await become({ session: "another-session" });
  assert.match(await dialog(), /Buy at \$90/);
  await desk.page.evaluate(() => [...document.querySelectorAll("[role=dialog] button")].find((b) => /^Buy at/.test(b.innerText.trim())).click());
  await desk.run(2);
  assert.equal((await desk.requests("/api/order/limit")).length, 1);
});

test("the palette's Buy Market: figures shown on Paper are not sent on Live", { skip }, async () => {
  await desk.open({ width: 1440, height: 900, desk: "modes", labs: false, coin: "HYPE" });
  await desk.run(4);
  await desk.palette("buy market");
  await desk.page.evaluate(() => document.querySelector('[data-overlay] [data-command*="buy"]').click());
  await wait(() => document.querySelector("[data-palette-confirm-rows]") !== null, "the figures");
  await desk.clearRequests();
  await become(LIVE);
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-palette-confirm]") !== null), false, "back at the list");
  assert.match(await page(), /the desk is Live now, nothing was sent/);
  assert.deepEqual([...(await desk.requests("/api/order/market")), ...(await desk.requests("/api/chase/start"))], []);
});

test("a size by risk: the desk goes Live while the core works it out, and the Smart Maker is not started", { skip }, async () => {
  await desk.open({ width: 1920, height: 1080, coin: "HYPE" });
  await desk.page.evaluate(() => sessionStorage.setItem("kerf.formSize", JSON.stringify({ sizing: "risk", usd: "250", coins: "", risk: "25", riskPct: "1", market: "HYPE" })));
  await desk.page.cdp("Page.reload");
  await wait(() => performance.getEntriesByType("navigation")[0]?.type === "reload" && Boolean(window.__KERF_SANDBOX__?.desk()) && document.readyState === "complete", "the page loaded again");
  await desk.run(8);
  await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
  await desk.run(3);
  if ((await field("maker-sl")) === null) await desk.press("^Plan ");
  await wait(() => document.querySelector('[data-price-field="maker-sl"]') !== null, "the plan");
  // The form's own question about the size gets no answer until the press: with one in hand the press sends at once, on Paper, and there is nothing to be caught
  // between the two (seen once on GitHub, 23.12).
  await desk.page.evaluate(() => {
    const transport = window.__KERF_SANDBOX__.transport;
    const send = transport.fetch.bind(transport);
    window.__planHeld = 0;
    window.__holdPlan = true;
    transport.fetch = (path, init) => {
      if (!window.__holdPlan || !String(path).startsWith("/api/order/plan")) return send(path, init);
      window.__planHeld += 1;
      return new Promise(() => {});
    };
  });
  await desk.typeInto('[data-price-field="maker-sl"]', "60");
  await desk.run(3);
  await wait(() => window.__planHeld > 0, "the form's own question, held");
  const start = () => desk.page.click(() => document.getElementById("maker-start"));
  const sent = () => desk.requests("/api/chase/start");
  await desk.clearRequests();
  // the answer to the plan of this press and the switch come together
  await desk.page.evaluate((live) => {
    const box = window.__KERF_SANDBOX__;
    document.getElementById("maker-start").addEventListener("click", () => {
      window.__holdPlan = false;
      box.mangleAnswer = (path, data) => {
        if (path !== "/api/order/plan") return data;
        box.mangleAnswer = null;
        box.mangle = (message) => (message.t === "hello" ? { ...message, ...live } : message);
        box.desk().send(box.desk().hello());
        return data;
      };
    }, { capture: true, once: true });
  }, LIVE);
  await start();
  await wait(() => /the desk is Live now, nothing was sent/.test(document.body.innerText.replace(/\s+/g, " ")), "the reason").catch(async (error) => {
    throw new Error(`${error.message}; sent to /api/chase/start: ${JSON.stringify(await sent())}; the button: ${await desk.page.evaluate(() => document.getElementById("maker-start")?.title)}`);
  });
  assert.deepEqual(await sent(), []);
  // pressed again, on the desk it shows now, it goes
  await new Promise((done) => setTimeout(done, 500));
  await start();
  await wait(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/chase/start"), "the order");
  assert.equal((await sent()).length, 1);
});

test("the leverage popover opened on Paper closes when the desk goes Live: a leverage picked there is not set on the real account", { skip }, async () => {
  await desk.open({ width: 1440, height: 900, desk: "modes", labs: false, coin: "HYPE" });
  await desk.run(4);
  await desk.page.click(() => [...document.querySelectorAll("[data-leverage-button] > button")].find((b) => b.offsetParent !== null));
  await wait(() => document.querySelector("[data-leverage-popover]") !== null, "the popover");
  await desk.clearRequests();
  await become({ session: "another-session" });
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-leverage-popover]") !== null), true, "the same desk connected again: it stays");
  await become(LIVE);
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-leverage-popover]") !== null), false);
  assert.deepEqual(await desk.requests("/api/leverage"), []);
});

const sizeNow = () => desk.page.evaluate(() => document.querySelector("[data-ticket-size] input").value);
const button = () => desk.text("[data-ticket-action] button");

test("a size typed on Paper is not there on Live: the form starts with the default, the side stays", { skip }, async () => {
  await limitDesk();
  await desk.press("^Sell( / Short)?$", "[data-ticket]");
  await desk.typeInto("[data-ticket-size] input", "50000");
  await desk.run(1);
  // the same desk connected again keeps it
  await become({ session: "another-session" });
  assert.equal(await sizeNow(), "50000");
  await become(LIVE);
  assert.equal(await sizeNow(), "1000", "the size of a new page");
  assert.match(await button(), /^Sell /);
  // another account of the same mode
  await desk.typeInto("[data-ticket-size] input", "40000");
  await become({ ...LIVE, account: `0x${"ab".repeat(20)}` });
  assert.equal(await sizeNow(), "1000");
});

test("a size typed on Paper does not come back with a reload on a desk that has gone Live", { skip }, async () => {
  await limitDesk();
  await desk.typeInto("[data-ticket-size] input", "50000");
  await desk.run(2);
  // what the page finds after the reload: the desk of the tab's size was another one
  await desk.page.evaluate(() => sessionStorage.setItem("kerf.formDesk", "paper testnet -"));
  await desk.page.cdp("Page.reload");
  await wait(() => performance.getEntriesByType("navigation")[0]?.type === "reload" && Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelector("[data-ticket-size] input") !== null, "the page loaded again");
  await desk.run(8);
  assert.equal(await sizeNow(), "1000");
});

test("a stop of 120 % holds the button, with the core's reason", { skip }, async () => {
  await desk.open({ width: 1440, height: 900, desk: "modes", labs: false, coin: "HYPE" });
  await desk.run(4);
  await desk.page.click(() => document.querySelector("[data-ticket-stop] [role=switch]"));
  await wait(() => document.querySelector("[data-stop-unit-switch]") !== null, "the stop's field");
  const start = () => desk.page.evaluate(() => ({ off: document.getElementById("maker-start").disabled, title: document.getElementById("maker-start").title }));
  assert.equal((await start()).off, false);
  await desk.typeInto("[data-ticket-stop] input", "120");
  await desk.run(1);
  const now = await start();
  assert.equal(now.off, true, JSON.stringify(now));
  assert.match(now.title, /The stop distance must be below 50%/);
});
