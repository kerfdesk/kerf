// The button that sends the order stands still while the size is typed (LEDGER 79): it once jumped by 44 px as the first figures of the order came in,
// and the press of a hand already on its way landed on another control. Every frame is looked at, not only the end.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;
before(async () => {
  if (skip) return;
  desk = await startDesk("v131-send-place");
});
after(async () => {
  await desk?.stop();
});

/** the button's place in every frame from now on, until `places` is asked for */
const watch = () =>
  desk.page.evaluate(() => {
    const seen = (window.__places = []);
    const look = () => {
      if (window.__places !== seen) return;
      const r = document.querySelector("[data-ticket-action] button")?.getBoundingClientRect();
      seen.push(r ? `${Math.round(r.left)},${Math.round(r.top)},${Math.round(r.height)}` : "gone");
      requestAnimationFrame(look);
    };
    look();
  });
const places = () => desk.page.evaluate(() => { const seen = window.__places; window.__places = null; return [...new Set(seen)]; });

for (const [width, height] of [[1280, 720], [1440, 900], [1920, 1080]]) {
  test(`${width}x${height}: the button that sends the order does not move while the size is typed, taken away and changed`, { skip }, async () => {
    await desk.open({ width, height, desk: "modes", labs: false, coin: "BTC" });
    await desk.run(4);
    for (const kind of ["maker", "taker"]) {
      await desk.page.click((n) => document.querySelector(`[data-ticket-method-option="${n}"]`), kind);
      await desk.settled();
      await watch();
      // an empty field, a small size, a digit more each time as a hand types it, a large one, and empty again
      for (const size of ["", "1", "10", "100", "1000", "2500", ""]) {
        await desk.typeInto("[data-ticket-size] input", size);
        await desk.run(1);
        await desk.settled();
      }
      const seen = await places();
      assert.equal(seen.length, 1, `${kind}: the button was at ${seen.join(" | ")}`);
    }
  });
}
