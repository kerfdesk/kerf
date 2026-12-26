// v1.3.1 (look-131, L-17): the position card of the Order panel is seen whole or not at all. On a 1600x900 window, a minute after a Smart Maker
// buy, "done" folds into "1 finished task" and the card "Long 0.01669 @ $59,890 +$1.03" comes up under it with its second line, "no stop", cut
// in half by the Account line. In a real browser, at four window sizes and the text sizes 12 to 15: the card is inside the box that holds it,
// every pixel of it, or it is not drawn; and with nothing above it, it is drawn.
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
  desk = await startDesk("ticket-card-whole");
  if (SHOTS) mkdirSync(SHOTS, { recursive: true });
});

after(async () => {
  await desk?.stop();
});

/** The text size as Setup sets it: the step of the page's type scale. */
const textSize = (px) => desk.page.evaluate((step) => document.documentElement.style.setProperty("--k-fs-step", `${step}px`), px - 12);

/** The card and the room it has: what of it is drawn, and where the box that holds it ends on screen. */
const look = () =>
  desk.page.evaluate(() => {
    const box = document.querySelector("[data-ticket-working]");
    const card = box?.querySelector("[data-market-card]");
    if (!box || !card) return { card: false };
    const room = box.getBoundingClientRect();
    const region = box.closest("[data-ticket-below]").getBoundingClientRect();
    const own = card.getBoundingClientRect();
    return {
      card: true,
      drawn: own.height > 0,
      text: card.innerText.replace(/\s+/g, " ").trim(),
      top: own.top,
      bottom: own.bottom,
      // the card is seen down to where its box ends, and the box down to where the panel's foot region ends
      from: Math.max(room.top, region.top),
      to: Math.min(room.bottom, region.bottom),
      above: [...box.children].filter((child) => child !== card && child.getBoundingClientRect().height > 0).map((child) => child.innerText.replace(/\s+/g, " ").trim().slice(0, 60)),
    };
  });

/** Whole or not at all; says which. A card wholly under the end of its box is not seen at all: the old ticket had it there while a task's card stood above it. */
function wholeOrNot(seen, where) {
  assert.equal(seen.card, true, `${where}: the ticket has the market's card`);
  if (!seen.drawn) return "not drawn";
  if (seen.top >= seen.to - 0.5) return "out of sight";
  assert.ok(seen.top >= seen.from - 0.5 && seen.bottom <= seen.to + 0.5, `${where}: the card "${seen.text}" is cut: it runs from ${seen.top.toFixed(1)} to ${seen.bottom.toFixed(1)}, and its box shows ${seen.from.toFixed(1)} to ${seen.to.toFixed(1)} (above it: ${seen.above.join(" | ")})`);
  return "whole";
}

async function shot(name) {
  if (!SHOTS) return;
  const { data } = await desk.page.cdp("Page.captureScreenshot", { format: "png" });
  writeFileSync(path.join(SHOTS, `${name}.png`), Buffer.from(data, "base64"));
}

const SIZES = [
  [1600, 900, [12, 13, 14, 15]],
  [1280, 720, [12, 15]],
  [1440, 900, [12, 15]],
  [1920, 1080, [12, 15]],
];

for (const [width, height, sizes] of SIZES) {
  for (const px of sizes) {
    test(`${width}x${height}, text ${px}: the position card under a finished Smart Maker is whole or not drawn, and whole once nothing is above it`, { skip, timeout: 180_000 }, async () => {
      const where = `${width}x${height} text ${px}`;
      await desk.open({ width, height, desk: "modes", labs: false, coin: "BTC" });
      await textSize(px);
      await desk.post("/api/chase/start", { coin: "BTC", is_buy: true, usd: 1000 });
      for (let i = 0; i < 60 && !(await desk.state()).chases.every((chase) => chase.outcome); i += 1) await desk.run(8);
      assert.ok((await desk.state()).chases.every((chase) => chase.outcome === "done"), "the Smart Maker filled");
      await desk.run(2);
      await textSize(px);
      await desk.frame();
      await desk.frame();

      // the task has just finished: its card, and the position's under it
      const fresh = await look();
      assert.match(fresh.above.join(" | "), /done/, `${where}: the finished task is a card`);
      const first = wholeOrNot(fresh, `${where}, just done`);

      // a minute later the finished task is a line, "1 finished task", and the card comes up under it
      await desk.page.evaluate(() => {
        window.__KERF_SANDBOX__.mangle = (m) => (m.t === "state" ? { ...m, now: m.now + 120_000 } : m);
      });
      await desk.run(2);
      await desk.page.waitFor(() => /1 finished task/.test(document.querySelector("[data-ticket-working]")?.innerText ?? ""), { what: "the finished task folded into its line" });
      await desk.frame();
      await desk.frame();
      const later = await look();
      const second = wholeOrNot(later, `${where}, a minute later`);
      await shot(`card-${width}x${height}-t${px}`);

      // nothing above it: the card is drawn, whole
      for (const chase of (await desk.state()).chases) await desk.post("/api/dismiss", { id: chase.id });
      await desk.run(2);
      await desk.page.waitFor(() => !/finished task/.test(document.querySelector("[data-ticket-working]")?.innerText ?? ""), { what: "the finished task dismissed" });
      await desk.frame();
      await desk.frame();
      const alone = await look();
      assert.deepEqual(alone.above, [], `${where}: nothing is above the card`);
      assert.equal(wholeOrNot(alone, `${where}, alone`), "whole", `${where}: with nothing above it the card is drawn`);
      assert.match(alone.text, /^Long [\d.]+ @ \$[\d,.]+ .*no stop$/);
      // a tall window has the room for both: nothing is hidden there
      if (height >= 1080) assert.deepEqual([first, second], ["whole", "whole"], `${where}: the room is there`);
      // a card that is not seen is not drawn: nothing waits under the fold of a box that does not say it scrolls
      assert.ok(first !== "out of sight" && second !== "out of sight", `${where}: just done ${first}, a minute later ${second}`);
      console.log(`# ${where}: just done ${first}, a minute later ${second}, alone whole`);
    });
  }
}
