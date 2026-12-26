// Where a notice stands on the new desk: never over the market's price, change and funding (owner 23.12: at 855 px it lay on them), and on a narrow desk in the
// chart, over its foot. Real browser, simulated core.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;
before(async () => {
  if (!skip) desk = await startDesk("notice-place");
});
after(async () => {
  await desk?.stop();
});

for (const [width, height] of [[855, 893], [1024, 768], [1280, 720], [1440, 900]]) {
  test(`${width}x${height}: the notice of an order is off the market's strip and off the order`, { skip }, async () => {
    await desk.open({ width, height, desk: "modes", labs: false, coin: "BTC" });
    for (let i = 0; i < 2; i += 1) {
      await desk.page.evaluate((usd) => {
        const market = [...document.querySelectorAll('[data-panel-kind="order"] button, [data-panel-kind="order"] [role="tab"]')].find((b) => /^Market$/.test(b.textContent.trim()));
        market?.click();
        return usd;
      }, i);
      await desk.run(2);
      await desk.page.click(() => [...document.querySelectorAll('[data-panel-kind="order"] button')].find((b) => /^Buy .* at market$/.test(b.innerText.replace(/\s+/g, " ").trim())));
      await desk.page.waitFor(() => document.querySelector("[data-toast-card]") !== null, { what: "the notice" });
      await new Promise((resolve) => setTimeout(resolve, 700));
    }
    const found = await desk.page.evaluate(() => {
      const box = (el) => el.getBoundingClientRect();
      const lane = document.querySelector("[data-toast-lane]");
      const cards = [...lane.querySelectorAll("[data-toast-card]")].map(box);
      const meets = (a, b) => Math.min(a.right, b.right) - Math.max(a.left, b.left) > 0.5 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0.5;
      const zones = { strip: "[data-market-strip]", order: '[data-panel-kind="order"]', bar: "header", status: "[data-status-line]" };
      const chart = box(document.querySelector('[data-panel-kind="chart"]'));
      return {
        mode: lane.dataset.toastLane,
        on: Object.entries(zones).filter(([, selector]) => cards.some((card) => meets(card, box(document.querySelector(selector))))).map(([name]) => name),
        inWindow: cards.every((card) => card.left >= 0 && card.right <= innerWidth && card.bottom <= innerHeight),
        inChart: cards.every((card) => card.left >= chart.left && card.right <= chart.right && card.top >= chart.top && card.bottom <= chart.bottom),
        corner: [...lane.querySelectorAll("[data-toast-card]")].every((card) => box(card).right - box(card.querySelector("[data-toast-dismiss]")).right <= 8),
        cards: cards.map((c) => [c.left, c.top, c.right, c.bottom].map(Math.round)),
        chart: [chart.left, chart.top, chart.right, chart.bottom].map(Math.round),
      };
    });
    assert.equal(found.mode, "lane", JSON.stringify(found));
    assert.deepEqual(found.on, [], JSON.stringify(found));
    assert.equal(found.inWindow, true, JSON.stringify(found));
    if (width === 855) assert.equal(found.inChart && found.corner, true, `in the chart, over its foot, each Dismiss in its card's corner: ${JSON.stringify(found)}`);
    const { writeFileSync, mkdirSync } = await import("node:fs");
    if (process.env.SHOTS) {
      mkdirSync(process.env.SHOTS, { recursive: true });
      writeFileSync(`${process.env.SHOTS}/notice-${width}.png`, Buffer.from((await desk.page.cdp("Page.captureScreenshot", { format: "png" })).data, "base64"));
    }
  });
}
