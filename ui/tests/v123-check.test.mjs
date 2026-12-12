// v1.2.3, the tick-box (src/components/Check.tsx) in the real page. The dialogs and bars that hold one (tests/v123-check-scenes.mjs: a position's Reverse, Flatten all with a
// carry open, the last step of Connect Wallet, the layouts export and the review of an import, the Replay Paper ticket, the spread bar's Z-Score, the Fibonacci alert levels and
// the question that comes with deleting a drawing that set alerts) at 1366x768 and 1280x720:
//   * every tick-box has a row of 24 px to click (the row is the label, the words are in it), none is its own 13 px box;
//   * a dialog is whole on the screen, and the layout probe finds nothing cut, overlapped or off screen in it or in the panel or bar that holds the box;
//   * a click on the row's blank end ticks the box, a click on the words does, Space on the focused box does, and the focus ring is the desk's (2 px of --k-focus).
// The same rule on the screens the control-scale test walks is in tests/v123-control-scale.test.mjs. Needs Chrome, Chromium or Edge; skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";
import { SCENES } from "./v123-check-scenes.mjs";
import { Context } from "./v123-audit-run.mjs";
import { MIN_PX, controlsInPage, describeTick, judge } from "./v123-control-scale-lib.mjs";
import { captureWorkspace, presetWorkspace } from "../src/workspaceTree.ts";

let desk;
before(async () => {
  if (skip) return;
  desk = await startDesk("v123-check");
});
after(async () => {
  await desk?.stop();
});

const SIZES = [
  [1366, 768],
  [1280, 720],
];
const errors = () => desk.page.errors.filter((e) => !/favicon/i.test(e));

/** a lively real desk in the classic page, or in a workspace */
async function open(size, workspace) {
  const prefs = workspace ? { "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { workspace: { v: 1, current: captureWorkspace(presetWorkspace(workspace)), name: null } } }) } : {};
  await desk.open({ width: size[0], height: size[1], labs: true, workspace: Boolean(workspace), prefs });
  const c = new Context(desk, { id: "check" }, size, 1, [], null);
  await c.gotIt();
  await desk.page.evaluate((css) => {
    const style = document.createElement("style");
    style.textContent = css;
    document.head.appendChild(style);
  }, "*,*::before,*::after{animation:none!important;transition:none!important}");
  await desk.asRealDesk();
  await c.trade();
  await c.dismissHints();
  await desk.dismissToasts();
  return c;
}

for (const size of SIZES) {
  for (const scene of SCENES) {
    test(`${size[0]}x${size[1]}, ${scene.id}: the tick-boxes have a 24 px row to click and the dialog is whole`, { skip, timeout: 240_000 }, async () => {
      const c = await open(size, scene.workspace);
      await scene.open(c);
      await desk.settled();
      const where = `${size[0]}x${size[1]} ${scene.id}`;
      const here = await desk.page.evaluate((scope) => [...document.querySelectorAll(`${scope} input[type="checkbox"]`)].filter((el) => el.offsetParent !== null).length, scene.scope);
      assert.ok(here >= scene.ticks, `${where}: ${here} tick-boxes in ${scene.scope}, ${scene.ticks} expected`);
      const found = await desk.page.evaluate(controlsInPage, [], MIN_PX);
      assert.ok(found.ticks.length >= here, `${where}: the page measures its tick-boxes`);
      assert.deepEqual(judge(found).ticks.map(describeTick), [], `${where}: a tick-box under ${MIN_PX} px to click`);
      // a dialog is whole on the screen (it grew with its rows and must still fit), and the layout holds in what holds the boxes
      if (scene.modal) {
        const fit = await desk.page.evaluate((scope) => {
          const r = document.querySelector(scope).getBoundingClientRect();
          return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, w: innerWidth, h: innerHeight };
        }, scene.scope);
        assert.ok(fit.top >= -0.5 && fit.left >= -0.5 && fit.bottom <= fit.h + 0.5 && fit.right <= fit.w + 0.5, `${where}: ${scene.scope} is inside the window: ${JSON.stringify(fit)}`);
      }
      await desk.probe(where, scene.scope);
      assert.deepEqual(errors(), []);
    });
  }
}

test("a tick-box is clicked on its words and on the blank end of its row, Space ticks it, and the focus ring is the desk's", { skip, timeout: 240_000 }, async () => {
  const c = await open([1366, 768]);
  await SCENES.find((s) => s.id === "reverse").open(c);
  await desk.settled();
  const state = () => desk.page.evaluate(() => document.querySelector('[role="dialog"] input[type="checkbox"]').checked);
  const rows = () =>
    desk.page.evaluate(() => {
      const row = document.querySelector('[role="dialog"] input[type="checkbox"]').closest("label");
      const r = row.getBoundingClientRect();
      const words = row.querySelector(".check-text").getBoundingClientRect();
      return { left: r.left, right: r.right, top: r.top, height: r.height, words: { x: words.left + 12, y: words.top + 6 }, end: { x: r.right - 4, y: r.top + r.height / 2 }, name: row.innerText.replace(/\s+/g, " ").trim() };
    });
  const row = await rows();
  assert.match(row.name, /^Keep the stop/, "the row carries its words");
  assert.ok(row.height >= 24, `the row is ${row.height} px`);
  const start = await state();
  await desk.page.mouse("mouseMoved", row.end.x, row.end.y);
  await desk.page.mouse("mousePressed", row.end.x, row.end.y);
  await desk.page.mouse("mouseReleased", row.end.x, row.end.y);
  await desk.frame();
  assert.equal(await state(), !start, "a click on the blank end of the row ticks the box");
  await desk.page.mouse("mouseMoved", row.words.x, row.words.y);
  await desk.page.mouse("mousePressed", row.words.x, row.words.y);
  await desk.page.mouse("mouseReleased", row.words.x, row.words.y);
  await desk.frame();
  assert.equal(await state(), start, "a click on the words ticks it back");
  // the keyboard: focus lands on the box, the ring is drawn, Space ticks
  await desk.page.cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Shift", code: "ShiftLeft", windowsVirtualKeyCode: 16 });
  await desk.page.cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Shift", code: "ShiftLeft", windowsVirtualKeyCode: 16 });
  await desk.page.evaluate(() => document.querySelector('[role="dialog"] input[type="checkbox"]').focus());
  await desk.frame();
  const ring = await desk.page.evaluate(() => {
    const box = document.querySelector('[role="dialog"] input[type="checkbox"]');
    const style = getComputedStyle(box);
    return { visible: box.matches(":focus-visible"), width: style.outlineWidth, style: style.outlineStyle, colour: style.outlineColor, focus: getComputedStyle(document.documentElement).getPropertyValue("--k-focus").trim() };
  });
  assert.equal(ring.visible, true, "the keyboard's focus shows");
  assert.equal(ring.width, "2px");
  assert.equal(ring.style, "solid");
  assert.equal((ring.colour.match(/\d+/g) ?? []).slice(0, 3).join(" "), (ring.focus.match(/\d+/g) ?? []).join(" "), `the ring's colour is the desk's focus: ${ring.colour} (${ring.focus})`);
  await desk.page.cdp("Input.dispatchKeyEvent", { type: "keyDown", key: " ", code: "Space", windowsVirtualKeyCode: 32, text: " " });
  await desk.page.cdp("Input.dispatchKeyEvent", { type: "keyUp", key: " ", code: "Space", windowsVirtualKeyCode: 32 });
  await desk.frame();
  assert.equal(await state(), !start, "Space on the focused box ticks it");
  assert.deepEqual(errors(), []);
});
