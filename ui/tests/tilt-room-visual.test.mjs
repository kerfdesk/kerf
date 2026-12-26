// The Tilt Guard's head-room in the top bar and in Desk Health, in a real browser on the desk's simulated core. Since v1.2.1 the head-room is a row of
// the Desk Health & Guardrails popover (always: Off, or the day's result against its limit, the losing streak against its limit, only the limits that are
// switched on, soft marked, the size cap while it holds) and comes into the bar as a chip only when it needs the eye: quiet under 60 % of a limit (no
// chip), amber from 60 %, the ask colour from 85 %, and the lock chip with its countdown instead of it while a lock runs. A click on a chip opens Setup on
// the Tilt Guard block; so does the row's Setup button. At 1920x1080, 1440x900 and 1280x720 with the bar still fitting (no overflow, nothing clipped,
// the mode switch whole).
//
// KERF_SHOTS=<folder> saves the top bar in each state. Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("tilt-room");
});

after(async () => {
  await desk?.stop();
});

const SIZES = [
  [1920, 1080],
  [1440, 900],
  [1280, 720],
];
const OFF = { mode: "off", daily_max_loss_usd: null, daily_max_loss_pct: null, max_consecutive_losses: null, revenge_multiplier: null, revenge_window_min: 30, cooldown_min: 30, day_start_utc_hour: 0 };
const SHOTS = process.env.KERF_SHOTS ? path.resolve(process.env.KERF_SHOTS) : null;

const setup = async (config) => {
  await desk.post("/api/tilt/config", config);
  await desk.run(2);
};
const losingTrade = async () => {
  const trade = await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().simulateLosingTrade());
  await desk.run(4);
  return trade;
};
const dayNet = async () => (await desk.state()).tilt.day.net_usd;
const CHIP = "header [data-tilt-room]";
const waitChip = (what) => desk.page.waitFor(() => Boolean(document.querySelector("header [data-tilt-room]")), { what });
const waitNoChip = (what) => desk.page.waitFor(() => !document.querySelector("header [data-tilt-room]"), { what });
// the colours move over a moment (the chip's transitions): the frame the tone asks for, once it has been reached
const FRAME = { amber: "rgba(239, 195, 88, 0.6)", ask: "rgba(236, 97, 107, 0.7)" };
const settled = (tone) =>
  desk.page.waitFor((t, frame) => { const el = document.querySelector("header [data-tilt-room]"); return el !== null && el.dataset.tiltRoom === t && getComputedStyle(el).borderColor === frame; }, { args: [tone, FRAME[tone]], what: `the ${tone} frame` });
const shot = async (name) => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  const clip = await desk.page.evaluate(() => {
    const box = document.querySelector("header.hdr").getBoundingClientRect();
    return { x: 0, y: 0, width: window.innerWidth, height: Math.ceil(box.bottom) + 28, scale: 1 };
  });
  const { data } = await desk.page.cdp("Page.captureScreenshot", { format: "png", clip });
  const { writeFile } = await import("node:fs/promises");
  await writeFile(path.join(SHOTS, `${name}.png`), Buffer.from(data, "base64"));
};

/** The chip in the bar now (null while the head-room is quiet): its words in full, its tone, its frame, where it sits. */
const chip = () =>
  desk.page.evaluate(() => {
    const el = document.querySelector("header [data-tilt-room]");
    if (!el) return null;
    const bar = document.querySelector("header.hdr");
    const mode = document.querySelector("[data-mode-chip]");
    const box = el.getBoundingClientRect();
    const barBox = bar.getBoundingClientRect();
    return {
      tone: el.dataset.tiltRoom,
      mode: el.dataset.tiltRoomMode,
      text: el.querySelector(".fit-long-1").textContent.replace(/\s+/g, " ").trim(),
      title: el.title,
      dashed: getComputedStyle(el).borderStyle.includes("dashed"),
      ink: getComputedStyle(el).color,
      border: getComputedStyle(el).borderColor,
      cut: el.scrollWidth > el.clientWidth + 1,
      inside: box.left >= barBox.left - 0.5 && box.right <= barBox.right + 0.5,
      afterMode: box.left >= mode.getBoundingClientRect().right - 1,
      fit: Number(bar.dataset.fit),
      overflow: bar.scrollWidth > bar.clientWidth + 0.5,
    };
  });

/** The row of Desk Health: its value, the colour of it and its tooltip. The popover is opened to read it and closed again. */
const row = async () => {
  await desk.page.click(() => document.querySelector("[data-desk-health]"));
  await desk.page.waitFor(() => document.querySelector('[data-health-row="tilt"]') !== null, { what: "Desk Health" });
  const facts = await desk.page.evaluate(() => {
    const el = document.querySelector('[data-health-row="tilt"]');
    const value = el.querySelector("[data-health-value]");
    return { text: value.textContent.replace(/\s+/g, " ").trim(), ink: getComputedStyle(value).color, title: el.title };
  });
  await desk.key("Escape");
  await desk.page.waitFor(() => document.querySelector('[role="dialog"][aria-label="Desk Health & Guardrails"]') === null, { what: "Desk Health closed" });
  return facts;
};

/** What the bar holds that a trader reads is whole and where the layout puts it. */
const barFacts = () =>
  desk.page.evaluate(() => {
    const bar = document.querySelector("header.hdr");
    const right = window.innerWidth;
    const visible = (el) => el.offsetParent !== null && el.getBoundingClientRect().width > 0;
    const named = {
      mode: document.querySelector("[data-mode-chip]"),
      ws: document.querySelector("[data-ws]"),
      account: document.querySelector("[data-hdr-account]"),
      setup: [...bar.querySelectorAll("button")].find((b) => b.textContent.trim() === "Setup"),
      cancelAll: [...bar.querySelectorAll("button")].find((b) => /cancel all/i.test(b.textContent)),
      flattenAll: [...bar.querySelectorAll("button")].find((b) => /flatten all/i.test(b.textContent)),
      palette: [...bar.querySelectorAll("button")].find((b) => b.querySelector("[data-palette-key]") || /search markets/i.test(b.title)),
      quit: [...bar.querySelectorAll("button")].find((b) => /quit engine/i.test(b.title)),
    };
    const out = {};
    for (const [name, el] of Object.entries(named)) {
      const box = el?.getBoundingClientRect();
      out[name] = el ? { shown: visible(el), inside: box.right <= right + 0.5 && box.left >= -0.5, whole: el.scrollWidth <= el.clientWidth + 1 } : null;
    }
    return { fit: Number(bar.dataset.fit), overflow: bar.scrollWidth > bar.clientWidth + 0.5, items: out };
  });

for (const [width, height] of SIZES) {
  const at = `${width}x${height}`;

  test(`${at}: nothing in the bar while the guard is off; soft with no limit says so; the limits that are on are the parts, in Desk Health; the bar fits`, { skip }, async () => {
    await desk.open({ width, height });
    assert.equal(await chip(), null, "off: nothing in the bar");
    assert.equal(await desk.exists("[data-tilt-chip]"), false);
    assert.equal((await row()).text, "Off", "and the row of Desk Health says so");
    assert.equal(await desk.exists("[data-health-dot]"), false, "no dot on the button");
    // soft with nothing switched on: a quiet, honest marker, and the guard that checks nothing is not calm: it comes into the bar
    await setup({ ...OFF, mode: "soft" });
    await waitChip("the marker");
    let facts = await chip();
    assert.match(facts.text, /TILT · (no limits|none)$/, `${at}: ${facts.text}`);
    assert.equal(facts.tone, "amber", "a guard that checks nothing is not calm");
    assert.equal(facts.mode, "soft");
    assert.match(facts.text, /^soft /, "soft is said in words");
    assert.match(facts.title, /No limit is switched on, so the guard checks nothing yet/);
    // the dollar limit alone: calm, so a row of Desk Health and no chip
    await setup({ ...OFF, mode: "hard", daily_max_loss_usd: 50 });
    await waitNoChip("no chip while the day is quiet");
    let line = await row();
    assert.equal(line.text, "Day $0 / -$50", at);
    assert.equal(line.ink, "rgb(243, 245, 246)", "level 1");
    // the streak alone
    await setup({ ...OFF, mode: "hard", max_consecutive_losses: 3 });
    assert.equal((await row()).text, "L 0/3");
    // both
    await setup({ ...OFF, mode: "hard", daily_max_loss_usd: 50, max_consecutive_losses: 3 });
    assert.equal((await row()).text, "Day $0 / -$50 · L 0/3");
    // the percent limit: the core works the dollars out from the account's value at the day's start
    await setup({ ...OFF, mode: "hard", daily_max_loss_pct: 0.5 });
    await desk.run(2);
    line = await row();
    assert.match(line.text, /^Day \$0 \/ -\$\d[\d,]*$/, `${at}: a percent limit shows its dollars`);
    assert.match(line.title, /\(0\.5% of the \$[\d,.]+ the account held at the day's start\)/);
    // with both limits and the soft mark the row says soft and the bar still fits with nothing moved
    await setup({ ...OFF, mode: "soft", daily_max_loss_usd: 50, max_consecutive_losses: 3 });
    line = await row();
    assert.equal(line.text, "soft Day $0 / -$50 · L 0/3");
    const bar = await barFacts();
    assert.equal(bar.overflow, false, `${at}: the bar does not overflow (level ${bar.fit})`);
    for (const [name, item] of Object.entries(bar.items)) assert.ok(item === null || (item.shown && item.inside && item.whole), `${at}: "${name}" is whole: ${JSON.stringify(item)}`);
    await shot(`room-soft-${at}`);
    await desk.probe(`${at} · the bar with the guard on`);
    // Off again
    await setup(OFF);
    await waitNoChip("no chip");
    assert.equal((await row()).text, "Off");
  });

  test(`${at}: the day and the streak turn amber from 60 % and the ask colour from 85 % (a chip comes into the bar, the dot counts it); a lock replaces it with the lock chip; the size cap is a part of it`, { skip }, async () => {
    await desk.open({ width, height });
    await setup({ ...OFF, mode: "hard", daily_max_loss_usd: 1000, max_consecutive_losses: 3 });
    // one losing trade: 1 of 3 and a few dollars of a thousand: quiet
    await losingTrade();
    const loss = -(await dayNet());
    assert.ok(loss > 1 && loss < 20, `the sandbox's losing trade is a few dollars: ${loss}`);
    await waitNoChip("quiet");
    let line = await row();
    assert.equal(line.text, `Day -$${loss.toFixed(2)} / -$1,000 · L 1/3`, at);
    // tighten the daily limit so that the day is at 70 %: amber (the streak is at a third)
    await setup({ ...OFF, mode: "hard", daily_max_loss_usd: Number((loss / 0.7).toFixed(2)), max_consecutive_losses: 3 });
    await settled("amber");
    let facts = await chip();
    assert.equal(facts.tone, "amber", `${at}: 70 % of the day`);
    assert.match(facts.border, /rgba?\(239, 195, 88/, "the frame is amber");
    assert.equal(facts.ink, "rgb(239, 195, 88)", "and so is its ink");
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-health-dot]")?.dataset.healthCount), "1", "the button counts it");
    // and to 90 %: the ask colour
    await setup({ ...OFF, mode: "hard", daily_max_loss_usd: Number((loss / 0.9).toFixed(2)), max_consecutive_losses: 3 });
    await settled("ask");
    facts = await chip();
    assert.equal(facts.tone, "ask", `${at}: 90 % of the day`);
    assert.match(facts.border, /rgba?\(236, 97, 107/, "the frame is red");
    // red ink on the chip's red tint is the palette's lighter red (v1.2.1: it reads at AA there)
    assert.equal(facts.ink, "rgb(245, 141, 149)");
    await shot(`room-ask-${at}`);
    // the streak alone: 2 of 3 is amber
    await setup({ ...OFF, mode: "hard", daily_max_loss_usd: 1000, max_consecutive_losses: 3 });
    await losingTrade();
    await settled("amber");
    facts = await chip();
    assert.equal(facts.tone, "amber", `${at}: 2 of 3 losing trades: ${facts.text}`);
    assert.equal(facts.text.includes("2/3"), true, facts.text);
    await shot(`room-amber-${at}`);
    // the size cap joins the indicator while it holds
    await setup({ ...OFF, mode: "hard", daily_max_loss_usd: 1000, max_consecutive_losses: 3, revenge_multiplier: 2, revenge_window_min: 30 });
    line = await row();
    assert.ok(/cap/i.test(line.text), `${at}: the size cap: ${line.text}`);
    assert.match(line.title, /Size limit: after the losing \$\d+(\.\d\d)? trade on \w+ an entry may be at most \$[\d,.]+ for \d\d:\d\d more\. Smaller entries pass\./);
    await shot(`room-cap-${at}`);
    // the streak reaches its limit: the lock chip is the bar's, the head-room chip is gone
    await losingTrade();
    await desk.page.waitFor(() => Boolean(document.querySelector("header [data-tilt-chip]")), { what: "the lock chip" });
    assert.equal(await chip(), null, `${at}: the lock chip wins`);
    const lock = await desk.page.evaluate(() => {
      const el = document.querySelector("header [data-tilt-chip]");
      const shown = [...el.querySelectorAll("span")].find((s) => getComputedStyle(s).display !== "none");
      return { kind: el.dataset.tiltChip, text: shown.textContent.trim() };
    });
    assert.equal(lock.kind, "lock");
    assert.match(lock.text, /^(Tilt lock|Lock) \d+:\d\d$/);
    await shot(`room-lock-${at}`);
    const bar = await barFacts();
    assert.equal(bar.overflow, false, `${at}: the bar fits with the lock chip`);
    assert.deepEqual(desk.page.errors, []);
  });
}

test("the head-room is read in Desk Health and the row's Setup button opens Setup on the Tilt Guard block; so does a chip; the tooltip says what it measures", { skip }, async () => {
  await desk.open({ width: 1536, height: 864 });
  await setup({ ...OFF, mode: "hard", daily_max_loss_usd: 50, max_consecutive_losses: 3 });
  await waitNoChip("calm: no chip");
  const facts = await row();
  assert.match(facts.title, /^Tilt Guard \(hard\): the head-room before a lock\./);
  assert.match(facts.title, /Day: \+?\$0\.00 against a -\$50\.00 limit, 0% used; new entries lock when the day is down \$50\.00; the day ends in /);
  assert.match(facts.title, /Losing streak: 0 of 3; 3 more losing trades and it locks new entries for 30 min\./);
  assert.match(facts.title, /Click to open its settings\.$/);
  // the row's button
  await desk.page.click(() => document.querySelector("[data-desk-health]"));
  await desk.page.waitFor(() => document.querySelector('[data-health-row="tilt"] button') !== null, { what: "the row" });
  await desk.page.click(() => document.querySelector('[data-health-row="tilt"] button'));
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-setup]")) && Boolean(document.querySelector("[data-tilt-guard]")), { what: "Setup on the block" });
  assert.equal(await desk.page.evaluate(() => document.querySelector('[data-setup-tab-button][aria-selected="true"]').dataset.setupTabButton), "risk");
  await desk.key("Escape");
  await desk.page.waitFor(() => !document.querySelector("[data-setup]"), { what: "Setup closed" });
  // a chip does the same: soft with no limit is amber and in the bar
  await setup({ ...OFF, mode: "soft" });
  await waitChip("the chip");
  assert.equal(await desk.page.evaluate(() => document.querySelector("header [data-tilt-room]").tagName), "BUTTON");
  await desk.page.click(() => document.querySelector("header [data-tilt-room]"));
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-setup]")) && Boolean(document.querySelector("[data-tilt-guard]")), { what: "Setup on the block from the chip" });
  await desk.key("Escape");
  await desk.page.waitFor(() => !document.querySelector("[data-setup]"), { what: "Setup closed" });
  // the soft mark in words
  await setup({ ...OFF, mode: "soft", daily_max_loss_usd: 50 });
  assert.match((await row()).text, /^soft (Day \$0 \/ -\$50|0\/-50)$/, "the word soft before the figures");
  assert.deepEqual(desk.page.errors, []);
});
