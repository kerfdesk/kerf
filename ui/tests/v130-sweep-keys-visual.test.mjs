// The desk's entry keys and the rows of the command palette: a key held down, pressed twice at once, or pressed again after the market has
// changed sends one order; the palette's step that shows what would be sent is not passed by the same press (press-sweep.mjs).
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, sleep, startDesk } from "./desk-page.mjs";
import { keyParts } from "./key-press.mjs";
import { ENTRY, wrong, holdCombo, holdKey, line, slowPlan, sweep, tapCombo } from "./press-sweep.mjs";

let desk;
before(async () => {
  if (skip) return;
  desk = await startDesk("sweep-keys");
});
after(async () => {
  await desk?.stop();
});

const open = async (execOn, oneClick = true, shell = "modes") => {
  await desk.open({ width: 1600, height: 1000, ...(shell === "modes" && { desk: shell }), prefs: { "kerf.hotkeys": execOn ? "on" : "off" } });
  await desk.asRealDesk();
  await desk.run(4);
  if (oneClick) await desk.post("/api/oneclick/arm", { on: true });
  await desk.run(2);
};
const ready = async () => {
  await desk.post("/api/select", { coin: "HYPE" });
  await desk.post("/api/cancel-all", {});
  await desk.run(2);
  await desk.page.evaluate(() => document.activeElement?.blur?.());
  await sleep(200);
};
const otherMarket = async () => {
  await desk.post("/api/select", { coin: "ETH" });
  await desk.run(1);
};

const KEYS = [
  ["Buy Market (Ctrl+Shift+B)", "Ctrl+Shift+B"],
  ["Buy Smart Maker (Ctrl+Alt+B)", "Ctrl+Alt+B"],
  ["Join Best Bid (Ctrl+Alt+J)", "Ctrl+Alt+J"],
];
for (const [name, combo] of KEYS) {
  test(`the key ${name}: held down, and pressed twice at once, one order`, { skip }, async () => {
    await open(true);
    const parts = keyParts(combo);
    const { page } = desk;
    const result = await sweep(desk, {
      name,
      prepare: ready,
      gestures: ["hold", "taps", "taps-market"],
      acts: {
        hold: () => holdCombo(page, parts),
        taps: async () => {
          await tapCombo(page, parts);
          await sleep(150);
          await tapCombo(page, parts);
        },
        "taps-market": async () => {
          await tapCombo(page, parts);
          await sleep(100);
          await otherMarket();
          await sleep(50);
          await tapCombo(page, parts);
        },
      },
    });
    assert.deepEqual(wrong(result), [], line(result));
    // what the key did is said for the order that left, not for the press that repeated it (U-26)
    await sleep(600);
    await ready();
    await desk.dismissToasts();
    await tapCombo(page, parts);
    await sleep(150);
    await tapCombo(page, parts);
    await sleep(700);
    const said = await page.evaluate(() => [...document.querySelectorAll('[role="status"] > div')].map((el) => el.innerText.replace(/\s+/g, " ")));
    const press = said.filter((text) => /BUY market, |Smart Maker BUY .* at the best bid|joined the best bid/i.test(text));
    assert.equal(press.length, 1, JSON.stringify(said));
  });
}

// U-27: with a size by risk a key asks the core for the size of its order first. However long that takes, the key pressed twice is one order, and
// two different keys are two.
const byRisk = async (label) => {
  await open(true, true, "classic");
  await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
  await ready();
  const mark = (await desk.state()).selected.ctx.mark;
  await desk.page.click((text) => [...document.querySelectorAll("main button")].find((b) => b.offsetParent !== null && b.textContent.trim() === text) ?? null, label);
  await desk.run(2);
  const found = await desk.page.evaluate(() => {
    const stop = [...document.querySelectorAll("main input")].find((i) => i.offsetParent !== null && i.placeholder === "required");
    stop?.setAttribute("data-test-stop", "");
    return Boolean(stop);
  });
  assert.ok(found, "the field of the stop price");
  await desk.typeInto("[data-test-stop]", (mark * 0.99).toFixed(2));
  await desk.run(4);
  await sleep(500);
  await desk.page.evaluate(() => document.activeElement?.blur?.());
};
const entered = () => desk.page.evaluate((route) => window.__KERF_SANDBOX__.requests.filter((r) => new RegExp(route).test(r.path)).map((r) => `${r.path} ${r.ok}`), ENTRY.source);
for (const label of ["Risk $", "Risk %"]) {
  test(`the entry keys with a size by ${label}, pressed twice while the core works it out: one order each (U-27)`, { skip }, async () => {
    await byRisk(label);
    for (const [name, combo] of KEYS) {
      for (const wait of [0, 300, 700]) {
        await sleep(900);
        await desk.post("/api/cancel-all", {});
        await desk.dismissToasts();
        await desk.clearRequests();
        await slowPlan(desk.page, wait);
        const parts = keyParts(combo);
        await tapCombo(desk.page, parts);
        await sleep(150);
        await tapCombo(desk.page, parts);
        await sleep(wait + 700);
        await desk.run(1);
        const sent = await entered();
        assert.equal(sent.length, 1, `${name}, the plan after ${wait} ms: ${sent.join(", ")}`);
        assert.match(sent[0], / true$/);
        const said = await desk.page.evaluate(() => [...document.querySelectorAll('[role="status"] > div')].map((el) => el.innerText.replace(/\s+/g, " ")));
        assert.equal(said.filter((text) => /BUY market, |Smart Maker BUY .* at the best bid|joined the best bid/i.test(text)).length, 1, JSON.stringify(said));
      }
    }
    await sleep(900);
    await desk.clearRequests();
    await slowPlan(desk.page, 400, 50);
    await tapCombo(desk.page, keyParts("Ctrl+Shift+B"));
    await sleep(100);
    await tapCombo(desk.page, keyParts("Ctrl+Alt+J"));
    await sleep(1000);
    const both = await entered();
    assert.equal(both.length, 2, `two keys are two orders: ${both.join(", ")}`);
  });
}

// the palette's row; with the Execution hotkeys off it shows first what it would send
const palette = (query, id) => async () => {
  await ready();
  if (await desk.exists('[data-overlay] input[placeholder^="Search"]')) await desk.key("Escape");
  await desk.palette(query);
  await desk.page.waitFor((i) => document.querySelector(`[data-overlay] [data-command="${i}"]`) !== null, { args: [id], what: `the row ${id}` });
  await desk.frame();
};
const row = (id) => document.querySelector(`[data-overlay] [data-command="${id}"]`);
const field = () => document.querySelector('[data-overlay] input[placeholder^="Search"]');

const ROWS = [
  ["Buy Market", "buy market", "order:market:buy"],
  ["Join Best Bid", "join best bid", "order:join:bid"],
];
for (const execOn of [true, false]) {
  for (const [label, query, id] of ROWS) {
    const name = `the palette's row ${label}, Execution hotkeys ${execOn ? "on" : "off"}`;
    test(`${name}: no gesture is more than one order`, { skip }, async () => {
      await open(execOn);
      const { page } = desk;
      const selected = () => page.evaluate((i) => document.querySelector(`[data-overlay] [data-command="${i}"]`)?.getAttribute("aria-selected") ?? document.querySelector(`[data-overlay] [data-command="${i}"]`)?.dataset.selected ?? "", id);
      const result = await sweep(desk, {
        name,
        prepare: palette(query, id),
        find: row,
        args: [id],
        gestures: ["dbl", "two", "tap", "enter-hold", "enter-taps"],
        acts: {
          "enter-hold": async () => {
            await page.evaluate((src) => (0, eval)(`(${src})`)().focus(), String(field));
            await holdKey(page, "enter");
            return `the row is chosen: ${await selected()}`;
          },
          "enter-taps": async () => {
            await page.evaluate((src) => (0, eval)(`(${src})`)().focus(), String(field));
            for (const n of [1, 2]) {
              await page.cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" });
              await page.cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
              if (n === 1) await sleep(150);
            }
          },
        },
      });
      const shown = !execOn && id === "order:market:buy" ? { dbl: 0, two: 0, tap: 0, "enter-hold": 0, "enter-taps": 1 } : 1;
      assert.deepEqual(wrong(result, shown), [], line(result));
      // the step that shows the order: Enter held down does not pass it
      if (!execOn && id === "order:market:buy") assert.equal(result["enter-hold"].ok, 0, `Enter held down passed the step by itself: ${result["enter-hold"].note}`);
    });
  }
}
