// The BOTS chip of the top bar and its list in a real browser, on the desk's simulated core (src/demo/bots.ts): not in the bar
// of a desk nobody automates, there once a bot has a task (`?bots=1` starts three), the list with each task's progress and the
// bot's own id, PAUSE BOTS and RESUME BOTS (the chip turns amber, the rows are held, the palette offers the other word), Cancel
// on one task, FLATTEN ALL asking first, the palette's row, and the Quick Start of Setup -> Feeds & MCP. Every state is also
// checked for layout at 1920x1080, 1536x864 and 1280x720: nothing overflows, the list stays inside the window, no console error.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk, VIEWPORTS } from "./desk-page.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("bots");
});

after(async () => {
  await desk?.stop();
});

const chip = () => desk.page.evaluate(() => {
  const el = document.querySelector("[data-bots-chip]");
  return el ? { text: el.innerText.replace(/\s+/g, " ").trim(), paused: el.dataset.paused, title: el.title } : null;
});
const rows = () => desk.page.evaluate(() => [...document.querySelectorAll("[data-bots-task]")].map((el) => ({ id: el.dataset.botsTask, state: el.dataset.state, text: el.innerText.replace(/\s+/g, " ").trim() })));
const startBots = async () => {
  await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().bots.demo());
  await desk.run(12);
  await desk.page.waitFor(() => document.querySelector("[data-bots-chip]") !== null, { what: "the BOTS chip" });
};
const openPanel = async () => {
  if (!(await desk.exists("[data-bots-panel]"))) await desk.page.click(() => document.querySelector("[data-bots-chip]"));
  await desk.page.waitFor(() => document.querySelector("[data-bots-panel]") !== null, { what: "the bots list" });
  await desk.frame();
};
const closePanel = async () => {
  if (await desk.exists("[data-bots-panel]")) await desk.key("Escape");
  await desk.page.waitFor(() => document.querySelector("[data-bots-panel]") === null, { what: "the list closed" });
};

test("a desk nobody automates has no BOTS chip, and no PAUSE BOTS in the palette", { skip }, async () => {
  await desk.open();
  assert.equal(await chip(), null);
  assert.equal(await desk.exists("[data-bots]"), false);
  await desk.palette("pause bots");
  const found = await desk.paletteRows();
  assert.ok(!found.some((row) => row.id === "bots:pause"), JSON.stringify(found));
  await desk.key("Escape");
  await desk.probe("the default desk");
});

test("once a bot has tasks the chip is in the bar, and the list says how far each got", { skip }, async () => {
  await desk.open();
  await startBots();
  const now = await chip();
  assert.match(now.text, /^BOTS 3$/);
  assert.equal(now.paused, "0");
  await openPanel();
  const list = await rows();
  assert.equal(list.length, 3);
  const maker = list.find((row) => /grid-bot-btc-1/.test(row.text));
  assert.match(maker.text, /Smart Maker BTC BUY working/i);
  assert.match(maker.text, /\d+%/);
  assert.ok(list.some((row) => /TWAP ETH SELL/.test(row.text) && /rebalance-eth-0930/.test(row.text)));
  assert.ok(list.some((row) => /Scaled Ladder HYPE BUY/.test(row.text) && /dip-ladder-hype/.test(row.text)));
  const summary = await desk.text("[data-bots-summary]");
  assert.match(summary, /3 tasks are working\. Intents of a bot take the same path as your own clicks/);
  // the buttons that matter when something is wrong
  assert.ok(await desk.has("^Pause bots$", "[data-bots-panel]"));
  assert.ok(await desk.has("^Flatten all$", "[data-bots-panel]"));
  // progress moves with the clock
  const before = (await rows()).map((row) => row.text);
  await desk.run(80);
  const after = (await rows()).map((row) => row.text);
  assert.notDeepEqual(after, before);
  await closePanel();
});

test("PAUSE BOTS holds the tasks, the chip says so in amber, the palette offers RESUME, and RESUME lets them go on", { skip }, async () => {
  await desk.open();
  await startBots();
  await desk.clearRequests();
  await openPanel();
  await desk.press("^Pause bots$", "[data-bots-panel]");
  await desk.page.waitFor(() => document.querySelector("[data-bots-chip]")?.dataset.paused === "1", { what: "the pause" });
  assert.equal((await desk.requests("/api/bots/pause")).length, 1);
  assert.match((await chip()).text, /^BOTS PAUSED$/);
  const held = await rows();
  assert.ok(held.length === 3 && held.every((row) => row.state === "paused"), JSON.stringify(held));
  assert.match(await desk.text("[data-bots-summary]"), /^PAUSED: new intents are refused/);
  assert.ok(await desk.has("^Resume bots$", "[data-bots-panel]"));
  // held tasks stand still
  const standing = (await rows()).map((row) => row.text);
  await desk.run(40);
  assert.deepEqual((await rows()).map((row) => row.text), standing);
  await closePanel();
  // the palette's row says the other word
  await desk.palette("bots");
  const palette = await desk.paletteRows();
  const row = palette.find((r) => r.id === "bots:pause");
  assert.ok(row && /Resume Bots/.test(row.text), JSON.stringify(palette));
  await desk.page.evaluate(() => document.querySelector('[data-overlay] [data-command="bots:pause"]').click());
  await desk.page.waitFor(() => document.querySelector("[data-bots-chip]")?.dataset.paused === "0", { what: "the resume" });
  assert.equal((await desk.requests("/api/bots/resume")).length, 1);
  await desk.run(10);
  await openPanel();
  assert.ok((await rows()).every((row) => row.state === "working"));
  await closePanel();
});

test("Cancel ends one task and leaves the others; FLATTEN ALL asks before it sends", { skip }, async () => {
  await desk.open();
  await startBots();
  await openPanel();
  const target = (await rows()).find((row) => /rebalance-eth-0930/.test(row.text));
  await desk.page.click((id) => document.querySelector(`[data-bots-cancel="${id}"]`), target.id);
  await desk.page.waitFor((id) => document.querySelector(`[data-bots-task="${id}"]`)?.dataset.state === "canceled", { args: [target.id], what: "the canceled task" });
  const list = await rows();
  assert.equal(list.filter((row) => row.state === "working").length, 2);
  assert.equal(await desk.exists(`[data-bots-cancel="${target.id}"]`), false, "a task that ended has nothing to cancel");
  assert.match((await chip()).text, /^BOTS 2$/);
  // FLATTEN ALL: the list closes and the desk's own confirmation opens; nothing is sent until it is confirmed
  await desk.clearRequests();
  await desk.press("^Flatten all$", "[data-bots-panel]");
  await desk.page.waitFor(() => document.querySelector('[role="dialog"][aria-label="Flatten all"]') !== null, { what: "the flatten confirmation" });
  assert.equal((await desk.requests("/api/flatten-all")).length, 0, "asked first");
  await desk.key("Escape");
  await desk.page.waitFor(() => !document.querySelector('[role="dialog"]'), { what: "the confirmation closed" });
  assert.equal((await desk.requests("/api/flatten-all")).length, 0);
});

test("the address ?bots=1 starts the desk with the bots at work", { skip }, async () => {
  await desk.page.goto(`${desk.server.url}/?seed=42&frozen=1&bots=1`);
  await desk.page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]').length === 4, { what: "the desk" });
  await desk.run(8);
  await desk.page.waitFor(() => document.querySelector("[data-bots-chip]") !== null, { what: "the chip" });
  assert.match((await chip()).text, /^BOTS 3$/);
});

test("the chip and its list keep the layout at three window sizes", { skip }, async () => {
  for (const [width, height] of VIEWPORTS) {
    await desk.open({ width, height });
    await startBots();
    await desk.probe(`${width}x${height}: the chip in the bar`);
    await openPanel();
    const inside = await desk.page.evaluate(() => {
      const box = document.querySelector("[data-bots-panel]").getBoundingClientRect();
      return { left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: innerWidth, height: innerHeight };
    });
    assert.ok(inside.left >= 0 && inside.right <= inside.width && inside.top >= 0 && inside.bottom <= inside.height, `${width}x${height}: the list is inside the window: ${JSON.stringify(inside)}`);
    await desk.press("^Pause bots$", "[data-bots-panel]");
    await closePanel();
    await desk.probe(`${width}x${height}: paused, list closed`);
    // the mode chip keeps its words at every size
    assert.match(await desk.text("[data-exec-mode]"), /PAPER/i);
  }
});

test("Setup -> Feeds & MCP has a folded Python starter client", { skip }, async () => {
  await desk.open();
  await desk.press("^Setup$", "header");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-setup]")), { what: "Setup" });
  await desk.press("Feeds", "[data-setup]");
  await desk.page.waitFor(() => document.querySelector("[data-setup-control=quick-start]") !== null, { what: "the Python starter client" });
  const block = await desk.text("[data-setup-control=quick-start]");
  assert.match(block, /Python starter client/);
  assert.doesNotMatch(block, /Quick Start/, "the other Quick start of the tab is the snippets, so this one has another name");
  assert.match(block, /ready Python client/);
  assert.ok(await desk.has("^Copy Python client$", "[data-setup-control=quick-start]"));
  // folded: the code is not shown until it is asked for
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-quick-start-code]")?.offsetParent ?? null), null);
  await desk.page.evaluate(() => document.querySelector("[data-setup-control=quick-start] [data-details-toggle]").click());
  await desk.page.waitFor(() => document.querySelector("[data-quick-start-code]")?.offsetParent != null, { what: "the code" });
  const code = await desk.page.evaluate(() => document.querySelector("[data-quick-start-code]").textContent);
  assert.match(code, /def intent\(\*\*fields\)/);
  assert.match(code, /import json, os, sys, time, urllib\.error, urllib\.request/);
  assert.equal(await desk.text("[data-copy-line=daemon]"), "kerf run --headless --api --paper");
  await desk.probe("Setup with the Python starter client open", "[data-setup]");
});
