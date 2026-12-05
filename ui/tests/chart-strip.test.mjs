// The one row of controls above a chart of the workspace and where its tools go. Run: npm test.
import assert from "node:assert/strict";
import { test } from "node:test";
import { PANEL_HEADER_PX, STRIP_PX, stripPlan, toolsPlace } from "../src/chartStrip.ts";
import { PANEL_MIN } from "../src/workspaceLayout.ts";

test("the row keeps the timeframes side by side on a wide panel and folds them into one menu on a narrow one", () => {
  assert.deepEqual(stripPlan(946), { timeframes: "seg" });
  assert.deepEqual(stripPlan(610), { timeframes: "seg" });
  assert.deepEqual(stripPlan(540), { timeframes: "menu" });
  assert.deepEqual(stripPlan(484), { timeframes: "menu" });
  assert.deepEqual(stripPlan(PANEL_MIN.chart.w), { timeframes: "menu" });
  // the plan only folds as the panel narrows, never the other way
  const rank = (plan) => (plan.timeframes === "seg" ? 1 : 0);
  let last = 1;
  for (let width = 1600; width >= 300; width -= 10) {
    const now = rank(stripPlan(width));
    assert.ok(now <= last, `${width}px folds no less than a wider row`);
    last = now;
  }
});

test("a panel with several charts has no timeframe switch in its row (each chart has its own), so the row keeps the switch's place for the rest", () => {
  assert.deepEqual(stripPlan(400, false), { timeframes: "seg" });
  assert.deepEqual(stripPlan(300, false), { timeframes: "seg" });
});

test("the tools are never a row of their own above the chart: they are open over it while the Tools button is pressed, and closed otherwise", () => {
  assert.equal(toolsPlace(false), "closed", "the chart starts with its one row");
  assert.equal(toolsPlace(true), "over");
});

test("the least chart panel holds the one row and 300 px of candles", () => {
  // the header, the one row, the frame's border and the chart's own padding (8 px), then the candles
  assert.ok(PANEL_MIN.chart.h - PANEL_HEADER_PX - STRIP_PX - 8 >= 300, "the least chart panel holds a chart of 300 px");
  assert.equal(STRIP_PX <= 40, true, "the row is at most 40 px tall");
});
