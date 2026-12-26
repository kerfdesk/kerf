// The Classic desk's ticket, the start of an account's desk and the button that answers a confirmation (Reverse, the R:R box): one start for
// each way to press twice (press-sweep.mjs).
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { findButton, skip, sleep, startDesk } from "./desk-page.mjs";
import { CHART } from "./chart-drive.mjs";
import { pressTool } from "./chart-tools.mjs";
import { ENTRY, wrong, line, sweep } from "./press-sweep.mjs";

let desk;
before(async () => {
  if (skip) return;
  desk = await startDesk("sweep-rest");
});
after(async () => {
  await desk?.stop();
});

const checked = (name, result, want = 1) => assert.deepEqual(wrong(result, want), [], `${name}: ${line(result)}`);
const GESTURES = ["dbl", "two", "enter", "space", "tap"];
/** In a question Enter does what the button it opened on does (Cancel), so a held one sends nothing (Modal, src/components/ui.tsx). */
const QUESTION = { dbl: 1, two: 1, enter: 0, space: 1, tap: 1 };

test("the Classic desk's ticket: each gesture is one Smart Maker", { skip }, async () => {
  const name = "the Classic desk's ticket";
  const prepare = async () => {
    await desk.open({ width: 1920, height: 1080 });
    await desk.asRealDesk();
    await desk.run(4);
    await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
    await desk.page.waitFor(() => document.querySelector("#maker-start")?.disabled === false, { what: "START is on" });
  };
  checked(name, await sweep(desk, { name, prepare, find: () => document.querySelector("#maker-start"), gestures: [...GESTURES, "moved"], between: async () => (await desk.post("/api/select", { coin: "ETH" }), desk.run(1)) }));
});

test("the start of an account's desk: each gesture is one start", { skip }, async () => {
  const name = "the start of an account's desk";
  const find = `() => (${findButton})("^START$", "[data-bottom-panel]")`;
  const prepare = async () => {
    await desk.open({ width: 1920, height: 1080 });
    await desk.asRealDesk();
    await desk.run(4);
    await desk.bottomTab("^DESKS");
    await desk.page.waitFor((src) => (0, eval)(`(${src})`)() != null, { args: [find], what: "START" });
  };
  checked(name, await sweep(desk, { name, prepare, find, gestures: GESTURES }));
});

test("the answer to Reverse's question: each gesture is one reverse", { skip }, async () => {
  const name = "the answer to Reverse's question";
  const find = () => [...document.querySelectorAll('[role="dialog"] button')].filter((b) => !/^cancel$/i.test(b.innerText.trim()) && /btn-(ask|strong)/.test(b.className)).at(-1);
  const prepare = async () => {
    await desk.open({ width: 1600, height: 1000, desk: "modes" });
    await desk.asRealDesk();
    await desk.run(4);
    await desk.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 3000 });
    await desk.run(6);
    await desk.page.click(() => document.querySelector('[data-act="more"]'));
    await desk.page.waitFor(() => document.querySelector('[data-act="reverse"]')?.offsetParent != null, { what: "the row's menu" });
    await desk.page.click(() => document.querySelector('[data-act="reverse"]'));
    await desk.page.waitFor((src) => (0, eval)(`(${src})`)() != null, { args: [String(find)], what: "Reverse's question" });
    await sleep(700);
  };
  checked(name, await sweep(desk, { name, prepare, find, gestures: GESTURES }), QUESTION);
});

test("the answer to the R:R box's question: each gesture is one entry", { skip }, async () => {
  const name = "the answer to the R:R box's question";
  const PANEL = "[data-draw-panel]";
  const find = () => [...document.querySelectorAll('[role="dialog"] button')].filter((b) => /place (long|short)/i.test(b.innerText)).at(-1);
  const setField = (label, value) =>
    desk.page.evaluate(
      (l, v, s) => {
        const input = [...document.querySelectorAll(`${s} input`)].find((el) => el.getAttribute("aria-label") === l);
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, String(v));
        input.dispatchEvent(new Event("input", { bubbles: true }));
      },
      label,
      value,
      PANEL,
    );
  const planReady = () => desk.page.waitFor(() => /Est\. Max Loss/.test(document.querySelector("[data-rr-numbers]")?.innerText ?? ""), { what: "the plan's numbers" });
  const prepare = async () => {
    await desk.open({ width: 1920, height: 1080 });
    await desk.asRealDesk();
    await desk.page.evaluate(() => document.querySelectorAll("button").forEach((b) => /^got it$/i.test(b.textContent.trim()) && b.click()));
    await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
    await desk.press("^Candles$");
    await desk.page.waitFor((selector) => Boolean(document.querySelector(selector)?.dataset.axisRows), { args: [CHART], what: "the candles" });
    await desk.run(4);
    await pressTool(desk.page, findButton, "^Long$", "main");
    const rect = await desk.page.evaluate((selector) => {
      const r = document.querySelector(selector).getBoundingClientRect();
      return { left: r.left, top: r.top };
    }, CHART);
    await desk.page.mouse("mouseMoved", rect.left + 300, rect.top + 100);
    await sleep(100);
    await desk.page.mouse("mousePressed", rect.left + 300, rect.top + 100);
    await desk.page.mouse("mouseReleased", rect.left + 300, rect.top + 100);
    await desk.frame();
    await planReady();
    const m = await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().byCoin.get("HYPE").mid);
    await setField("TP1", m * 1.02);
    await setField("Stop", m * 0.99);
    await setField("Entry", m);
    await setField("Risk", 50);
    await planReady();
    await desk.page.waitFor(() => document.querySelector("[data-rr-execute]")?.disabled === false, { what: "EXECUTE is on" });
    await desk.run(4);
    await desk.page.click(() => document.querySelector("[data-rr-execute]"));
    await desk.page.waitFor((src) => (0, eval)(`(${src})`)() != null, { args: [String(find)], what: "the box's question" });
    await sleep(700);
  };
  checked(name, await sweep(desk, { name, prepare, find, routes: ENTRY, gestures: GESTURES }), QUESTION);
});
