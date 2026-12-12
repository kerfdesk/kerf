// v1.2.3, the last findings of the UI audit (tests/v123-audit-run.mjs) in a real browser, on the simulated core. Each test holds what the audit found:
//
//   3  the ticket's summary in the loading state (the desk has said nothing yet): "Waiting for your fee rates." is one whole line in the fee row at every size,
//      where "Waiting for the account's fee rates." wrapped to two lines in a box of one and lost 15 px of its height (the text grew from 10 to 11 px with the
//      type roles and the box did not)
//   4  "Open in TV" where the chart has nothing to open (no market, a HIP-3 market, a spot pair) is a DISABLED button with the reason in its tooltip, not a
//      faded span: the audit's contrast rule exempts an inactive control, and a person using a screen reader hears that it is unavailable
//   5  the page does not scroll at 1280x720 and 1366x768 with a banner under the header, or with two of them: the view-only window's banner and FLATTEN ALL
//      unverified together were 66 px at 6 px of padding above and below and took the classic page 2 px short of the 602 px its parts need (the audit's
//      scene banners/flatten-unverified); a banner is 25 px (33 with its button) now
//
// The audit's own probe (tests/v123-audit-lib.mjs probeAll) is the measure, so a test fails where the audit would. Needs Chrome, Chromium or Edge; skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";
import { probeAll } from "./v123-audit-lib.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v123-audit2-fixes");
});

after(async () => {
  await desk?.stop();
});

const errors = () => desk.page.errors.filter((e) => !/favicon/i.test(e));

/** The audit's loading state: the core says hello and that it is connected, and nothing after it. Installed before the page's own scripts run. */
const HOLD = `(() => {
  let box;
  Object.defineProperty(window, "__KERF_SANDBOX__", { configurable: true, get: () => box, set: (value) => {
    box = value;
    value.mangle = (m) => (m.t === "hello" || m.t === "connection" ? m : { t: "noop" });
  } });
})();`;
const popReady = () => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelector("#root")?.children.length > 0;

/** Opens the desk held in its loading state, and runs `then` while the hook is on; the hook is taken off again after. */
async function whileLoading(options, then) {
  const { identifier } = await desk.page.cdp("Page.addScriptToEvaluateOnNewDocument", { source: HOLD });
  try {
    await desk.open({ ...options, ready: popReady });
    await desk.page.evaluate(() => document.querySelectorAll("button").forEach((b) => /^got it$/i.test(b.textContent.trim()) && b.click()));
    await desk.run(8);
    await then();
  } finally {
    await desk.page.cdp("Page.removeScriptToEvaluateOnNewDocument", { identifier });
  }
}

/** The audit's cockpit switch: the workspace of a mode, pressed only when it is not on. */
async function chooseMode(id) {
  const on = await desk.page.evaluate((i) => document.querySelector(`[data-cockpit-mode="${i}"]`)?.getAttribute("aria-pressed"), id);
  assert.notEqual(on, null, `a cockpit switch for ${id}`);
  if (on !== "true") await desk.page.click((i) => document.querySelector(`[data-cockpit-mode="${i}"]`), id);
  await desk.page.waitFor((i) => document.querySelector("[data-workspace]") !== null && document.querySelector("[data-cockpit-switch]")?.dataset.cockpit === i, { args: [id], what: `the ${id} workspace`, timeout: 12_000 });
  await desk.run(8);
  await desk.settled();
}

// ---------------------------------------------------------------- 3: the fee row of the summary says its one sentence whole

const feeRow = () =>
  desk.page.evaluate(() => {
    const box = document.querySelector('[data-summary="fees"]');
    const span = box && [...box.querySelectorAll("span")].find((s) => /^Waiting for/.test(s.textContent ?? ""));
    if (!box || !span) return null;
    const range = document.createRange();
    range.selectNodeContents(span);
    const rects = [...range.getClientRects()].filter((r) => r.width > 0);
    const b = box.getBoundingClientRect();
    return { text: span.textContent, lines: new Set(rects.map((r) => Math.round(r.top))).size, over: Math.max(...rects.map((r) => r.bottom)) - (b.bottom - box.clientTop), summary: document.querySelector("[data-ticket-summary]").dataset.ticketSummary, boxWidth: Math.round(b.width) };
  });

for (const [width, height, mode] of [
  [1366, 768, "classic"],
  [1280, 720, "classic"],
  [1280, 720, "orderflow"],
  [1920, 1080, "classic"],
]) {
  test(`${width}x${height} ${mode}: in the loading state the summary's fee row is one whole line, and the audit finds no cut text in the summary`, { skip }, async () => {
    await whileLoading({ width, height, labs: false }, async () => {
      if (mode !== "classic") await chooseMode(mode);
      await desk.page.waitFor(() => document.querySelector('[data-summary="fees"]') !== null, { what: "the summary's fee row" });
      const row = await feeRow();
      assert.ok(row, "the row says it is waiting");
      assert.equal(row.lines, 1, `one line in a ${row.boxWidth}px row (${row.summary} summary): "${row.text}"`);
      assert.ok(row.over <= 1, `the line is inside its box: ${row.over}px over`);
      assert.match(row.text, /^Waiting for .*fee rates\.$/, "it says what it waits for");
      const found = await desk.page.evaluate(probeAll, { scope: "[data-ticket-summary]", kill: false, contrast: false, duplicates: false });
      assert.deepEqual(found.filter((f) => f.kind === "text-cut" || f.kind === "text-ellipsis").map((f) => `${f.kind}: ${f.detail}`), [], "no text cut in the summary");
    });
    assert.deepEqual(errors(), [], "no console error");
  });
}

// ---------------------------------------------------------------- 4: Open in TV, where there is nothing to open, is a disabled button

const openInTv = () =>
  desk.page.evaluate(() => {
    const el = [...document.querySelectorAll("button")].find((b) => b.textContent.trim().startsWith("Open in TV"));
    if (!el) return null;
    return { kind: el.dataset.openInTv ?? "link", tag: el.tagName, disabled: el.disabled === true || el.getAttribute("aria-disabled") === "true", focusable: el.tabIndex >= 0 && !el.disabled, title: el.getAttribute("title") ?? "", text: el.textContent.trim() };
  });

test("1920x1080: with no market the chart's Open in TV is a disabled button with its reason in the tooltip, and the audit has no contrast finding on it", { skip }, async () => {
  await whileLoading({ width: 1920, height: 1080, labs: false }, async () => {
    await desk.press("^Candles$", "main");
    await desk.run(4);
    const now = await openInTv();
    assert.ok(now, "the chart has an Open in TV");
    assert.deepEqual([now.tag, now.disabled, now.focusable, now.text, now.kind], ["BUTTON", true, false, "Open in TV", "none"], "a disabled button, out of the tab order");
    assert.match(now.title, /no market selected/);
    const found = await desk.page.evaluate(probeAll, { scope: "[data-chart-tools]", kill: false, duplicates: false });
    const tv = found.filter((f) => f.kind === "contrast" && /Open in TV/.test(f.text));
    // it is measured (the dimmed ink is under 4.5:1) and listed as disabled: the audit exempts an inactive control, as WCAG 2.1 SC 1.4.3 does
    assert.ok(tv.every((f) => f.disabled === true), `every reading of it is on a disabled control: ${JSON.stringify(tv.map((f) => f.detail))}`);
  });
  assert.deepEqual(errors(), [], "no console error");
});

test("1920x1080: on a spot pair or a HIP-3 market (no TradingView index chart) the same button is disabled with its own reason; on a perp it is the live link", { skip }, async () => {
  await desk.open({ width: 1920, height: 1080, labs: false });
  await desk.run(8);
  // the chart's tools are on the candle view of the classic page
  await desk.press("^Candles$", "main");
  await desk.run(4);
  // a perp: the button is the link that opens the system browser, enabled
  const perp = await openInTv();
  assert.ok(perp, "Open in TV is in the chart's tools");
  assert.equal(perp.disabled, false, "a perp has its TradingView chart");
  // a spot pair and a HIP-3 market: nothing to open
  const coins = await desk.page.evaluate(() => ({ spot: window.__KERF_SANDBOX__.desk().markets.find((m) => m.spot)?.coin ?? null, hip3: window.__KERF_SANDBOX__.desk().markets.find((m) => m.hip3 && !m.spot)?.coin ?? null }));
  for (const [kind, coin] of Object.entries(coins)) {
    assert.ok(coin, `the simulated core has a ${kind} market`);
    await desk.post("/api/select", { coin });
    await desk.run(4);
    await desk.page.waitFor(() => document.querySelector('[data-open-in-tv="none"]') !== null, { what: `Open in TV off on a ${kind} market` });
    const off = await openInTv();
    assert.deepEqual([off.tag, off.disabled, off.focusable], ["BUTTON", true, false], kind);
    assert.match(off.title, /a HIP-3 market or a spot pair has no TradingView index chart/, kind);
  }
  await desk.post("/api/select", { coin: "HYPE" });
  await desk.run(4);
  await desk.page.waitFor(() => document.querySelector('[data-open-in-tv="none"]') === null, { what: "Open in TV on again" });
  assert.deepEqual(errors(), [], "no console error");
});

// ---------------------------------------------------------------- 5: the page does not scroll under a banner, or under two

const MANGLES = {
  unverified: `(m) => (m.t === "state" && m.flatten ? { ...m, flatten: { ...m.flatten, unread_dexs: ["xyz", ""], last: { state: "unverified", unread_dexs: ["xyz", ""] } } } : m)`,
  agent: `(m) => (m.t === "state" ? { ...m, agent_invalid: true } : m)`,
};
const SELECTOR = { viewOnly: "[data-session-banner]", unverified: "[data-flatten-unverified]", agent: "[data-agent-invalid-banner]" };

/** Opens the desk at a size and raises the banners (view-only, unverified, agent) one by one; the page's height is read with all of them up. */
async function withBanners(width, height, kinds) {
  await desk.open({ width, height, labs: false });
  await desk.run(8);
  const mangles = kinds.filter((k) => MANGLES[k]);
  if (mangles.length > 0) await desk.page.evaluate((source) => { const fns = source.map((s) => (0, eval)(s)); window.__KERF_SANDBOX__.mangle = (m) => fns.reduce((out, fn) => fn(out), m); }, mangles.map((k) => MANGLES[k]));
  if (kinds.includes("viewOnly")) await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().send({ t: "ui_sessions", count: 2, controller: 999 }));
  await desk.run(2);
  for (const kind of kinds) await desk.page.waitFor((s) => document.querySelector(s) !== null, { args: [SELECTOR[kind]], what: `the ${kind} banner` });
  await desk.settled();
  return desk.page.evaluate(() => {
    const root = document.documentElement;
    return { page: Math.max(root.scrollHeight, document.body.scrollHeight), window: window.innerHeight, banners: [...document.querySelectorAll("[data-session-banner], [data-flatten-unverified], [data-agent-invalid-banner]")].map((b) => Math.round(b.getBoundingClientRect().height)) };
  });
}

// at 1280x720 the classic page leaves 64 px to banners (602 px are its parts' own least): the audit's pair is 58, two banners with a button are 66 and are not asked
const COMBINATIONS = {
  1280: [["viewOnly"], ["unverified"], ["agent"], ["viewOnly", "unverified"], ["agent", "unverified"]],
  1366: [["viewOnly"], ["unverified"], ["agent"], ["viewOnly", "unverified"], ["agent", "unverified"], ["viewOnly", "agent"]],
};

for (const [width, height] of [
  [1280, 720],
  [1366, 768],
]) {
  test(`${width}x${height}: the page is as tall as the window with each banner and with the pairs that fit (view-only, FLATTEN ALL unverified, agent wallet not valid)`, { skip }, async () => {
    const wrong = [];
    for (const kinds of COMBINATIONS[width]) {
      const got = await withBanners(width, height, kinds);
      if (got.page !== got.window) wrong.push(`${kinds.join(" + ")}: the page is ${got.page}px in a ${got.window}px window (banners ${got.banners.join(", ")})`);
      const found = await desk.page.evaluate(probeAll, { kill: false, contrast: false, duplicates: false });
      if (found.some((f) => f.kind === "page-overflow-y")) wrong.push(`${kinds.join(" + ")}: the audit finds page-overflow-y`);
    }
    assert.deepEqual(wrong, [], "no page scrolls");
    assert.deepEqual(errors(), [], "no console error");
  });
}

test("1366x768: three banners at once (view-only, agent wallet not valid, FLATTEN ALL unverified) still leave the page as tall as the window", { skip }, async () => {
  const got = await withBanners(1366, 768, ["viewOnly", "agent", "unverified"]);
  assert.equal(got.page, got.window, `banners ${got.banners.join(", ")}`);
  assert.deepEqual(errors(), [], "no console error");
});

test("a banner is 25 px with a sentence alone and 33 px with its 24 px button, in the three tones the desk has", { skip }, async () => {
  const got = await withBanners(1920, 1080, ["viewOnly", "unverified", "agent"]);
  assert.deepEqual(got.banners.sort((a, b) => a - b), [25, 33, 33], "view-only and agent have a button, unverified has not");
});
