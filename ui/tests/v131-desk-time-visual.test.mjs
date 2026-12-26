// One time on the desk, on the page: with the computer in India (UTC+5:30, a zone no whole hour hides) Execution and the Journal write the
// moment of a line by that clock and name it; Setup, Workspace, Time turns every one of them to UTC at once, a line already on screen too, and the
// choice is there after a reload.
//
// Run: node --test tests/v131-desk-time-visual.test.mjs

import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;
before(async () => {
  if (skip) return;
  desk = await startDesk("desk-time");
  await desk.page.cdp("Emulation.setTimezoneOverride", { timezoneId: "Asia/Kolkata" });
});
after(async () => {
  await desk?.stop();
});

const press = (selector) => desk.page.click((s) => document.querySelector(s), selector);
const mode = async (name) => {
  await desk.page.click((n) => [...document.querySelectorAll("[data-desk-modes] button")].find((b) => b.innerText.trim() === n), name);
  await desk.run(3);
};
const wait = (code, what) => desk.page.waitFor(code, { what });
/** What a line of the log must say, by the page's own store of moments: hours and minutes east of UTC added by hand. */
const want = (ms, offsetMin) => new Date(ms + offsetMin * 60_000).toISOString().slice(11, 19);

const execution = () =>
  desk.page.evaluate(() => {
    const log = window.__KERF_SANDBOX__.desk().state().exec_log;
    const head = document.querySelector("[data-log-time-head]");
    return {
      head: head.innerText.trim(),
      title: head.title,
      rows: [...document.querySelectorAll("[data-exec-log] tr[data-log-row]")].map((row) => ({ seq: Number(row.dataset.logRow), time: row.children[0].innerText.trim() })),
      log: log.map((line) => ({ seq: line.seq, t: line.t_ms })),
    };
  });

function sameMoments(seen, offsetMin, what) {
  const at = new Map(seen.log.map((line) => [line.seq, line.t]));
  const known = seen.rows.filter((row) => at.has(row.seq));
  assert.ok(known.length > 0, `${what}: lines to compare`);
  for (const row of known) assert.equal(row.time.slice(0, 8), want(at.get(row.seq), offsetMin), `${what}: line ${row.seq}`);
}

test("Execution and the Journal are in the computer's time and say so; one switch of Setup turns them to UTC", { skip, timeout: 180_000 }, async () => {
  await desk.open({ width: 1440, height: 900, desk: "modes", coin: "BTC", prefs: { "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { chart: { v: 1, hint_seen: true } } }) } });
  assert.equal(await desk.page.evaluate(() => -new Date().getTimezoneOffset()), 330, "the page runs in India");
  await desk.post("/api/order/market", { coin: "BTC", is_buy: true, usd: 500 });
  await desk.run(20);
  await press('[data-bottom-tabs] [data-tab="log"]');
  await wait(() => document.querySelectorAll("[data-exec-log] tr[data-log-row]").length > 0, "the lines of Execution");
  let seen = await execution();
  assert.equal(seen.head, "Time, UTC+5:30");
  assert.match(seen.title, /time of this computer \(UTC\+5:30\)/);
  sameMoments(seen, 330, "Execution, Local");

  // the same lines, still on screen, after the switch: a memoized line follows it too
  await press("[data-setup-gear]");
  await wait(() => document.querySelector("[data-setup]") !== null, "Setup");
  await desk.page.click(() => [...document.querySelectorAll('[data-setup] [role="tab"]')].find((b) => /^Workspace/.test(b.innerText.trim())));
  await wait(() => document.querySelector('[data-setup-control="time"]') !== null, "the row Time");
  await desk.press("^UTC$", '[data-setup-control="time"]');
  await wait(() => document.querySelector("[data-log-time-head]")?.innerText.trim() === "Time, UTC", "the head in UTC");
  seen = await execution();
  sameMoments(seen, 0, "Execution, UTC");
  await wait(() => JSON.parse(localStorage.getItem("kerf.sandbox.prefs") || "{}").sections?.clock?.zone === "utc", "the choice kept");
  assert.deepEqual(await desk.page.evaluate(() => JSON.parse(localStorage.getItem("kerf.sandbox.prefs")).sections.clock), { v: 1, zone: "utc" });
  await desk.press("^Local$", '[data-setup-control="time"]');
  await wait(() => document.querySelector("[data-log-time-head]")?.innerText.trim() === "Time, UTC+5:30", "the head in Local again");
  sameMoments(await execution(), 330, "Execution, Local again");
  await desk.page.click(() => document.querySelector('[data-setup] button[aria-label^="Close"]'));

  // Review and Automation: the same clock
  const heads = () => desk.page.evaluate(() => [...document.querySelectorAll("th")].map((th) => th.innerText.trim()).filter((words) => /^Time\b/.test(words)));
  const journalTimes = () =>
    desk.page.evaluate(() => {
      const log = window.__KERF_SANDBOX__.desk().state().exec_log.map((line) => line.t_ms);
      const cells = [...document.querySelectorAll("[data-journal-log] tbody tr, [data-desk-review] tbody tr")].map((row) => /\d\d:\d\d:\d\d/.exec(row.children[0]?.innerText ?? "")?.[0]).filter(Boolean);
      return { log, cells };
    });
  await mode("Review");
  await press('[data-desk-page="journal"]');
  await wait(() => [...document.querySelectorAll("th")].some((th) => /^Time, /.test(th.innerText.trim())), "the Journal's table");
  assert.deepEqual(await heads(), ["Time, UTC+5:30"]);
  const journal = await journalTimes();
  assert.ok(journal.cells.length > 0, "lines of the Journal");
  const local = new Set(journal.log.map((t) => want(t, 330)));
  for (const cell of journal.cells) assert.ok(local.has(cell), `the Journal's ${cell} is a moment of the log by the computer's clock`);
});

test("the choice is there after a reload, in every mode", { skip, timeout: 120_000 }, async () => {
  await desk.open({ width: 1440, height: 900, desk: "modes", coin: "BTC", prefs: { "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { chart: { v: 1, hint_seen: true }, clock: { v: 1, zone: "utc" } } }) } });
  await desk.post("/api/order/market", { coin: "BTC", is_buy: true, usd: 500 });
  await desk.run(20);
  await press('[data-bottom-tabs] [data-tab="log"]');
  await wait(() => document.querySelector("[data-log-time-head]") !== null, "Execution");
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-log-time-head]").innerText.trim()), "Time, UTC");
  await mode("Review");
  await press('[data-desk-page="journal"]');
  await wait(() => [...document.querySelectorAll("th")].some((th) => th.innerText.trim() === "Time, UTC"), "the Journal in UTC");
});

test("Bots, Activity: the head of the time column is one line inside its column, the longest zone and the biggest text included", { skip, timeout: 120_000 }, async () => {
  for (const [width, height, step] of [[1440, 900, 0], [1440, 900, 3], [1024, 768, 0], [855, 760, 0]]) {
    await desk.open({ width, height, desk: "modes", query: "&bots=1" });
    await desk.page.evaluate((px) => document.documentElement.style.setProperty("--k-fs-step", `${px}px`), step);
    await desk.page.cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "F8", code: "F8", windowsVirtualKeyCode: 119 });
    await wait(() => document.querySelector("[data-bots-activity] [data-activity-row]") !== null, "the log of the bots");
    await desk.frame();
    const head = await desk.page.evaluate(() => {
      const cell = document.querySelector("[data-bots-activity] > div > span");
      const words = document.createRange();
      words.selectNodeContents(cell);
      return { words: cell.innerText.trim(), lines: words.getClientRects().length, right: words.getBoundingClientRect().right, next: cell.nextElementSibling.getBoundingClientRect().left };
    });
    const what = `${width}x${height}, text +${step}: ${JSON.stringify(head)}`;
    assert.match(head.words, /^(Time, )?UTC\+5:30$/, what);
    assert.equal(head.lines, 1, what);
    assert.ok(head.right <= head.next, what);
  }
});
