// v1.2.3, the tick-boxes (src/components/Check.tsx): the places that hold one and how a test gets to them. Each scene opens one dialog or bar of a lively desk (a long and a
// short, a stop, a ladder, an alert: `Context.trade`) and says what to measure (`scope`) and how many tick-boxes it must show at least (`ticks`, so a scene that stopped reaching its
// box fails instead of passing on nothing). Shared by tests/v123-check.test.mjs (the 24 px targets and the way the dialogs fit) and by the picture tool of the review.
// Not a test file itself.
import { CHART } from "./chart-drive.mjs";
import { findButton, sleep } from "./desk-page.mjs";
import { pressTool } from "./chart-tools.mjs";
import { buildFile, fileText } from "../src/layoutFile.ts";
import { captureWorkspace, presetWorkspace } from "../src/workspaceTree.ts";

const ADDRESS = "0x00000000000000000000000000000000000000c9";

/** the candle chart of the classic page, shown */
async function showChart(c) {
  await c.desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
  if (!(await c.desk.exists(CHART))) await c.desk.press("^Candles$");
  await c.page.waitFor((selector) => Boolean(document.querySelector(selector)?.dataset.chartPaneSize), { args: [CHART], what: "the chart" });
  await c.desk.run(4);
}

/** a click with the pointer on the page, as a person makes it (a drawing tool wants a press and a release on the chart) */
async function clickAt(c, x, y) {
  await c.page.mouse("mouseMoved", x, y);
  await sleep(100);
  await c.page.mouse("mousePressed", x, y);
  await c.page.mouse("mouseReleased", x, y);
  await c.desk.frame();
}

const chartBox = (c) =>
  c.page.evaluate((selector) => {
    const wrap = document.querySelector(selector);
    wrap.scrollIntoView({ block: "center" });
    const r = wrap.getBoundingClientRect();
    return { left: r.left, top: r.top, width: r.width, height: r.height };
  }, CHART);

/** a Fibonacci drawn on the chart, selected: its panel is over the chart */
async function drawFib(c) {
  await showChart(c);
  const box = await chartBox(c);
  await pressTool(c.page, findButton, "^Retr$");
  await clickAt(c, box.left + 200, box.top + 160);
  await clickAt(c, box.left + 420, box.top + 40);
  await c.page.waitFor(() => document.querySelector("[data-draw-panel]") !== null, { what: "the drawing's panel" });
}

/** a layouts file as the desk writes one, with the drawings of a market in it (the review of an import offers to add them) */
function layoutsFile() {
  const layout = { v: 2, workspace: captureWorkspace(presetWorkspace("clean")) };
  const hline = { id: "h1", kind: "hline", a: { t: 1_700_000_000_000, px: 60.5 }, b: null };
  return fileText(buildFile([{ name: "Imported desk", layout }], Date.now(), { drawings: { HYPE: [hline] } }));
}

const layoutsMenu = async (c) => {
  await c.click("[data-layouts-button]");
  await c.page.waitFor(() => document.querySelector("[data-layouts-menu]") !== null && !/Loading the saved layouts/.test(document.querySelector("[data-layouts-menu]").innerText), { what: "the layouts menu" });
  await c.desk.settled();
};

/** @type {{ id: string, workspace?: string, modal?: boolean, scope: string, ticks: number, open: (c: any) => Promise<void> }[]} (`modal`: a dialog, which must stand whole inside the window) */
export const SCENES = [
  {
    id: "reverse",
    modal: true,
    scope: '[role="dialog"]',
    ticks: 1,
    open: async (c) => {
      await c.bottomTab("positions");
      await c.page.click(() => document.querySelector("[data-more]"));
      await c.appears("[data-more-menu] [data-reverse]");
      await c.page.click(() => document.querySelector("[data-more-menu] [data-reverse]"));
      await c.appears('[role="dialog"]');
    },
  },
  {
    id: "flatten",
    modal: true,
    scope: "[data-flatten-dialog]",
    ticks: 1,
    open: async (c) => {
      await c.desk.post("/api/pairs/start", { leg_a: "@107", leg_b: "HYPE", usd_per_leg: 1000, kind: "carry" });
      await c.desk.run(300);
      await c.page.waitFor(() => window.__KERF_SANDBOX__.desk().state().pairs.some((p) => p.config.kind === "carry" && p.state === "open"), { what: "the carry open", timeout: 15_000 });
      await c.desk.press("^Flatten all", "header");
      await c.appears("[data-flatten-dialog]");
    },
  },
  {
    id: "live-step",
    modal: true,
    scope: "[data-connect-wizard]",
    ticks: 2,
    open: async (c) => {
      await c.desk.post("/api/onboarding/account", { address: ADDRESS });
      await c.desk.run(4);
      await c.desk.press("^LIVE( · MAINNET| · TESTNET)?$", "header");
      await c.page.waitFor(() => document.querySelector("[data-connect-wizard]")?.dataset.wizardStep === "live", { what: "the last step of the wizard" });
      await c.desk.settled();
    },
  },
  {
    id: "export-layouts",
    modal: true,
    workspace: "clean",
    scope: '[data-ws-dialog="export"]',
    ticks: 2,
    open: async (c) => {
      await layoutsMenu(c);
      await c.desk.press("^Export layouts", "[data-layouts-menu]");
      await c.appears('[data-ws-dialog="export"]');
    },
  },
  {
    id: "import-layouts",
    modal: true,
    workspace: "clean",
    scope: '[data-ws-dialog="manager"]',
    ticks: 1,
    open: async (c) => {
      await layoutsMenu(c);
      await c.desk.press("^Manage layouts", "[data-layouts-menu]");
      await c.appears('[data-ws-dialog="manager"]');
      await c.desk.dropFile("[data-manager-drop]", "mine.json", layoutsFile());
      await c.appears("[data-manager-import-review]", "the review of the file");
      await c.desk.settled();
    },
  },
  {
    id: "replay-paper",
    scope: "[data-replay-paper]",
    ticks: 2,
    open: async (c) => {
      await showChart(c);
      await c.desk.press("^Replay$", "[data-chart-tools]");
      await c.appears("[data-replay-paper]", "the Replay Paper panel");
      await c.page.waitFor(() => /bar \d+ of \d+/.test(document.querySelector("[data-replay-cursor]")?.innerText ?? ""), { what: "the bars of the replay" });
      await c.desk.run(2);
    },
  },
  {
    id: "spread-bar",
    scope: "[data-spread-bar]",
    ticks: 1,
    open: async (c) => {
      await showChart(c);
      await c.desk.press("^Spread$");
      await c.appears("[data-spread-bar]", "the spread's controls");
      await c.desk.run(2);
    },
  },
  {
    id: "fib-alerts",
    modal: true,
    scope: '[role="dialog"]',
    ticks: 4,
    open: async (c) => {
      await drawFib(c);
      await c.desk.press("^Alert levels", "[data-draw-panel]");
      await c.appears("[data-fib-levels]", "the levels dialog");
    },
  },
  {
    id: "remove-drawing",
    modal: true,
    scope: '[role="dialog"]',
    ticks: 1,
    open: async (c) => {
      await drawFib(c);
      await c.desk.press("^Alert levels", "[data-draw-panel]");
      await c.appears("[data-fib-levels]", "the levels dialog");
      await c.desk.press("^Set \\d+ alerts?$", '[role="dialog"]');
      await c.page.waitFor(() => (window.__KERF_SANDBOX__.desk().state().price_alerts ?? []).length >= 2, { what: "the level alerts" });
      await c.desk.press("^Delete$", "[data-draw-panel]");
      await c.appears("[data-remove-alerts]", "the question about its alerts");
    },
  },
];
