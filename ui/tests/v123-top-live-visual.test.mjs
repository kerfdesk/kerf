// The live fills of Top traders on the page, in headless Chrome on the simulated core (the words and the arithmetic are tests/v123-top-traders.test.mjs, the routes
// tests/sandbox-parity.test.mjs): one status line under the strip with the desk's own sentence and the state of the streams as a badge, the settings it opens (the switch
// "Live fills" and "Live streams: up to N", in a dialog the status line opens), the mark of a trader followed live, the fills in the list of changes, the warning of a pick of 5 to 8 that is shown BEFORE it
// is sent, the warning the desk reports shown as it is, and a refusal of the desk shown under the control. KERF_SHOTS=<folder> saves a picture of each at 1366x768,
// 1920x1080 and 1280x720. Needs Chrome, Chromium or Edge; skipped without one.

import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";
import { chooseIn, valueIn } from "./select-drive.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v123-top-live");
});

after(async () => {
  await desk?.stop();
});

const SHOTS = process.env.KERF_SHOTS ? path.resolve(process.env.KERF_SHOTS) : null;
const shot = async (name) => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await desk.dismissToasts();
  await desk.settled();
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: 3, y: 3 });
  await desk.page.screenshot(path.join(SHOTS, `${name}.png`));
};

const ROOT = "[data-top-traders]";
const CONFIG = "/api/top-traders/config";
const noErrors = () => assert.deepEqual(desk.page.errors.filter((e) => !/favicon/i.test(e)), [], "no console error");
const top = () => "window.__KERF_SANDBOX__.desk().top";
const posts = (route) => desk.requests(route).then((rows) => rows.filter((row) => row.method === "POST"));
const text = (selector) => desk.text(selector);
const send = (message) => desk.page.evaluate((m) => window.__KERF_SANDBOX__.desk().send(m), message);
const waitState = (want, what = `the ${want} state`, timeout = 20_000) => desk.page.waitFor((root, w) => document.querySelector(root)?.dataset.topState === w, { args: [ROOT, want], what, timeout });
const waitLive = (want, what = `the ${want} live state`, timeout = 20_000) => desk.page.waitFor((w) => document.querySelector("[data-top-live]")?.dataset.topLiveState === w, { args: [want], what, timeout });
const view = () => desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().top.message());
const switchOn = () => desk.post("/api/top-traders/switch", { enabled: true, consent: true });

/** The classic desk with the X-Ray card on its TOP view, Top traders on, its first ranking read and the streams connected. */
async function openLive(width, height, { users = 1 } = {}) {
  await desk.open({ width, height, labs: false, prefs: { "kerf.domView": "xray", "kerf.xray.view": "top" } });
  await desk.page.waitFor((root) => document.querySelector(root) !== null, { args: [ROOT], what: "the Top traders view" });
  await desk.page.evaluate((n) => window.__KERF_SANDBOX__.desk().top.setDeskUsers(n), users);
  await switchOn();
  await desk.run(100);
  await waitState("ok");
  await waitLive("on");
}

/** The settings are a dialog that the status line opens; Done closes it. */
const openSettings = async () => {
  if (await desk.exists("[data-top-live-settings]")) return;
  await desk.page.click(() => document.querySelector("[data-top-live-toggle]"));
  await desk.page.waitFor(() => document.querySelector("[data-top-live-settings]") !== null, { what: "the live settings" });
};
const closeSettings = async () => {
  await desk.page.click(() => document.querySelector("[data-top-live-done]"));
  await desk.page.waitFor(() => document.querySelector("[data-top-live-settings]") === null, { what: "the live settings closed" });
};

test("1366x768: one status line under the strip says what the desk says of the streams, as it says it, with the state as a badge; the settings are a dialog it opens", { skip, timeout: 240_000 }, async () => {
  await openLive(1366, 768);
  assert.equal(await desk.count("[data-top-live]"), 1, "one status line");
  assert.equal(await text("[data-top-live-badge]"), "LIVE");
  const said = await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().top.message().live.summary);
  assert.match(said, /^4 of 4 live \(the setting\); the rest are read every 60 s: the exchange allows 10 streamed accounts per IP and this desk uses 5\.$/);
  assert.equal(await text("[data-top-live-summary]"), said, "the desk's sentence, as it is");
  // it stands under the strip's rows and over the table
  const order = await desk.page.evaluate(() => {
    const y = (selector) => document.querySelector(selector)?.getBoundingClientRect().top ?? -1;
    return [y("[data-top-budget]"), y("[data-top-live]"), y("[data-top-filters]")];
  });
  assert.ok(order[0] < order[1] && order[1] < order[2], `the budget line, the status line, the filters: ${order}`);
  // not open: the settings are not drawn, and the line says that it opens them
  assert.equal(await desk.count("[data-top-live-settings]"), 0);
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-top-live-toggle]").getAttribute("aria-haspopup")), "dialog");
  await shot("top-live-1366x768-status-line");
  // opened: the switch, the number of streams (4 by default) and the line of help
  await openSettings();
  assert.match(await text("[data-top-live-settings] .modal-title"), /^Live fills$/i, "the dialog's title (the dialogs set their titles in capitals)");
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-top-live-settings] [role=switch]").getAttribute("aria-checked")), "true", "Live fills is on");
  assert.match(await text("[data-top-live-settings] [role=switch]"), /^Live fills /);
  assert.equal(await valueIn(desk.page, "[data-top-live-max]"), "4", "up to 4 by default");
  assert.equal(await text("[data-top-live-max]"), "4");
  assert.match(await text("[data-top-live-streams]"), /^Live streams: up to /);
  assert.equal(await text("[data-top-live-help]"), "Hyperliquid allows 10 streamed accounts per IP address. Your desk's own account uses one; other programs on the same address share the rest.");
  assert.equal(await desk.count("[data-top-live-confirm], [data-top-live-warning]"), 0, "nothing to warn of at 4");
  assert.deepEqual(await posts(CONFIG), [], "looking asks the desk for nothing");
  await shot("top-live-1366x768-settings");
  // Esc closes it with nothing sent
  await desk.key("Escape");
  await desk.page.waitFor(() => document.querySelector("[data-top-live-settings]") === null, { what: "closed by Esc" });
  assert.deepEqual(await posts(CONFIG), []);
  noErrors();
});

test("1366x768: a trader followed live has a LIVE mark with the age of its last message, a trader that is only polled has the age of its read; Live fills off takes the marks away", { skip, timeout: 240_000 }, async () => {
  await openLive(1366, 768);
  const marks = await desk.page.evaluate(() => [...document.querySelectorAll("[data-top-live-mark]")].map((el) => ({ rank: Number(el.closest("[data-top-trader]").dataset.topTrader), text: el.textContent.trim(), title: el.title, read: el.closest("[data-top-trader]").querySelector("[data-top-read]") !== null, first: el.parentElement === el.closest("[data-top-trader]").querySelector("[data-top-rank]").parentElement })));
  assert.equal(marks.length, 4, "four traders are followed live");
  for (const mark of marks) {
    assert.match(mark.text, /^LIVE \d+ s$/);
    assert.match(mark.title, /Followed live over Hyperliquid's WebSocket: last message \d+ s ago\. The desk still reads the positions to confirm them \(last read /);
    assert.equal(mark.read, true, "the age of the read stays: the polls confirm the stream");
    assert.equal(mark.first, true, "the mark is on the first line of the row, by the rank");
  }
  const streamed = await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().top.message().live.traders.map((t) => t.rank));
  assert.deepEqual(marks.map((m) => m.rank), streamed, "the marks are on the traders the desk says it streams");
  const polled = await desk.page.evaluate(() => [...document.querySelectorAll("[data-top-trader]")].filter((el) => el.querySelector("[data-top-live-mark]") === null).map((el) => el.querySelector("[data-top-read]")?.textContent.trim() ?? null));
  assert.ok(polled.length >= 3 && polled.every((word) => word !== null && /ago|not read yet/.test(word)), `polled: ${polled.join(" | ")}`);
  assert.equal(await desk.page.evaluate(() => [...document.querySelectorAll("[data-top-trader] [data-top-row]")].every((el) => Math.round(el.getBoundingClientRect().height) === 38)), true, "a row keeps its height with the mark");
  // an open row says when it was read as well
  await shot("top-live-1366x768-marks");
  // the switch: off sends one request, the state is the desk's word, the marks are gone; on again follows them
  await openSettings();
  await desk.clearRequests();
  await desk.page.click(() => document.querySelector("[data-top-live-settings] [role=switch]"));
  await waitLive("off");
  assert.deepEqual((await posts(CONFIG)).map((row) => row.body), [{ live_fills: false }]);
  assert.equal(await text("[data-top-live-badge]"), "OFF");
  assert.equal(await text("[data-top-live-summary]"), "Live fills are off: every trader is read every 60 s.");
  assert.equal(await desk.count("[data-top-live-mark]"), 0);
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-top-live-settings] [role=switch]").getAttribute("aria-checked")), "false");
  await desk.page.click(() => document.querySelector("[data-top-live-settings] [role=switch]"));
  await desk.run(30);
  await waitLive("on");
  assert.deepEqual((await posts(CONFIG)).map((row) => row.body), [{ live_fills: false }, { live_fills: true }]);
  assert.equal(await desk.count("[data-top-live-mark]"), 4);
  noErrors();
});

test("1366x768: a pick of 5 to 8 is not sent: the sentence the desk will use is shown first, with the right number, and one press confirms; 4 and below are sent at once", { skip, timeout: 240_000 }, async () => {
  await openLive(1366, 768);
  await openSettings();
  await desk.clearRequests();
  // 7 with one desk account: the desk keeps one place, the streams are 7, the others have 10 - 1 - 7 = 2
  await chooseIn(desk.page, "[data-top-live-max]", "7");
  assert.deepEqual(await posts(CONFIG), [], "nothing is sent by the pick");
  assert.equal(await valueIn(desk.page, "[data-top-live-max]"), "7", "the control shows the pick while it waits");
  assert.equal(await text("[data-top-live-pick-warning]"), "Other programs on this IP address will have 2 streamed accounts left.");
  // (the buttons of the desk write their words in capitals)
  assert.match(await text("[data-top-live-allow]"), /^Allow 7 streams$/i);
  assert.match(await text("[data-top-live-cancel]"), /^Keep 4$/i);
  assert.equal(await desk.page.evaluate(() => { const before = document.querySelector("[data-top-live-confirm]").previousElementSibling; return before?.matches("[data-select]") || before?.querySelector("[data-select]") !== null; }), true, "right under the control");
  await shot("top-live-1366x768-warning-before-send");
  // Keep 4: nothing is sent and the control is back
  await desk.page.click(() => document.querySelector("[data-top-live-cancel]"));
  assert.equal(await valueIn(desk.page, "[data-top-live-max]"), "4");
  assert.equal(await desk.count("[data-top-live-confirm]"), 0);
  assert.deepEqual(await posts(CONFIG), []);
  // the same pick, confirmed with two presses in one tick: one request
  await chooseIn(desk.page, "[data-top-live-max]", "7");
  await desk.page.evaluate(() => {
    const button = document.querySelector("[data-top-live-allow]");
    button.click();
    button.click();
  });
  await desk.page.waitFor(() => document.querySelector("[data-top-live-confirm]") === null, { what: "the confirm gone" });
  assert.deepEqual((await posts(CONFIG)).map((row) => row.body), [{ live_max: 7 }], "one press, one request");
  // the desk reports the warning for the setting in force, and it is shown as it is, under the control
  await desk.run(40);
  const reported = await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().top.message().live.warning);
  assert.equal(reported, "Other programs on this IP address will have 2 streamed accounts left.");
  assert.equal(await text("[data-top-live-warning]"), reported);
  assert.equal(await valueIn(desk.page, "[data-top-live-max]"), "7");
  assert.equal(await desk.page.evaluate(() => { const before = document.querySelector("[data-top-live-warning]").previousElementSibling; return before?.matches("[data-select]") || before?.querySelector("[data-select]") !== null; }), true, "right under the control");
  assert.equal(await desk.page.evaluate(() => /amber/.test(document.querySelector("[data-top-live-warning]").className)), true, "in the warning tone");
  assert.match(await text("[data-top-live-summary]"), /^7 of 7 live \(the setting\)/);
  await shot("top-live-1366x768-warning-in-force");
  // with the dialog closed the warning stays on screen under the status line
  await closeSettings();
  assert.equal(await text("[data-top-live-warning]"), reported);
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-top-live-warning]").previousElementSibling?.matches("[data-top-live-toggle]") ?? false), true, "right under the status line");
  await shot("top-live-1366x768-warning-under-line");
  await openSettings();
  // a number the desk words differently is shown verbatim: the page does not write the sentence of a setting in force
  await send({ ...(await view()), live: { ...(await view()).live, warning: "Another words of the desk: 3 places stay free (and a number, 12)." } });
  await desk.page.waitFor(() => document.querySelector("[data-top-live-warning]")?.textContent === "Another words of the desk: 3 places stay free (and a number, 12).", { what: "the desk's own warning, verbatim" });
  // one with a pick of 5..8 when the desks use three accounts: one place left, in the singular
  await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().top.setDeskUsers(3));
  await desk.run(10);
  await chooseIn(desk.page, "[data-top-live-max]", "8");
  assert.equal(await text("[data-top-live-pick-warning]"), "Other programs on this IP address will have 1 streamed account left.");
  await desk.page.click(() => document.querySelector("[data-top-live-cancel]"));
  // a pick of 4 or below goes at once, with no question
  await desk.clearRequests();
  await chooseIn(desk.page, "[data-top-live-max]", "2");
  await desk.page.waitFor(() => document.querySelector("[data-top-live-max]")?.dataset.value === "2" && document.querySelector("[data-top-live-confirm]") === null, { what: "2 streams" });
  assert.deepEqual((await posts(CONFIG)).map((row) => row.body), [{ live_max: 2 }]);
  await desk.run(30);
  assert.equal(await desk.count("[data-top-live-warning]"), 0, "no warning at 2");
  assert.equal(await desk.count("[data-top-live-mark]"), 2);
  await chooseIn(desk.page, "[data-top-live-max]", "0");
  await waitLive("off");
  assert.equal(await text("[data-top-live-max]"), "none: every trader is read once a minute", "0 reads in words");
  assert.match(await text("[data-top-live-summary]"), /^No trader is followed live \(the setting is 0\)/);
  noErrors();
});

test("1366x768: a refusal of the desk is shown under the control, in its words, and the control goes back to what is in force", { skip, timeout: 240_000 }, async () => {
  await openLive(1366, 768);
  await openSettings();
  await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().top.setLiveMaxRefused(true));
  await desk.clearRequests();
  await chooseIn(desk.page, "[data-top-live-max]", "3");
  await desk.page.waitFor(() => document.querySelector("[data-top-live-streams] [data-error-line]") !== null, { what: "the refusal under the control" });
  assert.equal(await text("[data-top-live-streams] [data-error-line]"), "Top traders can follow 0 to 8 traders live: live_max is a whole number from 0 to 8");
  assert.deepEqual((await posts(CONFIG)).map((row) => row.body), [{ live_max: 3 }]);
  assert.equal(await valueIn(desk.page, "[data-top-live-max]"), "4", "the setting in force is shown, not the pick the desk refused");
  assert.equal(await desk.page.evaluate(() => { const before = document.querySelector("[data-top-live-streams] [data-error-line]").previousElementSibling; return before?.matches("[data-select]") || before?.querySelector("[data-select]") !== null; }), true, "right under the control");
  await shot("top-live-1366x768-refused");
  // the same words for a refusal of the confirm of a pick above the default, and they go with the next pick
  await chooseIn(desk.page, "[data-top-live-max]", "6");
  await desk.page.click(() => document.querySelector("[data-top-live-allow]"));
  await desk.page.waitFor(() => document.querySelector("[data-top-live-streams] [data-error-line]") !== null && document.querySelector("[data-top-live-confirm]") === null, { what: "the refusal of the confirmed pick" });
  assert.equal(await valueIn(desk.page, "[data-top-live-max]"), "4");
  await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().top.setLiveMaxRefused(false));
  await chooseIn(desk.page, "[data-top-live-max]", "3");
  await desk.page.waitFor(() => document.querySelector("[data-top-live-max]")?.dataset.value === "3", { what: "3 streams" });
  assert.equal(await desk.count("[data-top-live-streams] [data-error-line]"), 0, "the refusal went with the next pick");
  noErrors();
});

test("1366x768: the fills of a streamed trader are in the changes, with the exchange's own words, the time of the fill and how many fills; a change between two reads has no such line", { skip, timeout: 240_000 }, async () => {
  await openLive(1366, 768);
  await desk.run(400);
  await desk.page.click(() => document.querySelector("[data-top-part=changes]"));
  await desk.page.waitFor(() => document.querySelector("[data-top-event-source=fill]") !== null, { what: "a change from a fill", timeout: 15_000 });
  const rows = await desk.page.evaluate(() =>
    [...document.querySelectorAll("[data-top-event]")].map((el) => ({ source: el.dataset.topEventSource, fill: el.querySelector("[data-top-event-fill]")?.textContent.trim() ?? null, live: el.textContent.includes("LIVE"), title: el.title })),
  );
  const fills = rows.filter((row) => row.source === "fill");
  assert.ok(fills.length >= 1);
  for (const row of fills) {
    assert.match(row.fill, /^((Open|Close) (Long|Short)|(Long|Short) > (Long|Short)) · fill \d\d:\d\d:\d\d · \d+ fills?( · realised [+-]\$[\d.]+[KM]?)?$/, row.fill);
    assert.equal(row.live, true, "marked as seen on the stream");
    assert.match(row.title, /the desk heard of it \d+ ms after the fill/);
  }
  for (const row of rows.filter((entry) => entry.source === "poll")) assert.deepEqual([row.fill, row.live], [null, false], "a polled change has no fill line");
  await shot("top-live-1366x768-fills");
  noErrors();
});

test("1366x768: the status line has a badge for every state of the streams and shows the desk's sentence as it is; a desk without live fills has no line; an address in a reason is hidden by share mode", { skip, timeout: 240_000 }, async () => {
  await openLive(1366, 768);
  const base = await view();
  const states = [
    ["connecting", "CONNECTING", "4 of 4 live (the setting); the rest are read every 60 s: the exchange allows 10 streamed accounts per IP and this desk uses 5."],
    ["idle", "IDLE", "None live yet, every trader is read every 60 s: no followed trader holds a position yet."],
    ["unavailable", "UNAVAILABLE", "None live, every trader is read every 60 s: no connection to spare: the desks hold 9 of the exchange's 10 WebSocket connections."],
    ["fallback", "FALLBACK", "Live fills are paused, every trader is read every 60 s: the stream dropped 6 times in 10 minutes (last: the connection was reset). Next try in 10 min."],
    ["off", "OFF", "Live fills are off: every trader is read every 60 s."],
  ];
  for (const [state, badge, summary] of states) {
    await send({ ...base, live: { ...base.live, state, summary, enabled: state !== "off" } });
    await waitLive(state);
    assert.equal(await text("[data-top-live-badge]"), badge);
    assert.equal(await text("[data-top-live-summary]"), summary, "the sentence of the desk, as it is");
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-top-live-badge]").title.length > 30), true, "the badge says what the state means");
  }
  await send({ ...base, live: { ...base.live, state: "fallback", summary: states[3][2] } });
  await waitLive("fallback");
  await shot("top-live-1366x768-fallback");
  // a desk older than live fills (or one with the feature off) has no `live`: no line, no settings
  await send({ ...base, live: null });
  await desk.page.waitFor(() => document.querySelector("[data-top-live]") === null, { what: "no status line without live" });
  assert.equal(await desk.count("[data-top-live-settings]"), 0);
  // share mode: a reason that names a trader's account is hidden like any address, the rest stays
  const address = `0x${"ab12".repeat(10)}`;
  await send({ ...base, live: { ...base.live, state: "fallback", reason: `Hyperliquid refused a subscription for ${address}`, summary: `Live fills are paused, every trader is read every 60 s: Hyperliquid refused a subscription for ${address}. Next try in 10 min.` } });
  await waitLive("fallback");
  assert.ok((await text("[data-top-live-summary]")).includes(address), "off: the address is there");
  await desk.chord("v", "KeyV", 1, 86);
  await desk.page.waitFor(() => document.querySelector("[data-share-chip]") !== null, { what: "share mode" });
  await desk.settled();
  await desk.run(2);
  const hidden = await text("[data-top-live-summary]");
  assert.ok(!hidden.includes(address) && !/0x[0-9a-fA-F]{4}/.test(hidden), `no address: ${hidden}`);
  assert.match(hidden, /^Live fills are paused, every trader is read every 60 s: Hyperliquid refused a subscription for .*\. Next try in 10 min\.$/);
  noErrors();
});

test("1366x768: the keyboard reaches the status line, the switch, the number of streams and the two buttons of the confirm", { skip, timeout: 240_000 }, async () => {
  await openLive(1366, 768);
  await desk.page.evaluate(() => document.querySelector("[data-top-live-toggle]").focus());
  assert.equal(await desk.page.evaluate(() => document.activeElement?.dataset.topLiveToggle !== undefined), true, "the status line takes the focus");
  await desk.key("Enter");
  await desk.page.waitFor(() => document.querySelector("[data-top-live-settings]") !== null, { what: "opened by Enter" });
  assert.equal(await desk.page.evaluate(() => document.activeElement?.hasAttribute("data-modal-close")), true, "the dialog starts on its close button");
  // Tab goes from there to the switch and then to the number of streams
  await desk.key("Tab");
  assert.equal(await desk.page.evaluate(() => document.activeElement?.getAttribute("role")), "switch", "the switch is next");
  await desk.key("Tab");
  assert.equal(await desk.page.evaluate(() => document.activeElement?.hasAttribute("data-top-live-max")), true, "then the number of streams");
  // the list opens by Enter, a number above the default asks, and the two buttons are reached by Tab and pressed by Enter
  await desk.key("Enter");
  await desk.page.waitFor(() => document.querySelector("[data-select-list]") !== null, { what: "the list" });
  for (let i = 0; i < 3; i += 1) await desk.key("ArrowDown");
  await desk.key("Enter");
  await desk.page.waitFor(() => document.querySelector("[data-top-live-confirm]") !== null, { what: "the confirm for 7" });
  assert.equal(await valueIn(desk.page, "[data-top-live-max]"), "7");
  const unreachable = await desk.page.evaluate(() => [...document.querySelectorAll("[data-top-live] button, [data-top-live-settings] button, [data-top-live-settings] [role=switch]")].filter((el) => el.tabIndex < 0 && !el.disabled).map((el) => el.outerHTML.slice(0, 60)));
  assert.deepEqual(unreachable, []);
  await desk.page.evaluate(() => document.querySelector("[data-top-live-cancel]").focus());
  await desk.key("Enter");
  await desk.page.waitFor(() => document.querySelector("[data-top-live-confirm]") === null, { what: "kept by Enter" });
  assert.equal(await valueIn(desk.page, "[data-top-live-max]"), "4");
  await desk.key("Escape");
  await desk.page.waitFor(() => document.querySelector("[data-top-live-settings]") === null, { what: "closed by Esc" });
  assert.equal(await desk.page.evaluate(() => document.activeElement?.hasAttribute("data-top-live-toggle")), true, "the focus is back on the status line");
  noErrors();
});

for (const size of [
  [1366, 768],
  [1920, 1080],
  [1280, 720],
]) {
  const tag = `${size[0]}x${size[1]}`;
  test(`${tag}: the status line stands whole in the card and its dialog whole in the window: nothing is cut, nothing overlaps, every control is on the control scale`, { skip, timeout: 240_000 }, async () => {
    await openLive(size[0], size[1]);
    const line = await desk.page.evaluate(() => {
      const card = document.querySelector("[data-top-traders]").getBoundingClientRect();
      const rect = document.querySelector("[data-top-live]").getBoundingClientRect();
      const rows = document.querySelector("[data-top-rows]").getBoundingClientRect();
      const status = document.querySelector("[data-top-live]").getBoundingClientRect();
      const filters = document.querySelector("[data-top-filters]").getBoundingClientRect();
      return { inside: rect.left >= card.left && rect.right <= card.right + 1, noOverlap: status.bottom <= filters.top + 1 && filters.bottom <= rows.top + 1, rowsHeight: Math.round(rows.height) };
    });
    assert.equal(line.inside, true, "the line is inside the card");
    assert.equal(line.noOverlap, true, "the line, the filters and the rows do not overlap");
    assert.ok(line.rowsHeight >= 76, `the table keeps room for two rows: ${line.rowsHeight} px`);
    await shot(`top-live-${tag}-status-line`);
    await openSettings();
    await chooseIn(desk.page, "[data-top-live-max]", "7");
    const box = await desk.page.evaluate(() => {
      const dialog = document.querySelector("[data-top-live-settings]");
      const rect = dialog.getBoundingClientRect();
      const cut = [...dialog.querySelectorAll("*")].filter((el) => el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).overflowX !== "visible" && el.clientWidth > 0).map((el) => `${el.tagName} ${el.className.toString().slice(0, 40)}`);
      const heights = [...dialog.querySelectorAll("button, [role=switch], [data-select]")].map((el) => Math.round(el.getBoundingClientRect().height));
      const body = dialog.querySelector(".modal-body");
      return { fits: rect.left >= 0 && rect.top >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight, cut, heights, scrolls: body.scrollHeight > body.clientHeight + 1 };
    });
    assert.equal(box.fits, true, "the dialog is inside the window");
    assert.deepEqual(box.cut, [], "no text is cut by its box");
    assert.equal(box.scrolls, false, "the dialog shows everything with no scroll");
    assert.ok(box.heights.every((h) => h >= 24), `no control under 24 px: ${box.heights}`);
    await shot(`top-live-${tag}-warning-before-send`);
    await desk.page.click(() => document.querySelector("[data-top-live-cancel]"));
    await closeSettings();
    noErrors();
  });
}
