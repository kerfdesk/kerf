// The height a chart's box hands to its chart (src/fitSettle.ts) and the one restart of a panel that stopped at an update loop
// (src/panelRestart.ts). v1.2.1: the demo's Smart Maker & Ladder tab went down with React error #185 ("Maximum update depth exceeded");
// the stack ended in the chart box's own setState after a render. A box whose height goes back and forth must cost a few renders, never 50.
// Run: npm test. The same in a browser: tests/smart-tab-sizes-visual.test.mjs.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { FIT_FRAME_MS, FIT_SETTLE_LIMIT, frameOver, newFitSettle, settleHeight, unsettledNote } from "../src/fitSettle.ts";
import { isUpdateLoop, RESTART_AFTER_MS, RESTART_ONCE_PER_MS, restartsItself } from "../src/panelRestart.ts";

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (file) => readFileSync(path.join(UI, file), "utf8").replace(/\r\n/g, "\n");

/** React's own limit of nested synchronous renders: what the demo ran into. */
const REACT_LIMIT = 50;

/** Renders a box the way Fit does: after each render the box is read, and a new height is a render more. `box(shown)` is the box's height for the chart on show. */
function renders(state, start, box, most = 200) {
  let shown = start;
  let count = 0;
  for (; count < most; count += 1) {
    const next = settleHeight(state, shown, box(shown));
    if (next === null) break;
    shown = next;
  }
  return { count, shown };
}

test("a box that keeps its height costs nothing, and one that changed is taken at once", () => {
  const state = newFitSettle();
  assert.equal(settleHeight(state, 381, 381), null);
  assert.deepEqual(state, { taken: [], held: false, since: 0 }, "nothing is counted for a height that is already on show");
  // the card grew for an R:R box: one render, then quiet
  assert.equal(settleHeight(state, 333, 381), 381);
  assert.equal(settleHeight(state, 381, 381), null);
  assert.deepEqual(state.taken, [381]);
});

test("the page's own cascade (a card that grows, then its chart) is under the limit", () => {
  const heights = [242, 332, 381];
  const state = newFitSettle();
  let at = 0;
  const seen = renders(state, 0, () => heights[Math.min(at++, heights.length - 1)]);
  assert.equal(seen.shown, 381);
  assert.equal(seen.count, 3);
  assert.ok(seen.count <= FIT_SETTLE_LIMIT);
  assert.equal(state.held, false);
});

test("a box whose height answers to the chart's stops after a few renders, on the least height", () => {
  // a scrollbar that comes with the taller chart and goes with the shorter one: 381 with it shown 373, 373 with it shown 381
  const flip = (shown) => (shown === 381 ? 373 : 381);
  const state = newFitSettle();
  const seen = renders(state, 381, flip);
  assert.ok(seen.count < 200, "it ends");
  assert.ok(seen.count <= FIT_SETTLE_LIMIT + 1, `at most the limit and the one that takes the least: ${seen.count}`);
  assert.ok(seen.count < REACT_LIMIT / 5, "nowhere near React's 50");
  assert.equal(seen.shown, 373, "the least: the chart fits the box whichever way it stands");
  assert.equal(state.held, true);
  // nothing more in this frame, whatever the box says
  assert.equal(settleHeight(state, 373, 381), null);
  assert.equal(settleHeight(state, 373, 365), null);
});

test("a frame that ended on the taller height comes down to the least", () => {
  // the same box, the frame began on the short height: the fifth reading is the one over the limit
  const flip = (shown) => (shown === 381 ? 373 : 381);
  const state = newFitSettle();
  const seen = renders(state, 373, flip);
  assert.equal(seen.shown, 373);
  assert.ok(seen.count <= FIT_SETTLE_LIMIT + 1);
});

test("the next frame counts from nothing: a box that settled meanwhile is followed again", () => {
  const state = newFitSettle();
  renders(state, 381, (shown) => (shown === 381 ? 373 : 381));
  assert.equal(state.held, true);
  frameOver(state);
  assert.deepEqual(state, { taken: [], held: false, since: 0 });
  assert.equal(settleHeight(state, 373, 420), 420);
  assert.equal(settleHeight(state, 420, 420), null);
});

test("a page that draws no frame (a tab in the background) ends the count by the clock: heights taken far apart are not one box going back and forth", () => {
  const state = newFitSettle();
  // six changes of the window's size while the tab is hidden, seconds apart: each is taken, none is held
  let shown = 381;
  for (const [at, measured] of [[1_000, 373], [4_000, 360], [9_000, 340], [15_000, 381], [22_000, 400], [30_000, 381]]) {
    const next = settleHeight(state, shown, measured, at);
    assert.equal(next, measured, `the height at ${at} ms is taken`);
    shown = next;
  }
  assert.equal(state.held, false);
  assert.deepEqual(state.taken, [381], "each count began anew");
  // inside the window the limit holds as it does inside a frame: a loop runs within one task
  const loop = newFitSettle();
  let on = 381;
  let count = 0;
  for (let at = 50_000; count < 200; at += 1, count += 1) {
    const next = settleHeight(loop, on, on === 381 ? 373 : 381, at);
    if (next === null) break;
    on = next;
  }
  assert.ok(count <= FIT_SETTLE_LIMIT + 1, `a loop of a millisecond a render stops after ${count}`);
  assert.equal(loop.held, true);
  // and the held state ends with the window too
  assert.equal(settleHeight(loop, on, 420, 50_000 + FIT_FRAME_MS + 10), 420);
  assert.equal(loop.held, false);
  assert.ok(FIT_FRAME_MS >= 100 && FIT_FRAME_MS <= 1000, "longer than a slow frame, far shorter than two things a person does");
});

test("a box that was 0 px for a moment does not take the chart away", () => {
  const state = newFitSettle();
  const seen = renders(state, 300, (shown) => (shown === 300 ? 0 : 300));
  assert.equal(seen.shown, 300, "the least height that still shows a chart");
  // a box that is 0 px and stays so is simply 0
  const flat = newFitSettle();
  assert.equal(renders(flat, 300, () => 0).shown, 0);
  assert.equal(flat.held, false);
});

test("a box that creeps, a pixel a render, is held as well", () => {
  const state = newFitSettle();
  const seen = renders(state, 400, (shown) => shown - 1);
  assert.ok(seen.count <= FIT_SETTLE_LIMIT + 1);
  assert.equal(state.held, true);
  assert.equal(seen.shown, 400 - FIT_SETTLE_LIMIT - 1);
});

test("the note of a box that did not settle carries layout numbers and nothing else", () => {
  const note = unsettledNote([373, 381, 373, 381], { scrollbarX: 8, scrollbarY: 0, overflowX: 3, overflowY: 0 }, { width: 1366, height: 768, pixelRatio: 1.25 });
  assert.equal(note, "the room of a chart did not settle: its box was 373, 381, 373, 381 px tall within one frame (scrollbars 0/8 px, overflow 3/0 px, window 1366x768 at 1.25); the chart keeps the least of them");
});

test("the chart's box goes through the limit: no setState after a render that is not counted", () => {
  const dock = read("src/components/ChartDock.tsx");
  const fit = dock.slice(dock.indexOf("function Fit("), dock.indexOf("function useDockCoins("));
  assert.ok(fit.length > 200, "Fit is where it was");
  assert.match(fit, /settleHeight\(own\.state, height, box\.clientHeight, performance\.now\(\)\)/);
  assert.match(fit, /frameOver\(own\.state\)/);
  // the one setState that is not behind the limit is the observer's: it runs once a frame, outside a render
  const direct = fit.match(/setHeight\(box\.clientHeight\)/g) ?? [];
  assert.equal(direct.length, 1, "only the observer takes the box's height as it is");
  assert.match(fit, /new ResizeObserver\(\(\) => setHeight\(box\.clientHeight\)\)/);
  assert.match(fit, /recordClientIssue\("warning", note\)/, "a box that did not settle says so in the desk's report");
});

test("an update loop is React's own stop, in a development and in a production build; nothing else is", () => {
  assert.ok(isUpdateLoop(new Error("Maximum update depth exceeded. This can happen when a component repeatedly calls setState inside componentWillUpdate or componentDidUpdate.")));
  assert.ok(isUpdateLoop(new Error("Minified React error #185; visit https://reactjs.org/docs/error-decoder.html?invariant=185 for the full message")));
  assert.ok(isUpdateLoop("Minified React error #185"));
  assert.ok(!isUpdateLoop(new Error("Minified React error #1850; visit ...")));
  assert.ok(!isUpdateLoop(new Error("Minified React error #31")));
  assert.ok(!isUpdateLoop(new TypeError("Cannot read properties of undefined (reading 'coin')")));
  assert.ok(!isUpdateLoop(null));
});

test("a panel is put up again once: a second loop inside a minute waits for a person, and so does any other failure", () => {
  const loop = new Error("Minified React error #185; visit ...");
  const t0 = 1_765_000_000_000;
  assert.equal(restartsItself(loop, t0, null), true, "the first one");
  assert.equal(restartsItself(loop, t0 + RESTART_AFTER_MS + 50, t0), false, "it failed again at once: the card stays");
  assert.equal(restartsItself(loop, t0 + RESTART_ONCE_PER_MS - 1, t0), false);
  assert.equal(restartsItself(loop, t0 + RESTART_ONCE_PER_MS, t0), true, "a minute later it is a new failure");
  assert.equal(restartsItself(new TypeError("x is not a function"), t0, null), false, "a panel that broke on its data is never put up again by itself");
  assert.ok(RESTART_AFTER_MS >= 100 && RESTART_AFTER_MS <= 1000, "long enough to end the loop's task, short enough to pass for a blink");
});

test("the boundary restarts through that rule, keeps the kill switches of a failed header on screen, and says what it did", () => {
  const boundary = read("src/components/PanelBoundary.tsx");
  assert.match(boundary, /if \(!restartsItself\(error, Date\.now\(\), this\.restartedAt\)\) return;/);
  assert.match(boundary, /setTimeout\(\(\) => \{[\s\S]*?this\.setState\(\{ error: null, restarting: false \}\);[\s\S]*?\}, RESTART_AFTER_MS\)/);
  // a boundary with a stand-in of its own (the header's EmergencyBar) shows it at once, restart or not
  const render = boundary.slice(boundary.indexOf("  render() {"), boundary.indexOf("/** The header's stand-in"));
  assert.ok(render.indexOf("if (this.props.fallback) return this.props.fallback(error, this.retry);") < render.indexOf("if (restarting)"), "the stand-in comes before the restarting line");
  assert.match(boundary, /was restarted after a display error\. Check its fields before you send an order\./);
  // a loop that came back after the restart: the card says so and has a restart button of its own, never an empty place
  assert.match(boundary, /const again = isUpdateLoop\(error\) && this\.restartedAt !== null;/);
  assert.match(boundary, /\{again \? "Restart panel" : "Try again"\}/);
  assert.match(boundary, /It was restarted once and stopped again on the same display error\. The rest of the desk works\. Restart the panel, or reload the page\./);
  assert.ok(render.indexOf("if (restarting)") < render.indexOf("const again ="), "while the automatic restart is on its way the line of it is shown, then the card");
  assert.match(boundary, /componentWillUnmount\(\) \{\s*if \(this\.timer\) clearTimeout\(this\.timer\);/);
});
