// v1.3.1 (look-131, R 13): the depth under the pointer in a narrow DOM ladder. The line over the rows says "60,255 · Σ 127.024 · $7.7M" for the
// row under the pointer; in a 1024 px window, and at text 15 in a 1440 px one, the line was shorter than the words and their end was cut: the
// dollars. In a real browser: the sum (the size and the dollars) is whole in every window and at every text size; where the line is short the
// price gives way (it is the row under the pointer), and where there is room the price stands before the sum as it did.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;
const SHOTS = process.env.KERF_SHOTS;

before(async () => {
  if (skip) return;
  desk = await startDesk("depth-readout");
  if (SHOTS) mkdirSync(SHOTS, { recursive: true });
});

after(async () => {
  await desk?.stop();
});

const textSize = (px) => desk.page.evaluate((step) => document.documentElement.style.setProperty("--k-fs-step", `${step}px`), px - 12);

/** The readout as it is drawn: what of the sum is seen, and whether the price is on the line. */
const readout = () =>
  desk.page.evaluate(() => {
    const line = document.querySelector("[data-dom-ladder] [data-hover-readout]");
    if (!line) return null;
    const sum = line.querySelector("[data-readout-depth]") ?? line;
    const px = line.querySelector("[data-readout-px]");
    const box = line.getBoundingClientRect();
    const own = sum.getBoundingClientRect();
    return {
      text: line.innerText.replace(/\s+/g, " ").trim(),
      sum: sum.innerText.replace(/\s+/g, " ").trim(),
      // the words of the sum against the room they are drawn in
      needs: sum.scrollWidth,
      has: sum.clientWidth,
      inside: own.left >= box.left - 0.5 && own.right <= box.right + 0.5 && own.top >= box.top - 0.5 && own.bottom <= box.bottom + 0.5,
      price: px ? px.getBoundingClientRect().top < box.bottom - 1 && px.getBoundingClientRect().left >= box.left - 0.5 : null,
      width: Math.round(box.width),
    };
  });

async function hoverRow(index) {
  const row = await desk.page.evaluate((i) => {
    const rows = [...document.querySelectorAll("[data-ladder-row]")].filter((el) => el.getBoundingClientRect().height > 0);
    const box = rows[i < 0 ? rows.length + i : i].getBoundingClientRect();
    return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
  }, index);
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: row.x, y: row.y - 1 });
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: row.x, y: row.y });
  await desk.page.waitFor(() => document.querySelector("[data-dom-ladder] [data-hover-readout]") !== null, { what: "the readout" });
  await desk.frame();
}

const CASES = [
  [1024, 768, 12],
  [1024, 768, 15],
  [1280, 720, 12],
  [1280, 720, 15],
  [1440, 900, 12],
  [1440, 900, 15],
  [1920, 1080, 15],
];

for (const [width, height, px] of CASES) {
  test(`${width}x${height}, text ${px}: the sum under the pointer is whole in the DOM ladder's line`, { skip }, async () => {
    const where = `${width}x${height} text ${px}`;
    await desk.open({ width, height, desk: "modes", labs: false, coin: "BTC" });
    await desk.run(4);
    await textSize(px);
    await desk.page.click(() => [...document.querySelectorAll('[role="tab"], button')].find((b) => b.offsetParent !== null && /^DOM$/.test(b.textContent.trim())));
    await desk.page.waitFor(() => document.querySelectorAll("[data-ladder-row]").length > 6, { what: "the ladder" });
    await desk.run(2);
    await textSize(px);
    await desk.frame();
    let shown = 0;
    // a row far up the asks and one far down the bids: the largest sums the ladder has
    for (const index of [1, -2]) {
      await hoverRow(index);
      const seen = await readout();
      assert.match(seen.text, /^[\d,.]+ · Σ [\d,.]+[KMB]? · \$[\d.,]+[KMB]?\+?$/, `${where}: the words of the line`);
      assert.match(seen.sum, /Σ [\d,.]+[KMB]? · \$[\d.,]+[KMB]?\+?$/, `${where}: the sum`);
      assert.ok(seen.needs <= seen.has, `${where}: the sum is cut: "${seen.text}" needs ${seen.needs} px and the line of ${seen.width} px gives it ${seen.has}`);
      assert.equal(seen.inside, true, `${where}: the sum is drawn in its line`);
      if (seen.price) shown += 1;
      if (SHOTS && index === 1) {
        const { data } = await desk.page.cdp("Page.captureScreenshot", { format: "png" });
        writeFileSync(path.join(SHOTS, `depth-${width}x${height}-t${px}.png`), Buffer.from(data, "base64"));
      }
    }
    // a wide ladder keeps the price before the sum
    if (width >= 1920) assert.equal(shown, 2, `${where}: there is room for the price`);
    console.log(`# ${where}: the sum whole; the price on the line for ${shown} of 2 rows`);
    assert.deepEqual(desk.page.errors, []);
  });
}
