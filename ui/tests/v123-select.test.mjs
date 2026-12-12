// v1.2.3 (design review DR-18): the Select primitive (src/components/Select.tsx) on a page of its own (tests/fixtures/select-lab), in headless Chrome. What it promises:
// a button in the control scale that opens a themed listbox (aria-haspopup, role=listbox, role=option, aria-selected, aria-disabled); the keys of a menu (Up, Down, Home, End,
// PageUp, PageDown, a letter, Enter, Space, Esc, Tab); a disabled row that stays in its place and is passed over; a list of 120 rows that scrolls and keeps the active row in view;
// a list that opens inside the window at its four corners, above the button when there is no room below; focus that goes to the list and comes back to the button; an Esc that
// closes the list and not the dialog around it; a list that goes on a press outside, a scroll that moves its button and a resize. The pure helpers are tested at the top.
// Needs Chrome, Chromium or Edge; skipped without one.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { edgeOption, moveOption, placeList, stepOption, typeAheadOption } from "../src/components/selectLogic.ts";
import { findBrowser, launch, serve } from "./browser.mjs";

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const browser = findBrowser();
const skip = browser ? false : "no Chrome, Chromium or Edge on this machine (set CHROME_PATH to run the browser tests)";

// ---------------------------------------------------------------------------------------------- the helpers, without a browser

const rows = [{ label: "One" }, { label: "Two", disabled: true }, { label: "Three" }, { label: "Four" }, { label: "Delta" }, { label: "delta two", disabled: true }, { label: "Dune" }];

test("the arrows pass over a disabled row and stop at the ends", () => {
  assert.equal(stepOption(rows, 0, 1), 2, "Down from One skips Two");
  assert.equal(stepOption(rows, 2, -1), 0, "Up from Three skips Two");
  assert.equal(stepOption(rows, 6, 1), -1, "nothing below the last");
  assert.equal(stepOption(rows, 0, -1), -1, "nothing above the first");
  assert.equal(stepOption(rows, -1, 1), 0, "from nowhere Down is the first");
  assert.equal(edgeOption(rows, 1, 1), 2, "the first enabled row from a disabled one");
  assert.equal(edgeOption([{ disabled: true }], 0, 1), -1, "a list of disabled rows has no row to be on");
  assert.equal(moveOption(rows, 0, 1, 3), 4, "three rows down, over the disabled one: One, Three, Four, Delta");
  assert.equal(moveOption(rows, 0, 1, 99), 6, "stops at the last enabled row");
  assert.equal(moveOption(rows, rows.length, -1, 2), 4, "from the end Up twice: Dune, Delta");
});

test("a letter jumps to the next row that starts with it, round the end; a longer word narrows", () => {
  assert.equal(typeAheadOption(rows, -1, "t"), 2, "t: Three");
  assert.equal(typeAheadOption(rows, 2, "t"), 2, "t again with nothing else of t: stays");
  assert.equal(typeAheadOption(rows, 4, "d"), 6, "d from Delta: the next, Dune (delta two is disabled)");
  assert.equal(typeAheadOption(rows, 6, "d"), 4, "and round the end to Delta");
  assert.equal(typeAheadOption(rows, 3, "du"), 6, "du: Dune");
  assert.equal(typeAheadOption(rows, 4, "del"), 4, "del stays on Delta");
  assert.equal(typeAheadOption(rows, 0, "dd"), 4, "the same letter typed over and over cycles like one letter");
  assert.equal(typeAheadOption(rows, 0, "zz"), -1, "no row");
  assert.equal(typeAheadOption([], 0, "a"), -1, "no rows");
});

test("the list opens under its button inside the window, and above it when there is no room below", () => {
  const win = { width: 1000, height: 600 };
  const own = { width: 150, height: 120 };
  const under = placeList({ left: 100, top: 100, bottom: 132, width: 170 }, own, win);
  assert.deepEqual([under.left, under.top, under.width], [100, 136, 170], "under the button, as wide as it");
  const wide = placeList({ left: 100, top: 100, bottom: 132, width: 100 }, { width: 260, height: 120 }, win);
  assert.equal(wide.width, 260, "wider than a narrow button when its words need it");
  const right = placeList({ left: 900, top: 100, bottom: 132, width: 170 }, own, win);
  assert.equal(right.left + right.width <= win.width - 4, true, "pushed in from the right edge");
  const low = placeList({ left: 100, top: 560, bottom: 592, width: 170 }, own, win);
  assert.equal(low.top + 120 <= 560 - 4 + 0.5, true, "above the button at the foot of the window");
  const tall = placeList({ left: 100, top: 100, bottom: 132, width: 170 }, { width: 150, height: 2000 }, win);
  assert.equal(tall.maxHeight, 288, "a long list is cut at 288 px and scrolls");
  const squeezed = placeList({ left: 100, top: 20, bottom: 52, width: 170 }, own, { width: 1000, height: 100 });
  assert.equal(squeezed.maxHeight >= 72, true, "never smaller than a few rows");
});

// ---------------------------------------------------------------------------------------------- the page

let out;
let server;
let page;

before(async () => {
  if (skip) return;
  out = mkdtempSync(path.join(os.tmpdir(), "kerf-select-lab-"));
  const built = spawnSync(process.execPath, [path.join(UI, "node_modules/vite/bin/vite.js"), "build", "--config", "tests/fixtures/select-lab/vite.config.mjs", "--outDir", out, "--emptyOutDir", "--logLevel", "error"], { cwd: UI, encoding: "utf8" });
  assert.equal(built.status, 0, `the lab build failed:\n${built.stdout}\n${built.stderr}`);
  server = await serve(out, { routes: { "/": "tests/fixtures/select-lab/lab.html" } });
  page = await launch(browser, { width: 1366, height: 768 });
});

after(async () => {
  await page?.close();
  await server?.close();
  if (out) rmSync(out, { recursive: true, force: true });
});

const KEYS = { ArrowDown: ["ArrowDown", 40], ArrowUp: ["ArrowUp", 38], Home: ["Home", 36], End: ["End", 35], PageDown: ["PageDown", 34], PageUp: ["PageUp", 33], Enter: ["Enter", 13], Escape: ["Escape", 27], Tab: ["Tab", 9], " ": ["Space", 32] };
const frame = () => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))));
/** a key, pressed and released */
async function key(name) {
  const [code, vk] = KEYS[name] ?? [/^[a-z]$/i.test(name) ? `Key${name.toUpperCase()}` : name, name.toUpperCase().charCodeAt(0)];
  // a key that types (a letter, Enter) is a keyDown with its text, as a keyboard sends it: the character is what makes Enter press a focused button
  const text = name.length === 1 ? name : name === "Enter" ? "\r" : undefined;
  await page.cdp("Input.dispatchKeyEvent", { type: text ? "keyDown" : "rawKeyDown", key: name, code, windowsVirtualKeyCode: vk, text });
  await page.cdp("Input.dispatchKeyEvent", { type: "keyUp", key: name, code, windowsVirtualKeyCode: vk });
  await frame();
}
async function load(width = 1366, height = 768) {
  await page.viewport(width, height);
  await page.goto(`${server.url}/`);
  await page.waitFor(() => document.querySelector('[data-lab="few"]') !== null, { what: "the lab" });
  await page.evaluate(() => (document.fonts ? document.fonts.ready.then(() => true) : true));
  await frame();
}
const trigger = (name) => `[data-lab="${name}"]`;
const open = async (selector) => {
  await page.click((s) => document.querySelector(s), selector);
  await page.waitFor(() => document.querySelector("[data-select-list]") !== null, { what: "the list" });
  await frame();
  await frame();
};
const listOpen = () => page.evaluate(() => document.querySelector("[data-select-list]") !== null);
const shown = (selector) => page.evaluate((s) => document.querySelector(s).innerText.trim(), selector);
const changes = () => page.evaluate(() => window.__lab.changes.slice());
const active = () => page.evaluate(() => document.querySelector("[data-select-list]")?.getAttribute("aria-activedescendant") ?? null);
const activeLabel = () => page.evaluate(() => { const id = document.querySelector("[data-select-list]")?.getAttribute("aria-activedescendant"); return id ? document.getElementById(id)?.innerText.replace("✓", "").trim() : null; });
const focused = () => page.evaluate(() => { const el = document.activeElement; return el ? (el.getAttribute("data-lab") ?? el.getAttribute("data-corner") ?? el.getAttribute("role") ?? el.tagName) : null; });
const box = (selector) => page.evaluate((s) => { const r = document.querySelector(s).getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }; }, selector);

test("the button: named, in the control scale, showing its choice, a placeholder when there is none, no list until it is pressed", { skip }, async () => {
  await load();
  const state = await page.evaluate(() => {
    const el = document.querySelector('[data-lab="few"]');
    return { tag: el.tagName, label: el.getAttribute("aria-label"), popup: el.getAttribute("aria-haspopup"), expanded: el.getAttribute("aria-expanded"), text: el.innerText.trim(), value: el.dataset.value, cls: el.className };
  });
  assert.deepEqual([state.tag, state.label, state.popup, state.expanded, state.text, state.value], ["BUTTON", "Few", "listbox", "false", "One", "a"]);
  assert.equal((await box(trigger("few"))).height, 32, "the normal control is 32 px");
  assert.equal((await box(trigger("long"))).height, 24, "the small control is 24 px");
  assert.equal(await shown(trigger("empty")), "choose...", "a value that is no option shows the placeholder");
  assert.equal(await listOpen(), false);
  // a disabled button opens nothing
  assert.equal(await page.evaluate(() => document.querySelector('[data-lab="off"]').disabled), true);
  assert.equal(await page.evaluate(() => { document.querySelector('[data-lab="off"]').click(); return document.querySelector("[data-select-list]") !== null; }), false);
});

test("a press opens the list: a listbox of options, the chosen one marked, the disabled one said, focus in the list", { skip }, async () => {
  await load();
  await open(trigger("few"));
  const found = await page.evaluate(() => {
    const list = document.querySelector("[data-select-list]");
    return {
      role: list.getAttribute("role"),
      label: list.getAttribute("aria-label"),
      overlay: list.hasAttribute("data-overlay"),
      options: [...list.querySelectorAll('[role="option"]')].map((o) => ({ value: o.dataset.value, text: o.innerText.replace("✓", "").trim(), selected: o.getAttribute("aria-selected"), disabled: o.getAttribute("aria-disabled"), title: o.title })),
      expanded: document.querySelector('[data-lab="few"]').getAttribute("aria-expanded"),
      controls: document.querySelector('[data-lab="few"]').getAttribute("aria-controls") === list.id,
      focusInList: list.contains(document.activeElement) || document.activeElement === list,
      zIndex: getComputedStyle(list).zIndex,
      rowHeight: list.querySelector('[role="option"]').offsetHeight,
    };
  });
  assert.deepEqual([found.role, found.label, found.expanded], ["listbox", "Few", "true"]);
  assert.equal(found.overlay, true, "marked data-overlay: the page's keys step aside");
  assert.equal(found.controls, true, "the button's aria-controls is the list");
  assert.equal(found.focusInList, true, "the focus is in the list");
  assert.deepEqual(found.options, [
    { value: "a", text: "One", selected: "true", disabled: null, title: "" },
    { value: "b", text: "Two", selected: "false", disabled: "true", title: "Not today" },
    { value: "c", text: "Three", selected: "false", disabled: null, title: "" },
    { value: "d", text: "Four", selected: "false", disabled: null, title: "" },
  ]);
  assert.equal(found.zIndex, "70", "above a dialog (65)");
  assert.ok(found.rowHeight >= 24, `a row is a click target: ${found.rowHeight}`);
  assert.equal(await active(), await page.evaluate(() => document.querySelector('[data-select-list] [data-index="0"]').id), "the chosen row is the active one");
});

test("Down passes over the disabled row, Enter picks, the list closes, the button shows it, focus is back on the button", { skip }, async () => {
  await load();
  await open(trigger("few"));
  await key("ArrowDown");
  assert.equal(await activeLabel(), "Three", "Down from One is Three: Two is passed over");
  await key("ArrowDown");
  await key("ArrowDown");
  assert.equal(await activeLabel(), "Four", "and stops at the last row");
  await key("ArrowUp");
  await key("Enter");
  assert.equal(await listOpen(), false);
  assert.equal(await shown(trigger("few")), "Three");
  assert.deepEqual(await changes(), ["few=c"]);
  assert.equal(await focused(), "few", "the focus is back on the button");
  // Space picks too, and picking the same value again is no change
  await open(trigger("few"));
  await key(" ");
  assert.equal(await listOpen(), false);
  assert.deepEqual(await changes(), ["few=c"], "the same value again: no change is reported");
});

test("Esc closes the list and changes nothing; focus is back on the button", { skip }, async () => {
  await load();
  await open(trigger("few"));
  await key("ArrowDown");
  await key("Escape");
  assert.equal(await listOpen(), false);
  assert.deepEqual(await changes(), []);
  assert.equal(await shown(trigger("few")), "One");
  assert.equal(await focused(), "few");
});

test("the keys on the closed button: Down, Up, Enter and a letter open it", { skip }, async () => {
  await load();
  await page.evaluate(() => document.querySelector('[data-lab="few"]').focus());
  await key("ArrowDown");
  assert.equal(await listOpen(), true, "Down opens");
  await key("Escape");
  await key("ArrowUp");
  assert.equal(await listOpen(), true, "Up opens");
  await key("Escape");
  await key("Enter");
  assert.equal(await listOpen(), true, "Enter opens (the button's own click)");
  await key("Escape");
  await key("f");
  assert.equal(await listOpen(), true, "a letter opens, on the first row that starts with it");
  assert.equal(await activeLabel(), "Four");
  await key("Enter");
  assert.equal(await shown(trigger("few")), "Four");
});

test("a list of 120 rows: it is cut at 288 px and scrolls, End and Home jump, PageDown moves by eight, a letter finds the next row of that letter, the active row stays in view", { skip }, async () => {
  await load();
  await open(trigger("long"));
  const geometry = await page.evaluate(() => {
    const list = document.querySelector("[data-select-list]");
    return { client: list.clientHeight, scroll: list.scrollHeight, overflow: getComputedStyle(list).overflowY };
  });
  assert.ok(geometry.client <= 290 && geometry.scroll > geometry.client * 3, `cut and scrollable: ${JSON.stringify(geometry)}`);
  const inView = () =>
    page.evaluate(() => {
      const list = document.querySelector("[data-select-list]");
      const row = document.getElementById(list.getAttribute("aria-activedescendant"));
      const a = list.getBoundingClientRect();
      const b = row.getBoundingClientRect();
      return b.top >= a.top - 1 && b.bottom <= a.bottom + 1;
    });
  await key("End");
  assert.equal(await activeLabel(), "Delta 119");
  assert.equal(await inView(), true, "End scrolled the last row into view");
  await key("Home");
  assert.equal(await activeLabel(), "Alpha 0");
  assert.equal(await inView(), true);
  await key("PageDown");
  assert.equal(await activeLabel(), "Alpha 8", "eight rows down");
  assert.equal(await inView(), true);
  await key("PageUp");
  assert.equal(await activeLabel(), "Alpha 0");
  await key("d");
  assert.equal(await activeLabel(), "Delta 3", "d: the first Delta");
  await key("d");
  assert.equal(await activeLabel(), "Delta 7", "d again: the next Delta");
  await key("Enter");
  assert.equal(await shown(trigger("long")), "Delta 7");
  assert.deepEqual(await changes(), ["long=m7"]);
  // opened again, the chosen row is the one in view
  await open(trigger("long"));
  assert.equal(await activeLabel(), "Delta 7");
  assert.equal(await inView(), true, "the chosen row is scrolled to on opening");
  await key("Escape");
});

test("a click picks a row; a click on the disabled row does nothing and the list stays; a press outside closes it and picks nothing", { skip }, async () => {
  await load();
  await open(trigger("few"));
  await page.click(() => document.querySelector('[data-select-list] [data-value="b"]'));
  assert.equal(await listOpen(), true, "the disabled row cannot be picked");
  assert.deepEqual(await changes(), []);
  await page.click(() => document.querySelector('[data-select-list] [data-value="d"]'));
  assert.equal(await listOpen(), false);
  assert.equal(await shown(trigger("few")), "Four");
  assert.deepEqual(await changes(), ["few=d"]);
  assert.equal(await focused(), "few", "the focus is back on the button after a click too");
  await open(trigger("few"));
  await page.click(() => document.querySelector("[data-before]"));
  assert.equal(await listOpen(), false, "a press outside closes it");
  assert.deepEqual(await changes(), ["few=d"]);
  // the button itself closes it
  await open(trigger("few"));
  await page.click(() => document.querySelector('[data-lab="few"]'));
  assert.equal(await listOpen(), false, "a press on the button closes it again");
});

test("Tab closes the list and goes on to the next control", { skip }, async () => {
  await load();
  await open(trigger("few"));
  await key("Tab");
  assert.equal(await listOpen(), false);
  assert.equal(await focused(), "long", "the focus walks on from the button to the next control");
});

test("Esc closes the list and not the dialog around it; the next Esc closes the dialog", { skip }, async () => {
  await load();
  await open(trigger("dialog"));
  await key("Escape");
  assert.equal(await listOpen(), false);
  assert.equal(await page.evaluate(() => window.__lab.dialogCloses), 0, "the dialog saw no Esc");
  assert.equal(await page.evaluate(() => document.querySelector("[data-dialog]") !== null), true);
  assert.equal(await focused(), "dialog", "the focus is back on the button inside the dialog");
  await key("Escape");
  assert.equal(await page.evaluate(() => window.__lab.dialogCloses), 1, "the second Esc is the dialog's");
});

test("a scroll that moves the button closes the list; a window that is resized does too", { skip }, async () => {
  await load();
  await open(trigger("scroller"));
  await page.evaluate(() => {
    const box = document.querySelector("[data-scroller]");
    box.scrollTop = 20;
    box.dispatchEvent(new Event("scroll"));
  });
  await page.waitFor(() => document.querySelector("[data-select-list]") === null, { what: "the list to close with the scroll" });
  await open(trigger("few"));
  await page.viewport(1300, 700);
  await page.waitFor(() => document.querySelector("[data-select-list]") === null, { what: "the list to close with the resize" });
});

for (const [width, height] of [[1366, 768], [1920, 1080], [480, 320]]) {
  test(`${width}x${height}: at each corner of the window the list opens inside it, under the button at the top and above it at the foot`, { skip }, async () => {
    await load(width, height);
    for (const corner of ["tl", "tr", "bl", "br"]) {
      await open(`[data-corner="${corner}"]`);
      const where = await page.evaluate((c) => {
        const list = document.querySelector("[data-select-list]").getBoundingClientRect();
        const button = document.querySelector(`[data-corner="${c}"]`).getBoundingClientRect();
        return { list: { left: list.left, top: list.top, right: list.right, bottom: list.bottom }, button: { top: button.top, bottom: button.bottom }, win: { width: innerWidth, height: innerHeight } };
      }, corner);
      assert.ok(where.list.left >= 0 && where.list.top >= 0 && where.list.right <= where.win.width && where.list.bottom <= where.win.height, `${corner}: the list is inside the window ${JSON.stringify(where)}`);
      if (corner.startsWith("t")) assert.ok(where.list.top >= where.button.bottom, `${corner}: under the button`);
      else assert.ok(where.list.bottom <= where.button.top, `${corner}: above the button`);
      await key("Escape");
    }
  });
}

test("the list wears the desk's menu look and the page behind it is not scrolled by it", { skip }, async () => {
  await load();
  await open(trigger("few"));
  const look = await page.evaluate(() => {
    const style = getComputedStyle(document.querySelector("[data-select-list]"));
    return { position: style.position, shadow: style.boxShadow !== "none", border: style.borderTopWidth, radius: style.borderTopLeftRadius, scrollY };
  });
  assert.equal(look.position, "fixed");
  assert.equal(look.shadow, true);
  assert.equal(look.border, "1px");
  assert.equal(look.scrollY, 0);
});
