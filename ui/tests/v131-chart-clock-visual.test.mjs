// The chart, the tape and the market strip by the desk's one clock (src/deskTime.ts). The computer is in India (UTC+5:30, a zone no whole hour hides):
// the axis of the chart is in its time and turns to UTC with Setup, Workspace, Time, with the labels already drawn; so does a trade already on the
// tape. Funding is paid on the hour of UTC, so the minutes left to it are the same wherever the desk runs.
//
// Run: node --test tests/v131-chart-clock-visual.test.mjs

import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { skip, sleep, startDesk } from "./desk-page.mjs";

let desk;
before(async () => {
  if (skip) return;
  desk = await startDesk("chart-clock");
  await desk.page.cdp("Emulation.setTimezoneOverride", { timezoneId: "Asia/Kolkata" });
});
after(async () => {
  await desk?.stop();
});

const wait = (fn, what, args = []) => desk.page.waitFor(fn, { what, args });
const minutesOf = (text) => Number(text.slice(0, 2)) * 60 + Number(text.slice(3, 5));
const textOf = (minutes) => `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
const inUtc = (text) => textOf((minutesOf(text) - 330 + 1440) % 1440);

/** What the time axis draws from now on: the times alone, as the canvas is given them. */
const axis = async () => {
  await desk.page.evaluate(() => {
    if (!window.__drawn) {
      const own = CanvasRenderingContext2D.prototype.fillText;
      CanvasRenderingContext2D.prototype.fillText = function (text, ...rest) {
        window.__drawn.push(String(text));
        return own.call(this, text, ...rest);
      };
    }
    window.__drawn = [];
  });
  await desk.run(2);
  await sleep(400);
  return [...new Set((await desk.page.evaluate(() => window.__drawn)).filter((text) => /^\d\d:\d\d$/.test(text)))].sort();
};
const lines = (selector) => desk.page.evaluate((s) => [...document.querySelectorAll(s)].slice(0, 12).map((row) => /\d\d:\d\d:\d\d/.exec(row.innerText)?.[0]).filter(Boolean), selector);
const clockTo = async (name) => {
  await desk.page.click(() => document.querySelector("[data-setup-gear]"));
  await wait(() => document.querySelector("[data-setup]") !== null, "Setup");
  await desk.page.click(() => [...document.querySelectorAll('[data-setup] [role="tab"]')].find((b) => /^Workspace/.test(b.innerText.trim())));
  await wait(() => document.querySelector('[data-setup-control="time"]') !== null, "the row Time");
  await desk.press(`^${name}$`, '[data-setup-control="time"]');
  await desk.page.click(() => document.querySelector('[data-setup] button[aria-label^="Close"]'));
  await wait(() => document.querySelector("[data-setup]") === null, "Setup closed");
};

test("the axis of the chart is in the computer's time, and in UTC once the desk is", { skip, timeout: 180_000 }, async () => {
  await desk.open({ width: 1440, height: 900, desk: "modes", labs: false, coin: "BTC" });
  assert.equal(await desk.page.evaluate(() => -new Date().getTimezoneOffset()), 330, "the page runs in India");
  await desk.run(5);
  const local = await axis();
  assert.ok(local.length >= 3, `the axis says ${local}`);
  await clockTo("UTC");
  const utc = await axis();
  assert.ok(utc.length >= 3, `the axis says ${utc}`);
  // the same ticks, each by the other clock (one may have come or gone at an edge meanwhile)
  const same = local.map(inUtc).filter((text) => utc.includes(text));
  assert.ok(same.length >= Math.min(local.length, utc.length) - 1, `Local ${local}, UTC ${utc}`);
  assert.deepEqual(desk.page.errors, []);
});

/** A line that was there before the switch is one of those in UTC after it: a memoized line is written anew. */
async function followsTheClock(selector) {
  await wait((s) => document.querySelectorAll(s).length > 3, selector, [selector]);
  const before = await lines(selector);
  assert.ok(before.length > 3, `${selector} has times: ${before}`);
  // changed in another window of the desk: the core tells this one
  await desk.post("/api/prefs", { section: "clock", value: { v: 1, zone: "utc" } });
  await sleep(300);
  const now = await lines(selector);
  const kept = before.map((text) => inUtc(text) + text.slice(5)).filter((text) => now.includes(text));
  assert.ok(kept.length > 0, `${selector} said ${before.slice(0, 4)}, and says ${now.slice(0, 4)}`);
  assert.ok(before.every((text) => !now.includes(text)), "none is left in the time before");
}

test("a trade already on the tape follows the switch, on the desk of 1.2.3 and in X-Ray", { skip, timeout: 240_000 }, async () => {
  await desk.open({ width: 1440, height: 900, labs: false, coin: "BTC" });
  await desk.run(20);
  await desk.page.click(() => [...document.querySelectorAll("button")].find((b) => b.textContent.trim() === "Tape" && b.offsetParent));
  await followsTheClock("[data-tape-row]");
  await desk.open({ width: 1920, height: 1080, desk: "modes", labs: false, coin: "BTC" });
  await desk.page.click(() => document.querySelector("[data-desk-layout-menu]"));
  await wait(() => document.querySelector('[data-desk-layout-item="scalper"]') !== null, "the layouts");
  await desk.page.click(() => document.querySelector('[data-desk-layout-item="scalper"]'));
  await wait(() => document.querySelector('[data-panel-kind="xray"] [data-xray-panel]') !== null, "the X-Ray panel");
  // the panel opens on the tape or on X-Ray, whichever was seen last
  await desk.page.evaluate(() => [...document.querySelectorAll('[data-panel-kind="xray"] button[aria-pressed="false"]')].find((b) => b.textContent.trim() === "X-Ray")?.click());
  await desk.run(60);
  await followsTheClock("[data-xray-row]");
  assert.deepEqual(desk.page.errors, []);
});

test("the minutes to funding are counted to the hour of UTC", { skip, timeout: 120_000 }, async () => {
  await desk.open({ width: 1440, height: 900, desk: "modes", labs: false, coin: "BTC" });
  const seen = await desk.page.evaluate(() => ({ text: document.querySelector("[data-market-strip]").innerText.replace(/\s+/g, " "), left: 60 - new Date().getUTCMinutes() }));
  const said = Number(/next in (\d+) min/.exec(seen.text)?.[1]);
  assert.ok(Math.abs(said - seen.left) <= 1, `${seen.left} min are left: ${seen.text}`);
});
