// The layouts fit every screen: CLEAN, SCALPER, ORDERFLOW and a custom layout made on a larger window, each at 1920x1080,
// 1440x900 and 1280x720, in headless Chrome on the sandbox with a position, its stop and take-profit, a resting order and a
// working Smart Maker on the desk (the busiest the screen gets). For every panel: it is inside the window and the workspace,
// nothing in it overlaps, is cut off or reaches past it (what does not fit scrolls inside its panel), and a panel too small for
// what it shows says so and offers to be maximised instead of drawing a cut screen. The chart has at least 55 % of its panel
// and never less than 260 px at 1280x720; the DOM of SCALPER and ORDERFLOW has at least twelve rows of its ladder in view; the
// Order Entry panel has its action button on screen and pressable, never under another panel's edge. With KERF_SHOTS=<folder>
// the screens are saved there as PNGs.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";
import { workspacePrefs } from "./chart-lab.mjs";
import { normalise } from "../src/workspaceTree.ts";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("layout-matrix");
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

const stackJson = (id, ...panels) => ({ type: "stack", id, panels, active: panels[0] });
const split = (id, dir, sizes, ...children) => ({ type: "split", id, dir, sizes, children });

/** A layout made on a large window: the chart over the positions, the order entry over the DOM, the tape and the market list beside them. */
const custom = () =>
  normalise({
    root: split("r", "row", [0.46, 0.27, 0.27], split("c1", "column", [0.64, 0.36], stackJson("a", "chart"), stackJson("b", "positions")), split("c2", "column", [0.4, 0.6], stackJson("c", "order"), stackJson("d", "dom")), split("c3", "column", [0.5, 0.5], stackJson("e", "xray"), stackJson("f", "markets"))),
    panels: Object.fromEntries(["chart", "positions", "order", "dom", "xray", "markets"].map((kind) => [kind, { kind }])),
  });

/** the desk on the layout of the matrix: a mode of the switch (as its window gets it) or the custom one saved on another window */
async function openLayout(layout, width, height) {
  if (layout === "custom") await desk.open({ width, height, workspace: true, prefs: workspacePrefs(custom(), null) });
  else await desk.open({ width, height, prefs: { "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { chart: { v: 1, hint_seen: true, lock: false, crosshair: true, magnet: false } } }) } });
  await desk.post("/api/oneclick/arm", { on: true });
  await desk.post("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 1000, offset_ticks: -1, max_chase_bps: 500, zero_overfill: true });
  for (let i = 0; i < 40; i += 1) {
    await desk.run(60);
    if ((await desk.state()).positions.some((p) => p.coin === "HYPE")) break;
  }
  const mark = (await desk.state()).selected.ctx.mark;
  await desk.post("/api/positions/stop", { coin: "HYPE", stop_pct: 0.3, tp_pct: 0.45 });
  await desk.post("/api/oneclick/order", { coin: "HYPE", is_buy: true, px: Number((mark * 0.9988).toFixed(3)), usd: 200 });
  await desk.post("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 300, offset_ticks: 12, max_chase_bps: 5 });
  if (layout !== "custom") {
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      await desk.press(`^${layout[0].toUpperCase()}${layout.slice(1)}$`, "[data-cockpit-switch]");
      try {
        await desk.page.waitFor((m) => document.querySelector("[data-cockpit-switch]")?.dataset.cockpit === m, { args: [layout], what: `${layout} to be on`, timeout: 4000 });
        break;
      } catch (error) {
        if (attempt === 3) throw error;
      }
    }
  }
  await desk.page.waitFor(() => document.querySelector("[data-workspace]") !== null && [...document.querySelectorAll("[data-axis-rows]")].every((wrap) => wrap.dataset.chartPaneSize), { what: "the workspace and its chart" });
  await desk.run(60);
};

/** What every panel on screen is like: its frame, its kind, the chart's box in it, the ladder rows in view, the action button. */
const inspect = () =>
  desk.page.evaluate(() => {
    const box = (el) => {
      const r = el.getBoundingClientRect();
      return { x: r.left, y: r.top, w: r.width, h: r.height };
    };
    const area = box(document.querySelector("[data-workspace]"));
    const frames = [];
    for (const frame of document.querySelectorAll("[data-ws-frame]")) {
      if (getComputedStyle(frame).display === "none") continue;
      const body = frame.querySelector("[data-ws-body]");
      const out = { id: frame.dataset.panelId, kind: body?.dataset.wsBodyKind ?? "", tabs: [...frame.querySelectorAll("[data-ws-tab]")].map((t) => t.dataset.wsTab), rect: box(frame), tooSmall: frame.querySelector("[data-ws-too-small]") !== null, maximise: frame.querySelector("[data-ws-too-small] button") !== null };
      const chart = frame.querySelector("[data-axis-rows]");
      if (chart) out.chart = box(chart);
      const view = body ? box(body) : out.rect;
      out.rows = [...frame.querySelectorAll("[data-ladder-row]")].filter((row) => {
        const r = row.getBoundingClientRect();
        return r.top >= view.y - 1 && r.bottom <= view.y + view.h + 1;
      }).length;
      const button = frame.querySelector("#maker-start");
      if (button) {
        const r = button.getBoundingClientRect();
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        out.action = { ...box(button), pressable: Boolean(hit && (hit === button || button.contains(hit))), disabled: button.disabled };
      }
      frames.push(out);
    }
    return { win: { w: window.innerWidth, h: window.innerHeight }, area, frames };
  });

const within = (inner, outer, slack = 1) => inner.x >= outer.x - slack && inner.y >= outer.y - slack && inner.x + inner.w <= outer.x + outer.w + slack && inner.y + inner.h <= outer.y + outer.h + slack;
const overlap = (a, b) => a.x < b.x + b.w - 1 && b.x < a.x + a.w - 1 && a.y < b.y + b.h - 1 && b.y < a.y + a.h - 1;

// the three sizes of the brief, and the 1536x864 laptop between them
const SIZES = [
  [1920, 1080],
  [1440, 900],
  [1536, 864],
  [1280, 720],
];

for (const [width, height] of SIZES) {
  test(`CLEAN, SCALPER, ORDERFLOW and a custom layout made on a larger window fit ${width}x${height}: every panel inside, nothing cut or overlapping, the chart keeps its room, the DOM its rows, the order entry its button`, { skip }, async () => {
    for (const layout of ["clean", "scalper", "orderflow", "custom"]) {
      const at = `${layout} at ${width}x${height}`;
      await openLayout(layout, width, height);
      const seen = await inspect();
      await shot(`${layout}-${width}x${height}`);

      // every panel is inside the window and the workspace, none on another
      assert.ok(seen.frames.length >= 4, `${at}: the panels are on screen (${seen.frames.length})`);
      for (const f of seen.frames) {
        assert.ok(within(f.rect, { x: 0, y: 0, w: seen.win.w, h: seen.win.h }), `${at}: ${f.id} is inside the window (${JSON.stringify(f.rect)})`);
        assert.ok(within(f.rect, seen.area), `${at}: ${f.id} is inside the workspace`);
      }
      for (let i = 0; i < seen.frames.length; i += 1) for (let j = i + 1; j < seen.frames.length; j += 1) assert.ok(!overlap(seen.frames[i].rect, seen.frames[j].rect), `${at}: ${seen.frames[i].id} and ${seen.frames[j].id} do not overlap`);
      // a panel that cannot have its room says so and offers to be maximised; a mode of the switch never has one
      for (const f of seen.frames.filter((item) => item.tooSmall)) {
        assert.ok(layout === "custom", `${at}: ${f.id} says it has no room, in a mode of the switch`);
        assert.ok(f.maximise, `${at}: ${f.id} says what to do`);
      }
      // nothing overlaps, nothing is cut or reaches past its box, no console error, no Error Boundary
      await desk.probe(at);

      // the chart: a share of its panel and a floor
      const charts = seen.frames.filter((f) => f.chart);
      assert.ok(charts.length >= 1, `${at}: a chart`);
      for (const f of charts) {
        assert.ok(f.chart.h >= f.rect.h * 0.55, `${at}: the chart has ${Math.round((f.chart.h / f.rect.h) * 100)} % of its panel (${Math.round(f.chart.h)} of ${Math.round(f.rect.h)} px)`);
        if (height <= 720) assert.ok(f.chart.h >= 260, `${at}: the chart is ${Math.round(f.chart.h)} px tall`);
        assert.ok(f.chart.w >= 300, `${at}: the chart is ${Math.round(f.chart.w)} px wide`);
      }

      // the DOM: a ladder a scalper can read
      if (layout === "scalper" || layout === "orderflow") {
        const dom = seen.frames.find((f) => f.tabs.includes("dom"));
        assert.ok(dom && dom.rows >= 12, `${at}: ${dom?.rows} ladder rows in view`);
      }

      // the order entry: its action button on screen and pressable
      for (const f of seen.frames.filter((item) => item.tabs.includes("order") && !item.tooSmall)) {
        assert.ok(f.action, `${at}: the order entry has its action button`);
        assert.ok(within(f.action, f.rect) && within(f.action, { x: 0, y: 0, w: seen.win.w, h: seen.win.h }), `${at}: the action button is inside its panel and the window (${JSON.stringify(f.action)})`);
        assert.ok(f.action.pressable, `${at}: nothing is over the action button`);
      }
    }
  });
}
