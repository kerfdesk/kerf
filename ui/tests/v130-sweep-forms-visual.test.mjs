// The forms of the new desk's ticket that start something (Limit, Ladder, TWAP, Iceberg, Breakout): one start for each way to press twice (press-sweep.mjs).
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, sleep, startDesk } from "./desk-page.mjs";
import { wrong, line, sweep } from "./press-sweep.mjs";

let desk;
before(async () => {
  if (skip) return;
  desk = await startDesk("sweep-forms");
  await desk.open({ width: 1600, height: 1000, desk: "modes" });
  await desk.asRealDesk();
  await desk.run(4);
});
after(async () => {
  await desk?.stop();
});

const action = () => document.querySelector("[data-ticket-action] button");
const view = () => desk.page.evaluate(() => document.querySelector("[data-ticket]")?.dataset.ticket);

async function openForm(name, want) {
  await desk.post("/api/select", { coin: "HYPE" });
  await desk.post("/api/cancel-all", {});
  await desk.run(2);
  if ((await view()) !== want) {
    // Limit and TWAP are in the ticket's row (v1.3.1), the rest behind More: a row of that menu is a name and a few words
    const inRow = await desk.page.evaluate((w) => document.querySelector(`[data-ticket-method-option="${w}"]`) !== null, want);
    if (inRow) await desk.page.click((w) => document.querySelector(`[data-ticket-method-option="${w}"]`), want);
    else {
      await desk.page.click(() => document.querySelector('[data-ticket-method-option="more"]'));
      await desk.page.waitFor(() => document.querySelector("[data-ticket-more-menu]") !== null, { what: "the MORE menu" });
      await desk.page.click((w) => document.querySelector(`[data-ticket-algo="${w}"]`), want);
    }
    await desk.page.waitFor((w) => document.querySelector("[data-ticket]")?.dataset.ticket === w, { args: [want], what: `the form ${name}` });
  }
  await desk.run(2);
}
const inputs = () => desk.page.evaluate(() => [...document.querySelectorAll("[data-ticket] input[type=number]")].filter((i) => i.offsetParent !== null).length);
const typeNth = async (n, value) => {
  await desk.page.evaluate((i) => {
    const el = [...document.querySelectorAll("[data-ticket] input[type=number]")].filter((e) => e.offsetParent !== null)[i];
    el.focus();
    el.select();
  }, n);
  await desk.page.cdp("Input.insertText", { text: String(value) });
  await desk.frame();
};
const on = async () => {
  await desk.run(2);
  await sleep(300);
  const state = await desk.page.evaluate(() => {
    const b = document.querySelector("[data-ticket-action] button");
    return { off: !b || b.disabled, text: document.querySelector("[data-ticket-action]")?.innerText.replace(/\s+/g, " ").trim().slice(0, 200) };
  });
  assert.equal(state.off, false, `the form's button is on: ${state.text}`);
};
const otherMarket = async () => {
  await desk.post("/api/select", { coin: "ETH" });
  await desk.run(1);
};

const FORMS = {
  Limit: { want: "limit", fill: async () => typeNth(1, 100) },
  // the size is one for every form: the $100 of the form before is too little for six orders
  Ladder: { want: "ladder", fill: async () => typeNth(0, 1000) },
  TWAP: { want: "twap", fill: async () => typeNth(0, 500) },
  Iceberg: {
    want: "iceberg",
    fill: async () => {
      const mid = (await desk.state()).selected.ctx.mark;
      assert.ok((await inputs()) >= 2, "the fields of Iceberg are there");
      await typeNth(0, (mid * 0.97).toFixed(2));
      await typeNth(1, 20);
      await desk.page.click(() => [...document.querySelectorAll("[data-ticket] button")].find((b) => b.innerText.trim() === "10%"));
    },
  },
  Breakout: { want: "entry", fill: async () => desk.page.click(() => [...document.querySelectorAll("[data-ticket] button")].find((b) => b.innerText.trim() === "+1%")) },
};

for (const [name, form] of Object.entries(FORMS)) {
  test(`${name}: each gesture is one start`, { skip }, async () => {
    const prepare = async () => {
      await openForm(name, form.want);
      await form.fill();
      await on();
    };
    const result = await sweep(desk, { name: `the ticket, ${name}`, prepare, find: action, gestures: ["dbl", "two", "enter", "space", "tap", "moved"], between: otherMarket });
    assert.deepEqual(wrong(result), [], line(result));
  });
}
