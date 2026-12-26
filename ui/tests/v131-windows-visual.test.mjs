// v1.3.1, the windows of the desk, in a real browser on the simulated core. Every panel of the new desk has its head all the time (36 px:
// the panel's own controls, "?", a window of its own, the whole screen, hide) and never two rows on top; a panel is hidden by its cross or
// in the Panels menu, its neighbours take its room, and "... panel hidden · Undo" puts it back; a panel that goes to a window of its own
// leaves no placeholder, and comes back to the same place at the same size; the boundary between two panels is dragged with the mouse and
// moved with the keys, and shows a handle under the pointer; the website's demo keeps the window button in its place, pale, with the reason.
//
// A window is not opened here: `window.open` is replaced by one that gives back a window that can be asked and closed, which is all the
// desk's side of a pop-out needs (the window's own side is tests/popout-visual.test.mjs).
//
// KERF_SHOTS=<folder> saves screenshots. Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { skip, sleep, startDesk } from "./desk-page.mjs";
import { flatPressables } from "./pressables.mjs";
import { decodePng } from "./v123-png.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v131-windows");
});

after(async () => {
  await desk?.stop();
});

const SHOTS = process.env.KERF_SHOTS ? path.resolve(process.env.KERF_SHOTS) : null;
const shot = async (name) => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await desk.page.screenshot(path.join(SHOTS, `${name}.png`));
};

// the chart's card of gestures was seen: it is a one-time card, not part of the idle screen
const SEEN = { "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { chart: { v: 1, hint_seen: true } } }) };
const wait = (code, what, args = []) => desk.page.waitFor(code, { what, args });
const errors = () => desk.page.errors.slice();

/**
 * The new desk on TRADING. `real`: the page takes the desk for kerf.exe or a desk in a browser (a pop-out is allowed), with a `window.open`
 * that opens nothing; `native`: the desk says it is shown in its own window; `stored`: what the browser kept from the last visit;
 * `alive`: the names of the windows that are still there and answer the desk's ping.
 */
async function open(options = {}) {
  const { real = true, native = false, stored = {}, alive = [], ...rest } = options;
  await desk.open({ width: 1440, height: 900, desk: "modes", labs: false, prefs: { ...SEEN, ...stored }, ...rest });
  await desk.page.evaluate(
    (names, shownNative) => {
      window.__opened = [];
      window.open = (url, name, features) => {
        const fake = { closed: false, close() { this.closed = true; }, url: String(url), name: String(name), features: String(features) };
        window.__opened.push(fake);
        return fake;
      };
      // the windows that are still there: they answer the ping of a desk that has just started, as components/Popout.tsx does
      const port = location.port.replace(/[^0-9]/g, "") || "0";
      window.__windows = new BroadcastChannel(`kerf-pop-${port}`);
      window.__windows.onmessage = (event) => {
        if (event.data?.kind === "ping") for (const name of names) window.__windows.postMessage({ kind: "alive", name });
      };
      if (shownNative) {
        const box = window.__KERF_SANDBOX__;
        const was = box.mangle;
        box.mangle = (message) => {
          const out = was ? was(message) : message;
          return out.t === "hello" ? { ...out, window: { ...(out.window ?? {}), shown: "native" } } : out;
        };
      }
    },
    alive,
    native,
  );
  if (real) await desk.asRealDesk();
  await desk.run(6);
  await desk.settled();
  await wait(() => document.querySelectorAll("[data-ws-frame]").length >= 1, "the panels of TRADING");
}

/** The panels on screen: id -> the head it has and its rectangle, whole pixels. */
const frames = () =>
  desk.page.evaluate(() =>
    Object.fromEntries(
      [...document.querySelectorAll("[data-ws-frame]")]
        .filter((frame) => frame.style.display !== "none")
        .map((frame) => {
          const box = frame.getBoundingClientRect();
          return [frame.dataset.panelId, { head: frame.dataset.wsHead, x: Math.round(box.x), y: Math.round(box.y), w: Math.round(box.width), h: Math.round(box.height) }];
        }),
    ),
  );

/** What the panels cover of the workspace, as a share: 1 less the gaps between them. */
const covered = () =>
  desk.page.evaluate(() => {
    const area = document.querySelector("[data-workspace]").getBoundingClientRect();
    const sum = [...document.querySelectorAll("[data-ws-frame]")].filter((frame) => frame.style.display !== "none").reduce((total, frame) => total + frame.getBoundingClientRect().width * frame.getBoundingClientRect().height, 0);
    return sum / (area.width * area.height);
  });

const press = (selector) => desk.page.click((s) => document.querySelector(s), selector);
const mouse = (type, x, y, clickCount = 1) => desk.page.cdp("Input.dispatchMouseEvent", { type, x, y, button: type === "mouseMoved" ? "none" : "left", buttons: type === "mousePressed" ? 1 : 0, clickCount });
const key = (name, code, vk) => desk.chord(name, code, 0, vk);

/** A point of a panel's head that is on none of its controls: where a person takes the panel by. */
const headSpot = (id) =>
  desk.page.evaluate((panel) => {
    const frame = document.querySelector(`[data-ws-frame][data-panel-id="${panel}"]`);
    const box = frame.getBoundingClientRect();
    const y = box.top + 18;
    const controls = "button, a, input, select, textarea, label, summary, [role=tab], [role=button], [role=switch], [role=menuitem], [role=slider], [data-no-drag]";
    for (let x = box.right - 130; x > box.left + 8; x -= 6) {
      const under = document.elementFromPoint(x, y);
      if (under && frame.contains(under) && !under.closest(controls)) return { x, y };
    }
    return null;
  }, id);

test("every panel of TRADING has a head of 36 px with the three window buttons, and none has two rows on top, at 1280, 1440 and 1920", { skip }, async () => {
  for (const [width, height] of [[1280, 720], [1440, 900], [1920, 1080]]) {
    await open({ width, height });
    const heads = await desk.page.evaluate(() =>
      [...document.querySelectorAll("[data-ws-frame]")].map((frame) => {
        const box = frame.getBoundingClientRect();
        const cluster = frame.querySelector("[data-ws-head-buttons]");
        const at = cluster?.getBoundingClientRect();
        const buttons = [...(cluster?.querySelectorAll("button[data-ws-btn]") ?? [])];
        // the row the buttons stand in: the frame's own head, or the panel's own top row
        // (part V has moved the rows of the chart, the book and the strip into the head: one left in the body would be a second row)
        const own = frame.querySelector("[data-ws-body] [data-chart-strip], [data-ws-body] [data-book-head], [data-ws-body] [data-bottom-tabs], [data-ws-body] [data-ticket-market]");
        const head = frame.querySelector(":scope > [data-panel-head]");
        // a button of the head is over no other control of the panel
        const others = [...frame.querySelectorAll("button, [role=tab], input, select")].filter((element) => !cluster?.contains(element) && element.getClientRects().length > 0);
        const hit = buttons.flatMap((button) => {
          const a = button.getBoundingClientRect();
          return others.filter((other) => {
            const b = other.getBoundingClientRect();
            return Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1;
          }).map((other) => `${button.dataset.wsBtn} over ${(other.getAttribute("aria-label") ?? other.textContent ?? "").trim().slice(0, 24)}`);
        });
        return {
          id: frame.dataset.panelId,
          kind: frame.dataset.wsHead,
          names: buttons.map((button) => button.dataset.wsBtn).join(","),
          labels: buttons.map((button) => button.getAttribute("aria-label")).join(" | "),
          inside: at ? at.right <= box.right + 0.5 && at.top >= box.top - 0.5 && at.left >= box.left : false,
          fromTop: at ? Math.round(at.top - box.top) : -1,
          clusterHeight: at ? Math.round(at.height) : 0,
          rows: (head ? 1 : 0) + (own ? 1 : 0),
          headHeight: head ? Math.round(head.getBoundingClientRect().height) : own ? Math.round(own.getBoundingClientRect().height) : 0,
          hit,
          // the frame of a panel of the new desk is the stylesheet's outline on the panel's own edge (src/index.css, `[data-ws-lean]`)
          border: ((style) => (style.outlineStyle === "solid" && !/rgba\(.*, 0\)$/.test(style.outlineColor) ? parseFloat(style.outlineWidth) : 0))(getComputedStyle(frame)),
        };
      }),
    );
    assert.deepEqual(heads.map((head) => head.id).sort(), ["chart", "dom", "order", "positions"], `${width}: the panels`);
    for (const head of heads) {
      const where = `${width}x${height} ${head.id}`;
      assert.equal(head.names, "pop,maximise,close", `${where}: a window of its own, the whole screen, hide`);
      assert.match(head.labels, /^Pop out .+ \| Maximise .+ \| Hide .+$/, `${where}: the buttons say what they do, and hide says Hide`);
      assert.equal(head.inside, true, `${where}: the buttons are inside the panel`);
      // (3 px of page and the line of the frame are inside the box of the panel: src/index.css)
      assert.ok(head.fromTop <= 4, `${where}: at the top (${head.fromTop} px down)`);
      assert.equal(head.rows, 1, `${where}: one row on top, not two`);
      assert.ok(head.headHeight >= 35 && head.headHeight <= 37, `${where}: the head is ${head.headHeight} px`);
      assert.deepEqual(head.hit, [], `${where}: no button of the head lies over another control`);
      assert.ok(head.border >= 1, `${where}: the panel has its frame`);
    }
    // the ticket's head says the panel's name, and the market is said once, in the market's strip
    assert.equal(await desk.page.evaluate(() => document.querySelector('[data-panel-kind="order"] [data-panel-head-title]')?.textContent.trim()), "Order", `${width}: the ticket's head says Order`);
    assert.equal(await desk.text('[data-panel-kind="order"] [data-ticket-market]'), "", `${width}: the ticket does not repeat the desk's market`);
    assert.match(await desk.text("[data-market-strip] [data-desk-market]"), /^HYPE/, `${width}: the market's strip names it`);
    // the bar fits and its ends are in sight (the gear of Setup, the "..." menu); Layout and Panels stand at the right end of the market's strip
    const bar = await desk.page.evaluate(() => {
      const bar = document.querySelector("[data-desk-bar]");
      const strip = document.querySelector("[data-market-strip]");
      const seen = (root, selector) => {
        const box = root?.querySelector(selector)?.getBoundingClientRect();
        return box ? box.right <= innerWidth + 0.5 && box.width > 0 : false;
      };
      const stripBox = strip.getBoundingClientRect();
      const panels = strip.querySelector("[data-desk-panels-menu]").getBoundingClientRect();
      return { wide: bar.scrollWidth - bar.clientWidth, more: seen(bar, "[data-desk-more]"), flatten: seen(bar, "[data-kill-switches] .btn-sell"), panels: seen(strip, "[data-desk-panels-menu]"), layout: seen(strip, "[data-desk-layout-menu]"), inside: panels.right <= stripBox.right && panels.top >= stripBox.top && panels.bottom <= stripBox.bottom, word: strip.querySelector("[data-desk-panels-menu]").innerText.trim() };
    });
    assert.ok(bar.wide <= 0, `${width}: the bar fits (${bar.wide} px over)`);
    assert.deepEqual({ more: bar.more, panels: bar.panels, layout: bar.layout, flatten: bar.flatten, inside: bar.inside }, { more: true, panels: true, layout: true, flatten: true, inside: true }, `${width}: the bar's ends and the strip's buttons are in sight`);
    assert.equal(bar.word, "Panels", `${width}: the button says Panels`);
    await shot(`heads-${width}x${height}`);
  }
  assert.deepEqual(errors(), []);
});

test("the frame of a panel is seen on all four sides: the head and the body do not cover it, and the panel in use has the lighter one for a person who walks the desk by keys", { skip }, async () => {
  await desk.open({ width: 1440, height: 900, desk: "modes", labs: false, prefs: SEEN });
  await desk.asRealDesk();
  await desk.run(6);
  await desk.dismissToasts();
  // the ticket is the panel in use. A press of the mouse says so without another frame (owner 23.12); a key of the walk lights it up
  await desk.page.click(() => document.querySelector('[data-ws-frame][data-panel-id="order"] [data-panel-head-title]'));
  const colors = await desk.page.evaluate(() => [...document.querySelectorAll("[data-ws-frame][data-ws-lean]")].map((frame) => getComputedStyle(frame).outlineColor));
  assert.equal(new Set(colors).size, 1, "after a press of the mouse every panel has the same frame");
  await desk.key("ArrowDown");
  // the pointer goes to the middle of the chart: no tooltip of a head stands over an edge
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: 400, y: 380 });
  await sleep(400);
  const frames = await desk.page.evaluate(() =>
    [...document.querySelectorAll("[data-ws-frame][data-ws-lean]")]
      .filter((frame) => frame.style.display !== "none")
      .map((frame) => {
        const box = frame.getBoundingClientRect();
        const style = getComputedStyle(frame);
        const line = frame.querySelector(":scope > [data-ws-frame-line]");
        return {
          id: frame.dataset.panelId,
          box: [Math.round(box.left), Math.round(box.top), Math.round(box.right), Math.round(box.bottom)],
          // 3 px of page are inside the box (src/index.css): the frame is the first pixel after them
          air: parseFloat(style.borderTopWidth),
          color: style.outlineColor.match(/\d+/g).slice(0, 3).map(Number),
          line: line ? { color: getComputedStyle(line).outlineColor, style: getComputedStyle(line).outlineStyle, width: getComputedStyle(line).outlineWidth, events: getComputedStyle(line).pointerEvents } : null,
          focused: frame.hasAttribute("data-ws-focused"),
        };
      }),
  );
  assert.deepEqual(frames.map((frame) => frame.id).sort(), ["chart", "dom", "order", "positions"]);
  assert.deepEqual(frames.filter((frame) => frame.focused).map((frame) => frame.id), ["order"], "the ticket is the panel in use");
  const picture = decodePng(Buffer.from((await desk.page.cdp("Page.captureScreenshot", { format: "png" })).data, "base64"));
  const at = (x, y) => [...picture.data.subarray((y * picture.width + x) * 4, (y * picture.width + x) * 4 + 3)];
  const near = (a, b) => a.every((value, i) => Math.abs(value - b[i]) <= 6);
  const [plain, lit] = [frames.find((frame) => !frame.focused).color, frames.find((frame) => frame.focused).color];
  assert.ok(!near(plain, lit), `the frame of the panel in use is another colour (${lit}) than the others' (${plain})`);
  for (const frame of frames) {
    const [left, top, right, bottom] = frame.box;
    assert.equal(frame.air, 3, `${frame.id}: 3 px of page inside the box`);
    assert.ok(frame.line, `${frame.id}: the line that draws the frame over the panel's own layers`);
    assert.deepEqual([frame.line.style, frame.line.width, frame.line.events], ["solid", "1px", "none"], `${frame.id}: the line is the outline's, and takes no click`);
    // three points on every side, away from the corners: the first pixel inside the 3 px of page
    const spots = {
      top: [0.25, 0.5, 0.75].map((share) => [Math.round(left + (right - left) * share), top + frame.air]),
      bottom: [0.25, 0.5, 0.75].map((share) => [Math.round(left + (right - left) * share), bottom - frame.air - 1]),
      left: [0.25, 0.5, 0.75].map((share) => [left + frame.air, Math.round(top + (bottom - top) * share)]),
      right: [0.25, 0.5, 0.75].map((share) => [right - frame.air - 1, Math.round(top + (bottom - top) * share)]),
    };
    for (const [side, points] of Object.entries(spots)) {
      const seen = points.map(([x, y]) => at(x, y));
      assert.ok(seen.every((pixel) => near(pixel, frame.color)), `${frame.id}: the frame is seen on its ${side} side (${JSON.stringify(seen)} for ${frame.color})`);
      // and it is one pixel: the next one inward is the panel, not a second line
      const inward = points.map(([x, y]) => at(x + (side === "left" ? 1 : side === "right" ? -1 : 0), y + (side === "top" ? 1 : side === "bottom" ? -1 : 0)));
      assert.ok(inward.some((pixel) => !near(pixel, frame.color)), `${frame.id}: one line on the ${side} side, not two`);
    }
  }
  assert.deepEqual(errors(), []);
});

test("the cross of a head hides the panel: its neighbours take the room, the words say the panel is hidden, Undo puts it back where it was", { skip }, async () => {
  await open();
  const before = await frames();
  const full = await covered();
  await press('[data-ws-frame][data-panel-id="dom"] [data-ws-btn="close"]');
  await wait(() => document.querySelector('[data-ws-frame][data-panel-id="dom"]') === null, "the book to leave");
  const without = await frames();
  assert.deepEqual(Object.keys(without).sort(), ["chart", "order", "positions"]);
  assert.ok(without.chart.w > before.chart.w + 100, `the chart took the book's room: ${before.chart.w} -> ${without.chart.w}`);
  assert.ok(Math.abs((await covered()) - full) < 0.01, "no hole is left where the panel was");
  const note = await desk.page.evaluate(() => document.querySelector("[data-ws-hidden-note]")?.textContent ?? "");
  assert.match(note, /^Order book panel hidden\s*Undo$/, `the note: ${note}`);
  assert.doesNotMatch(note, /clos/i, "a panel is hidden, a position is closed: the note never says closed");
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-ws-hidden-note]").getAttribute("role")), "status");
  await shot("hidden-note");
  await press("[data-ws-undo]");
  await wait(() => document.querySelector('[data-ws-frame][data-panel-id="dom"]') !== null, "the book back");
  assert.deepEqual(await frames(), before, "every panel where it was, at its size");
  assert.equal(await desk.exists("[data-ws-hidden-note]"), false, "the note is gone with its Undo");
  // nothing left the desk for the exchange: hiding a panel sends nothing
  assert.deepEqual(await desk.page.evaluate(() => window.__KERF_SANDBOX__.requests.filter((r) => /order|cancel|flatten|close/.test(r.path)).map((r) => r.path)), []);
  assert.deepEqual(errors(), []);
});

test("the last panel of the desk cannot be hidden, by its cross or in the menu", { skip }, async () => {
  await open();
  for (const id of ["dom", "positions", "order"]) {
    await press(`[data-ws-frame][data-panel-id="${id}"] [data-ws-btn="close"]`);
    await wait((panel) => document.querySelector(`[data-ws-frame][data-panel-id="${panel}"]`) === null, `${id} to leave`, [id]);
    // for 400 ms after a panel is hidden by its cross no cross is taken (the second click of a double click): the next one is a press of its own
    await sleep(450);
  }
  const last = await desk.page.evaluate(() => {
    const button = document.querySelector('[data-ws-frame][data-panel-id="chart"] [data-ws-btn="close"]');
    return { disabled: button.disabled, title: button.title, panels: document.querySelectorAll("[data-ws-frame]").length };
  });
  assert.deepEqual(last, { disabled: true, title: "The last panel stays: a desk is never empty", panels: 1 });
  await press("[data-desk-panels-menu]");
  await wait(() => document.querySelector('[data-desk-menu="panels"]') !== null, "the Panels menu");
  assert.equal(await desk.page.evaluate(() => document.querySelector('[data-panels-here="chart"]').disabled), true, "the menu does not hide it either");
  // Reset this layout brings the four back
  await press("[data-panels-reset]");
  await wait(() => document.querySelectorAll("[data-ws-frame]").length === 4, "the layout as it was applied");
  assert.deepEqual(Object.keys(await frames()).sort(), ["chart", "dom", "order", "positions"]);
  assert.deepEqual(errors(), []);
});

test("the Panels menu: what is on the desk with a tick, what is in a window with put back, every other panel, and the two commands", { skip }, async () => {
  await open();
  assert.equal(await desk.count("[data-market-strip] [data-desk-panels-menu]"), 1, "Panels stands in the market's strip");
  const beside = await desk.page.evaluate(() => {
    const layout = document.querySelector("[data-desk-layout-menu]").getBoundingClientRect();
    const panels = document.querySelector("[data-desk-panels-menu]").getBoundingClientRect();
    return Math.round(panels.left - layout.right);
  });
  assert.ok(beside >= 0 && beside <= 16, `next to the layout's button (${beside} px)`);
  await press("[data-desk-panels-menu]");
  await wait(() => document.querySelector('[data-desk-menu="panels"]') !== null, "the Panels menu");
  const menu = () =>
    desk.page.evaluate(() => ({
      here: [...document.querySelectorAll("[data-panels-here]")].map((row) => `${row.dataset.panelsHere}:${row.getAttribute("aria-checked")}`),
      out: [...document.querySelectorAll("[data-panels-out]")].map((row) => row.dataset.panelsOut),
      add: [...document.querySelectorAll("[data-panels-add]")].map((row) => row.dataset.panelsAdd),
      allBack: document.querySelector("[data-panels-all-back]")?.disabled ?? null,
      reset: document.querySelector("[data-panels-reset]") !== null,
      inside: (() => {
        const box = document.querySelector('[data-desk-menu="panels"]').getBoundingClientRect();
        return box.right <= innerWidth && box.bottom <= innerHeight && box.left >= 0;
      })(),
    }));
  const first = await menu();
  assert.deepEqual(first.here, ["chart:true", "dom:true", "positions:true", "order:true"]);
  assert.deepEqual(first.out, []);
  assert.ok(first.add.includes("xray") && first.add.includes("analytics") && !first.add.includes("dom"), `what can be added: ${first.add.join(", ")}`);
  assert.equal(first.allBack, true, "nothing is in a window: Put every window back is pale");
  assert.equal(first.reset, true);
  assert.equal(first.inside, true, "the menu is inside the window");
  await shot("panels-menu");
  // a tick hides the panel; the menu stays open and the panel stays in its list, without its tick
  const whole = await frames();
  await press('[data-panels-here="dom"]');
  await wait(() => document.querySelector('[data-ws-frame][data-panel-id="dom"]') === null, "the book to leave");
  await wait(() => document.querySelector('[data-panels-hidden="dom"]') !== null, "the book in the list without its tick");
  assert.deepEqual(await desk.page.evaluate(() => [...document.querySelectorAll("[data-panels-row]")].map((row) => `${row.textContent.trim()}:${row.querySelector("[role=switch]")?.getAttribute("aria-checked")}`)), ["Chart:true", "Positions:true", "Order:true", "Order bookhidden:false"]);
  assert.equal(await desk.exists('[data-panels-add="dom"]'), false, "and not a second time among the ones to add");
  assert.match(await desk.page.evaluate(() => document.querySelector("[data-ws-hidden-note]")?.textContent ?? ""), /^Order book panel hidden/);
  // Esc closes the menu and gives the keyboard back to its button
  await key("Escape", "Escape", 27);
  await wait(() => document.querySelector('[data-desk-menu="panels"]') === null, "the menu closed");
  // the list shows it again: where it was, at its size
  await press("[data-desk-panels-menu]");
  await wait(() => document.querySelector('[data-panels-hidden="dom"]') !== null, "the hidden book in the menu");
  await press('[data-panels-hidden="dom"]');
  await wait(() => document.querySelector('[data-ws-frame][data-panel-id="dom"]') !== null, "the book shown again");
  assert.deepEqual(await frames(), whole, "every panel is where it was");
  assert.equal(await desk.exists("[data-ws-hidden-note]"), false, "the note has nothing to undo");
  assert.equal(await desk.exists('[data-panels-hidden="dom"]'), false);
  // another panel is added from the menu
  await press('[data-panels-add="analytics"]');
  await wait(() => document.querySelector('[data-ws-frame][data-panel-kind="analytics"]') !== null || document.querySelector('[data-ws-tab="analytics"]') !== null, "Analytics added");
  assert.deepEqual(errors(), []);
});

test("a panel in a window of its own leaves no placeholder: its neighbours take the room, the menu puts it back, and it is where it was at its size", { skip }, async () => {
  await open();
  const before = await frames();
  const full = await covered();
  await press('[data-ws-frame][data-panel-id="dom"] [data-ws-btn="pop"]');
  await wait(() => document.querySelector('[data-ws-frame][data-panel-id="dom"]') === null, "the book to leave for its window");
  const opened = await desk.page.evaluate(() => window.__opened.map((w) => ({ url: w.url, name: w.name })));
  assert.equal(opened.length, 1, "one window");
  assert.match(opened[0].url, /[?&]pop=dom&coin=/, `the book's window: ${opened[0].url}`);
  assert.equal(await desk.exists("[data-ws-popped]"), false, "no placeholder");
  const out = await frames();
  assert.deepEqual(Object.keys(out).sort(), ["chart", "order", "positions"]);
  assert.ok(out.chart.w > before.chart.w + 100, `the chart took the book's room: ${before.chart.w} -> ${out.chart.w}`);
  assert.ok(Math.abs((await covered()) - full) < 0.01, "no hole is left");
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-desk-panels-out]")?.textContent.trim()), "1", "the Panels button counts the windows");
  await shot("popped-out");
  // the boundary between the chart and the strip is dragged while the book is away
  const bar = await desk.page.evaluate(() => {
    const dividers = [...document.querySelectorAll("[data-ws-divider]")].filter((d) => d.dataset.dir === "column");
    const box = dividers[0].getBoundingClientRect();
    return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
  });
  await mouse("mousePressed", bar.x, bar.y);
  await mouse("mouseMoved", bar.x, bar.y - 30);
  await mouse("mouseMoved", bar.x, bar.y - 60);
  await mouse("mouseReleased", bar.x, bar.y - 60);
  await wait((h) => Math.round(document.querySelector('[data-ws-frame][data-panel-id="positions"]').getBoundingClientRect().height) > h + 40, "the strip made taller", [out.positions.h]);
  const dragged = await frames();
  // the menu: the book is under "In a window of its own" with put back
  await press("[data-desk-panels-menu]");
  await wait(() => document.querySelector('[data-panels-out="dom"]') !== null, "the book in the menu's list of windows");
  assert.deepEqual(await desk.page.evaluate(() => [...document.querySelectorAll("[data-panels-here]")].map((row) => row.dataset.panelsHere)), ["chart", "positions", "order"]);
  assert.match(await desk.page.evaluate(() => document.querySelector('[data-panels-row="dom"]').textContent), /^Order book\s*in a window of its own\s*Put back$/);
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-panels-all-back]").disabled), false);
  await shot("panels-menu-window");
  await press('[data-panels-out="dom"]');
  await wait(() => document.querySelector('[data-ws-frame][data-panel-id="dom"]') !== null, "the book back on the desk");
  assert.equal(await desk.page.evaluate(() => window.__opened[0].closed), true, "its window was closed");
  const back = await frames();
  assert.equal(back.dom.w, before.dom.w, "the book has the width it had");
  assert.equal(back.dom.x, before.dom.x, "at the place it had");
  assert.equal(back.chart.w, before.chart.w, "and so has the chart beside it");
  assert.equal(back.positions.h, dragged.positions.h, "the strip keeps the height it was dragged to meanwhile");
  assert.equal(await desk.exists("[data-desk-panels-out]"), false);
  // the menu stays open for the next panel; Esc closes it
  assert.equal(await desk.exists('[data-desk-menu="panels"]'), true);
  await key("Escape", "Escape", 27);
  await wait(() => document.querySelector('[data-desk-menu="panels"]') === null, "the menu closed");
  // the window closed by its own cross: the panel comes back the same way
  await press('[data-ws-frame][data-panel-id="order"] [data-ws-btn="pop"]');
  await wait(() => document.querySelector('[data-ws-frame][data-panel-id="order"]') === null, "the ticket to leave");
  await desk.page.evaluate(() => {
    window.__opened[window.__opened.length - 1].closed = true;
  });
  await wait(() => document.querySelector('[data-ws-frame][data-panel-id="order"]') !== null, "the ticket back when its window is closed");
  assert.deepEqual((await frames()).order, back.order);
  assert.deepEqual(errors(), []);
});

test("every panel in a window: the desk says so and one button puts them all back, each where it was", { skip }, async () => {
  await open();
  const before = await frames();
  for (const id of ["dom", "order", "positions", "chart"]) {
    await press(`[data-ws-frame][data-panel-id="${id}"] [data-ws-btn="pop"]`);
    await wait((panel) => document.querySelector(`[data-ws-frame][data-panel-id="${panel}"]`) === null, `${id} to leave`, [id]);
  }
  assert.equal(await desk.page.evaluate(() => window.__opened.length), 4, "the last panel of the desk goes to a window as the others do");
  assert.match(await desk.page.evaluate(() => document.querySelector("[data-ws-all-away]")?.textContent ?? ""), /All 4 panels of this desk are in windows of their own\./);
  await shot("every-panel-away");
  await press("[data-ws-all-back]");
  await wait(() => document.querySelectorAll("[data-ws-frame]").length === 4, "the four panels back");
  assert.deepEqual(await frames(), before);
  assert.equal(await desk.page.evaluate(() => window.__opened.every((w) => w.closed)), true, "the four windows were closed");
  assert.deepEqual(errors(), []);
});

test("a double click on a head fills the screen with the panel and Esc puts it back; the head moves the panel", { skip }, async () => {
  await open();
  const before = await frames();
  for (const id of ["chart", "dom", "order", "positions"]) {
    const spot = await headSpot(id);
    assert.ok(spot, `${id}: its head has a place to take it by`);
    await mouse("mousePressed", spot.x, spot.y, 1);
    await mouse("mouseReleased", spot.x, spot.y, 1);
    await mouse("mousePressed", spot.x, spot.y, 2);
    await mouse("mouseReleased", spot.x, spot.y, 2);
    await wait((panel) => document.querySelector("[data-workspace]").dataset.maximised === panel, `${id} to fill the screen`, [id]);
    const full = await frames();
    assert.deepEqual(Object.keys(full), [id], `${id}: alone on the screen`);
    assert.equal(await desk.page.evaluate((panel) => document.querySelector(`[data-ws-frame][data-panel-id="${panel}"] [data-ws-btn="maximise"]`).getAttribute("aria-pressed"), id), "true");
    await key("Escape", "Escape", 27);
    await wait(() => document.querySelector("[data-workspace]").dataset.maximised === undefined, `${id} back in its place`);
    assert.deepEqual(await frames(), before, `${id}: every panel where it was`);
  }
  // the head moves the panel: the book taken by its head and dropped on the left edge of the screen
  const spot = await headSpot("dom");
  const area = await desk.page.evaluate(() => {
    const box = document.querySelector("[data-workspace]").getBoundingClientRect();
    return { left: box.left, top: box.top, height: box.height };
  });
  await mouse("mousePressed", spot.x, spot.y);
  await mouse("mouseMoved", spot.x - 20, spot.y + 20);
  await mouse("mouseMoved", area.left + 6, area.top + area.height / 2);
  await sleep(60);
  await mouse("mouseMoved", area.left + 5, area.top + area.height / 2);
  await wait(() => document.querySelector("[data-ws-drop]") !== null, "the place it would land drawn");
  await mouse("mouseReleased", area.left + 5, area.top + area.height / 2);
  await wait((x) => Math.round(document.querySelector('[data-ws-frame][data-panel-id="dom"]').getBoundingClientRect().x) < x, "the book at the left edge", [before.chart.x + 20]);
  assert.deepEqual(errors(), []);
});

test("the boundary between two panels shows a handle under the pointer, is dragged with the mouse and moved with the keys", { skip }, async () => {
  await open();
  const before = await frames();
  const bar = await desk.page.evaluate(() => {
    // the boundary between the chart and the book
    const chart = document.querySelector('[data-ws-frame][data-panel-id="chart"]').getBoundingClientRect();
    const divider = [...document.querySelectorAll("[data-ws-divider]")].find((d) => d.dataset.dir === "row" && Math.abs(d.getBoundingClientRect().left - chart.right) < 8);
    const box = divider.getBoundingClientRect();
    divider.dataset.test = "it";
    return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
  });
  const handle = () => desk.page.evaluate(() => Number(getComputedStyle(document.querySelector('[data-test="it"] [data-ws-divider-handle]')).opacity));
  assert.equal(await handle(), 0, "no handle while the pointer is elsewhere");
  await mouse("mouseMoved", bar.x, bar.y);
  await wait(() => Number(getComputedStyle(document.querySelector('[data-test="it"] [data-ws-divider-handle]')).opacity) === 1, "the handle under the pointer");
  assert.equal(await desk.page.evaluate(() => getComputedStyle(document.querySelector('[data-test="it"]')).cursor), "col-resize");
  await shot("divider-handle");
  // the mouse
  await mouse("mousePressed", bar.x, bar.y);
  await mouse("mouseMoved", bar.x - 40, bar.y);
  await mouse("mouseMoved", bar.x - 80, bar.y);
  await mouse("mouseReleased", bar.x - 80, bar.y);
  await wait((w) => Math.round(document.querySelector('[data-ws-frame][data-panel-id="dom"]').getBoundingClientRect().width) >= w + 70, "the book made wider with the mouse", [before.dom.w]);
  const dragged = await frames();
  assert.ok(Math.abs(dragged.chart.w + dragged.dom.w - (before.chart.w + before.dom.w)) <= 1, "the two share what they had");
  assert.deepEqual(dragged.order, before.order, "the ticket is where it was");
  // the keys
  await desk.page.evaluate(() => document.querySelector('[data-test="it"]')?.focus() ?? [...document.querySelectorAll("[data-ws-divider]")].find((d) => d.dataset.dir === "row")?.focus());
  assert.equal(await desk.page.evaluate(() => document.activeElement?.getAttribute("role")), "separator");
  await key("ArrowRight", "ArrowRight", 39);
  await wait((w) => Math.round(document.querySelector('[data-ws-frame][data-panel-id="dom"]').getBoundingClientRect().width) < w - 5, "the boundary moved right with the key", [dragged.dom.w]);
  const keyed = await frames();
  await key("ArrowLeft", "ArrowLeft", 37);
  await wait((w) => Math.round(document.querySelector('[data-ws-frame][data-panel-id="dom"]').getBoundingClientRect().width) > w + 5, "and back left", [keyed.dom.w]);
  assert.deepEqual(errors(), []);
});

test("the demo of the website has no second window: the button stays in its place, pale, and its tooltip says why", { skip }, async () => {
  await open({ real: false });
  const buttons = await desk.page.evaluate(() => [...document.querySelectorAll('[data-ws-frame] [data-ws-btn="pop"]')].map((button) => ({ disabled: button.disabled, title: button.title, shown: button.getClientRects().length > 0 })));
  assert.equal(buttons.length, 4);
  for (const button of buttons) assert.deepEqual(button, { disabled: true, title: "Pop-out windows need the desk (kerf.exe)", shown: true });
  // the other two buttons work in the demo as on the desk
  await press('[data-ws-frame][data-panel-id="dom"] [data-ws-btn="maximise"]');
  await wait(() => document.querySelector("[data-workspace]").dataset.maximised === "dom", "the book over the screen");
  await press('[data-ws-frame][data-panel-id="dom"] [data-ws-btn="maximise"]');
  await wait(() => document.querySelector("[data-workspace]").dataset.maximised === undefined, "the book back");
  assert.equal(await desk.page.evaluate(() => window.__opened.length), 0);
  assert.deepEqual(errors(), []);
});

test("a panel with the frame's head puts its own switch into it: the X-Ray Tape of SCALPER has one row on top, and the switch works there", { skip }, async () => {
  await open();
  await press("[data-desk-layout-menu]");
  await wait(() => document.querySelector('[data-desk-menu="layout"]') !== null, "the layout menu");
  await press('[data-desk-layout-item="scalper"]');
  await wait(() => document.querySelector('[data-ws-frame][data-panel-kind="xray"]') !== null, "SCALPER");
  await desk.run(4);
  await desk.settled();
  const head = () =>
    desk.page.evaluate(() => {
      const frame = document.querySelector('[data-ws-frame][data-panel-kind="xray"]');
      const head = frame.querySelector(":scope > [data-panel-head]");
      const body = frame.querySelector("[data-ws-body]");
      const first = body.querySelector("[data-xray-panel]").firstElementChild;
      return {
        kind: frame.dataset.wsHead,
        height: Math.round(head.getBoundingClientRect().height),
        tab: head.querySelector("[data-ws-tab]")?.textContent.trim(),
        switchInHead: [...head.querySelectorAll("[data-panel-head-slot] button[aria-pressed]")].map((b) => `${b.textContent.trim()}:${b.getAttribute("aria-pressed")}`),
        switchInBody: body.querySelectorAll(".seg-group button[aria-pressed]").length > 0 && first?.querySelector(".seg-group") !== null && first?.matches("[data-dom-extra]") === false,
        help: head.querySelector('button[aria-haspopup="dialog"]') !== null,
        buttons: [...head.querySelectorAll("button[data-ws-btn]")].map((b) => b.dataset.wsBtn).join(","),
        view: body.querySelector("[data-xray-panel]").dataset.xrayPanel,
        cut: head.scrollWidth - head.clientWidth,
      };
    });
  const first = await head();
  assert.equal(first.kind, "frame");
  assert.equal(first.height, 36);
  assert.match(first.tab, /^X-Ray Tape$/i);
  assert.equal(first.switchInHead.length, 2, `the switch is in the head: ${first.switchInHead.join(", ")}`);
  assert.equal(first.switchInBody, false, "and takes no row of the panel");
  assert.equal(first.help, true, 'the head has the panel\'s "?"');
  assert.equal(first.buttons, "pop,maximise,close");
  assert.ok(first.cut <= 0, `nothing of the head is cut (${first.cut} px)`);
  const other = first.view === "tape" ? "X-Ray" : "Tape";
  await desk.page.click((word) => [...document.querySelectorAll('[data-ws-frame][data-panel-kind="xray"] [data-panel-head-slot] button[aria-pressed="false"]')].find((b) => b.textContent.trim() === word), other);
  await wait((was) => document.querySelector('[data-ws-frame][data-panel-kind="xray"] [data-ws-body] [data-xray-panel]').dataset.xrayPanel !== was, "the other view", [first.view]);
  await shot("scalper-xray-head");
  assert.deepEqual(errors(), []);
});

// the windows that were open when the desk was last seen

const WAS_OPEN = JSON.stringify([
  { id: "dom", name: "kerf-pop-dom-HYPE", title: "Order book", request: { panel: "dom", coin: "HYPE" } },
  { id: "order", name: "kerf-pop-panel-order", title: "Order", request: { panel: "panel", kind: "order" } },
]);
const PLACES = JSON.stringify({ "kerf-pop-dom": { x: 40, y: 60, w: 430, h: 700 }, "kerf-pop-dom-HYPE": { x: 40, y: 60, w: 430, h: 700 } });
const storedOpen = () => desk.page.evaluate(() => JSON.parse(localStorage.getItem("kerf.windows.open") || "[]").map((entry) => entry.id));
const onDesk = () => desk.page.evaluate(() => [...document.querySelectorAll("[data-ws-frame]")].filter((frame) => frame.style.display !== "none").map((frame) => frame.dataset.panelId).sort());

test("a desk in a browser opens no window by itself: a start says \"2 windows were open\" and Open opens them where they stood", { skip }, async () => {
  await open({ stored: { "kerf.windows.open": WAS_OPEN, "kerf.windows.places": PLACES } });
  await wait(() => document.querySelector("[data-ws-windows-offer]") !== null, "the offer");
  assert.match(await desk.page.evaluate(() => document.querySelector("[data-ws-windows-offer]").textContent), /^2 windows were open\s*Open\s*Not now$/);
  assert.equal(await desk.page.evaluate(() => window.__opened.length), 0, "no window was opened without a press");
  assert.deepEqual(await onDesk(), ["chart", "dom", "order", "positions"], "the panels are on the desk meanwhile");
  assert.deepEqual(await storedOpen(), ["dom", "order"], "the offer is kept: a reload of the page offers it again");
  await shot("windows-offer");
  // the Panels menu has the same row
  await press("[data-desk-panels-menu]");
  await wait(() => document.querySelector("[data-panels-open-offered]") !== null, "the offer in the Panels menu");
  assert.match(await desk.page.evaluate(() => document.querySelector("[data-panels-offer]").textContent), /^2 windows were open\s*Open\s*Not now$/);
  await shot("windows-offer-menu");
  await key("Escape", "Escape", 27);
  await press("[data-ws-open-windows]");
  await wait(() => document.querySelector("[data-ws-windows-offer]") === null && document.querySelectorAll("[data-ws-frame]").length === 2, "the two panels in their windows");
  const opened = await desk.page.evaluate(() => window.__opened.map((w) => ({ name: w.name, features: w.features, url: w.url.replace(/^.*\?/, "?") })));
  assert.deepEqual(
    opened.map((w) => w.name),
    ["kerf-pop-dom-HYPE", "kerf-pop-panel-order"],
  );
  // the book opens at the place and size it had (one monitor, the corner is on it); the ticket never stood anywhere: the size its panel asks for
  // (a window never asks for more than the screen has: the screen of a browser without a window is a small one)
  const tall = await desk.page.evaluate(() => Math.min(700, screen.availHeight));
  assert.equal(opened[0].features, `popup=yes,width=430,height=${tall},left=40,top=60`);
  assert.match(opened[1].features, /^popup=yes,width=\d+,height=\d+$/);
  assert.match(opened[0].url, /pop=dom&coin=HYPE/);
  assert.deepEqual(await onDesk(), ["chart", "positions"]);
  assert.deepEqual(await storedOpen(), ["dom", "order"]);
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-desk-panels-out]")?.textContent.trim()), "2");
  // put back: nothing is remembered as open
  await press("[data-desk-panels-menu]");
  await wait(() => document.querySelector("[data-panels-all-back]") !== null, "the Panels menu");
  await press("[data-panels-all-back]");
  await wait(() => document.querySelectorAll("[data-ws-frame]").length === 4, "the four panels on the desk");
  assert.deepEqual(await storedOpen(), []);
  assert.deepEqual(errors(), []);
});

test("Not now puts the offer away and the panels stay; with Open my windows at start off nothing is offered", { skip }, async () => {
  await open({ stored: { "kerf.windows.open": WAS_OPEN } });
  await wait(() => document.querySelector("[data-ws-windows-offer]") !== null, "the offer");
  await press("[data-ws-dismiss-windows]");
  await wait(() => document.querySelector("[data-ws-windows-offer]") === null, "the offer put away");
  assert.deepEqual(await storedOpen(), []);
  assert.deepEqual(await onDesk(), ["chart", "dom", "order", "positions"]);
  assert.equal(await desk.page.evaluate(() => window.__opened.length), 0);
  // the choice of the Panels menu: on by default, kept in the browser
  await press("[data-desk-panels-menu]");
  await wait(() => document.querySelector("[data-panels-at-start]") !== null, "the Panels menu");
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-panels-at-start]").getAttribute("aria-checked")), "true");
  assert.match(await desk.page.evaluate(() => document.querySelector("[data-panels-at-start]").textContent), /Open my windows at start/);
  await press("[data-panels-at-start]");
  await wait(() => document.querySelector("[data-panels-at-start]").getAttribute("aria-checked") === "false", "the choice off");
  assert.equal(await desk.stored("kerf.windows.atStart"), "off");
  assert.equal(await desk.exists('[data-desk-menu="panels"]'), true, "the menu stays open: a choice, not a command");
  // a start with the choice off
  await open({ stored: { "kerf.windows.open": WAS_OPEN, "kerf.windows.atStart": "off" } });
  await sleep(1200);
  assert.equal(await desk.exists("[data-ws-windows-offer]"), false, "nothing is offered");
  assert.equal(await desk.page.evaluate(() => window.__opened.length), 0);
  assert.deepEqual(await storedOpen(), [], "and nothing is kept for the next start");
  assert.deepEqual(errors(), []);
});

test("the desk's own window opens the windows that were open by itself, and a window that is still there keeps its panel without being opened twice", { skip }, async () => {
  await open({ native: true, stored: { "kerf.windows.open": WAS_OPEN } });
  await wait(() => window.__opened.length === 2, "the two windows opened at the start");
  assert.deepEqual(await desk.page.evaluate(() => window.__opened.map((w) => w.name)), ["kerf-pop-dom-HYPE", "kerf-pop-panel-order"]);
  assert.equal(await desk.exists("[data-ws-windows-offer]"), false, "nothing to ask");
  assert.deepEqual(await onDesk(), ["chart", "positions"]);
  // the page is loaded again while the book's window is still there: the book is in it, the ticket is offered (a browser)
  await open({ alive: ["kerf-pop-dom-HYPE"], stored: { "kerf.windows.open": WAS_OPEN } });
  await wait(() => document.querySelector('[data-ws-frame][data-panel-id="dom"]') === null, "the book taken as in its window");
  assert.equal(await desk.page.evaluate(() => window.__opened.length), 0, "its window was not opened again");
  assert.match(await desk.page.evaluate(() => document.querySelector("[data-ws-windows-offer]")?.textContent ?? ""), /^1 window was open/);
  assert.deepEqual(await onDesk(), ["chart", "order", "positions"]);
  // the window is closed: it says so, and the book is back
  await desk.page.evaluate(() => window.__windows.postMessage({ kind: "closed", name: "kerf-pop-dom-HYPE" }));
  await wait(() => document.querySelector('[data-ws-frame][data-panel-id="dom"]') !== null, "the book back when its window says it is leaving");
  assert.deepEqual(errors(), []);
});

test("a window in a browser writes down where it stands and how large it is, under its own name and its panel's", { skip }, async () => {
  await desk.open({ width: 520, height: 760, desk: "modes", labs: false, prefs: SEEN, query: "&pop=dom&coin=HYPE", ready: () => document.querySelector("[data-popout]") !== null || document.querySelector("[data-dom-card]") !== null });
  await desk.page.waitFor(() => Object.keys(JSON.parse(localStorage.getItem("kerf.windows.places") || "{}")).length >= 2, { what: "the place written down" });
  const places = await desk.page.evaluate(() => ({ kept: JSON.parse(localStorage.getItem("kerf.windows.places")), now: { x: window.screenX, y: window.screenY, w: window.innerWidth, h: window.innerHeight } }));
  assert.deepEqual(Object.keys(places.kept).sort(), ["kerf-pop-dom", "kerf-pop-dom-HYPE"]);
  assert.deepEqual(places.kept["kerf-pop-dom-HYPE"], places.now);
  assert.deepEqual(places.kept["kerf-pop-dom"], places.now);
  assert.deepEqual(errors(), []);
});

// What is pressed is seen (owner 23.12): the check is the shared one of the look (tests/pressables.mjs): every pressable thing in the scope has a
// surface or a border of its own, or stands in a place that says it for it (a group of rows with its controls, a track of segments, a row of tabs).
const bare = (scope) => desk.page.evaluate(flatPressables, scope);

test("what is pressed is seen: every control of the Panels and Layout menus, their two buttons and the window buttons of every head is a surface or has a border", { skip }, async () => {
  await open();
  // the two buttons of the market's line and the window buttons of every head
  assert.deepEqual((await bare("[data-market-strip]")).filter((line) => /Layout|Panels/.test(line)), []);
  assert.deepEqual((await bare("[data-workspace]")).filter((line) => /\.ws-btn/.test(line)), []);
  assert.deepEqual(await desk.page.evaluate(() => [...document.querySelectorAll("[data-ws-btn]")].filter((b) => b.getBoundingClientRect().width > 0 && getComputedStyle(b).backgroundColor === "rgba(0, 0, 0, 0)").map((b) => b.getAttribute("aria-label"))), [], "every window button has a surface");
  // the Layout menu first: the desk is as its layout made it
  await desk.page.click(() => document.querySelector("[data-desk-layout-menu]"));
  await wait(() => document.querySelector('[data-desk-menu="layout"]') !== null, "the Layout menu");
  assert.deepEqual(await bare('[data-desk-menu="layout"]'), []);
  // the layout on screen is seen without reading: a green frame and "On now"; the others say "Use"
  const cards = await desk.page.evaluate(() => {
    const bid = getComputedStyle(document.documentElement).getPropertyValue("--k-bid").trim().replace(/\s+/g, "");
    return [...document.querySelectorAll("[data-desk-layout-item]")].map((card) => ({ id: card.dataset.deskLayoutItem, on: card.getAttribute("aria-checked") === "true", green: getComputedStyle(card).borderTopColor.replace(/\s+/g, "") === `rgb(${bid})`, word: card.querySelector("[data-layout-on]") ? "On now" : card.textContent.trim().slice(-3) }));
  });
  assert.deepEqual(cards.filter((c) => c.on).map((c) => [c.id, c.green, c.word]), [["standard", true, "On now"]]);
  assert.ok(cards.filter((c) => !c.on).every((c) => !c.green && c.word === "Use"), JSON.stringify(cards));
  assert.equal(await desk.count('[data-desk-menu="layout"] [data-desk-add-panel]'), 0, "Add panel is the Panels menu's");
  await shot("clear-layout-menu");
  await desk.key("Escape");
  // the Panels menu with its three kinds of row: on the desk, hidden, in a window
  await desk.page.click(() => document.querySelector("[data-desk-panels-menu]"));
  await wait(() => document.querySelector('[data-desk-menu="panels"]') !== null, "the Panels menu");
  await desk.page.click(() => document.querySelector('[data-panels-here="dom"]'));
  await wait(() => document.querySelector('[data-panels-hidden="dom"]') !== null, "the book hidden");
  await desk.page.click(() => document.querySelector('[data-panels-pop="positions"]'));
  await wait(() => document.querySelector('[data-panels-out="positions"]') !== null, "Positions in a window");
  assert.deepEqual(await bare('[data-desk-menu="panels"]'), []);
  // inside a group of rows the control at the right says it: a button, or the track of a switch
  const rows = await desk.page.evaluate(() => [...document.querySelectorAll('[data-desk-menu="panels"] .grp-row')].map((row) => [row.dataset.panelsRow ?? "", row.querySelectorAll(".btn").length + row.querySelectorAll(".sw-on, .sw-off").length]));
  assert.ok(rows.length >= 5 && rows.every(([, controls]) => controls >= 1), JSON.stringify(rows));
  // the groups: a bold name with a line to its right, 20 px apart
  const groups = await desk.page.evaluate(() => [...document.querySelectorAll('[data-desk-menu="panels"] [data-kit-group]')].map((group) => ({ name: group.querySelector("[data-kit-title]").textContent, weight: Number(getComputedStyle(group.querySelector("[data-kit-title]")).fontWeight), top: parseFloat(getComputedStyle(group).marginTop) })));
  assert.deepEqual(groups.map((g) => g.name), ["On your desk", "Add a panel", "Windows"]);
  assert.ok(groups.every((g) => g.weight >= 600), "bold");
  assert.deepEqual(groups.map((g) => g.top), [0, 20, 20]);
  await shot("clear-panels-menu");
  assert.deepEqual(errors(), []);
});

test("the gallery Add a panel: its search is a field, every card is a tile with a border and a surface, at 1280, 1440 and 1920; a click on a card still adds the panel", { skip }, async () => {
  for (const [width, height] of [[1440, 900], [1280, 720], [1920, 1080]]) {
    await open({ width, height });
    await desk.page.click(() => document.querySelector("[data-desk-panels-menu]"));
    await wait(() => document.querySelector('[data-desk-menu="panels"] [data-desk-add-panel]') !== null, "the Panels menu");
    await desk.page.click(() => document.querySelector("[data-desk-add-panel]"));
    await wait(() => document.querySelector("[data-panel-gallery]") !== null, "the gallery");
    assert.deepEqual(await bare("[data-panel-gallery]"), [], `${width}x${height}: nothing that is pressed reads as plain text`);
    const seen = await desk.page.evaluate(() => {
      const box = (el) => el.getBoundingClientRect();
      const gallery = document.querySelector("[data-panel-gallery]");
      const cards = [...gallery.querySelectorAll("[data-gallery-card]")];
      const field = gallery.querySelector("[data-gallery-search]").closest("label");
      const style = (el) => getComputedStyle(el);
      return {
        cards: cards.length,
        // a card's surface is not the window's, and its border is a line of its own
        sameSurface: cards.filter((card) => style(card).backgroundColor === style(gallery).backgroundColor).length,
        noBorder: cards.filter((card) => parseFloat(style(card).borderTopWidth) < 1 || style(card).borderTopColor === style(card).backgroundColor || /rgba\(0, 0, 0, 0\)/.test(style(card).borderTopColor)).length,
        fieldHeight: Math.round(box(field).height),
        fieldBorder: parseFloat(style(field).borderTopWidth) >= 1 && !/rgba\(0, 0, 0, 0\)/.test(style(field).borderTopColor),
        inside: cards.every((card) => box(card).left >= box(gallery).left && box(card).right <= box(gallery).right) && box(gallery).right <= window.innerWidth && box(gallery).bottom <= window.innerHeight,
      };
    });
    assert.ok(seen.cards >= 13, `${width}x${height}: the cards are there (${seen.cards})`);
    assert.deepEqual([seen.sameSurface, seen.noBorder], [0, 0], `${width}x${height}: every card has its surface and its border`);
    assert.equal(seen.fieldHeight, 28, `${width}x${height}: the search is as high as a control`);
    assert.ok(seen.fieldBorder, `${width}x${height}: the search has the border of a field`);
    assert.ok(seen.inside, `${width}x${height}: the gallery and its cards are inside the window`);
    // the lime button of a screen is its one main button: the signs of the cards are ordinary, 24 px high, and none is lime
    const signs = await desk.page.evaluate(() => {
      const lime = `rgb(${(getComputedStyle(document.documentElement).getPropertyValue("--k-lime").match(/[\d.]+/g) ?? []).join(", ")})`;
      const all = [...document.querySelectorAll("[data-panel-gallery] [data-gallery-sign]")];
      return {
        words: [...new Set(all.map((sign) => `${sign.dataset.gallerySign}:${sign.textContent.trim()}`))].sort(),
        each: all.length === document.querySelectorAll("[data-gallery-card]").length,
        heights: [...new Set(all.map((sign) => Math.round(sign.getBoundingClientRect().height)))],
        lime: [...document.querySelectorAll("[data-panel-gallery] *")].filter((el) => getComputedStyle(el).backgroundColor === lime).length,
      };
    });
    assert.deepEqual(signs, { words: ["add:+ Add", "open:Open"], each: true, heights: [24], lime: 0 }, `${width}x${height}: ${JSON.stringify(signs)}`);
    if (width === 1440) await shot("gallery-add-a-panel");
    await desk.key("Escape");
    await wait(() => document.querySelector("[data-panel-gallery]") === null, "the gallery closed");
  }
  // a card does what it did: the panel is added and the gallery closes
  await desk.page.click(() => document.querySelector("[data-desk-panels-menu]"));
  await wait(() => document.querySelector('[data-desk-menu="panels"] [data-desk-add-panel]') !== null, "the Panels menu");
  await desk.page.click(() => document.querySelector("[data-desk-add-panel]"));
  await wait(() => document.querySelector('[data-gallery-card="derivs"]') !== null, "the gallery");
  await desk.page.click(() => document.querySelector('[data-gallery-card="derivs"]'));
  await wait(() => document.querySelector("[data-panel-gallery]") === null && document.querySelector('[data-panel-kind="derivs"]') !== null, "Derivatives on the desk");
  assert.deepEqual(errors(), []);
});
