// v1.2.3, the latency badges in a real browser (src/rttLevel.ts, header/ConnectionStatus.tsx, RttBadge.tsx). Two surfaces, one rule: the
// connection in the header ("Slow · 301 ms", amber) and the badge in the header of ORDER ENTRY ("High RTT ~301 ms", amber) both turned
// amber at about 300 ms, which is a normal link outside Asia. Now both are neutral below 600 ms, say "High RTT" from 600 ms and "Slow"
// from 1000 ms, with the figure that made the link slow. Display only: nothing here guards trading (the stale-data guard, the feed
// watchdog and the hotkey locks have their own thresholds in the core, untouched).
//
// On the sandbox's simulated core, whose link the test slows with its own hook (`__KERF_SANDBOX__.rtt`, the acknowledgement or the socket's
// pings), as a real desk (the sandbox's own status says SANDBOX · SIMULATED FEED instead of the connection). At 1280x720, 1366x768 and 1920x1080;
// every test fails on any pageerror / console.error. KERF_SHOTS=<folder> saves screenshots. Needs Chrome, Chromium or Edge; skipped without.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v123-rtt");
});

after(async () => {
  await desk?.stop();
});

const SIZES = [
  [1280, 720],
  [1366, 768],
  [1920, 1080],
];
const SHOTS = process.env.KERF_SHOTS ? path.resolve(process.env.KERF_SHOTS) : null;
const shot = async (name) => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await desk.dismissToasts();
  await desk.settled();
  await desk.page.screenshot(path.join(SHOTS, `${name}.png`));
};
const errors = () => desk.page.errors.filter((e) => !/favicon/i.test(e));

/** The header's connection and the ticket's badge as they read now. */
const read = () =>
  desk.page.evaluate(() => {
    const ws = document.querySelector("[data-ws]");
    const text = ws?.querySelector("[data-ws-text]");
    const badge = document.querySelector("[data-ticket-header] [data-rtt-badge]");
    const probe = document.createElement("span");
    probe.className = "text-amber";
    document.body.append(probe);
    const amber = getComputedStyle(probe).color;
    probe.remove();
    return {
      header: ws ? { state: ws.dataset.wsState, text: text?.textContent.trim() ?? "", amber: text ? getComputedStyle(text).color === amber : false } : null,
      badge: badge ? { text: badge.textContent.replace(/\s+/g, " ").trim(), level: badge.dataset.rttLevel, title: badge.title, amber: getComputedStyle(badge).color === amber } : null,
    };
  });
const slow = (options) => desk.page.evaluate((o) => window.__KERF_SANDBOX__.rtt(o), options);
const settle = async (check) => {
  await desk.run(6);
  return check ? check() : undefined;
};

for (const size of SIZES) {
  const [width, height] = size;
  const at = `${width}x${height}`;

  test(`${at}: neutral below 600 ms, High RTT from 600, Slow from 1000: the header and the ticket say the same, with the figure that made the link slow`, { skip }, async () => {
    await desk.open({ width, height });
    await desk.asRealDesk();
    await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
    await desk.run(6);
    const fast = await read();
    assert.ok(fast.header, "the connection is in the header");
    assert.equal(fast.header.state, "live");
    assert.match(fast.header.text, /^\d+(\.\d)? ms$/, "the ping, neutral");
    assert.equal(fast.header.amber, false);
    assert.equal(fast.badge, null, "no badge on a fast link");

    // 229 ms green and 301 ms yellow were the screens of the report: both neutral now, and so is 599
    for (const ms of [229, 301, 450, 599]) {
      await slow({ ack_ms: ms });
      await settle();
      const r = await read();
      assert.equal(r.header.state, "live", `${ms} ms: the connection stays neutral`);
      assert.equal(r.header.amber, false, `${ms} ms: not amber`);
      assert.equal(r.badge, null, `${ms} ms: no badge`);
    }

    // from 600 ms: High RTT, amber, the figure of the slow acknowledgement
    for (const ms of [600, 640, 999]) {
      await slow({ ack_ms: ms });
      await settle();
      const r = await read();
      assert.equal(r.header.state, "high", `${ms} ms`);
      assert.equal(r.header.text, `High RTT · ${ms} ms`);
      assert.equal(r.header.amber, true);
      assert.deepEqual([r.badge.text, r.badge.level, r.badge.amber], [`High RTT ~${ms} ms`, "high", true]);
      assert.match(r.badge.title, new RegExp(`^High RTT \\(~${ms} ms\\): Anti-Snipe & Smart Maker need a low-latency VPS`));
    }
    await desk.probe(`${at} High RTT in the header and the ticket`, "main");
    await shot(`${at}-rtt-high`);

    // from 1000 ms: Slow
    for (const ms of [1000, 1250]) {
      await slow({ ack_ms: ms });
      await settle();
      const r = await read();
      assert.equal(r.header.state, "slow", `${ms} ms`);
      assert.equal(r.header.text, `Slow · ${ms} ms`);
      assert.equal(r.header.amber, true);
      assert.deepEqual([r.badge.text, r.badge.level, r.badge.amber], [`Slow ~${ms} ms`, "slow", true]);
      assert.match(r.badge.title, new RegExp(`^Slow \\(~${ms} ms\\): `));
    }
    await desk.probe(`${at} Slow in the header and the ticket`, "main");
    await shot(`${at}-rtt-slow`);

    // the socket's pings tell the same: five in a row from 600 ms (250 ms pings are a normal link)
    await slow({ ack_ms: null, ws_ms: 250 });
    await settle();
    let r = await read();
    assert.equal(r.header.state, "live", "250 ms pings: neutral");
    assert.equal(r.badge, null);
    await slow({ ws_ms: 640 });
    await settle();
    r = await read();
    assert.equal(r.header.state, "high");
    assert.equal(r.header.text, "High RTT · 640 ms");
    assert.equal(r.badge.text, "High RTT ~640 ms");

    // and a fast link again: both go
    await slow(null);
    await settle();
    r = await read();
    assert.equal(r.header.state, "live");
    assert.equal(r.badge, null);

    // an older core flags 300 ms with a figure below 600: neutral, whatever it flags
    await desk.page.evaluate(() => {
      const box = window.__KERF_SANDBOX__;
      const was = box.mangle;
      box.mangle = (message) => {
        const out = was ? was(message) : message;
        return out.t === "state" ? { ...out, rtt: { ack_p50_ms: 301, ack_samples: 20, ws_p50_ms: null, ws_samples: 0, high: true, shown_ms: 301, text: "High RTT (~301 ms): the older core's sentence" } } : out;
      };
    });
    await settle();
    r = await read();
    assert.equal(r.header.state, "live", "an older core's 300 ms flag is below the rule");
    assert.equal(r.badge, null);
    assert.deepEqual(errors(), [], "no console error");
  });
}
