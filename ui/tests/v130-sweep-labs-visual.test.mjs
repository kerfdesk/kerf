// Labs on the Classic desk (a pair, a basket, a script's strategy, a test headline): one start for each way to press twice (press-sweep.mjs).
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { findButton, skip, sleep, startDesk } from "./desk-page.mjs";
import { ENTRY, wrong, holdKey, line, sweep } from "./press-sweep.mjs";

let desk;
before(async () => {
  if (skip) return;
  desk = await startDesk("sweep-labs");
});
after(async () => {
  await desk?.stop();
});

const fresh = async () => {
  await desk.open({ width: 1920, height: 1080 });
  await desk.asRealDesk();
  await desk.run(4);
};
const setValue = (selector, value) =>
  desk.page.evaluate(
    (sel, v) => {
      const el = document.querySelector(sel);
      if (!el) throw new Error(`no field ${sel}`);
      const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, "value").set.call(el, v);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    },
    selector,
    value,
  );
const button = (pattern, scope) => `() => (${findButton})(${JSON.stringify(pattern)}, ${JSON.stringify(scope)})`;
const enabled = async (find, what) => {
  await desk.run(2);
  await sleep(300);
  const state = await desk.page.evaluate((src) => {
    const b = (0, eval)(`(${src})`)();
    return b ? { off: b.disabled || b.getAttribute("aria-disabled") === "true", text: b.innerText.replace(/\s+/g, " ").trim(), title: b.title } : null;
  }, String(find));
  assert.ok(state && !state.off, `${what} is on: ${JSON.stringify(state)}`);
};

test("OPEN PAIR: each gesture is one pair", { skip }, async () => {
  const find = button("^OPEN PAIR", "main");
  const prepare = async () => {
    await fresh();
    await desk.mainTab("Pairs / Spread", "PAIRS");
    await enabled(find, "OPEN PAIR");
  };
  const result = await sweep(desk, { name: "Labs, Pairs / Spread, OPEN PAIR", prepare, find, gestures: ["dbl", "two", "enter", "space", "tap"] });
  assert.ok(Object.values(result).every((r) => r.ok !== null), "every gesture ran");
  assert.deepEqual(wrong(result), [], line(result));
});

test("SEND BASKET: each gesture is one basket", { skip }, async () => {
  const find = button("^SEND BASKET", "[data-basket]");
  const prepare = async () => {
    await fresh();
    await desk.bottomTab("^BASKET");
    await desk.page.waitFor(() => document.querySelector("[data-basket]") !== null, { what: "the basket" });
    await desk.typeInto('[data-basket] input[aria-label="Market 2"]', "ETH");
    const total = await desk.page.evaluate(() => {
      const fields = [...document.querySelectorAll("[data-basket] input")].filter((i) => i.offsetParent !== null);
      const at = fields.findIndex((i) => !i.getAttribute("aria-label") && i.value === "");
      fields[at].setAttribute("data-sweep-total", "");
      return at;
    });
    assert.ok(total >= 0, "the basket's total");
    await desk.typeInto("[data-basket] [data-sweep-total]", "1000");
    await enabled(find, "SEND BASKET");
  };
  const result = await sweep(desk, { name: "SEND BASKET", prepare, find, gestures: ["dbl", "two", "enter", "space", "tap"] });
  assert.deepEqual(wrong(result), [], line(result));
});

test("Start strategy: each gesture is one strategy", { skip }, async () => {
  const find = () => document.querySelector("[data-strategy-start]");
  const prepare = async () => {
    await fresh();
    await desk.bottomTab("^SCRIPTS");
    await desk.page.waitFor(() => document.querySelectorAll("[data-library-item]").length >= 10, { what: "the library" });
    await setValue("[data-script-editor] textarea", "enter_long(close > 0)\nexit_long(close < 0)\n");
    await desk.press("^Run$", "[data-bottom-panel]");
    await desk.page.waitFor(() => document.querySelector("[data-script-status]")?.innerText.includes("bars"), { what: "the script's run" });
    await desk.press("^Run as strategy", "[data-bottom-panel]");
    await desk.page.waitFor(() => document.querySelector("[data-strategy-dialog]") !== null, { what: "the strategy's dialog" });
    for (const [label, value] of [["Max notional", "500"], ["Trades / hour", "6"], ["Kill at loss", "40"]]) {
      await desk.page.evaluate(
        (l, v) => {
          const field = [...document.querySelectorAll("[data-strategy-dialog] label")].find((el) => el.textContent.includes(l)).querySelector("input");
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(field, v);
          field.dispatchEvent(new Event("input", { bubbles: true }));
        },
        label,
        value,
      );
    }
    await enabled(find, "Start strategy");
  };
  const result = await sweep(desk, { name: "Start strategy", prepare, find, gestures: ["dbl", "two", "enter", "space", "tap"] });
  assert.deepEqual(wrong(result), [], line(result));
});

test("SEND TEST and Enter in the headline's field: each gesture is one headline", { skip }, async () => {
  const find = button("^SEND TEST", "[data-bottom-panel]");
  const field = '[data-bottom-panel] input[aria-label="A headline to put in as a test"]';
  const prepare = async () => {
    await fresh();
    await desk.bottomTab("^NEWS");
    await desk.page.waitFor((s) => document.querySelector(s) !== null, { args: [field], what: "the headline's field" });
    await desk.typeInto(field, "BTC ETF approved");
    await enabled(find, "SEND TEST");
  };
  const result = await sweep(desk, {
    name: "SEND TEST",
    prepare,
    find,
    routes: /^\/api\/news\/test$/,
    gestures: ["dbl", "two", "enter", "space", "tap", "enter-field"],
    acts: {
      "enter-field": async () => {
        await desk.page.evaluate((s) => document.querySelector(s).focus(), field);
        await holdKey(desk.page, "enter");
      },
    },
  });
  assert.deepEqual(wrong(result), [], line(result));
});
