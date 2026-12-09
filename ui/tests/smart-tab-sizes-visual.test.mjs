// The desk's first screen at the window sizes the public demo's Smart Maker & Ladder tab went down at in v1.2.1 (React error #185, "Maximum
// update depth exceeded": 1366x768, 1280x720 and 800x600), and at 1920x1080: the desk of a clean profile and the demo's start (the candles, a Live
// R:R box, the overlays), each from a browser that has never seen the page (the card of the chart's gestures comes up and goes after five seconds).
// No panel may fail and none may have to be put up again. Then the two things that keep it so are broken on purpose: a chart box whose height goes
// back and forth (it took the tab down before v1.2.2) and a panel that stops at an update loop (it is put up again, once).
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one). Run: npm test. The rules by themselves: tests/fit-settle.test.mjs.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, sleep, startDesk } from "./desk-page.mjs";

/** how long a load is watched: past the five seconds of the gestures' card and the growth of the chart's card for the R:R box */
const WATCH_MS = 6500;
const SIZES = [
  [1366, 768],
  [1280, 720],
  [800, 600],
  [1920, 1080],
];
/** the demo's start, as the website's /demo page has it by default */
const DEMO = "wow=1&account=1";

let desk;
before(async () => {
  if (!skip) desk = await startDesk("smart-sizes");
});
after(async () => {
  await desk?.stop();
});

/** What the page shows of its panels: the failed ones by their card, one being put up again, the chosen main tab, the chart. */
const LOOK = `(() => {
  const text = (node) => (node.textContent ?? "").replace(/\\s+/g, " ").trim();
  return {
    failed: [...document.querySelectorAll('[role="alert"]')].map(text).filter((line) => /failed/i.test(line)),
    restarting: [...document.querySelectorAll("[data-panel-restarting]")].map(text),
    tab: text(document.querySelector('[role="tab"][aria-selected="true"]') ?? document.body).slice(0, 40),
    card: document.querySelector("[data-classic-chart]")?.getAttribute("data-classic-chart") ?? null,
    canvas: document.querySelector("[data-classic-chart] [data-chart-fit] canvas") !== null,
    hint: document.querySelector("[data-chart-hint]") !== null,
    panels: document.querySelectorAll(".panel").length,
  };
})()`;

/** Opens the page in a browser that holds nothing of it, at a size, and watches it: every look at it, a quarter of a second apart. */
async function load(width, height, query, watchMs = WATCH_MS) {
  const { page, server } = desk;
  await page.viewport(width, height);
  await page.goto(`${server.url}/no-desk.html`);
  await page.evaluate(() => localStorage.clear());
  page.errors.length = 0;
  page.console.length = 0;
  await page.goto(`${server.url}/?seed=42${query ? `&${query}` : ""}`, { labs: false });
  await page.waitFor(() => document.querySelector("[data-classic-chart]") !== null, { what: "the chart's card of the Smart Maker tab" });
  return watch(watchMs);
}

async function watch(ms) {
  const looks = [];
  const started = Date.now();
  while (Date.now() - started < ms) {
    looks.push(await desk.page.evaluate(LOOK));
    await sleep(250);
  }
  looks.push(await desk.page.evaluate(LOOK));
  return looks;
}

function whole(looks, what) {
  const failed = looks.flatMap((look) => look.failed);
  assert.deepEqual(failed, [], `${what}: no panel failed`);
  assert.deepEqual(looks.flatMap((look) => look.restarting), [], `${what}: no panel had to be put up again`);
  assert.deepEqual(desk.page.errors, [], `${what}: nothing in the console`);
  const last = looks[looks.length - 1];
  assert.match(last.tab, /^Smart Maker & Ladder/, `${what}: the tab on show`);
  return last;
}

/** A load of its own never comes near the limit of the chart's box: the line a box that did not settle leaves in the console is not there. */
function settled(what) {
  const said = desk.page.console.filter((line) => /the room of a chart did not settle/.test(line.text)).map((line) => line.text.slice(0, 160));
  assert.deepEqual(said, [], `${what}: every chart box settled within its few renders`);
}

test("the desk of a clean profile loads whole at 1366x768, 1280x720, 800x600 and 1920x1080", { skip, timeout: 240_000 }, async () => {
  for (const [width, height] of SIZES) {
    const what = `the desk at ${width}x${height}`;
    const last = whole(await load(width, height, "", 3500), what);
    settled(what);
    assert.equal(last.card, "pulse", `${what}: the pulse chart, as a desk opens`);
    assert.ok(last.panels >= 4, `${what}: its panels are drawn (${last.panels})`);
  }
});

test("the demo's start loads whole at the same sizes, through the five seconds of the gestures' card", { skip, timeout: 240_000 }, async () => {
  for (const [width, height] of SIZES) {
    const what = `the demo's start at ${width}x${height}`;
    const looks = await load(width, height, DEMO);
    const last = whole(looks, what);
    settled(what);
    assert.equal(last.card, "candles", `${what}: the candles`);
    assert.ok(last.canvas, `${what}: the chart is drawn`);
    assert.ok(looks.some((look) => look.hint), `${what}: the card of the gestures came up (a first visit)`);
    assert.equal(last.hint, false, `${what}: and went`);
  }
});

/** The chart box answers with a height that goes back and forth by 8 px (a scrollbar that comes and goes), counted in `__FIT_READS__`. */
const BACK_AND_FORTH = `(() => {
  const own = Object.getOwnPropertyDescriptor(Element.prototype, "clientHeight");
  let flip = false;
  window.__FIT_READS__ = 0;
  Object.defineProperty(Element.prototype, "clientHeight", {
    configurable: true,
    get() {
      const value = own.get.call(this);
      if (!this.hasAttribute("data-chart-fit")) return value;
      window.__FIT_READS__ += 1;
      flip = !flip;
      return flip ? value : value - 8;
    },
  });
  window.__FIT_RESTORE__ = () => {
    Object.defineProperty(Element.prototype, "clientHeight", own);
  };
})()`;

test("a chart box whose height goes back and forth costs a few renders and no panel (v1.2.1: React error #185)", { skip, timeout: 120_000 }, async () => {
  for (const [width, height] of SIZES.slice(0, 2)) {
    const what = `a box that does not settle at ${width}x${height}`;
    whole(await load(width, height, DEMO, 1500), what);
    await desk.page.evaluate(BACK_AND_FORTH);
    const looks = await watch(3000);
    const reads = await desk.page.evaluate(() => window.__FIT_READS__);
    await desk.page.evaluate(() => window.__FIT_RESTORE__());
    assert.ok(reads >= 12, `${what}: the box was read while it went back and forth (${reads} times)`);
    const last = whole(looks, what);
    assert.ok(last.canvas, `${what}: the chart is still drawn`);
    const said = desk.page.console.filter((line) => line.type === "warning" && /KERF: the room of a chart did not settle: its box was \d+, \d+, \d+, \d+ px tall within one frame/.test(line.text));
    assert.equal(said.length, 1, `${what}: said once, with the heights: ${JSON.stringify(desk.page.console.filter((line) => line.type === "warning").map((line) => line.text.slice(0, 120)))}`);
  }
});

/** The next reading of the chart box's height stops as React stops an update loop; `always` keeps it so. */
const STOP_AS_A_LOOP = `((always) => {
  const own = Object.getOwnPropertyDescriptor(Element.prototype, "clientHeight");
  window.__LOOP_LEFT__ = always ? Infinity : 1;
  window.__LOOP_THROWN__ = 0;
  Object.defineProperty(Element.prototype, "clientHeight", {
    configurable: true,
    get() {
      if (this.hasAttribute("data-chart-fit") && window.__LOOP_LEFT__ > 0) {
        window.__LOOP_LEFT__ -= 1;
        window.__LOOP_THROWN__ += 1;
        throw new Error("Minified React error #185; visit https://reactjs.org/docs/error-decoder.html?invariant=185 for the full message (made by a test)");
      }
      return own.get.call(this);
    },
  });
  window.__LOOP_RESTORE__ = () => {
    Object.defineProperty(Element.prototype, "clientHeight", own);
  };
})`;

test("a panel that stops at an update loop is put up again once and says so; a second loop leaves its card with a Restart panel button, never an empty place", { skip, timeout: 120_000 }, async () => {
  const [width, height] = SIZES[0];
  whole(await load(width, height, DEMO, 1500), "before the loop");

  // one loop: the tab is back by itself
  await desk.page.evaluate(`${STOP_AS_A_LOOP}(false)`);
  let looks = await watch(2500);
  assert.equal(await desk.page.evaluate(() => window.__LOOP_THROWN__), 1, "the box stopped the panel once");
  assert.deepEqual(looks.flatMap((look) => look.failed), [], "the card of a failed panel never came up");
  let last = looks[looks.length - 1];
  assert.deepEqual(last.restarting, [], "the restart is over");
  assert.ok(last.canvas, "the chart is drawn again");
  assert.match(last.tab, /^Smart Maker & Ladder/);
  const toasts = await desk.page.evaluate(() => document.body.innerText.includes("Smart Maker & Ladder was restarted after a display error. Check its fields before you send an order."));
  assert.ok(toasts, "a toast says what happened");
  assert.ok(desk.page.errors.length >= 1 && desk.page.errors.some((line) => /KERF: the Smart Maker & Ladder panel failed/.test(line)), "the console has the failure");
  assert.ok(desk.page.errors.every((line) => /#185/.test(line)), `and nothing else: ${JSON.stringify(desk.page.errors.map((line) => line.slice(0, 100)))}`);

  // a loop that does not end: one more failure, no second restart, the card with its button
  await desk.page.evaluate(() => {
    window.__LOOP_LEFT__ = Infinity;
  });
  looks = await watch(2000);
  last = looks[looks.length - 1];
  assert.equal(last.failed.length, 1, `the card is up: ${JSON.stringify(last)}`);
  assert.match(last.failed[0], /^Smart Maker & Ladder failed: Minified React error #185/);
  assert.deepEqual(looks.flatMap((look) => look.restarting), [], "it is not put up again a second time");
  // the place of the panel is not empty: the card says what happened and has a restart button of its own
  const card = await desk.page.evaluate(() => {
    const node = document.querySelector('[role="alert"][data-panel-failed]');
    const box = node?.getBoundingClientRect();
    return node ? { state: node.getAttribute("data-panel-failed"), text: node.innerText.replace(/\s+/g, " ").trim(), buttons: [...node.querySelectorAll("button")].map((button) => button.textContent.trim()), width: Math.round(box.width), height: Math.round(box.height) } : null;
  });
  assert.equal(card?.state, "again", `the card of a loop that came back: ${JSON.stringify(card)}`);
  assert.deepEqual(card.buttons, ["Restart panel"]);
  assert.match(card.text, /It was restarted once and stopped again on the same display error\. The rest of the desk works\. Restart the panel, or reload the page\. Restart panel$/i);
  assert.ok(card.width > 200 && card.height >= 64, `the card takes the panel's place (${card.width}x${card.height})`);
  // pressed while the cause is still there, it stops again and the button is there again: never a blank panel
  await desk.page.click(() => document.querySelector('[role="alert"] button[data-panel-restart]'));
  looks = await watch(1500);
  last = looks[looks.length - 1];
  assert.equal(last.failed.length, 1, "it stopped again");
  assert.deepEqual(looks.flatMap((look) => look.restarting), [], "and is not put up again by itself");
  assert.deepEqual(await desk.page.evaluate(() => [...document.querySelectorAll('[role="alert"][data-panel-failed="again"] button')].map((button) => button.textContent.trim())), ["Restart panel"], "the restart button is there again");

  // the person's restart works once the cause is gone
  await desk.page.evaluate(() => window.__LOOP_RESTORE__());
  await desk.page.click(() => [...document.querySelectorAll('[role="alert"] button')].find((button) => button.textContent.trim() === "Restart panel"));
  looks = await watch(1500);
  last = looks[looks.length - 1];
  assert.deepEqual(last.failed, [], "Restart panel brought the tab back");
  assert.ok(last.canvas);
});
