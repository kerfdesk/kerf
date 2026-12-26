// PAPER keeps no account between starts (the live walk of 1.3.0, L-15). After a restart the desk had $10,000 and nothing open, the bar still said
// "Today -$3.11", and nothing said why. The core now counts the day of a PAPER desk from the account of this start and says so in its Tilt Guard view
// (`tilt.account`); the page says one line once for each start, the Today figure's hint names what it counts, and the stopped screen of a PAPER desk
// says before the next start that nothing of it is kept. The desk's simulated core is given the `tilt.account` a real PAPER desk sends.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;
const SHOTS = process.env.KERF_SHOTS;

before(async () => {
  if (skip) return;
  desk = await startDesk("paper-fresh");
  if (SHOTS) mkdirSync(SHOTS, { recursive: true });
});

after(async () => {
  await desk?.stop();
});

const shot = async (name) => {
  if (!SHOTS) return;
  const { data } = await desk.page.cdp("Page.captureScreenshot", { format: "png" });
  writeFileSync(path.join(SHOTS, `${name}.png`), Buffer.from(data, "base64"));
};

/** Counts every time the line comes on screen, and gives the core's state the account of a PAPER desk that began at `since`. */
const paperDesk = (since, earlier) =>
  desk.page.evaluate(
    (at, had) => {
      if (!window.__freshSeen) {
        window.__freshSeen = { times: 0, texts: [] };
        new MutationObserver((records) => {
          for (const record of records) {
            for (const node of record.addedNodes) {
              const text = node.textContent ?? "";
              if (/Paper starts fresh/.test(text)) {
                window.__freshSeen.times += 1;
                window.__freshSeen.texts.push(text.match(/Paper starts fresh[^.]*\.[^.]*\./)?.[0] ?? text);
              }
            }
          }
        }).observe(document.body, { childList: true, subtree: true });
      }
      window.__KERF_SANDBOX__.mangle = (m) => (m.t === "state" && m.tilt ? { ...m, tilt: { ...m.tilt, paper: true, account: { since_ms: at, earlier_trades: had } } } : m);
    },
    since,
    earlier,
  );
const seen = () => desk.page.evaluate(() => window.__freshSeen);
const day = () =>
  desk.page.evaluate(() => {
    const el = document.querySelector("[data-desk-day]");
    return el ? { hint: el.dataset.hintDay ?? "", closed: el.dataset.hintClosed ?? null, fees: el.dataset.hintFees ?? null, saved: el.dataset.hintSaved ?? null, since: el.dataset.deskDaySince ?? null } : null;
  });
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("after a start a PAPER desk says once that its account is new and where the earlier trades are; the Today figure says it counts that account", { skip }, async () => {
  await desk.open({ width: 1440, height: 900, desk: "modes", labs: false });
  const before = await day();
  assert.match(before.hint, /^What you made since \d\d:00 UTC, after fees\./, "a desk whose account is as old as the day: the day's hint");
  // a start of this minute: the account is younger than the day
  const since = await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().state().now);
  await paperDesk(since, true);
  await desk.run(6);
  await desk.page.waitFor(() => window.__freshSeen.times > 0, { what: "the line of the fresh account", timeout: 5_000 });
  const equity = (await desk.state()).session.account_value;
  const said = await seen();
  assert.equal(said.texts[0], `Paper starts fresh at $${Math.round(equity).toLocaleString("en-US")}. Earlier trades stay in Review.`);
  await shot("paper-fresh-1440");
  const now = await day();
  assert.match(now.hint, /^What this Paper account made since it began at \d\d:\d\d \S+, after fees\. Paper starts fresh with every start of KERF: earlier trades stay in Review\.$/);
  assert.equal(now.since, String(since));
  assert.deepEqual([now.closed, now.fees, now.saved], [null, null, null], "the figures of the whole day are not put beside the account's");
  // more of the same start says nothing more: the page is told again and again, and the page is loaded again
  await desk.run(20);
  await pause(400);
  assert.equal((await seen()).times, said.times, "once");
  assert.equal(await desk.stored("kerf.paperFreshSaid"), String(since));
});

test("the same start in a page loaded again says nothing; the next start says it again; a desk that never traded says nothing", { skip }, async () => {
  // the browser remembers the start it said the line for
  const since = 1_800_000_000_000;
  await desk.open({ width: 1440, height: 900, desk: "modes", labs: false, prefs: { "kerf.paperFreshSaid": String(since) } });
  await paperDesk(since, true);
  await desk.run(12);
  await pause(600);
  assert.equal((await seen()).times, 0, "said for this start already");
  await paperDesk(since + 60_000, true);
  await desk.run(6);
  await desk.page.waitFor(() => window.__freshSeen.times > 0, { what: "the line of the next start", timeout: 5_000 });
  const times = (await seen()).times;
  await paperDesk(since + 120_000, false);
  await desk.run(12);
  await pause(600);
  assert.equal((await seen()).times, times, "no earlier trade: nothing to say");
});

test("the stopped screen of a PAPER desk says that nothing of it is kept and what the next start has", { skip }, async () => {
  await desk.open({ width: 1440, height: 900, desk: "modes", labs: false });
  await desk.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 300 });
  await desk.run(12);
  await desk.post("/api/quit").catch(() => {});
  await desk.page.waitFor(() => document.querySelector("[data-stopped-reconnect]") !== null, { what: "the stopped screen after the quit" });
  const words = await desk.page.evaluate(() => document.querySelector("[data-stopped-paper]")?.innerText.replace(/\s+/g, " ").trim() ?? null);
  assert.equal(words, "Paper keeps none of it: positions, orders and tasks end with this KERF. The next start has a fresh Paper account; the trades stay in Review.");
  assert.match(await desk.text("[data-stopped-left]"), /WHAT WAS OPEN IN PAPER/i);
  await shot("paper-stopped-1440");
});
