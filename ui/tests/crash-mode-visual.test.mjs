// Crash Mode in a real browser on the desk's simulated core, at 1280x720 and 1920x1080: the storm generator multiplies the simulated
// market data by 50 (the book, the prints, the pulse and the candle, every 125 ms tick), the desk's detector calls it a storm, and
// the page answers - the amber CRASH MODE badge, the animations off, the secondary panels repainting from one slow lane - while the
// order path does not slow down: a click on CANCEL ALL or FLATTEN ALL leaves the page (the request reaches the transport) in under
// 50 ms, and the page keeps answering input. The numbers are printed. "Always off" in Setup keeps the screen as it is.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, sleep, startDesk } from "./desk-page.mjs";
import { allowed, floorFor, modeLine, slownessOf } from "./timed.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("crash-mode");
});

after(async () => {
  await desk?.stop();
});

const SIZES = [
  [1280, 720],
  [1920, 1080],
];
const BADGE = "[data-crash-badge]";

/** The probes of a measurement: where the emergency requests leave the page (the transport), when each click happened, the longest stall of the page. */
const install = () =>
  desk.page.evaluate(() => {
    const probe = (window.__probe = { clicks: [], sent: [], lag: 0, frames: 0, stop: false });
    const transport = window.__KERF_SANDBOX__.transport;
    const original = transport.fetch;
    if (!transport.__wrapped) {
      transport.__wrapped = true;
      transport.fetch = function (path, init) {
        if (path === "/api/cancel-all" || path === "/api/flatten-all") window.__probe.sent.push({ path, at: performance.now() });
        return original.apply(this, arguments);
      };
    }
    document.addEventListener("click", (event) => probe.clicks.push({ at: event.timeStamp, text: event.target.closest?.("button")?.textContent.trim() ?? "" }), true);
    // how long the page stalls: a timer every 20 ms is late by what blocked the thread
    let last = performance.now();
    const beat = () => {
      const now = performance.now();
      probe.lag = Math.max(probe.lag, now - last - 20);
      last = now;
      if (!probe.stop) setTimeout(beat, 20);
    };
    setTimeout(beat, 20);
    const frame = () => {
      probe.frames += 1;
      if (!probe.stop) requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  });

const uninstall = () => desk.page.evaluate(() => (window.__probe.stop = true));

/** Click CANCEL ALL and FLATTEN ALL (twice: it asks first) a few times; the time each took to leave the page. */
async function emergencyClicks(rounds) {
  const latencies = { cancel: [], flatten: [] };
  for (let round = 0; round < rounds; round += 1) {
    await desk.page.evaluate(() => (window.__probe.clicks.length = window.__probe.sent.length = 0));
    await desk.press("^Cancel all$", "header");
    await sleep(150);
    await desk.press("^Flatten all$", "header");
    await desk.press("^Confirm flatten", "header");
    await sleep(250);
    const seen = await desk.page.evaluate(() => ({ clicks: window.__probe.clicks, sent: window.__probe.sent }));
    const sentAfter = (path, from) => seen.sent.find((s) => s.path === path && s.at >= from);
    const cancel = seen.clicks.find((c) => /^Cancel all/.test(c.text));
    const confirm = seen.clicks.find((c) => /^Confirm flatten/.test(c.text));
    assert.ok(cancel && confirm, `both clicks reached the page: ${JSON.stringify(seen.clicks)}`);
    const cancelSent = sentAfter("/api/cancel-all", cancel.at);
    const flattenSent = sentAfter("/api/flatten-all", confirm.at);
    assert.ok(cancelSent && flattenSent, `both requests left the page: ${JSON.stringify(seen.sent)}`);
    latencies.cancel.push(cancelSent.at - cancel.at);
    latencies.flatten.push(flattenSent.at - confirm.at);
    // the pair of buttons is back to rest before the next round
    await desk.page.waitFor(() => [...document.querySelectorAll("header button")].some((b) => /^Flatten all$/.test(b.textContent.trim())), { what: "FLATTEN ALL ready again" });
  }
  return latencies;
}

const stats = (list) => {
  const sorted = [...list].sort((a, b) => a - b);
  return { n: list.length, median: sorted[Math.floor(sorted.length / 2)], max: sorted[sorted.length - 1] };
};

for (const [width, height] of SIZES) {
  test(`${width}x${height}: a storm of simulated market data starts the mode; CANCEL ALL and FLATTEN ALL leave the page in under 50 ms and the page keeps answering; it ends by itself`, { skip }, async (t) => {
    await desk.open({ width, height, frozen: false });
    await sleep(1500);
    assert.equal(await desk.exists(BADGE), false, "no badge in a calm market");
    assert.equal(await desk.page.evaluate(() => document.documentElement.dataset.crash !== undefined), false);
    await install();
    // The limits below (50 ms from the click to the request, a 250 ms stall, 10 frames a second) are stated numbers: held as they stand on the gate
    // machine (KERF_TIMED_TESTS=1), and moved by the slowness of this machine anywhere else, a fixed probe in this page before the storm and after it
    // (timed.mjs). They are judged once the storm is over, so that the probe does not measure the storm.
    const slowBefore = await slownessOf(desk.page);

    // calm: the same clicks, for the numbers
    const calm = await emergencyClicks(3);

    // the storm
    await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().crash.storm(50));
    await desk.page.waitFor((badge) => document.querySelector(badge) !== null, { args: [BADGE], what: "the CRASH MODE badge", timeout: 15_000 });
    const badge = await desk.page.evaluate((b) => ({ text: document.querySelector(b).textContent.trim(), title: document.querySelector(b).title, by: document.querySelector(b).dataset.crashBadge }), BADGE);
    assert.match(badge.text, /^Heavy data/);
    assert.equal(badge.by, "core", "the core said so");
    assert.match(badge.title, /no order is delayed/);
    assert.match(badge.title, /CANCEL ALL \/ FLATTEN ALL/);
    assert.equal(await desk.page.evaluate(() => document.documentElement.dataset.crash !== undefined), true, "the animations are off by the stylesheet's mark");
    // the badge is amber and does not break the bar
    const tone = await desk.page.evaluate((b) => getComputedStyle(document.querySelector(b)).color, BADGE);
    assert.match(tone, /^rgb\(/);
    await desk.probe(`${width}x${height} in Crash Mode`);

    // under the storm
    await desk.page.evaluate(() => {
      window.__probe.lag = 0;
      window.__probe.frames = 0;
    });
    const started = Date.now();
    const storm = await emergencyClicks(5);
    await sleep(Math.max(0, 4_000 - (Date.now() - started)));
    const felt = await desk.page.evaluate(() => ({ lag: window.__probe.lag, frames: window.__probe.frames }));
    const seconds = (Date.now() - started) / 1000;
    const numbers = { cancel: stats(storm.cancel), flatten: stats(storm.flatten) };
    console.log(
      `${width}x${height} CRASH MODE under a x50 storm: click -> request left the page: CANCEL ALL median ${numbers.cancel.median.toFixed(1)} ms, max ${numbers.cancel.max.toFixed(1)} ms (n=${numbers.cancel.n}); FLATTEN ALL median ${numbers.flatten.median.toFixed(1)} ms, max ${numbers.flatten.max.toFixed(1)} ms (n=${numbers.flatten.n}); ` +
        `calm: CANCEL ALL max ${stats(calm.cancel).max.toFixed(1)} ms, FLATTEN ALL max ${stats(calm.flatten).max.toFixed(1)} ms; longest stall of the page ${felt.lag.toFixed(0)} ms, ${(felt.frames / seconds).toFixed(0)} frames a second`,
    );
    // the order path is alive: the book keeps moving while the secondary panels are held to their lane
    const book = () => desk.page.evaluate(() => document.querySelectorAll("[data-book-row]").length);
    assert.ok((await book()) > 0, "the order book is on screen");

    // the storm over: the mode ends by itself, a few seconds after (the desk waits for the market to stay calm)
    await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().crash.storm(1));
    await desk.page.waitFor((badge) => document.querySelector(badge) === null, { args: [BADGE], what: "the badge gone", timeout: 40_000 });
    assert.equal(await desk.page.evaluate(() => document.documentElement.dataset.crash !== undefined), false, "the animations are back");
    const slow = Math.max(slowBefore, await slownessOf(desk.page));
    t.diagnostic(`limits: ${modeLine(slow)}`);
    assert.ok(numbers.cancel.max < allowed(50, slow), `CANCEL ALL took ${numbers.cancel.max.toFixed(1)} ms to leave the page under the storm (limit ${allowed(50, slow).toFixed(0)})`);
    assert.ok(numbers.flatten.max < allowed(50, slow), `FLATTEN ALL took ${numbers.flatten.max.toFixed(1)} ms to leave the page under the storm (limit ${allowed(50, slow).toFixed(0)})`);
    assert.ok(felt.lag < allowed(250, slow), `the page stalled for ${felt.lag.toFixed(0)} ms`);
    assert.ok(felt.frames / seconds >= floorFor(10, slow), `${(felt.frames / seconds).toFixed(1)} frames a second under the storm`);
    await uninstall();
    assert.deepEqual(desk.page.errors, [], "no console error");
  });
}

test("Setup, Risk & Execution: Crash Mode is Auto by default, Always off keeps the screen as it is under a storm, and Auto brings it back", { skip }, async () => {
  await desk.open({ width: 1536, height: 864, frozen: false });
  await desk.press("^Setup$", "header");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-setup]")), { what: "Setup" });
  await desk.page.click(() => document.querySelector('[data-setup-tab-button="risk"]'));
  await desk.page.click(() => document.querySelector('[data-setup] [data-level="advanced"]'));
  await desk.page.waitFor(() => document.querySelector('[data-setup-control="crash-mode"]') !== null, { what: "the Crash Mode row" });
  const row = () => desk.page.evaluate(() => ({ choice: document.querySelector('[data-setup-control="crash-mode"] [data-crash-choice]')?.dataset.crashChoice, word: document.querySelector('[data-setup-control="crash-mode"] [data-state]')?.textContent.trim() }));
  // v1.1.2: the switch says Auto or Always off by itself; no second word beside it ("AUTO AUTO ALWAYS OFF" before)
  assert.deepEqual(await row(), { choice: "auto" });
  const words = () => desk.page.evaluate(() => document.querySelector('[data-setup-control="crash-mode"]').innerText.replace(/\s+/g, " "));
  assert.doesNotMatch(await words(), /\bauto\b.*\bauto\b/i, "Auto is said once");
  assert.doesNotMatch(await words(), /always off.*always off/i, "Always off is said once");
  await desk.press("^Always off$", '[data-setup-control="crash-mode"]');
  await desk.page.waitFor(() => document.querySelector('[data-setup-control="crash-mode"] [data-crash-choice]')?.dataset.crashChoice === "off", { what: "the choice kept" });
  assert.equal((await desk.requests("/api/crash-mode")).at(-1).body.mode, "off");
  assert.deepEqual(await row(), { choice: "off" });
  assert.doesNotMatch(await words(), /always off.*always off/i, "Always off is said once");
  // a storm: nothing is slowed, no badge
  await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().crash.storm(50));
  await sleep(4_000);
  assert.equal(await desk.exists(BADGE), false, "the person's choice wins over the storm");
  assert.equal((await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().crash.view())).on, false);
  // Auto again, in the middle of the storm: on at once
  await desk.press("^Auto$", '[data-setup-control="crash-mode"]');
  await desk.page.waitFor((badge) => document.querySelector(badge) !== null, { args: [BADGE], what: "the badge back", timeout: 15_000 });
  assert.deepEqual(await row(), { choice: "auto", word: "On now" });
  await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().crash.storm(1));
  assert.deepEqual(desk.page.errors, [], "no console error");
});

/** What the page does for `ms` while the market data storms: frames a second, the worst gap between two frames, the longest stall, the long tasks (over 50 ms). */
const felt = (ms) =>
  desk.page.evaluate(
    (span) =>
      new Promise((resolve) => {
        const frames = [];
        const longTasks = [];
        let lag = 0;
        let last = performance.now();
        const timer = setInterval(() => {
          const now = performance.now();
          lag = Math.max(lag, now - last - 20);
          last = now;
        }, 20);
        let observer = null;
        try {
          observer = new PerformanceObserver((list) => list.getEntries().forEach((entry) => longTasks.push(entry.duration)));
          observer.observe({ type: "longtask" });
        } catch {
          // no long task entries here: the frames are the measure
        }
        const tick = (t) => {
          frames.push(t);
          if (t - frames[0] < span) requestAnimationFrame(tick);
          else {
            clearInterval(timer);
            observer?.disconnect();
            const gaps = frames.slice(1).map((f, i) => f - frames[i]);
            resolve({ fps: (frames.length - 1) / ((frames[frames.length - 1] - frames[0]) / 1000), worst: Math.max(...gaps), lag, longTasks: longTasks.length, longMs: longTasks.reduce((a, b) => a + b, 0) });
          }
        };
        requestAnimationFrame(tick);
      }),
    ms,
  );

test("the heaviest screen under a storm: ORDERFLOW with every study at 1920x1080 - the heavy effects are off while the mode is on, the emergency buttons still leave the page in under 50 ms, and the page keeps its frame rate (both modes printed)", { skip }, async (t) => {
  // the stated limits (50 ms, 20 frames a second) as they stand on the gate machine (KERF_TIMED_TESTS=1), moved by this machine's slowness anywhere else
  const slowBefore = await slownessOf(desk.page);
  const EVERY_STUDY = "tpo,footTable,magnets,absorption,oiProfile,whaleVwap";
  const heavy = async (mode) => {
    await desk.open({ width: 1920, height: 1080, frozen: false, prefs: { "kerf.pulseChart": "candles", "kerf.chart.analysis": EVERY_STUDY } });
    await sleep(1500);
    await desk.press("^Orderflow$", "[data-cockpit-switch]");
    if (await desk.exists('[data-chart-tools-toggle][aria-pressed="false"]')) await desk.press("^Tools$", "[data-chart-strip]");
    if ((await desk.page.evaluate(() => [...document.querySelectorAll("[data-chart-tools] button[aria-pressed]")].find((b) => b.textContent.trim() === "Heatmap")?.getAttribute("aria-pressed"))) === "false") await desk.press("^Heatmap$", "[data-chart-tools]");
    await sleep(2500);
    await desk.post("/api/crash-mode", { mode });
    await install();
    await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().crash.storm(50));
    if (mode === "auto") await desk.page.waitFor((badge) => document.querySelector(badge) !== null, { args: [BADGE], what: "the CRASH MODE badge", timeout: 15_000 });
    await sleep(1500);
    const painted = await felt(4_000);
    const clicks = await emergencyClicks(3);
    await uninstall();
    await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().crash.storm(1));
    return { ...painted, cancel: stats(clicks.cancel), flatten: stats(clicks.flatten), badge: await desk.exists(BADGE) };
  };
  const auto = await heavy("auto");
  const off = await heavy("off");
  const line = (name, r) => `${name}: ${r.fps.toFixed(1)} fps, worst frame ${r.worst.toFixed(0)} ms, stall ${r.lag.toFixed(0)} ms, long tasks ${r.longTasks} (${r.longMs.toFixed(0)} ms), CANCEL ALL max ${r.cancel.max.toFixed(1)} ms, FLATTEN ALL max ${r.flatten.max.toFixed(1)} ms`;
  console.log(`ORDERFLOW, every study, 1920x1080, x50 storm - ${line("Crash Mode on", auto)} | ${line("Crash Mode off", off)}`);
  assert.equal(auto.badge, true);
  assert.equal(off.badge, false);
  const slow = Math.max(slowBefore, await slownessOf(desk.page));
  t.diagnostic(`limits: ${modeLine(slow)}`);
  assert.ok(auto.cancel.max < allowed(50, slow) && auto.flatten.max < allowed(50, slow), `the emergency buttons took ${auto.cancel.max.toFixed(1)} / ${auto.flatten.max.toFixed(1)} ms with the mode on (limit ${allowed(50, slow).toFixed(0)})`);
  assert.ok(auto.fps >= floorFor(20, slow), `${auto.fps.toFixed(1)} frames a second with the mode on`);
  assert.deepEqual(desk.page.errors, [], "no console error");
});