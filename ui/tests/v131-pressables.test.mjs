// What is pressed is seen (owner, 23.12): on every screen, menu and dialog of the desk each button, link and field has a surface or a frame, and a window
// opened with the mouse draws no white ring of the keyboard. The rules are in tests/pressables.mjs; what is still open is listed here with whose it is.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";
import { flatPressables } from "./pressables.mjs";

/** not done yet, by the words the finding begins with: goes when that part of the desk is */
const OPEN = [/^button "Smart Maker \$/ /* the ticket's cost line: the desk's part */, /^button "→ (pause|close)"/ /* Bots, the limits */, /data-bots-pane=/ /* the head of the list of bots: the bots' part */, /data-desk-menu=layout/ /* the Layout menu: the windows' part */];

let desk;
before(async () => {
  if (!skip) desk = await startDesk("pressables");
});
after(async () => {
  await desk?.stop();
});

const errors = [];
const look = async (where) => {
  await desk.settled();
  const flat = (await desk.page.evaluate(flatPressables, "body")).filter((line) => !OPEN.some((re) => re.test(line)));
  if (flat.length > 0) errors.push(`${where}: ${flat.join("; ")}`);
};
/** a press of the real mouse on what `selector` finds */
const mouse = async (selector) => {
  await desk.page.click(new Function(`return document.querySelector(${JSON.stringify(selector)})`));
  await desk.settled();
};
const ring = () =>
  desk.page.evaluate(() => {
    const el = document.activeElement;
    const css = getComputedStyle(el);
    return { what: el.tagName + " " + (el.getAttribute("aria-label") ?? el.innerText ?? "").slice(0, 30), outline: css.outlineStyle === "none" || /rgba\(0, 0, 0, 0\)|transparent/.test(css.outlineColor) ? "none" : css.outlineStyle, frame: css.borderColor, by: document.documentElement.dataset.by ?? "keys" };
  });
const close = async () => {
  await desk.key("Escape");
  await desk.settled();
};
const open = () => desk.open({ width: 1440, height: 900, desk: "modes", labs: true, coin: "BTC" });
const done = () => assert.deepEqual(errors.splice(0), []);

test("Trading, its header menus and its dialogs", { skip }, async () => {
  await open();
  await look("Trading");
  for (const [name, selector] of [["the menu", "[data-desk-more]"], ["the mode", "[data-mode-switch]"], ["the wizard", "[data-hdr-account]"], ["the layout", "[data-desk-layout-menu]"], ["the market", "[data-desk-market]"]]) {
    await mouse(selector);
    await look(name);
    const at = await ring();
    if (at.outline !== "none") errors.push(`${name}: opened with the mouse, ${at.what} wears the ring (${at.outline}, by ${at.by})`);
    await close();
  }
  for (const [name, selector] of [["What's new", "[data-desk-whats-new]"], ["Desk Health", "[data-desk-health-open]"]]) {
    await mouse("[data-desk-more]");
    await mouse(selector);
    await look(name);
    const at = await ring();
    if (at.outline !== "none") errors.push(`${name}: opened with the mouse, ${at.what} wears the ring (${at.outline}, by ${at.by})`);
    await close();
  }
  done();
});

test("Review, Automation and Bots, every page", { skip }, async () => {
  await open();
  for (const mode of ["review", "automation", "bots"]) {
    await mouse(`[data-desk-mode="${mode}"]`);
    const pages = await desk.page.evaluate(() => [...document.querySelectorAll("[data-desk-page]")].map((el) => el.dataset.deskPage));
    if (pages.length === 0) await look(mode);
    for (const page of pages) {
      await mouse(`[data-desk-page="${page}"]`);
      await desk.run(3);
      await look(`${mode}, ${page}`);
    }
  }
  done();
});

test("Setup: every section, Basic and All settings", { skip }, async () => {
  await open();
  await mouse("[data-setup-gear]");
  const at = await ring();
  assert.deepEqual([at.outline, at.by], ["none", "pointer"], `opened with the mouse: ${at.what}`);
  for (const level of ["basic", "advanced"]) {
    await mouse(`[data-level="${level}"]`);
    for (const tab of ["account", "risk", "hotkeys", "workspace", "feeds"]) {
      await mouse(`[data-setup-tab-button="${tab}"]`);
      await look(`Setup, ${tab}, ${level}`);
    }
  }
  done();
});
