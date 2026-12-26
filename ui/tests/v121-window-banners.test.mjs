// v1.2.1, brief C item 2: the two states of a second window of the desk cannot be confused. In headless Chrome on the simulated core, at 1920x1080 and
// 1280x720, the core's `{"t": "ui_sessions"}` push says how many windows are open and which one holds the control (src/sessions.ts).
//   - one window: nothing under the header
//   - the window that HOLDS the control: a small graphite note with an eye (`This window has control · 1 other KERF window is open in view-only mode.`),
//     level-2 text, NOT amber, no button
//   - the window that may not trade: a prominent AMBER banner with a lock, one plain sentence and the button `Take Control Here`; a click posts
//     /api/ui/takeover once (the button says `Taking control…` while it is out), the banner goes when the core says this window controls, and a failure is
//     a toast with the banner still there and the button back
//   - the layout holds in both states
// KERF_SHOTS=<folder> saves a screenshot of each. Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { measureContrast, shortOfAA } from "./contrast-probe.mjs";
import { skip, startDesk } from "./desk-page.mjs";
import { controllerNote, TAKE_CONTROL, TAKING_CONTROL, VIEW_ONLY_BANNER } from "../src/sessions.ts";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v121-window-banners");
});

after(async () => {
  await desk?.stop();
});

const SIZES = [
  [1920, 1080],
  [1280, 720],
];
const SHOTS = process.env.KERF_SHOTS ? path.resolve(process.env.KERF_SHOTS) : null;
const shot = async (name) => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await desk.dismissToasts();
  await desk.settled();
  await desk.page.screenshot(path.join(SHOTS, `${name}.png`));
};
const errors = () => desk.page.errors.filter((e) => !/favicon/i.test(e));
const send = (message) => desk.page.evaluate((m) => window.__KERF_SANDBOX__.desk().send(m), message);

/** the sandbox answers the takeover as a core with one other window would: held until the test lets it go, then ok or refused */
async function holdTakeover() {
  await desk.page.evaluate(() => {
    const transport = window.__KERF_TRANSPORT__;
    if (!window.__realFetch) window.__realFetch = transport.fetch;
    window.__takeovers = [];
    window.__release = null;
    transport.fetch = (path, init) => {
      if (path !== "/api/ui/takeover") return window.__realFetch(path, init);
      window.__takeovers.push(JSON.parse(init.body));
      return new Promise((resolve) => {
        window.__release = (ok) => resolve({ status: ok ? 200 : 500, json: () => Promise.resolve(ok ? { ok: true, data: {} } : { ok: false, error: "the other window did not let go" }) });
      });
    };
  });
}

const banner = () =>
  desk.page.evaluate(() => {
    const el = document.querySelector("[data-session-banner]");
    const note = document.querySelector("[data-session-note]");
    const bar = document.querySelector("header").getBoundingClientRect();
    const facts = (node) => {
      if (!node) return null;
      const r = node.getBoundingClientRect();
      const style = getComputedStyle(node);
      return {
        text: node.innerText.replace(/\s+/g, " ").trim(),
        buttons: [...node.querySelectorAll("button")].map((b) => ({ text: b.textContent.trim(), disabled: b.disabled, bg: getComputedStyle(b).backgroundColor })),
        glyphs: node.querySelectorAll("svg").length,
        color: style.color,
        bg: style.backgroundColor,
        border: style.borderBottomColor,
        height: Math.round(r.height),
        underHeader: r.top >= bar.bottom - 1,
        wide: r.width >= innerWidth * 0.95,
        inWindow: r.left >= 0 && r.right <= innerWidth + 0.5,
        role: node.getAttribute("role"),
      };
    };
    return { viewOnly: facts(el), controller: facts(note), headerChips: document.querySelectorAll("header [data-session-banner], header [data-session-note]").length, scroll: document.documentElement.scrollWidth - innerWidth };
  });

/** a text of the amber family: lighter, so that it reads on the tint, and of amber's hue (30 to 50 degrees) */
const isAmberText = (rgb) => {
  const [r, g, b] = rgb.match(/[\d.]+/g).map(Number);
  const hue = (60 * (g - b)) / (r - b);
  return r > 200 && r > g && g > b && r - b >= 50 && hue >= 30 && hue <= 50;
};
const isAmber = (rgb) => {
  const [r, g, b] = rgb.match(/[\d.]+/g).map(Number);
  return r > 200 && g > 140 && b < 150 && r - b > 80;
};

for (const size of SIZES) {
  const [width, height] = size;
  const at = `${width}x${height}`;

  test(`${at}: alone: nothing; view-only: the amber banner with Take Control Here; the takeover is posted once and the banner gives way to the quiet note of the window that holds the control`, { skip }, async () => {
    await desk.open({ width, height, labs: false });
    await desk.run(6);
    // one window, an older core (nothing said): nothing under the header
    assert.deepEqual(await banner(), { viewOnly: null, controller: null, headerChips: 0, scroll: 0 });
    await send({ t: "ui_sessions", count: 1, controller: 999 });
    await desk.frame();
    assert.deepEqual((await banner()).viewOnly, null);
    assert.deepEqual((await banner()).controller, null);

    // another window controls this one
    await send({ t: "ui_sessions", count: 2, controller: 999 });
    await desk.page.waitFor(() => document.querySelector("[data-session-banner]") !== null, { what: "the view-only banner" });
    const view = await banner();
    assert.equal(view.controller, null, "only one of the two states at a time");
    assert.ok(view.viewOnly.text.startsWith(VIEW_ONLY_BANNER), `one plain sentence, then the button: ${view.viewOnly.text}`);
    assert.equal(VIEW_ONLY_BANNER, "View-only: another KERF window has control. You can watch, cancel and close here; new orders are blocked.");
    assert.deepEqual(view.viewOnly.buttons.map((b) => b.text), ["Take Control Here"], "exactly one button");
    assert.equal(view.viewOnly.role, "alert");
    assert.ok(view.viewOnly.glyphs >= 1, "with its lock");
    assert.ok(isAmber(view.viewOnly.buttons[0].bg), `the button is the amber one: ${view.viewOnly.buttons[0].bg}`);
    assert.ok(isAmberText(view.viewOnly.color), `a prominent amber banner, its text in the amber family: ${view.viewOnly.color}`);
    assert.ok(isAmber(view.viewOnly.border), `with an amber edge: ${view.viewOnly.border}`);
    assert.deepEqual([view.viewOnly.underHeader, view.viewOnly.wide, view.viewOnly.inWindow, view.headerChips, view.scroll], [true, true, true, 0, 0], "across the window, under the header, nothing in the header");
    assert.ok(view.viewOnly.height <= 48, `a banner, not a block: ${view.viewOnly.height} px`);
    await shot(`banner-viewonly-${at}`);
    const viewRows = await desk.page.evaluate(measureContrast, "[data-session-banner], [data-session-banner] *");
    assert.ok(viewRows.length >= 2, "the banner's texts were measured");
    assert.deepEqual(shortOfAA(viewRows).map((row) => JSON.stringify(row)), [], `${at}: the banner is readable`);
    await desk.probe(`the view-only window at ${at}`);

    // Take Control Here: one request, the button says so while it is out
    await holdTakeover();
    await desk.page.click(() => document.querySelector("[data-take-control]"));
    await desk.page.waitFor(() => window.__takeovers.length === 1, { what: "the takeover request" });
    const busy = (await banner()).viewOnly.buttons[0];
    assert.deepEqual([busy.text, busy.disabled], [TAKING_CONTROL, true], "busy, and it takes no second press");
    assert.equal(TAKING_CONTROL, "Taking control…");
    const taken = await desk.page.evaluate(() => window.__takeovers);
    assert.equal(taken.length, 1, "one request");
    assert.equal(typeof taken[0].connection, "number", "naming this window");
    await desk.page.evaluate(() => window.__release(true));
    await desk.page.waitFor(() => { const b = document.querySelector("[data-take-control]"); return b && !b.disabled; }, { what: "the button back" });
    // the core says this window controls: the banner goes, the quiet note takes its place
    await send({ t: "ui_sessions", count: 2, controller: taken[0].connection });
    await desk.page.waitFor(() => document.querySelector("[data-session-note]") !== null && document.querySelector("[data-session-banner]") === null, { what: "the controller's note instead of the banner" });
    const note = (await banner()).controller;
    assert.equal(note.text, controllerNote(2));
    assert.equal(note.text, "This window has control · 1 other KERF window is open in view-only mode.");
    assert.deepEqual(note.buttons, [], "no button");
    assert.ok(note.glyphs >= 1, "an eye");
    assert.equal(isAmber(note.color) || isAmber(note.border) || isAmber(note.bg), false, `not amber: ${note.color} ${note.bg} ${note.border}`);
    // level-2 text (#b6bbc1) on the graphite of the inset, small
    assert.equal(note.color, "rgb(182, 187, 193)", "level-2 text");
    assert.ok(note.height <= 30, `small: ${note.height} px`);
    assert.ok(note.underHeader && note.inWindow);
    await shot(`banner-controller-${at}`);
    const noteRows = await desk.page.evaluate(measureContrast, "[data-session-note], [data-session-note] *");
    assert.ok(noteRows.length >= 1);
    assert.deepEqual(shortOfAA(noteRows).map((row) => JSON.stringify(row)), [], `${at}: the note is readable`);
    await desk.probe(`the window that holds the control at ${at}`);
    // three windows: the count follows
    await send({ t: "ui_sessions", count: 3, controller: taken[0].connection });
    await desk.page.waitFor(() => /2 other KERF windows are open/.test(document.querySelector("[data-session-note]")?.innerText ?? ""), { what: "the plural" });
    // the others close: nothing again
    await send({ t: "ui_sessions", count: 1, controller: taken[0].connection });
    await desk.page.waitFor(() => document.querySelector("[data-session-note]") === null, { what: "the note gone" });
    assert.deepEqual(errors(), []);
  });

  test(`${at}: a takeover the core refuses is a toast, the banner stays and the button is back`, { skip }, async () => {
    await desk.open({ width, height, labs: false });
    await desk.run(6);
    await send({ t: "ui_sessions", count: 2, controller: 999 });
    await desk.page.waitFor(() => document.querySelector("[data-session-banner]") !== null, { what: "the view-only banner" });
    await holdTakeover();
    await desk.page.click(() => document.querySelector("[data-take-control]"));
    await desk.page.waitFor(() => window.__takeovers.length === 1, { what: "the request" });
    await desk.page.evaluate(() => window.__release(false));
    await desk.page.waitFor(() => /the other window did not let go/.test([...document.querySelectorAll('[role="status"] > div')].map((t) => t.innerText).join(" ")), { what: "the toast with the core's words" });
    // the toast comes first, then the button is let go
    await desk.page.waitFor(() => { const b = document.querySelector("[data-take-control]"); return b && !b.disabled; }, { what: "the button back" });
    const after = await banner();
    assert.ok(after.viewOnly, "the banner stays: this window is still view-only");
    assert.deepEqual(after.viewOnly.buttons.map((b) => [b.text, b.disabled]), [["Take Control Here", false]], "and the button is back");
    assert.equal(await desk.page.evaluate(() => window.__takeovers.length), 1, "one request, not a retry");
    await shot(`banner-viewonly-refused-${at}`);
    await desk.probe(`the refused takeover at ${at}`);
    // the page ignores the console noise of a refused request it has told in a toast, and nothing else
    assert.deepEqual(errors().filter((e) => !/api\/ui\/takeover|500/.test(e)), []);
  });
}

test("the sandbox and an older core say nothing of windows: no banner, no note, whatever the size", { skip }, async () => {
  await desk.open({ width: 1280, height: 720, labs: false });
  await desk.run(8);
  assert.deepEqual(await banner(), { viewOnly: null, controller: null, headerChips: 0, scroll: 0 });
  await desk.probe("the plain desk");
});
