// KERF v1.2.0, brief D item 5: a toast never covers a control of a position or an order.
//   1. the placement itself (src/toast.ts `planToasts`, on numbers alone): the lane is at the top centre under the header; where a keep-out zone (the order
//      entry, the positions panel, CANCEL ALL / FLATTEN ALL) stands in the way it moves sideways to the nearest free span, and where there is none the toasts
//      become a one-line ticker in the header's row (the newest message and a +N counter). Whatever the zones, no toast box meets a zone
//   2. in headless Chrome on the sandbox, at 1280x720, 1440x900 and 1920x1080, in the classic layout, in the default workspace of the window (CLEAN) and in a
//      workspace with ORDER ENTRY docked at the top centre: four toasts of six lines are raised and kept, and then
//        a. the intersection area of every toast box and every button / [role=button] / input / select inside the ORDER ENTRY panel and the POSITIONS panel is 0
//        b. `document.elementFromPoint` at the centre of each of those controls is the control (or a child of it), never a toast
//        c. real clicks on BE, 100% and the ticket's submit button, made with the four toasts on screen, reach the core
//   3. a toast's card takes no pointer events, its Dismiss button is the one thing of it that does, and a toast still leaves by itself
// KERF_SHOTS=<folder> saves a screenshot of each. Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { skip, sleep, startDesk } from "./desk-page.mjs";
import { DISMISS_SIZE, KEEPOUT_GAP, LANE_WIDTH, TICKER_HEIGHT, TICKER_MIN_WIDTH, dismissToast, freeSpans, placeDismiss, planToasts, replaceToast, shownToasts, toast } from "../src/toast.ts";
import { captureWorkspace, presetWorkspace, viewportClass } from "../src/workspaceTree.ts";

// ---- 1. the placement, on numbers

const box = (left, top, right, bottom) => ({ left, top, right, bottom });
const meets = (a, b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
const grown = (b, by = KEEPOUT_GAP) => box(b.left - by, b.top - by, b.right + by, b.bottom + by);
const HEADER = 48;
const header = [box(12, 6, 130, 42), box(150, 6, 420, 42), box(700, 6, 880, 42), box(1000, 6, 1268, 42)];

test("a choice tried over again leaves one toast: the look that stands now; other toasts stay", () => {
  toast("Order sent", "ok");
  for (const name of ["Catppuccin Mocha", "Tokyo Night", "Gruvbox"]) replaceToast("look", `Look: ${name}`, "ok");
  assert.deepEqual(shownToasts().map((x) => x.text), ["Look: Gruvbox", "Order sent"]);
  replaceToast("look", "Look: Gruvbox", "ok");
  assert.equal(shownToasts().length, 2, "the same look again is one toast too");
  for (const x of [...shownToasts()]) dismissToast(x.id);
  replaceToast("look", "Look: KERF", "ok");
  assert.deepEqual(shownToasts().map((x) => x.text), ["Look: KERF"], "after the last one was dismissed by hand");
  for (const x of [...shownToasts()]) dismissToast(x.id);
});

test("nothing in the way: the lane is at the top centre, directly under the header", () => {
  const plan = planToasts({ width: 1920, headerBottom: HEADER, stackHeight: 300, keepouts: [], headerItems: header });
  assert.equal(plan.mode, "lane");
  assert.equal(plan.width, LANE_WIDTH);
  assert.equal(plan.left, (1920 - LANE_WIDTH) / 2);
  assert.equal(plan.top, HEADER + 6);
});

test("a panel at the top centre (an order entry docked there): the lane moves sideways to the free span nearest the centre, and keeps clear of it", () => {
  const order = box(560, 60, 1360, 700);
  const plan = planToasts({ width: 1920, headerBottom: HEADER, stackHeight: 520, keepouts: [order], headerItems: header });
  assert.equal(plan.mode, "lane");
  const lane = box(plan.left, plan.top, plan.left + plan.width, plan.top + 520);
  assert.equal(meets(lane, grown(order)), false, JSON.stringify({ plan, order }));
  // the nearest side: the left span ends at 552, the right one starts at 1368; the centre is 960
  assert.equal(plan.left + plan.width <= order.left - KEEPOUT_GAP + 0.5, true);
  assert.ok(plan.left >= 0);
});

test("a zone below that the stack does not reach is no obstacle; one it reaches into is", () => {
  const bottom = box(343, 506, 1274, 714);
  const short = planToasts({ width: 1280, headerBottom: HEADER, stackHeight: 200, keepouts: [bottom], headerItems: header });
  assert.equal(short.mode, "lane");
  const tall = planToasts({ width: 1280, headerBottom: HEADER, stackHeight: 520, keepouts: [bottom, box(343, 121, 651, 714), box(7, 121, 336, 714)], headerItems: header });
  // the DOM column (left), the order entry and the positions (the whole width, from y 506) leave no free lane of 320 px for 520 px of cards: the ticker
  assert.equal(tall.mode, "ticker");
});

test("no free lane: the ticker stands in the header's own row, in a gap between its items, and covers none of them nor any zone", () => {
  const zones = [box(0, 100, 1280, 700)];
  const plan = planToasts({ width: 1280, headerBottom: HEADER, stackHeight: 500, keepouts: zones, headerItems: header });
  assert.equal(plan.mode, "ticker");
  const ticker = box(plan.left, plan.top, plan.left + plan.width, plan.top + TICKER_HEIGHT);
  assert.ok(plan.width >= TICKER_MIN_WIDTH);
  assert.ok(plan.top + TICKER_HEIGHT <= HEADER, "inside the header's row");
  for (const item of header) assert.equal(meets(ticker, item), false, `the ticker covers a header item: ${JSON.stringify({ ticker, item })}`);
});

test("a header with no gap wide enough: the ticker goes on the line right under it", () => {
  const full = [box(0, 6, 1280, 42)];
  const plan = planToasts({ width: 1280, headerBottom: HEADER, stackHeight: 500, keepouts: [box(0, 100, 1280, 700)], headerItems: full });
  assert.equal(plan.mode, "ticker");
  assert.equal(plan.top, HEADER + 2);
});

test("whatever the zones, the stack or the ticker never meets one (400 random pages)", () => {
  let seed = 7;
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296);
  let lanes = 0;
  let tickers = 0;
  for (let i = 0; i < 400; i += 1) {
    const width = 1100 + Math.floor(rnd() * 900);
    const zones = Array.from({ length: 1 + Math.floor(rnd() * 4) }, () => {
      const left = Math.floor(rnd() * (width - 200));
      const top = HEADER + Math.floor(rnd() * 500);
      return box(left, top, Math.min(width, left + 150 + Math.floor(rnd() * 700)), top + 100 + Math.floor(rnd() * 500));
    });
    const stackHeight = 100 + Math.floor(rnd() * 500);
    const plan = planToasts({ width, headerBottom: HEADER, stackHeight, keepouts: zones, headerItems: header });
    if (plan.mode === "lane") {
      lanes += 1;
      const lane = box(plan.left, plan.top, plan.left + plan.width, plan.top + stackHeight);
      for (const zone of zones) assert.equal(meets(lane, zone), false, `lane over a zone: ${JSON.stringify({ plan, zone, stackHeight })}`);
      assert.ok(plan.left >= 0 && plan.left + plan.width <= width, "inside the window");
    } else {
      tickers += 1;
      const ticker = box(plan.left, plan.top, plan.left + plan.width, plan.top + TICKER_HEIGHT);
      for (const zone of zones) assert.equal(meets(ticker, zone), false, `ticker over a zone: ${JSON.stringify({ plan, zone })}`);
    }
  }
  assert.ok(lanes > 20 && tickers > 20, `both outcomes are exercised: ${lanes} lanes, ${tickers} tickers`);
});

test("the Dismiss button of a card stands in its top right corner, and keeps off every control that lies there; whatever the controls, it never meets one it can avoid", () => {
  const card = { width: LANE_WIDTH, height: 140 };
  const at = { left: 600, top: 80 };
  assert.deepEqual(placeDismiss(card, at, []), { left: LANE_WIDTH - DISMISS_SIZE - 4, top: 4 }, "home: the top right corner");
  // a tab under the corner: the button goes down the right edge
  const tab = box(at.left + 270, at.top, at.left + 330, at.top + 30);
  const moved = placeDismiss(card, at, [tab]);
  assert.notDeepEqual(moved, { left: LANE_WIDTH - DISMISS_SIZE - 4, top: 4 });
  assert.equal(meets(box(at.left + moved.left, at.top + moved.top, at.left + moved.left + DISMISS_SIZE, at.top + moved.top + DISMISS_SIZE), tab), false);
  // a card wholly over a row of tabs has no place that is none's: the answer is null and the lane stands lower (the host's business)
  assert.equal(placeDismiss(card, at, [box(at.left - 50, at.top, at.left + 400, at.top + 39), box(at.left - 50, at.top + 39, at.left + 400, at.top + 140)]), null);
  assert.deepEqual(placeDismiss({ width: LANE_WIDTH, height: 49 }, at, [box(at.left, at.top, at.left + 120, at.top + 40)]), { left: LANE_WIDTH - DISMISS_SIZE - 4, top: 4 }, "controls that are not under the corner do not move it");
  let seed = 11;
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296);
  for (let i = 0; i < 300; i += 1) {
    const controls = Array.from({ length: 1 + Math.floor(rnd() * 6) }, () => {
      const left = at.left + Math.floor(rnd() * 300);
      const top = at.top + Math.floor(rnd() * 120);
      return box(left, top, left + 20 + Math.floor(rnd() * 90), top + 14 + Math.floor(rnd() * 30));
    });
    const spot = placeDismiss(card, at, controls);
    assert.ok(spot, "a free place exists in these cards: the controls cover a small part of 320 x 140");
    const button = box(at.left + spot.left, at.top + spot.top, at.left + spot.left + DISMISS_SIZE, at.top + spot.top + DISMISS_SIZE);
    assert.ok(spot.left >= 0 && spot.top >= 0 && spot.left + DISMISS_SIZE <= card.width && spot.top + DISMISS_SIZE <= card.height, "inside the card");
    for (const control of controls) assert.equal(meets(button, control), false, `the button meets a control: ${JSON.stringify({ spot, control })}`);
  }
});

test("the free spans of a band are what the zones leave, each zone grown by the gap", () => {
  assert.deepEqual(freeSpans([], { top: 50, bottom: 400 }, 1000), [[0, 1000]]);
  assert.deepEqual(freeSpans([box(400, 100, 600, 300)], { top: 50, bottom: 400 }, 1000), [[0, 392], [608, 1000]]);
  assert.deepEqual(freeSpans([box(400, 900, 600, 990)], { top: 50, bottom: 400 }, 1000), [[0, 1000]], "a zone outside the band's rows is none");
  assert.deepEqual(freeSpans([box(0, 100, 1000, 300)], { top: 50, bottom: 400 }, 1000), []);
});

// ---- 2. the page

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v120-toasts");
});

after(async () => {
  await desk?.stop();
});

const SIZES = [
  [1280, 720],
  [1440, 900],
  [1920, 1080],
];
const SHOTS = process.env.KERF_SHOTS ? path.resolve(process.env.KERF_SHOTS) : null;
const shot = async (name) => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await desk.settled();
  await desk.page.screenshot(path.join(SHOTS, `${name}.png`));
};
const errors = () => desk.page.errors.filter((e) => !/favicon/i.test(e));
const GOT_IT = () => desk.page.evaluate(() => document.querySelectorAll("button").forEach((b) => /^got it$/i.test(b.textContent.trim()) && b.click()));

const stack = (id, ...panels) => ({ type: "stack", id, panels, active: panels[0] });
const split = (id, dir, sizes, children) => ({ type: "split", id, dir, sizes, children });
/** ORDER ENTRY docked at the top centre, the positions under all three columns. */
const TOP_CENTRE = {
  root: split("r", "column", [0.62, 0.38], [split("t", "row", [0.27, 0.4, 0.33], [stack("a", "dom", "markets"), stack("b", "order"), stack("c", "chart")]), stack("d", "positions")]),
  panels: { markets: { kind: "markets" }, dom: { kind: "dom", view: "book" }, order: { kind: "order" }, chart: { kind: "chart" }, positions: { kind: "positions", tab: "positions" } },
};
const workspacePrefs = (ws) => ({ "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { workspace: { v: 1, current: ws, name: null } } }) });

const LAYOUTS = {
  classic: () => ({ prefs: {}, workspace: false }),
  workspace: (height) => ({ prefs: workspacePrefs(captureWorkspace(presetWorkspace("clean", viewportClass(height)))), workspace: true }),
  "order-top": () => ({ prefs: workspacePrefs(TOP_CENTRE), workspace: true }),
};

async function openLayout(layout, [width, height]) {
  const { prefs, workspace } = LAYOUTS[layout](height);
  await desk.open({ width, height, prefs, workspace, labs: false });
  await desk.page.waitFor(() => document.getElementById("maker-start") !== null && document.querySelector("[data-ticket-foot]") !== null, { what: "the order entry" });
  await GOT_IT();
  // a position, with a BE the core says is on, in the POSITIONS tab: the buttons the toasts must never cover
  await desk.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 1500 });
  await desk.run(30);
  await desk.page.evaluate(() => {
    window.__KERF_SANDBOX__.mangle = (message) => (message.t === "state" ? { ...message, positions: message.positions.map((p) => ({ ...p, be: { stop_px: Number(p.entry_px) * 1.0007, buffer_bps: 7, ok: true, problem: null } })) } : message);
  });
  if (!workspace) await desk.bottomTab("^Positions");
  await desk.run(3);
  await desk.page.waitFor(() => document.querySelector("[data-bottom-panel] [data-breakeven]") !== null && document.querySelector('[data-bottom-panel] [data-close-share="1"]') !== null, { what: "the position's buttons" });
}

/** Four toasts of six lines, kept: the alerts of the simulated core carry them. */
async function raiseToasts() {
  await desk.page.evaluate(() => {
    const alerts = [4, 3, 2, 1].map((n) => ({
      id: 9000 + n,
      t_ms: Date.now(),
      level: "critical",
      coin: "",
      message: Array.from({ length: 6 }, (_, i) => `Notice ${n}, line ${i + 1}: the exchange answered with something long enough to fill the whole line of the card`).join("\n"),
    }));
    const before = window.__KERF_SANDBOX__.mangle;
    window.__KERF_SANDBOX__.mangle = (message) => {
      const out = before ? before(message) : message;
      return out.t === "state" ? { ...out, alerts: [...alerts, ...(out.alerts ?? [])] } : out;
    };
  });
  await desk.run(3);
  await desk.page.waitFor(() => document.querySelectorAll("[data-toast-card]").length === 4, { what: "four toasts" });
  await desk.frame();
  await desk.settled();
}

/** What the page measures: every toast box, and every control inside the order entry and the positions panel. */
const measure = () =>
  desk.page.evaluate(() => {
    const rect = (el) => {
      const r = el.getBoundingClientRect();
      return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
    };
    const name = (el) => `${el.tagName.toLowerCase()} "${(el.getAttribute("aria-label") || el.innerText || el.value || el.placeholder || "").trim().replace(/\s+/g, " ").slice(0, 28)}"`;
    const toasts = [...document.querySelectorAll("[data-toast-card], [data-toast-ticker]")].map((el) => ({ el: name(el), kind: el.hasAttribute("data-toast-ticker") ? "ticker" : "card", ...rect(el) }));
    const zones = [["order entry", "[data-ticket]"], ["positions", "[data-bottom-panel]"]];
    const controls = [];
    for (const [where, selector] of zones) {
      for (const root of document.querySelectorAll(selector)) {
        for (const el of root.querySelectorAll('button, [role="button"], input, select')) {
          const r = rect(el);
          if (r.width < 1 || r.height < 1 || getComputedStyle(el).visibility === "hidden") continue;
          // a control scrolled out of its box (a form that scrolls, a table that scrolls) is not on screen; one that the box cuts through its middle is not pressed there
          const cx = r.left + r.width / 2;
          const cy = r.top + r.height / 2;
          let clipped = false;
          for (let node = el.parentElement; node && node !== document.body; node = node.parentElement) {
            const style = getComputedStyle(node);
            if (style.overflowY === "visible" && style.overflowX === "visible") continue;
            const b = node.getBoundingClientRect();
            if (cy <= b.top || cy >= b.bottom || cx <= b.left || cx >= b.right) clipped = true;
          }
          if (clipped || r.right <= 0 || r.bottom <= 0 || r.left >= innerWidth || r.top >= innerHeight) continue;
          const at = document.elementFromPoint(cx, cy);
          controls.push({ where, el: name(el), ...r, onTop: at === el || el.contains(at) || (at !== null && at.contains(el)), toastOnTop: at !== null && at.closest("[data-toast-host]") !== null });
        }
      }
    }
    // the Dismiss buttons against every control of the page that can be seen where it stands
    const dismiss = [...document.querySelectorAll("[data-toast-dismiss]")].map((el) => ({ el: name(el), ...rect(el) })).filter((r) => r.right > 0 && r.left < innerWidth);
    const everything = [];
    for (const el of document.querySelectorAll('button, a[href], input, select, textarea, [role="button"], [role="tab"], [role="switch"]')) {
      if (el.closest("[data-toast-host]")) continue;
      const r = rect(el);
      if (r.width < 1 || r.height < 1) continue;
      const hit = document.elementFromPoint(Math.min(innerWidth - 1, r.left + r.width / 2), Math.min(innerHeight - 1, r.top + r.height / 2));
      if (hit === el || el.contains(hit)) everything.push({ el: name(el), ...r });
    }
    const lane = document.querySelector("[data-toast-lane]");
    return { toasts, controls, dismiss, everything, lane: lane?.dataset.toastLane ?? null, ticker: document.querySelector("[data-toast-ticker]")?.innerText ?? null, scrollbar: document.documentElement.scrollWidth - innerWidth };
  });

const overlap = (a, b) => Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left)) * Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));

for (const layout of ["classic", "workspace", "order-top"]) {
  for (const size of SIZES) {
    const [width, height] = size;
    const at = `${layout} ${width}x${height}`;
    test(`${at}: four toasts of six lines cover no button, field or select of the order entry or the positions: 0 px of overlap, nothing under them, real clicks go through`, { skip }, async () => {
      await openLayout(layout, size);
      await raiseToasts();
      const page = await measure();
      assert.ok(page.toasts.length >= 1, `${at}: the toasts are on the page`);
      assert.ok(page.controls.filter((c) => c.where === "order entry").length >= 8, `${at}: the order entry's controls were found (${page.controls.length})`);
      assert.ok(page.controls.filter((c) => c.where === "positions").length >= 5, `${at}: the positions' controls were found`);
      assert.ok(page.controls.some((c) => /BE/i.test(c.el)) && page.controls.some((c) => /100%|REVERSE/i.test(c.el)), `${at}: BE and 100% / REVERSE are among them`);
      // a. no overlap at all (the toasts that are on the screen: a lane that is taken off the screen for a ticker is at left -10000 and meets nothing)
      const onScreen = page.toasts.filter((t) => t.right > 0 && t.left < width);
      const over = [];
      for (const t of onScreen) for (const c of page.controls) if (overlap(t, c) > 0) over.push(`${t.kind} ${t.el} over ${c.where} ${c.el}: ${overlap(t, c).toFixed(1)} px2`);
      assert.deepEqual(over, [], `${at}: no toast over a control (lane: ${page.lane}, ${onScreen.length} on screen)`);
      // the one part of a card that takes the pointer, its Dismiss button, sits on no control of the page at all (the layout probe counts two controls on top of each other a defect)
      const pressed = [];
      for (const d of page.dismiss) for (const c of page.everything) if (overlap(d, c) > 0) pressed.push(`${d.el} over ${c.el}`);
      assert.ok(page.dismiss.length >= 1, "the Dismiss buttons are on the page");
      assert.deepEqual(pressed, [], `${at}: a Dismiss button on another control`);
      // b. the point at the centre of each control is the control
      assert.deepEqual(page.controls.filter((c) => c.toastOnTop).map((c) => `${c.where} ${c.el}`), [], `${at}: no control has a toast on top`);
      assert.deepEqual(page.controls.filter((c) => !c.onTop && !c.toastOnTop).length, 0, `${at}: the control is what stands at its own centre`);
      assert.equal(page.scrollbar <= 0, true, `${at}: no horizontal scroll`);
      console.log(`# ${at}: ${page.lane}, ${onScreen.length} on screen${page.ticker ? `, ticker: ${page.ticker.replace(/s+/g, " ").slice(0, 60)}` : ""}`);
      await shot(`toasts-${layout}-${width}x${height}`);
      // c. real clicks, the four toasts still up
      assert.equal(await desk.page.evaluate(() => document.querySelectorAll("[data-toast-card]").length), 4, "still four toasts");
      await desk.clearRequests();
      await desk.page.click(() => document.querySelector("[data-bottom-panel] [data-breakeven]"));
      await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path.split("?")[0] === "/api/positions/breakeven" && r.method === "POST"), { what: "BE reaching the core", timeout: 4000 });
      await desk.clearRequests();
      await desk.page.click(() => document.querySelector('[data-bottom-panel] [data-close-share="1"]'));
      // a close at market asks first while 1-click is locked: the question opening, or the request itself, is the click arriving
      await desk.page.waitFor(() => document.querySelector('[aria-modal="true"]') !== null || window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/positions/close"), { what: "100% reaching the desk", timeout: 4000 });
      if (await desk.exists('[aria-modal="true"]')) await desk.press("^Cancel$", '[role="dialog"]');
      await desk.clearRequests();
      await desk.page.click(() => document.getElementById("maker-start"));
      await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/chase/start"), { what: "the ticket's submit reaching the core", timeout: 4000 });
      assert.deepEqual(errors(), [], `${at}: no console error`);
    });
  }
}

test("a toast's card takes no pointer events; its Dismiss button is the one thing that does; a click on a card goes to what is under it; a toast leaves by itself", { skip }, async () => {
  await openLayout("classic", [1920, 1080]);
  await raiseToasts();
  const facts = await desk.page.evaluate(() => {
    const cards = [...document.querySelectorAll("[data-toast-card]")];
    const lane = document.querySelector("[data-toast-lane]");
    return {
      cards: cards.length,
      cardEvents: [...new Set(cards.map((c) => getComputedStyle(c).pointerEvents))],
      laneEvents: getComputedStyle(lane).pointerEvents,
      buttons: cards.map((c) => [...c.querySelectorAll("button")].map((b) => ({ name: b.getAttribute("aria-label"), events: getComputedStyle(b).pointerEvents }))),
      under: cards.map((c) => {
        const r = c.getBoundingClientRect();
        const el = document.elementFromPoint(r.left + 40, r.top + r.height / 2);
        return el !== null && !el.closest("[data-toast-host]");
      }),
      laneTop: lane.getBoundingClientRect().top,
      headerBottom: document.querySelector("header").getBoundingClientRect().bottom,
      banners: Math.max(0, ...[...document.querySelectorAll("[data-mode-banner], [data-shield-banner], [data-startup-banner], [data-session-banner]")].map((b) => b.getBoundingClientRect().height)),
      centre: Math.round(lane.getBoundingClientRect().left + lane.getBoundingClientRect().width / 2),
    };
  });
  assert.equal(facts.cards, 4);
  assert.deepEqual(facts.cardEvents, ["none"], "the cards take no pointer events");
  assert.equal(facts.laneEvents, "none");
  for (const buttons of facts.buttons) assert.deepEqual(buttons, [{ name: "Dismiss", events: "auto" }], "one button a card: Dismiss, the only thing that takes the pointer");
  assert.deepEqual(facts.under, [true, true, true, true], "a point on a card is a point of what is under it");
  // directly under the header, and under the banner strips that stand under it (the sandbox's mode strip is 22 px)
  assert.ok(facts.laneTop >= facts.headerBottom && facts.laneTop - facts.headerBottom <= facts.banners + 12, `directly under the header (${facts.laneTop} against ${facts.headerBottom}, banners to ${facts.banners})`);
  // at 1920 wide the lane can stand at the top centre (the order entry is at the left)
  assert.ok(Math.abs(facts.centre - 960) < 330, `near the top centre (${facts.centre})`);
  // Dismiss takes the card away, and only that card
  await desk.page.click(() => document.querySelector("[data-toast-card] [data-toast-dismiss]"));
  await desk.page.waitFor(() => document.querySelectorAll("[data-toast-card]").length === 3, { what: "one toast dismissed" });
  // nothing in the layout moved while they came: the chart, the ticket and the positions stand where they stood
  const layout = await desk.page.evaluate(() => ["[data-ticket]", "[data-bottom-panel]", "main"].map((s) => Math.round(document.querySelector(s).getBoundingClientRect().top)));
  await desk.dismissToasts();
  await desk.page.waitFor(() => document.querySelectorAll("[data-toast-card]").length === 0, { what: "no toast" });
  const after = await desk.page.evaluate(() => ["[data-ticket]", "[data-bottom-panel]", "main"].map((s) => Math.round(document.querySelector(s).getBoundingClientRect().top)));
  assert.deepEqual(after, layout, "no panel moved when the toasts went");
  assert.deepEqual(errors(), []);
});

test("a toast of its own expires: nothing is left of it, and the lane with it", { skip }, async () => {
  await openLayout("classic", [1920, 1080]);
  await desk.page.evaluate(() => {
    const was = window.__KERF_SANDBOX__.mangle;
    window.__KERF_SANDBOX__.mangle = (m) => {
      const out = was ? was(m) : m;
      return out.t === "state" ? { ...out, alerts: [{ id: 9101, t_ms: Date.now(), level: "info", coin: "", message: "Quiet notice that goes by itself" }, ...(out.alerts ?? [])] } : out;
    };
  });
  await desk.run(3);
  await desk.page.waitFor(() => document.querySelectorAll("[data-toast-card]").length === 1, { what: "the toast" });
  await desk.page.waitFor(() => document.querySelectorAll("[data-toast-card]").length === 0 && document.querySelector("[data-toast-lane]") === null, { what: "the toast gone by itself", timeout: 9000 });
  assert.deepEqual(errors(), []);
});

/** Every control of the page that stands where its box is, covered by a dialog or not, against every Dismiss button on the screen. */
const dismissOnControls = () =>
  desk.page.evaluate(() => {
    const meets = (a, b) => Math.min(a.right, b.right) - Math.max(a.left, b.left) > 0.5 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0.5;
    const name = (el) => `${el.tagName.toLowerCase()} "${(el.getAttribute("aria-label") || el.innerText || el.value || "").trim().replace(/\s+/g, " ").slice(0, 28)}"`;
    const dismiss = [...document.querySelectorAll("[data-toast-dismiss]")].map((el) => el.getBoundingClientRect()).filter((r) => r.width > 0 && r.right > 0 && r.left < innerWidth);
    const hits = [];
    let controls = 0;
    let covered = 0;
    for (const el of document.querySelectorAll('button, a[href], input, select, textarea, [role="button"], [role="tab"], [role="link"]')) {
      if (el.closest("[data-toast-host]")) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 1 || r.height < 1 || getComputedStyle(el).visibility === "hidden") continue;
      if (r.right <= 0 || r.bottom <= 0 || r.left >= innerWidth || r.top >= innerHeight) continue;
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      let clipped = false;
      for (let node = el.parentElement; node && node !== document.body; node = node.parentElement) {
        const style = getComputedStyle(node);
        if (style.overflowY === "visible" && style.overflowX === "visible") continue;
        const b = node.getBoundingClientRect();
        if (cy < b.top || cy > b.bottom || cx < b.left || cx > b.right) clipped = true;
      }
      if (clipped) continue;
      controls += 1;
      const at = document.elementFromPoint(Math.min(innerWidth - 1, cx), Math.min(innerHeight - 1, cy));
      if (!(at === el || el.contains(at))) covered += 1;
      for (const d of dismiss) if (meets(d, r)) hits.push(name(el));
    }
    return { dismiss: dismiss.length, controls, covered, hits, lane: document.querySelector("[data-toast-lane]")?.dataset.toastLane ?? null };
  });

for (const size of SIZES) {
  const [width, height] = size;
  test(`${width}x${height}: with a dialog over the page a card's Dismiss button stands on no control of the page, the covered ones included, and on none the moment the dialog goes`, { skip }, async () => {
    await openLayout("classic", size);
    // the question of a close at market: a dialog in the middle of the window with a backdrop over the whole page, so nearly every control of the page is
    // covered (the page finds the backdrop at its centre) while the top centre, where the lane stands, has none of the dialog's own buttons
    await desk.page.click(() => document.querySelector('[data-bottom-panel] [data-close-share="1"]'));
    await desk.page.waitFor(() => document.querySelector('[aria-modal="true"]') !== null, { what: "the dialog" });
    // one short notice that stays, raised while the dialog is open: a card of one line has room in the lane at every size, and at 1280x720 the lane lies
    // over the row of the main tabs (v1.2.0 found the Dismiss button on the HIP-3 GUARD tab there: a covered tab was no control to the plan)
    await desk.page.evaluate(() => {
      const before = window.__KERF_SANDBOX__.mangle;
      window.__KERF_SANDBOX__.mangle = (message) => {
        const out = before ? before(message) : message;
        return out.t === "state" ? { ...out, alerts: [{ id: 9301, t_ms: Date.now(), level: "critical", coin: "", message: "One notice that stays" }, ...(out.alerts ?? [])] } : out;
      };
    });
    await desk.run(3);
    await desk.page.waitFor(() => document.querySelectorAll("[data-toast-card]").length === 1, { what: "the toast" });
    // the plan is read again every 400 ms while toasts are up: two readings with the dialog open
    await sleep(1000);
    await desk.frame();
    const open = await dismissOnControls();
    assert.ok(open.controls >= 30 && open.covered >= 20, `${width}x${height}: the dialog covers the page's controls (${open.covered} of ${open.controls})`);
    assert.equal(open.lane, "lane", `${width}x${height}: a card of one line stands in the lane`);
    assert.equal(open.dismiss, 1, `${width}x${height}: its Dismiss button is on the screen`);
    assert.deepEqual(open.hits, [], `${width}x${height}: a Dismiss button on a covered control (${open.lane})`);
    // the dialog goes: the controls it covered can be pressed again at once, before the plan is read again, and none has a Dismiss button on it
    await desk.press("^Cancel$", '[role="dialog"]');
    await desk.page.waitFor(() => document.querySelector('[aria-modal="true"]') === null, { what: "the dialog gone" });
    const closed = await dismissOnControls();
    assert.ok(closed.covered <= 4, `${width}x${height}: the page's controls are free again (${closed.covered} of ${closed.controls} covered)`);
    assert.deepEqual(closed.hits, [], `${width}x${height}: a Dismiss button on a control the dialog uncovered (${closed.lane})`);
    console.log(`# ${width}x${height}: ${open.lane}, ${open.covered} of ${open.controls} controls under the dialog, ${open.dismiss} Dismiss button(s)`);
    assert.deepEqual(errors(), []);
  });
}
