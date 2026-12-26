// The KERF fee cell of REVIEW, Cost opens "How KERF earns" (v1.3.1): by the mouse and by the keyboard, and Escape comes back to it.
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;
before(async () => {
  if (!skip) desk = await startDesk("cost-earns");
});
after(async () => {
  await desk?.stop();
});

const CELL = '[data-cost-tiles] [data-kit-tile="kerf"]';
const shown = () => desk.page.evaluate(() => document.querySelector("[data-how-kerf-earns]") !== null);
const key = async (name, code, vk) => {
  for (const type of ["keyDown", "keyUp"]) await desk.page.cdp("Input.dispatchKeyEvent", { type, key: name, code, windowsVirtualKeyCode: vk, ...(type === "keyDown" && name === "Enter" ? { text: "\r" } : {}) });
  await desk.frame();
};

test("Review, Cost: the KERF fee cell opens How KERF earns, Escape closes it; the other cells are no buttons", { skip }, async () => {
  await desk.open({ width: 1440, height: 900, desk: "modes" });
  await desk.page.click(() => document.querySelector('[data-desk-mode="review"]'));
  await desk.page.waitFor(() => document.querySelector('[data-desk-page="cost"]') !== null, { what: "the pages of Review" });
  await desk.page.click(() => document.querySelector('[data-desk-page="cost"]'));
  await desk.page.waitFor(() => document.querySelector("[data-cost-tiles] [data-kit-tile]") !== null, { what: "the figures of the Cost page" });
  assert.deepEqual(await desk.page.evaluate(() => [...document.querySelectorAll("[data-cost-tiles] button")].map((b) => b.dataset.kitTile)), ["kerf"]);
  const cell = await desk.page.evaluate((s) => {
    const el = document.querySelector(s);
    const near = el.previousElementSibling;
    return { height: el.offsetHeight, near: near.offsetHeight, left: getComputedStyle(el.firstElementChild).color === getComputedStyle(near.firstElementChild).color };
  }, CELL);
  assert.deepEqual(cell, { height: cell.near, near: cell.near, left: true }, "the cell stands as its neighbours do");

  // at 1280 the note under the fee ended in "How KERF ...": every line of every cell is whole there
  await desk.page.viewport(1280, 720);
  await desk.page.waitFor(() => window.innerWidth === 1280, { what: "the narrow desk" });
  assert.deepEqual(await desk.page.evaluate(() => [...document.querySelectorAll("[data-cost-tiles] [data-kit-tile] *")].filter((e) => !e.children.length && e.clientWidth > 0 && e.scrollWidth > e.clientWidth).map((e) => e.textContent)), [], "1280: no line of a figure is cut");
  await desk.page.viewport(1440, 900);
  await desk.page.click((s) => document.querySelector(s), CELL);
  await desk.page.waitFor(() => document.querySelector("[data-how-kerf-earns]") !== null, { what: "How KERF earns" });
  await key("Escape", "Escape", 27);
  assert.equal(await shown(), false, "Escape closes the window");

  await desk.page.evaluate((s) => document.querySelector(s).focus(), CELL);
  await key("Enter", "Enter", 13);
  await desk.page.waitFor(() => document.querySelector("[data-how-kerf-earns]") !== null, { what: "How KERF earns by Enter" });
  await key("Escape", "Escape", 27);
  assert.equal(await shown(), false);
  assert.deepEqual(desk.page.errors, []);
});
