// Share mode costs nothing while it is off: the net of src/shareScrub.ts (a MutationObserver over the page, the timer and the listener that look at the fields, a wrapper on
// the two text methods of a canvas, the terms worked out from the store) is installed when it is switched on and taken away when it is switched off.
// Counted in the page: the observers and the listeners made from now on, and whether the canvas methods are the browser's own. Needs Chrome, Chromium or Edge; skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v123-share-cost");
});

after(async () => {
  await desk?.stop();
});

const pressV = () => desk.chord("v", "KeyV", 1, 86);

/** From now on: the observers of the net (the whole page, text and readable attributes) that are not disconnected, the capture listeners of focusout that are not removed. */
async function instrument() {
  await desk.page.evaluate(() => {
    const live = new Set();
    const observe = MutationObserver.prototype.observe;
    const disconnect = MutationObserver.prototype.disconnect;
    MutationObserver.prototype.observe = function (target, options) {
      // the net's own: over the whole page, with the readable attributes
      if (target === document.documentElement && options?.subtree && options.characterData && options.attributeFilter?.includes("aria-label")) live.add(this);
      return observe.call(this, target, options);
    };
    MutationObserver.prototype.disconnect = function () {
      live.delete(this);
      return disconnect.call(this);
    };
    // the net's listener on the page (it goes in with the timer that looks at the fields and out with it)
    const listeners = new Set();
    const add = document.addEventListener;
    const remove = document.removeEventListener;
    document.addEventListener = function (type, fn, options) {
      if (type === "focusout" && (options === true || options?.capture)) listeners.add(fn);
      return add.call(this, type, fn, options);
    };
    document.removeEventListener = function (type, fn, options) {
      if (type === "focusout" && (options === true || options?.capture)) listeners.delete(fn);
      return remove.call(this, type, fn, options);
    };
    window.__cost = {
      page: () => live.size,
      listeners: () => listeners.size,
      native: () => ["fillText", "strokeText"].every((name) => /\[native code\]/.test(Function.prototype.toString.call(CanvasRenderingContext2D.prototype[name]))),
    };
  });
}
const held = () => desk.page.evaluate(() => ({ observers: window.__cost.page(), listeners: window.__cost.listeners(), native: window.__cost.native() }));

test("share mode off holds nothing: no observer, no listener, the browser's own canvas methods; on, all three; off again, none", { skip, timeout: 240_000 }, async () => {
  await desk.open({ width: 1366, height: 768, labs: false });
  await desk.run(8);
  // at the start of the page, before anything was switched
  assert.equal(await desk.page.evaluate(() => ["fillText", "strokeText"].every((name) => /\[native code\]/.test(Function.prototype.toString.call(CanvasRenderingContext2D.prototype[name])))), true, "the page starts with the browser's own text methods");
  await instrument();
  await desk.run(12);
  const off = await held();
  assert.deepEqual(off, { observers: 0, listeners: 0, native: true }, "while it is off: nothing is installed, and a quiet page of the desk does not install it");

  await pressV();
  await desk.page.waitFor(() => document.querySelector("[data-share-chip]") !== null, { what: "on" });
  await desk.run(6);
  const on = await held();
  assert.equal(on.observers, 1, "on: one observer over the page");
  assert.equal(on.listeners, 1, "on: the listener (with the timer) that looks at the fields");
  assert.equal(on.native, false, "on: the canvas methods go through the net");

  await pressV();
  await desk.page.waitFor(() => document.querySelector("[data-share-chip]") === null, { what: "off" });
  await desk.run(6);
  assert.deepEqual(await held(), { observers: 0, listeners: 0, native: true }, "off again: all of it is taken away, the canvas methods are the browser's own");

  // and a second round: nothing piles up
  await pressV();
  await desk.page.waitFor(() => document.querySelector("[data-share-chip]") !== null, { what: "on again" });
  await pressV();
  await desk.page.waitFor(() => document.querySelector("[data-share-chip]") === null, { what: "off again" });
  await desk.run(4);
  assert.deepEqual(await held(), { observers: 0, listeners: 0, native: true });
  assert.deepEqual(desk.page.errors.filter((e) => !/favicon/i.test(e)), [], "no console error");
});
