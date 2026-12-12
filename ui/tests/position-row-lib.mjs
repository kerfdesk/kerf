// The helpers the browser tests of a position's row share (v1.2.3): where a row's controls are, how a workspace and the Positions tab are brought up, how the "More"
// popover of a row is opened. Not a test file itself.

export const POSITIONS = [
  { coin: "HYPE", buy: true, usd: 2000, stop: { stop_pct: 2, tp_pct: 4 } },
  { coin: "ETH", buy: false, usd: 400 },
  { coin: "xyz:NVDA", buy: true, usd: 900, stop: { stop_pct: 3 } },
  { coin: "BTC", buy: false, usd: 1500 },
  { coin: "SOL", buy: true, usd: 600, stop: { stop_pct: 2, tp_pct: 5 } },
  { coin: "vntl:OPENAI", buy: false, usd: 300 },
];

/** every element that is a position's row: the table's row, the card, and (the two-line row) the bar under the numbers */
export const unitSelector = (coin) => `[data-position-row="${coin}"], [data-position-card="${coin}"], [data-position-bar="${coin}"]`;

/** the controls a click lands on, inside a row or the popover of one */
export const CLICKABLE = 'button, [role="switch"], [role="button"], a[href], input:not([type="hidden"]), select';

/** opens `count` of the positions above on the simulated core (the first `stops` of the ones that have one get their exchange stop) */
export async function addPositions(desk, from, to) {
  for (const p of POSITIONS.slice(from, to)) await desk.post("/api/order/market", { coin: p.coin, is_buy: p.buy, usd: p.usd });
  await desk.run(10);
  for (const p of POSITIONS.slice(from, to)) if (p.stop) await desk.post("/api/positions/stop", { coin: p.coin, ...p.stop });
  await desk.run(20);
  await desk.page.evaluate(() => document.querySelectorAll("button").forEach((b) => /^got it$/i.test(b.textContent.trim()) && b.click()));
  await desk.dismissToasts();
}

/** the workspace of a cockpit mode, the way a person gets it: the switch in the bar (the preset is the one for this window) */
export async function chooseMode(desk, id) {
  const on = await desk.page.evaluate((i) => document.querySelector(`[data-cockpit-mode="${i}"]`)?.getAttribute("aria-pressed"), id);
  if (on === null) throw new Error(`no cockpit switch for ${id}`);
  if (on !== "true") await desk.page.click((i) => document.querySelector(`[data-cockpit-mode="${i}"]`), id);
  await desk.page.waitFor((i) => document.querySelector("[data-workspace]") !== null && document.querySelector("[data-cockpit-switch]")?.dataset.cockpit === i, { args: [id], what: `the ${id} workspace`, timeout: 12_000 });
  await desk.run(8);
  await desk.settled();
}

/** brings the Positions tab to the screen: the bottom panel of the fixed page, or the panel of a workspace (a stack of panels: its own tab first) */
export async function showPositions(desk) {
  const shown = await desk.page.evaluate(() => [...document.querySelectorAll("[data-bottom-panel]")].some((el) => el.offsetParent !== null));
  if (!shown) {
    await desk.page.click(() => [...document.querySelectorAll(".ws-tab")].find((t) => /positions/i.test(t.textContent)));
    await desk.run(2);
  }
  await desk.bottomTab("^Positions");
  await desk.page.waitFor(() => document.querySelector("[data-positions-table], [data-positions-cards]") !== null, { what: "the positions", timeout: 8000 });
  await desk.run(4);
  await desk.settled();
}

/** opens the More popover of a row and says where it is */
export async function openMore(desk, coin) {
  await desk.page.click((c) => document.querySelector(`[data-more="${c}"]`), coin);
  await desk.page.waitFor((c) => document.querySelector(`[data-more-menu="${c}"]`) !== null, { args: [coin], what: `the More popover of ${coin}` });
  await desk.frame();
  return `[data-more-menu="${coin}"]`;
}

/** closes it by its button again */
export async function closeMore(desk, coin) {
  await desk.page.click((c) => document.querySelector(`[data-more="${c}"]`), coin);
  await desk.page.waitFor((c) => document.querySelector(`[data-more-menu="${c}"]`) === null, { args: [coin], what: `the popover of ${coin} closed` });
}
