import assert from "node:assert/strict";
import { test } from "node:test";
import { AXIS_PX, NOTE_PX, PANE_PX, panesInRoom, panesThatFit, PRICE_SHARE, waitingWords } from "../src/chartPanes.ts";
import { NO_STUDIES } from "../src/chart.ts";
import { NO_ANALYSIS } from "../src/analysis.ts";

test("the price keeps 45 % of the chart's height, whatever is asked for under it", () => {
  for (let height = 120; height <= 1000; height += 7)
    for (let asked = 0; asked <= 7; asked += 1) {
      const fit = panesThatFit(height, asked);
      assert.ok(fit >= 0 && fit <= asked);
      const price = (count) => height - AXIS_PX - (count < asked ? NOTE_PX : 0) - count * PANE_PX;
      if (fit > 0) assert.ok(price(fit) >= height * PRICE_SHARE, `${height}: ${fit} of ${asked}`);
      if (fit < asked) assert.ok(price(fit + 1) < height * PRICE_SHARE || fit + 1 === asked, `${height}: one more would fit than ${fit} of ${asked}`);
    }
});

test("the panes that do not fit are the last ones, and the chart says how many wait", () => {
  const studies = { ...NO_STUDIES, rsi: true };
  const analysis = { ...NO_ANALYSIS, tpo: true, oi: true, funding: true, basis: true };
  const all = panesInRoom(900, studies, true, analysis);
  assert.deepEqual([all.waiting, all.studies, all.cvd, all.analysis], [0, studies, true, analysis]);
  const low = panesInRoom(400, studies, true, analysis); // 400 - 26 - 18 - 3 * 65 = 161, under 180: two
  assert.equal(low.waiting, 3);
  assert.deepEqual([low.studies.rsi, low.cvd, low.analysis.oi, low.analysis.funding, low.analysis.basis], [true, true, false, false, false]);
  assert.equal(low.analysis.tpo, true, "what is drawn over the candles takes no pane");
  const derivs = panesInRoom(400, NO_STUDIES, false, analysis);
  assert.deepEqual([derivs.waiting, derivs.analysis.oi, derivs.analysis.funding, derivs.analysis.basis], [1, true, true, false]);
  const none = panesInRoom(150, NO_STUDIES, false, analysis);
  assert.deepEqual([none.waiting, none.analysis.oi], [3, false]);
  assert.equal(waitingWords(1), "1 more pane: make the panel taller");
  assert.equal(waitingWords(2), "2 more panes: make the panel taller");
});
