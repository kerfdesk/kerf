// The command palette in a real browser on the desk's simulated core, as a keyboard tool: it opens focused and in the frame of the
// key, typing updates the list within a frame's reach, the arrows wrap and the selected row is always in view, Home / End / PageUp /
// PageDown, Enter runs, Esc closes, a click runs, a row that cannot run is visibly off with its reason and Enter on it runs nothing,
// says why in a toast and keeps the palette open, the pointer selects only when it really moves; and the commands of the polish pass in the sandbox
// (Unlock Live Mode, Go LIVE and Lock to PAPER over the simulated lock, Toggle Tilt Guard, Switch Account, Open Setup, Reset chart,
// Flatten All asking first, the Toxicity Guard row's honest tag). At 1920x1080, 1440x900 and 1280x720.
//
// KERF_SHOTS=<folder> saves a screenshot of each size. Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";
import { allowed, modeLine, slownessOf } from "./timed.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("palette-keys");
});

after(async () => {
  await desk?.stop();
});

const SIZES = [
  [1920, 1080],
  [1440, 900],
  [1280, 720],
];
const SHOTS = process.env.KERF_SHOTS ? path.resolve(process.env.KERF_SHOTS) : null;
const shot = async (name) => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await desk.page.screenshot(path.join(SHOTS, `${name}.png`));
};

const INPUT = 'input[placeholder*="markets or type a command"]';
const isOpen = () => desk.exists(INPUT);
const waitOpen = () => desk.page.waitFor((selector) => Boolean(document.querySelector(selector)), { args: [INPUT], what: "the palette" });
const waitClosed = () => desk.page.waitFor((selector) => !document.querySelector(selector), { args: [INPUT], what: "the palette closed" });
const openPalette = async () => {
  await desk.chord("k", "KeyK", 2, 75);
  await waitOpen();
};
const type = async (query) => {
  await desk.page.evaluate((selector) => {
    const field = document.querySelector(selector);
    field.focus();
    field.select();
  }, INPUT);
  if (query === "") await desk.page.cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Delete", code: "Delete", windowsVirtualKeyCode: 46 });
  else await desk.page.cdp("Input.insertText", { text: query });
  await desk.frame();
};
const search = async (query) => {
  if (!(await isOpen())) await openPalette();
  await type(query);
  await desk.page.waitFor(() => document.querySelectorAll("[data-overlay] [data-command]").length > 0, { what: `rows for "${query}"` });
};
const KEYS = { ArrowDown: 40, ArrowUp: 38, Home: 36, End: 35, PageUp: 33, PageDown: 34, Enter: 13, Escape: 27 };
const key = (name) => desk.chord(name, name, 0, KEYS[name]);
const rows = () => desk.paletteRows();
const first = async (query) => {
  await search(query);
  return (await rows())[0];
};
const selected = () =>
  desk.page.evaluate(() => {
    const el = document.querySelector('[data-overlay] [role="option"][aria-selected="true"]');
    if (!el) return null;
    const list = document.querySelector('[role="listbox"]').getBoundingClientRect();
    const box = el.getBoundingClientRect();
    return { id: el.dataset.command, index: Number(el.dataset.index), inView: box.top >= list.top - 1 && box.bottom <= list.bottom + 1, count: document.querySelectorAll("[data-overlay] [data-command]").length, focused: document.activeElement?.tagName === "INPUT" };
  });
const toasts = () => desk.count('[role="status"] > div');

test("the palette opens focused in the frame of the key, and typing is answered within a frame's reach", { skip }, async (t) => {
  await desk.open({ width: 1536, height: 864 });
  // the limits below (60, 30 and 120 ms) are held as they stand on the gate machine (KERF_TIMED_TESTS=1) and times the slowness of this machine
  // anywhere else (a fixed probe in this page, before and after; timed.mjs)
  const slowBefore = await slownessOf(desk.page);
  const opens = [];
  for (let i = 0; i < 7; i += 1) {
    opens.push(
      await desk.page.evaluate(async (selector) => {
        const started = performance.now();
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", code: "KeyK", ctrlKey: true, bubbles: true, cancelable: true }));
        // the first frame after the key already has the palette in it, with the field focused
        await new Promise((resolve) => requestAnimationFrame(resolve));
        const synchronous = document.querySelector(selector) !== null && document.activeElement?.matches(selector) === true;
        const painted = performance.now() - started;
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", code: "KeyK", ctrlKey: true, bubbles: true, cancelable: true }));
        await new Promise((resolve) => requestAnimationFrame(resolve));
        return { synchronous, painted, closed: document.querySelector(selector) === null };
      }, INPUT),
    );
  }
  assert.ok(opens.every((o) => o.synchronous), `in the page and focused in the first frame after the key: ${JSON.stringify(opens)}`);
  assert.ok(opens.every((o) => o.closed), "the key closes it again");
  const painted = opens.map((o) => o.painted).sort((a, b) => a - b);
  const slow = Math.max(slowBefore, await slownessOf(desk.page));
  t.diagnostic(`opened and painted in ${painted.map((ms) => ms.toFixed(1)).join(", ")} ms (${modeLine(slow)})`);
  assert.ok(painted[3] < allowed(60, slow), `opened and painted in ${painted.map((ms) => ms.toFixed(1)).join(", ")} ms (the median has to be under ${allowed(60, slow).toFixed(0)})`);
  // typing: each letter of a query changes the list; the time from the input event to the updated list
  await openPalette();
  const typing = await desk.page.evaluate(async (selector) => {
    const field = document.querySelector(selector);
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
    const times = [];
    const total = document.querySelectorAll("[data-overlay] [data-command]").length;
    let typed = "";
    for (const letter of "toggle tilt guard") {
      typed += letter;
      const started = performance.now();
      set.call(field, typed);
      field.dispatchEvent(new Event("input", { bubbles: true }));
      times.push(performance.now() - started);
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }
    return { times, total, rows: document.querySelectorAll("[data-overlay] [data-command]").length, first: document.querySelector("[data-overlay] [data-command]")?.dataset.command };
  }, INPUT);
  const sorted = typing.times.slice().sort((a, b) => a - b);
  t.diagnostic(`a letter was answered in ${typing.times.map((ms) => ms.toFixed(1)).join(", ")} ms`);
  assert.ok(sorted[Math.floor(sorted.length / 2)] < allowed(30, slow), `a letter was answered in ${typing.times.map((ms) => ms.toFixed(1)).join(", ")} ms (the median has to be under ${allowed(30, slow).toFixed(0)}, the search itself is under 8: tests/palette-nav.test.mjs)`);
  assert.ok(Math.max(...typing.times) < allowed(120, slow), `the slowest letter took ${Math.max(...typing.times).toFixed(1)} ms`);
  assert.ok(typing.rows < typing.total, `the list got shorter while typing: ${typing.total} to ${typing.rows}`);
  assert.equal(typing.first, "tilt-toggle");
  await key("Escape");
  await waitClosed();
  assert.deepEqual(desk.page.errors, []);
});

test("Arrow Up and Down wrap at the ends, Home and End jump, PageDown and PageUp move by a page, and the selected row is always in view", { skip }, async () => {
  for (const [width, height] of SIZES) {
    const at = `${width}x${height}`;
    await desk.open({ width, height });
    await openPalette();
    const start = await selected();
    assert.deepEqual([start.index, start.inView, start.focused], [0, true, true], `${at}: the first row is selected and the field has the focus`);
    assert.ok(start.count > 60, `${at}: nothing typed lists every command (${start.count} rows)`);
    const last = start.count - 1;
    await key("ArrowUp");
    const wrapped = await selected();
    assert.deepEqual([wrapped.index, wrapped.inView], [last, true], `${at}: Up from the first row wraps to the last, scrolled into view`);
    await key("ArrowDown");
    assert.deepEqual([(await selected()).index, (await selected()).inView], [0, true], `${at}: Down from the last row wraps to the first`);
    // one step at a time down the whole list: the selection follows by one and is in view every time
    for (let i = 1; i <= 40; i += 1) {
      await key("ArrowDown");
      const now = await selected();
      assert.equal(now.index, i, `${at}: step ${i}`);
      assert.equal(now.inView, true, `${at}: row ${i} is in view`);
    }
    await key("End");
    assert.deepEqual([(await selected()).index, (await selected()).inView], [last, true], `${at}: End`);
    await key("Home");
    assert.deepEqual([(await selected()).index, (await selected()).inView], [0, true], `${at}: Home`);
    await key("PageDown");
    const page = await selected();
    assert.ok(page.index >= 3 && page.index < last && page.inView, `${at}: PageDown moves by a page: ${page.index}`);
    await key("PageDown");
    assert.ok((await selected()).index > page.index && (await selected()).inView, `${at}: and again`);
    await key("PageUp");
    await key("PageUp");
    await key("PageUp");
    assert.deepEqual([(await selected()).index, (await selected()).inView], [0, true], `${at}: PageUp does not wrap`);
    await key("End");
    await key("PageDown");
    assert.equal((await selected()).index, last, `${at}: PageDown stops at the last row`);
    // the field keeps the focus through all of it, and what is typed goes into it
    assert.equal((await selected()).focused, true, `${at}: the field has the focus`);
    await shot(`palette-browse-${at}`);
    await desk.probe(`${at} · palette browsing`, "[data-overlay]");
    await key("Escape");
    await waitClosed();
  }
});

test("typing starts the selection over at the best row, the list wraps within the matches, and Enter runs the selected row", { skip }, async () => {
  await desk.open({ width: 1536, height: 864 });
  await search("chart timeframe");
  const rowsFound = await rows();
  assert.ok(rowsFound.length >= 6, "the six timeframes");
  assert.equal((await selected()).index, 0);
  await key("ArrowDown");
  await key("ArrowDown");
  assert.equal((await selected()).index, 2);
  // a new letter goes back to the top
  await type("chart timeframe 1");
  assert.equal((await selected()).index, 0, "a new search starts at its first row");
  // wrap inside a short list
  await search("chart timeframe");
  const count = (await selected()).count;
  for (let i = 0; i < count; i += 1) await key("ArrowDown");
  assert.equal((await selected()).index, 0, "a full turn comes back to the row it began on");
  // Enter runs the selected row: the third timeframe is 15m
  await key("ArrowDown");
  await key("ArrowDown");
  const target = (await selected()).id;
  assert.equal(target, "chart:tf:15m");
  await key("Enter");
  await waitClosed();
  await desk.page.waitFor(() => localStorage.getItem("kerf.candleInterval") === "15m", { what: "the chart on 15m" });
  // Esc closes with nothing run
  await openPalette();
  await type("chart timeframe 1h");
  await key("Escape");
  await waitClosed();
  assert.equal(await desk.stored("kerf.candleInterval"), "15m");
  // a click on the backdrop closes it, a click on a row runs it
  await openPalette();
  await desk.page.click(() => document.querySelector("[data-overlay]"));
  await waitClosed();
  await search("show the tape");
  await desk.page.click(() => document.querySelector('[data-command="dom:tape"]'));
  await waitClosed();
  await desk.page.waitFor(() => localStorage.getItem("kerf.domView") === "tape", { what: "the tape" });
  assert.deepEqual(desk.page.errors, []);
});

test("a row that cannot run is visibly off with its reason, and Enter or a click on it runs nothing, says why in a toast and keeps the palette open", { skip }, async () => {
  await desk.open({ width: 1536, height: 864 });
  // no position is open: Close losers has nothing to close
  await search("close losers");
  const row = (await rows()).find((r) => r.id === "bulk:Close losers");
  assert.ok(row, "listed");
  assert.equal(row.off, true);
  assert.match(row.text, /no open positions/);
  const look = await desk.page.evaluate(() => {
    const el = document.querySelector('[data-command="bulk:Close losers"]');
    const label = el.querySelector("span.truncate");
    const reason = el.querySelector("[data-reason]");
    return { ariaDisabled: el.getAttribute("aria-disabled"), labelOpacity: Number(getComputedStyle(label).opacity), reasonColor: getComputedStyle(reason).color, reason: reason.textContent };
  });
  assert.equal(look.ariaDisabled, "true");
  assert.ok(look.labelOpacity < 1, "the name is dimmed");
  assert.equal(look.reason, "no open positions");
  await desk.clearRequests();
  const before = await toasts();
  await key("Enter");
  await desk.page.waitFor(() => /Close losers: no open positions/.test(document.querySelector('[role="status"]')?.innerText ?? ""), { what: "the reason as a toast: Enter is never silent" });
  assert.equal(await toasts(), before + 1, "one toast with the row's own words");
  assert.equal(await isOpen(), true, "Enter on it keeps the palette open");
  assert.deepEqual(await desk.page.evaluate(() => window.__KERF_SANDBOX__.requests.length), 0, "and sends nothing");
  // a click on it: the same (an identical toast is not repeated), and the field keeps the focus (the keys still work)
  await desk.page.click(() => document.querySelector('[data-command="bulk:Close losers"]'));
  await desk.frame();
  assert.equal(await toasts(), before + 1, "the same words are not toasted twice");
  assert.equal(await isOpen(), true);
  assert.equal((await selected()).focused, true, "the field still has the focus after a click on a row that does nothing");
  await key("ArrowDown");
  assert.equal((await selected()).focused, true);
  // a long reason does not squeeze the name out: it goes under it
  await search("toggle tilt");
  await desk.post("/api/tilt/config", { mode: "hard", daily_max_loss_usd: 50, daily_max_loss_pct: null, max_consecutive_losses: null, revenge_multiplier: null, revenge_window_min: 30, cooldown_min: 30, day_start_utc_hour: 0 });
  await desk.run(2);
  await key("Escape");
  await waitClosed();
  await search("toggle tilt");
  await desk.page.waitFor(() => (document.querySelector('[data-command="tilt-toggle"]')?.textContent.trim().replace(/^/, "") ?? "").startsWith("Toggle Tilt Guard"), { what: "the toggle row" });
  const hard = await desk.page.evaluate(() => {
    const el = document.querySelector('[data-command="tilt-toggle"]');
    const label = el.querySelector("span.truncate");
    const reason = el.querySelector("[data-reason]");
    return { off: el.getAttribute("aria-disabled"), label: label.textContent.replace(/^/, "").trim(), labelCut: label.scrollWidth > label.clientWidth + 1, reason: reason.textContent, stacked: reason.getBoundingClientRect().top >= label.getBoundingClientRect().bottom - 1, title: el.title };
  });
  assert.equal(hard.off, "true");
  assert.equal(hard.label, "Toggle Tilt Guard");
  assert.equal(hard.labelCut, false, "the name is whole");
  assert.equal(hard.stacked, true, "the long reason is under the name");
  assert.match(hard.reason, /^a hard Tilt Guard is not turned off from the palette: change its mode in Setup, Risk & Execution$/);
  await shot("palette-disabled-hard");
  await desk.clearRequests();
  await key("Enter");
  await desk.frame();
  assert.equal(await isOpen(), true);
  assert.equal(await desk.page.evaluate(() => window.__KERF_SANDBOX__.requests.length), 0, "a Hard guard is not turned off from here");
  assert.equal((await desk.state()).tilt.mode, "hard");
  assert.deepEqual(desk.page.errors, []);
});

test("the pointer selects a row only when it really moves: a list that scrolls under a resting pointer keeps the keys' selection", { skip }, async () => {
  await desk.open({ width: 1536, height: 864 });
  await openPalette();
  const target = await desk.page.evaluate(() => {
    const el = document.querySelector('[data-overlay] [data-index="3"]');
    const box = el.getBoundingClientRect();
    return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
  });
  await desk.page.mouse("mouseMoved", target.x, target.y);
  await desk.page.waitFor(() => document.querySelector('[data-overlay] [role="option"][aria-selected="true"]')?.dataset.index === "3", { what: "the row under a moving pointer" });
  // the pointer rests; the keys take the selection down and the list scrolls under it
  for (let i = 0; i < 14; i += 1) await key("ArrowDown");
  await desk.frame();
  await desk.frame();
  assert.equal((await selected()).index, 17, "the keys' selection stays where the keys put it");
  assert.equal((await selected()).inView, true);
  // only a real move picks the row under the pointer; one pixel is a move
  await desk.page.mouse("mouseMoved", target.x + 6, target.y + 1);
  const now = await desk.page.evaluate((x, y) => document.elementFromPoint(x, y)?.closest("[data-index]")?.dataset.index ?? null, target.x + 6, target.y + 1);
  assert.notEqual(now, null);
  await desk.page.waitFor((index) => document.querySelector('[data-overlay] [role="option"][aria-selected="true"]')?.dataset.index === index, { args: [now], what: "the row under the pointer after it moved" });
  assert.notEqual(Number(now), 17, "it is another row than the keys had chosen");
  // and the keys take over again from there
  await key("ArrowDown");
  assert.equal((await selected()).index, Number(now) + 1);
  assert.deepEqual(desk.page.errors, []);
});

test("Unlock Live Mode opens the Connect wallet window the way the top bar's LIVE does (its last step when the lock is all that is left); Go LIVE and Lock to PAPER follow the simulated lock", { skip }, async () => {
  await desk.open({ width: 1536, height: 864 });
  // the commands and the dialog are the real desk's: the sandbox of /demo opens its lockdown modal instead (tests/demo-lock-visual.test.mjs)
  await desk.asRealDesk();
  // the desk starts in PAPER with the mainnet lock closed: one command, Unlock Live Mode
  const unlock = await first("unlock");
  assert.equal(unlock.id, "go-live");
  assert.match(unlock.text, /^Unlock Live Mode/);
  assert.equal(unlock.off, false);
  assert.equal((await first("live")).id, "go-live");
  assert.equal((await first("go live")).id, "go-live");
  // Lock to PAPER is there for a search of it, off, with its reason; it is not in the list nothing typed shows
  await search("");
  assert.equal((await rows()).some((r) => r.id === "lock-paper"), false, "not among the commands listed with nothing typed");
  await search("lock to paper");
  const lockOff = (await rows()).find((r) => r.id === "lock-paper");
  assert.ok(lockOff, "found by its name");
  assert.equal(lockOff.off, true);
  assert.match(lockOff.text, /already in Paper, with the mainnet lock closed/);
  // no account yet: the lock is not what stands in the way, so the row says where it goes and the Connect wallet wizard opens (the door the top bar's LIVE goes through)
  const missing = await first("unlock");
  assert.match(missing.text, /opens Connect wallet on the step that is missing$/);
  await key("Enter");
  await waitClosed();
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-connect-wizard]")), { what: "the Connect wallet wizard" });
  assert.equal(await desk.exists("[data-unlock-dialog]"), false, "no dialog while a step before it needs something");
  assert.equal(await desk.exists("[data-setup]"), false, "and not Setup's twin of the wizard");
  await desk.key("Escape");
  await desk.page.waitFor(() => !document.querySelector("[data-connect-wizard]"), { what: "the wizard closed" });
  // an account and its agent in place, the mainnet lock the one thing left: the row opens the unlock dialog, as the top bar's LIVE does, and unlocks nothing by itself
  const address = "0x00000000000000000000000000000000000000c9";
  await desk.post("/api/onboarding/account", { address });
  await desk.run(2);
  await desk.clearRequests();
  await search("unlock");
  await desk.page.waitFor(() => /opens the last check in Connect wallet · asks first/.test(document.querySelector('[data-command="go-live"]')?.textContent ?? ""), { what: "the row that promises the dialog" });
  await key("Enter");
  await waitClosed();
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-unlock-dialog]")) && document.querySelector("[data-connect-wizard]")?.dataset.wizardStep === "live", { what: "the last step of the wizard" });
  assert.equal(await desk.exists("[data-setup]"), false, "Setup is not opened: the last check is a step of the wizard");
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-unlock-confirm]").disabled), true, "two ticks and the word LIVE are still to be given in the dialog");
  assert.equal((await desk.requests("/api/live/unlock")).length, 0, "the palette sent no unlock");
  await shot("palette-unlock-dialog");
  await desk.press("^Cancel$", "[data-unlock-dialog]");
  await desk.page.waitFor(() => !document.querySelector("[data-unlock-dialog]"), { what: "the dialog closed" });
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-mode-chip]").dataset.modeChip), "paper", "still Paper");
  assert.equal((await desk.requests("/api/live/unlock")).length, 0);
  await desk.key("Escape");
  await desk.page.waitFor(() => !document.querySelector("[data-setup]"), { what: "Setup closed again" });
  // a simulated unlock: the lock is open, the desk is still in PAPER
  await desk.post("/api/live/unlock", { confirm: "LIVE", expect_network: "mainnet", expect_account: address, go_live: false });
  await desk.run(2);
  await desk.page.waitFor(() => document.querySelector("[data-mode-chip]")?.dataset.modeChip === "paper", { what: "PAPER" });
  await search("live");
  await desk.page.waitFor(() => /Go live \(mainnet\)/.test(document.querySelector('[data-command="go-live"]')?.textContent ?? ""), { what: "Go LIVE (MAINNET) with the lock open" });
  assert.equal((await rows())[0].id, "go-live");
  assert.match((await rows())[0].text, /Go live \(mainnet\)/);
  // Lock to PAPER is on now (it closes the lock) and leads for "lock"
  assert.equal((await first("lock")).id, "lock-paper");
  assert.equal((await rows())[0].off, false);
  // go LIVE (simulated) through the sandbox, then Lock to PAPER from the palette
  await desk.post("/api/live/unlock", { confirm: "LIVE", expect_network: "mainnet", expect_account: address, go_live: true });
  await desk.page.waitFor(() => document.querySelector("[data-mode-chip]")?.dataset.modeChip === "live", { what: "the simulated LIVE desk" });
  await desk.run(2);
  const live = await first("live");
  assert.equal(live.id, "lock-paper", "in LIVE, 'live' is the way out");
  assert.match(live.text, /^Lock to Paper/);
  assert.equal((await rows()).some((r) => r.id === "go-live"), false, "no Go LIVE while LIVE");
  await shot("palette-lock-to-paper");
  await desk.clearRequests();
  await key("Enter");
  await waitClosed();
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/live/lock"), { what: "the lock request" });
  const [sent] = await desk.requests("/api/live/lock");
  assert.deepEqual(sent.body, {});
  assert.equal(sent.ok, true, sent.error);
  await desk.page.waitFor(() => document.querySelector("[data-mode-chip]")?.dataset.modeChip === "paper", { what: "back in PAPER" });
  assert.match(await desk.page.evaluate(() => document.body.innerText), /Back in Paper: simulated fills, and mainnet Live is locked again/);
  // the lock is closed again: Unlock Live Mode is back
  assert.equal((await first("unlock")).id, "go-live");
  assert.match((await rows())[0].text, /Unlock Live Mode/);
  await key("Escape");
  assert.deepEqual(desk.page.errors.filter((e) => !/api\/live\//.test(e)), []);
});

test("Lock to PAPER with a task running is refused by the core, and the palette shows its words", { skip }, async () => {
  await desk.open({ width: 1536, height: 864 });
  const address = "0x00000000000000000000000000000000000000c9";
  await desk.post("/api/onboarding/account", { address });
  await desk.post("/api/live/unlock", { confirm: "LIVE", expect_network: "mainnet", expect_account: address, go_live: true });
  await desk.page.waitFor(() => document.querySelector("[data-mode-chip]")?.dataset.modeChip === "live", { what: "the simulated LIVE desk" });
  await desk.post("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 400, offset_ticks: 3, max_chase_bps: 5 });
  await desk.run(4);
  await desk.clearRequests();
  await first("lock to paper");
  await key("Enter");
  await waitClosed();
  await desk.page.waitFor(() => /Stop active engines before switching account: \d+ simulated task/.test(document.body.innerText), { what: "the core's refusal in a toast" });
  const [sent] = await desk.requests("/api/live/lock");
  assert.equal(sent.ok, false);
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-mode-chip]").dataset.modeChip), "live", "still LIVE: nothing was changed");
  assert.match(await desk.page.evaluate(() => document.body.innerText), /Lock to PAPER: not done/i);
});

test("Toggle Tilt Guard: Off turns Soft on, Soft turns it off, the limits stay; and a Hard guard stays on", { skip }, async () => {
  await desk.open({ width: 1536, height: 864 });
  await desk.post("/api/tilt/config", { mode: "off", daily_max_loss_usd: 40, daily_max_loss_pct: null, max_consecutive_losses: 3, revenge_multiplier: null, revenge_window_min: 30, cooldown_min: 30, day_start_utc_hour: 0 });
  await desk.run(2);
  const row = await first("tilt");
  assert.equal(row.id, "tilt-toggle");
  assert.match(row.text, /^Toggle Tilt Guard on \(soft\)/);
  await desk.clearRequests();
  await key("Enter");
  await waitClosed();
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/tilt/config"), { what: "the save" });
  const [saved] = await desk.requests("/api/tilt/config");
  assert.equal(saved.ok, true, saved.error);
  assert.deepEqual(saved.body, { mode: "soft", daily_max_loss_usd: 40, daily_max_loss_pct: null, max_consecutive_losses: 3, revenge_multiplier: null, revenge_window_min: 30, cooldown_min: 30, day_start_utc_hour: 0, max_trades_day: null, close_at_utc_min: null, close_positions: true }, "only the mode changed");
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.desk().state().tilt?.mode === "soft", { what: "soft" });
  // the head-room is a row of Desk Health (a quiet one has no chip in the bar)
  await desk.page.click(() => document.querySelector("[data-desk-health]"));
  await desk.page.waitFor(() => /^soft /.test(document.querySelector('[data-health-row="tilt"] [data-health-value]')?.textContent ?? ""), { what: "the head-room in Desk Health" });
  await desk.key("Escape");
  assert.match(await desk.page.evaluate(() => document.body.innerText), /Tilt Guard on \(soft\): it warns, and refuses nothing/);
  const soft = await first("tilt");
  assert.match(soft.text, /^Toggle Tilt Guard off/);
  await key("Enter");
  await waitClosed();
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.desk().state().tilt?.mode === "off", { what: "off" });
  assert.equal(await desk.exists("[data-tilt-room]"), false, "off: nothing in the bar");
  // a guard with no limit says so when it is turned on
  await desk.post("/api/tilt/config", { mode: "off", daily_max_loss_usd: null, daily_max_loss_pct: null, max_consecutive_losses: null, revenge_multiplier: null, revenge_window_min: 30, cooldown_min: 30, day_start_utc_hour: 0 });
  await desk.run(2);
  await first("tilt");
  await key("Enter");
  await waitClosed();
  await desk.page.waitFor(() => /no limit is switched on: it checks nothing yet/.test(document.body.innerText), { what: "the plain warning" });
  // Hard: the toggle is off, the settings row leads
  await desk.post("/api/tilt/config", { mode: "hard", daily_max_loss_usd: 40, daily_max_loss_pct: null, max_consecutive_losses: null, revenge_multiplier: null, revenge_window_min: 30, cooldown_min: 30, day_start_utc_hour: 0 });
  await desk.run(2);
  const hard = await first("tilt");
  assert.equal(hard.id, "tilt-guard");
  assert.equal((await rows()).find((r) => r.id === "tilt-toggle").off, true);
  await desk.page.click(() => document.querySelector('[data-overlay] [data-command="tilt-guard"]'));
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-tilt-guard]")), { what: "Setup on the Tilt Guard block" });
  assert.deepEqual(desk.page.errors, []);
});

test("Switch Account lists the saved accounts; Open Setup and the five tab rows; Reset chart; Flatten All asks first; the Toxicity Guard row is tagged", { skip }, async () => {
  await desk.open({ width: 1536, height: 864 });
  // the accounts of the sandbox: the bound one is not offered, the others lead for "account"
  const account = await first("account");
  assert.match(account.id, /^account:0x/, "the first row for 'account' is a saved account to switch to");
  assert.match(account.text, /^Switch account -> Example (follower|hedge)/);
  assert.equal((await first("switch account")).id, account.id, "'switch account' finds the same row first");
  assert.equal((await rows()).some((r) => r.id === "account:switch"), false, "with accounts to switch to there is no empty Switch Account row");
  await shot("palette-switch-account");
  // Enter switches by the desk's own rule: the sandbox keeps its one simulated account and says so, in the core's words
  await desk.clearRequests();
  await key("Enter");
  await waitClosed();
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/accounts/select"), { what: "the switch request" });
  const [switched] = await desk.requests("/api/accounts/select");
  assert.equal(switched.body.address, account.id.slice("account:".length));
  assert.equal(switched.ok, false);
  await desk.page.waitFor(() => /Switch account -> Example (follower|hedge): not done/.test(document.body.innerText) && /the sandbox has its one simulated paper account/.test(document.body.innerText), { what: "the refusal in a toast" });
  // Open Setup first for "setup", then a row for each tab
  assert.equal((await first("setup")).id, "setup");
  const tabRows = (await rows()).filter((r) => r.id.startsWith("setup:tab:")).map((r) => r.text.replace(/^/, ""));
  assert.equal(tabRows.length, 5, `five tab rows: ${tabRows.join(" | ")}`);
  for (const label of ["Account & Mode", "Risk & Execution", "Hotkeys", "Workspace", "Feeds & MCP"]) assert.ok(tabRows.some((t) => t.startsWith(`Setup: ${label}`)), label);
  assert.equal((await first("setup: feeds")).id, "setup:tab:feeds");
  await key("Enter");
  await waitClosed();
  await desk.page.waitFor(() => document.querySelector("[data-setup-tab-button][aria-selected=true]")?.dataset.setupTabButton === "feeds", { what: "Setup on Feeds & MCP" });
  await desk.key("Escape");
  await desk.page.waitFor(() => !document.querySelector("[data-setup]"), { what: "Setup closed" });
  // Reset chart first for "reset"
  assert.equal((await first("reset")).id, "chart:reset");
  assert.equal((await first("reset chart")).id, "chart:reset");
  // Flatten All: found by flatten, close all and panic, asks first and sends nothing
  await desk.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 400 });
  await desk.run(4);
  for (const query of ["flatten", "close all", "panic"]) assert.equal((await first(query)).id, "flatten-all", query);
  await desk.clearRequests();
  await key("Enter");
  await waitClosed();
  await desk.page.waitFor(() => /Cancel the resting orders, then close 1 position/.test(document.body.innerText), { what: "the confirmation" });
  assert.equal((await desk.requests("/api/flatten-all")).length, 0, "nothing is sent before the answer");
  await desk.press("^Cancel$", '[role="dialog"]');
  assert.equal((await desk.requests("/api/flatten-all")).length, 0);
  // the Toxicity Guard row carries the tag, and the hint says what it is
  const toxic = await first("toxicity");
  assert.equal(toxic.id, "guard:toxicity");
  assert.match(toxic.text, /Experimental - off by default/);
  assert.match(await desk.page.evaluate(() => document.querySelector('[data-command="guard:toxicity"]').title), /the A\/B run did not show a clear edge/);
  assert.deepEqual(desk.page.errors, []);
});

test("the palette at three sizes with the new rows: nothing is clipped, the list scrolls inside, no Error Boundary, no console error", { skip }, async () => {
  for (const [width, height] of SIZES) {
    const at = `${width}x${height}`;
    await desk.open({ width, height });
    await desk.post("/api/tilt/config", { mode: "hard", daily_max_loss_usd: 40, daily_max_loss_pct: null, max_consecutive_losses: 3, revenge_multiplier: null, revenge_window_min: 30, cooldown_min: 30, day_start_utc_hour: 0 });
    await desk.run(2);
    for (const query of ["", "tilt", "lock", "unlock", "account", "setup", "reset", "flatten"]) {
      await search(query);
      await desk.probe(`${at} · palette "${query}"`, "[data-overlay]");
      const fit = await desk.page.evaluate(() => {
        const list = document.querySelector('[role="listbox"]').getBoundingClientRect();
        const cut = [...document.querySelectorAll("[data-overlay] [data-command]")].filter((el) => el.scrollWidth > el.clientWidth + 1).map((el) => el.dataset.command);
        return { bottom: list.bottom, height: window.innerHeight, cut };
      });
      assert.ok(fit.bottom <= fit.height + 1, `${at} "${query}": the list ends inside the window`);
      assert.deepEqual(fit.cut, [], `${at} "${query}": no row is wider than the palette`);
    }
    await search("tilt");
    await shot(`palette-tilt-${at}`);
    await key("Escape");
    await waitClosed();
  }
});
