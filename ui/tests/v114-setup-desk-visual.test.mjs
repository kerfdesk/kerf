// v1.1.4, Setup and the Multi-Account Desk, in headless Chrome on the sandbox (each test is one confirmed defect):
//   1. Setup's title says SETUP · SANDBOX on the simulated core (and MAINNET / TESTNET on a real one); its first line has no latency figure
//   2. every tab of Setup keeps at least 16 px under its last row when scrolled to the end, at 1280x720, 1440x900 and 1920x1080
//   3. the Multi-Account Desk: a switch that is ON is told from one that is OFF (colour of the track, place of the knob, the word)
//   4. GROUP DAILY LOSS LIMIT: an amber hint under it while a limit is set and Flatten every account at the limit is off
//   5. Hotkeys: the keys that trade are Ctrl+Alt keys (v1.2.0; Alt+Shift in v1.1.4), Reverse Position and the four closes have none, and a saved single-Shift default is migrated once
//
// Sandbox visual tests can depend on the UTC hour: nothing here reads a clock. KERF_SHOTS=<folder> saves screenshots.
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";
import { press } from "./key-press.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v114-setup-desk");
});

after(async () => {
  await desk?.stop();
});

const SIZES = [
  [1280, 720],
  [1440, 900],
  [1920, 1080],
];
const SHOTS = process.env.KERF_SHOTS ? path.resolve(process.env.KERF_SHOTS) : null;
const shot = async (name) => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await desk.page.screenshot(path.join(SHOTS, `${name}.png`));
};
const errors = () => desk.page.errors;

const openSetup = async (tab, advanced = false) => {
  await desk.press("^Setup$", "header");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-setup]")), { what: "Setup" });
  await desk.page.click((t) => document.querySelector(`[data-setup-tab-button="${t}"]`), tab);
  await desk.page.click((l) => document.querySelector(`[data-setup] [data-level="${l}"]`), advanced ? "advanced" : "basic");
  await desk.page.waitFor((l) => document.querySelector("[data-setup-level]")?.dataset.setupLevel === l, { args: [advanced ? "advanced" : "basic"], what: "the level" });
  await desk.run(2);
};
const closeSetup = async () => {
  await desk.page.click(() => [...document.querySelectorAll("[data-setup] button")].find((b) => b.textContent.trim() === "Close"));
  await desk.page.waitFor(() => !document.querySelector("[data-setup]"), { what: "Setup closed" });
};

/** The relative luminance of an `rgb(r, g, b)` string, and the contrast ratio of two of them (WCAG). */
const luminance = (rgb) => {
  const [r, g, b] = rgb.match(/\d+(\.\d+)?/g).slice(0, 3).map((v) => {
    const c = Number(v) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a, b) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

// 1. the title and the first line

test("the title says SETUP · SANDBOX on the simulated core and MAINNET / TESTNET on a real one; the first line has no latency figure", { skip }, async () => {
  await desk.open({ width: 1440, height: 900, labs: false });
  await desk.press("^Setup$", "header");
  await desk.page.waitFor(() => document.querySelector("[data-setup-title-word]") !== null && document.querySelector("[data-trust-strip]") !== null, { what: "the title and the first line" });
  const title = () => desk.page.evaluate(() => document.querySelector("[data-setup-title-word]").parentElement.innerText.replace(/\s+/g, " ").trim());
  assert.equal(await title(), "SETUP · SANDBOX", "the simulated core is a sandbox, not mainnet");
  // the top bar says the same thing with its own words
  assert.match(await desk.text("[data-sandbox-status]"), /SANDBOX · SIMULATED FEED/);
  // the first line is exactly this, with no latency figure in it or in its tooltip
  const strip = await desk.text("[data-trust-strip]");
  assert.equal(strip, "Local Rust Engine · Zero Telemetry · Trade-Only Agent (cannot withdraw; a leaked key can still lose funds through trades)");
  assert.doesNotMatch(strip, /µs|us\b/);
  assert.doesNotMatch(await desk.page.evaluate(() => document.querySelector("[data-trust-strip]").title), /µs/);
  assert.doesNotMatch(await desk.page.evaluate(() => document.querySelector("[data-setup]").innerText), /µs/, "no microsecond figure anywhere on the first screen of Setup");
  await shot("setup-title-sandbox");
  await closeSetup();
  // a real core says its network
  await desk.asRealDesk();
  for (const [network, word] of [["mainnet", "MAINNET"], ["testnet", "TESTNET"]]) {
    await desk.page.evaluate((n) => {
      const box = window.__KERF_SANDBOX__;
      box.mangle = (message) => (message.t === "hello" ? { ...message, network: n, sandbox: false } : message);
      const core = box.desk();
      core.send(core.hello());
    }, network);
    await desk.run(2);
    await desk.press("^Setup$", "header");
    await desk.page.waitFor(() => document.querySelector("[data-setup-title-word]") !== null, { what: "the title" });
    assert.equal(await title(), `SETUP · ${word}`, network);
    await closeSetup();
  }
  assert.deepEqual(errors(), []);
});

// 2. the room under the last row

test("every tab of Setup keeps at least 16 px under its last row when scrolled to the end, at three sizes and in both levels", { skip }, async () => {
  for (const [width, height] of SIZES) {
    await desk.open({ width, height, labs: false });
    for (const advanced of [true, false]) {
      for (const tab of ["account", "risk", "hotkeys", "workspace", "feeds"]) {
        await openSetup(tab, advanced);
        const at = `${width}x${height} ${advanced ? "advanced" : "basic"} ${tab}`;
        await desk.page.evaluate(() => {
          const body = document.querySelector("[data-setup-body]");
          body.scrollTop = body.scrollHeight;
        });
        await desk.frame();
        const room = await desk.page.evaluate(() => {
          const body = document.querySelector("[data-setup-body]");
          const frame = body.getBoundingClientRect();
          // the lowest thing drawn in the body: what sits under it is the room the last row has
          const lowest = Math.max(...[...body.querySelectorAll("*")].filter((el) => el.getBoundingClientRect().height > 0).map((el) => el.getBoundingClientRect().bottom));
          return { gap: Math.round(frame.bottom - lowest), atEnd: Math.abs(body.scrollTop + body.clientHeight - body.scrollHeight) <= 1 || body.scrollHeight <= body.clientHeight, modalBottom: Math.round(document.querySelector("[data-setup] .modal").getBoundingClientRect().bottom), height: window.innerHeight };
        });
        assert.equal(room.atEnd, true, `${at}: scrolled to the end`);
        assert.ok(room.gap >= 16, `${at}: ${room.gap} px under the last row`);
        assert.ok(room.modalBottom <= room.height, `${at}: the dialog is inside the window`);
        if (tab === "risk" && advanced) await shot(`setup-risk-end-${width}`);
        await closeSetup();
      }
    }
  }
  assert.deepEqual(errors(), []);
});

test("the Risk & Execution tab: the Anti-Snipe Shield block scrolls fully into view with room below it", { skip }, async () => {
  for (const [width, height] of SIZES) {
    await desk.open({ width, height, labs: false });
    await openSetup("risk", true);
    await desk.page.waitFor(() => document.querySelector('[data-setup-control="anti-snipe"]') !== null, { what: "the Anti-Snipe Shield" });
    const fit = await desk.page.evaluate(() => {
      const body = document.querySelector("[data-setup-body]");
      const card = document.querySelector('[data-setup-control="anti-snipe"]');
      card.scrollIntoView({ block: "end" });
      const frame = body.getBoundingClientRect();
      const box = card.getBoundingClientRect();
      return { room: Math.round(frame.bottom - box.bottom), top: Math.round(box.top - frame.top) };
    });
    assert.ok(fit.room >= 0, `${width}x${height}: the block ends inside the dialog (${fit.room} px)`);
    await closeSetup();
  }
});

// the Multi-Account Desk

const LEADER = "0x0000000000000000000000000000000000000000";
const SCALPS = "0x00000000000000000000000000000000000000b1";
const HEDGE = "0x00000000000000000000000000000000000000b2";
const choose = async (selector, value) => {
  const ok = await desk.page.evaluate((s, v) => {
    const el = document.querySelector(s);
    if (!el || ![...el.options].some((o) => o.value === v)) return false;
    el.value = v;
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  }, selector, value);
  assert.ok(ok, `no option ${value} in ${selector}`);
  await desk.frame();
};
/** The Desks tab with a leader and two followers filled in (nothing saved or started). */
const openCopyForm = async (width, height) => {
  await desk.open({ width, height, labs: false });
  await desk.bottomTab("^Desks");
  await desk.page.waitFor(() => document.querySelector("[data-desks-panel]") !== null, { what: "the Desks tab" });
  for (const address of [SCALPS, HEDGE]) await desk.post("/api/desks/start", { address });
  await desk.run(2);
  await desk.page.waitFor(() => document.querySelectorAll("[data-desk]").length === 3, { what: "three desks" });
  await choose('[data-copy] select[aria-label="Leader"]', LEADER);
  await desk.press("^Add follower$", "[data-copy]");
  await choose('[data-copy] select[aria-label="Account of follower 1"]', SCALPS);
  await desk.press("^Add follower$", "[data-copy]");
  await choose('[data-copy] select[aria-label="Account of follower 2"]', HEDGE);
  await desk.dismissToasts();
};
const FLATTEN = '[data-copy] button[aria-label="Flatten every account when the group limit is reached"]';
const LIMIT = '[data-group-limit] input[aria-label="Group daily loss limit in USD"]';
const HINT = "[data-flatten-hint]";
const HINT_TEXT = "Limit pauses new copies only: existing open positions stay open until flattened";
const flattenOn = () => desk.page.evaluate((s) => document.querySelector(s).getAttribute("aria-checked") === "true", FLATTEN);

// 3. ON against OFF

test("a switch that is ON is told from one that is OFF: the colour of the track, the place of the knob and the word", { skip }, async () => {
  for (const [width, height] of SIZES) {
    await openCopyForm(width, height);
    const at = `${width}x${height}`;
    // the second follower is switched off, the first stays on; the group's Flatten switch is on by default
    await desk.page.click(() => document.querySelector('[data-copy] button[aria-label="Example hedge follows"]'));
    await desk.run(2);
    const read = (selector) =>
      desk.page.evaluate((s) => {
        const button = document.querySelector(s);
        const track = button.querySelector("[data-switch-track]");
        const knob = button.querySelector("[data-switch-knob]");
        const t = track.getBoundingClientRect();
        const k = knob.getBoundingClientRect();
        return { checked: button.getAttribute("aria-checked"), background: getComputedStyle(track).backgroundColor, knob: getComputedStyle(knob).backgroundColor, knobX: Math.round(k.x - t.x), trackW: Math.round(t.width), word: track.innerText.trim(), whole: track.scrollWidth <= track.clientWidth + 1, inside: k.x >= t.x - 0.5 && k.right <= t.right + 0.5 };
      }, selector);
    const on = await read('[data-copy] button[aria-label="Example follower follows"]');
    const off = await read('[data-copy] button[aria-label="Example hedge follows"]');
    assert.deepEqual([on.checked, off.checked], ["true", "false"], at);
    assert.notEqual(on.background, off.background, `${at}: the two tracks are not one colour`);
    assert.ok(contrast(on.background, off.background) >= 3, `${at}: the tracks differ by ${contrast(on.background, off.background).toFixed(2)}:1, at least 3:1`);
    assert.ok(on.knobX > off.knobX + 10, `${at}: the knob is at the other end (${on.knobX} against ${off.knobX})`);
    assert.notEqual(on.knob, off.knob, `${at}: and not the same colour`);
    assert.deepEqual([on.word, off.word], ["ON", "OFF"], at);
    assert.ok(on.whole && off.whole && on.inside && off.inside, `${at}: the word and the knob fit the track`);
    // the group's switch is on by default (that is not changed) and reads the same way
    assert.equal(await flattenOn(), true, `${at}: Flatten every account at the limit is on by default`);
    const group = await read(FLATTEN);
    assert.equal(group.background, on.background, `${at}: the same ON`);
    assert.equal(group.word, "ON");
    await desk.page.click((s) => document.querySelector(s), FLATTEN);
    await desk.run(1);
    const groupOff = await read(FLATTEN);
    assert.equal(groupOff.word, "OFF");
    assert.equal(groupOff.background, off.background, `${at}: the same OFF`);
    assert.ok(groupOff.knobX < group.knobX, `${at}: the knob moved`);
    await desk.page.evaluate(() => document.querySelector("[data-group-limit]").scrollIntoView({ block: "center" }));
    await desk.frame();
    await shot(`desk-switches-${width}`);
  }
  assert.deepEqual(errors(), []);
});

test("the switches of Setup, which share the style, differ between ON and OFF by at least 3:1, and the knob sits at the other end", { skip }, async () => {
  await desk.open({ width: 1440, height: 900, labs: false });
  // the Risk tab has the Setup switches (some on, some off); the Hotkeys tab has the generic Toggle (the Execution hotkeys switch, on)
  const all = [];
  for (const [tab, advanced] of [["risk", true], ["hotkeys", false]]) {
    await openSetup(tab, advanced);
    const switches = await desk.page.evaluate(() =>
      [...document.querySelectorAll("[data-setup-body] [role=switch]")]
        .filter((button) => button.offsetParent !== null)
        .map((button) => {
          const track = button.querySelector("span");
          const knob = track.querySelector("span");
          const t = track.getBoundingClientRect();
          return { on: button.getAttribute("aria-checked") === "true", background: getComputedStyle(track).backgroundColor, knobX: Math.round(knob.getBoundingClientRect().x - t.x) };
        }),
    );
    assert.ok(switches.length > 0, `${tab}: switches on screen`);
    all.push(...switches);
    await shot(`setup-switches-${tab}`);
    await closeSetup();
  }
  const on = all.find((entry) => entry.on);
  const off = all.find((entry) => !entry.on);
  assert.ok(on && off, "one switch is on and one is off");
  assert.ok(contrast(on.background, off.background) >= 3, `${contrast(on.background, off.background).toFixed(2)}:1`);
  assert.ok(on.knobX > off.knobX, "the knob");
  // every ON switch (Setup's own and the generic one) is one colour and every OFF switch another
  assert.equal(new Set(all.filter((entry) => entry.on).map((entry) => entry.background)).size, 1, "every ON is the same");
  assert.equal(new Set(all.filter((entry) => !entry.on).map((entry) => entry.background)).size, 1, "every OFF is the same");
  assert.deepEqual(errors(), []);
});

// 4. the hint under the group's limit

test("GROUP DAILY LOSS LIMIT: with a limit set and Flatten switched off an amber hint says the limit only pauses new copies; it goes with the switch or the limit", { skip }, async () => {
  for (const [width, height] of SIZES) {
    await openCopyForm(width, height);
    const at = `${width}x${height}`;
    assert.equal(await desk.exists(HINT), false, `${at}: no limit, no hint`);
    await desk.typeInto(LIMIT, "500");
    assert.equal(await flattenOn(), true, `${at}: the switch is on by default`);
    assert.equal(await desk.exists(HINT), false, `${at}: a limit and Flatten on: no hint`);
    // Flatten off: the hint
    await desk.page.click((s) => document.querySelector(s), FLATTEN);
    await desk.page.waitFor((s) => document.querySelector(s) !== null, { args: [HINT], what: "the hint" });
    await desk.page.evaluate((s) => document.querySelector(s).scrollIntoView({ block: "center" }), HINT);
    await desk.frame();
    const hint = await desk.page.evaluate(
      (h, f) => {
        const el = document.querySelector(h);
        const row = document.querySelector("[data-group-limit]");
        const switchBox = document.querySelector(f).getBoundingClientRect();
        const box = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return {
          text: el.innerText.replace(/\s+/g, " ").trim(),
          color: style.color,
          border: style.borderTopColor,
          inRow: row.contains(el),
          below: Math.round(box.top - switchBox.bottom),
          whole: el.scrollWidth <= el.clientWidth + 1,
          shown: box.width > 0 && box.height > 0 && box.left >= 0 && box.right <= window.innerWidth,
          size: parseFloat(style.fontSize),
        };
      },
      HINT,
      FLATTEN,
    );
    assert.equal(hint.text, HINT_TEXT, at);
    assert.match(hint.color, /^rgb\(245, 181, 68\)$/, `${at}: amber text`);
    assert.match(hint.border, /^rgba?\(245, 181, 68/, `${at}: and an amber frame`);
    assert.equal(hint.inRow, true, `${at}: inside the group's row`);
    assert.ok(hint.below >= 0 && hint.below < 24, `${at}: right under the switch (${hint.below} px)`);
    assert.equal(hint.whole && hint.shown, true, `${at}: whole and on screen`);
    assert.ok(hint.size >= 11, `${at}: easy to read (${hint.size}px)`);
    await shot(`desk-hint-${width}`);
    // Flatten on again: gone
    await desk.page.click((s) => document.querySelector(s), FLATTEN);
    await desk.run(1);
    assert.equal(await desk.exists(HINT), false, `${at}: the switch is on again`);
    // off, and the limit removed: gone; a limit that is not a number is no limit
    await desk.page.click((s) => document.querySelector(s), FLATTEN);
    await desk.page.waitFor((s) => document.querySelector(s) !== null, { args: [HINT], what: "the hint again" });
    await desk.typeInto(LIMIT, "");
    assert.equal(await desk.exists(HINT), false, `${at}: no limit, no hint`);
    await desk.typeInto(LIMIT, "250");
    await desk.page.waitFor((s) => document.querySelector(s) !== null, { args: [HINT], what: "the hint with a new limit" });
    await desk.typeInto(LIMIT, "0");
    assert.equal(await desk.exists(HINT), false, `${at}: a limit of zero is no limit`);
  }
  assert.deepEqual(errors(), []);
});

test("the default of the Flatten switch is unchanged: on, and a saved copy with it off shows the hint after a reload of the form", { skip }, async () => {
  await openCopyForm(1440, 900);
  assert.equal(await flattenOn(), true);
  await desk.typeInto(LIMIT, "500");
  await desk.page.click((s) => document.querySelector(s), FLATTEN);
  await desk.press("^Save$", "[data-copy]");
  await desk.page.waitFor(() => document.querySelector("[data-unsaved]") === null, { what: "saved" });
  // the saved settings are read again when the tab opens
  await desk.bottomTab("^Execution log");
  await desk.bottomTab("^Desks");
  await desk.page.waitFor((s) => document.querySelector(s) !== null, { args: [FLATTEN], what: "the form" });
  assert.equal(await flattenOn(), false, "what was saved is what comes back");
  assert.equal(await desk.text(HINT), HINT_TEXT);
});

// 5. the hotkeys

const EXEC_ON = { "kerf.hotkeys": "on" };
const savedHotkeys = () => desk.page.evaluate(() => JSON.parse(localStorage.getItem("kerf.sandbox.prefs") || "{}").sections?.hotkeys ?? null);
const keyOfRow = (id) => desk.page.evaluate((r) => document.querySelector(`[data-hotkey-row="${r}"]`)?.dataset.hotkeyKey, id);
const caps = (id) => desk.text(`[data-hotkey-row="${id}"] [data-hotkey-binding]`);

test("the editor lists the keys that trade as Ctrl+Alt keys, Reverse Position and the four closes with no key, and Move Stop to Breakeven away from it", { skip }, async () => {
  await desk.open({ width: 1440, height: 900, labs: false, prefs: EXEC_ON });
  await openSetup("hotkeys");
  await desk.page.waitFor(() => document.querySelector("[data-hotkey-editor]") !== null, { what: "the editor" });
  assert.equal(await keyOfRow("buy_maker"), "Ctrl+Alt+B");
  assert.equal(await keyOfRow("sell_maker"), "Ctrl+Alt+S");
  assert.equal(await keyOfRow("stop_to_be"), "Ctrl+Alt+E");
  assert.equal(await keyOfRow("reverse"), "", "Reverse Position has no key until it is given one");
  assert.match(await caps("reverse"), /no key/i);
  assert.match(await caps("buy_maker"), /^Ctrl Alt B$/);
  assert.equal(await keyOfRow("close_100"), "", "Close 100% has no default key since v1.2.0");
  assert.match(await caps("close_100"), /no key/i);
  // no row that trades is on a bare key or a single Shift
  const light = await desk.page.evaluate(() => [...document.querySelectorAll("[data-hotkey-group=Trading] [data-hotkey-row], [data-hotkey-group=Positions] [data-hotkey-row]")].map((row) => [row.dataset.hotkeyRow, row.dataset.hotkeyKey]).filter(([, key]) => key !== "" && !/Ctrl|Alt|Cmd/.test(key)));
  assert.deepEqual(light, []);
  // the Execution hotkeys switch itself reads as ON
  const exec = await desk.page.evaluate(() => {
    const button = document.querySelector('[data-setup-control="exec-hotkeys-switch"] [role="switch"]');
    return { checked: button.getAttribute("aria-checked"), background: getComputedStyle(button.querySelector("span")).backgroundColor };
  });
  assert.equal(exec.checked, "true");
  // v1.2.0: ON is the bright accent track (the KERF lime) for every switch of the app; it was a slate one
  assert.match(exec.background, /^rgb\(184, 255, 44\)$/, "the ON track");
  await shot("hotkeys-defaults");
  assert.deepEqual(errors(), []);
});

test("a saved single-Shift default is moved to the new default once; a key chosen by hand is kept, and stays after a reload even when it is Shift+B", { skip }, async () => {
  // what an older Setup saved: the old defaults (Buy on Shift+B, Reverse on Shift+R) and one key chosen by hand (Close 25% on Ctrl+Alt+Y)
  const old = JSON.stringify({ schema_version: 1, sections: { hotkeys: { v: 1, bindings: { buy_maker: "Shift+B", reverse: "Shift+R", close_25: "Ctrl+Alt+Y" } } } });
  const request = (route) => desk.requests(route);
  await desk.open({ width: 1440, height: 900, labs: false, prefs: { ...EXEC_ON, "kerf.sandbox.prefs": old } });
  await openSetup("hotkeys");
  await desk.page.waitFor(() => document.querySelector("[data-hotkey-editor]") !== null, { what: "the editor" });
  assert.equal(await keyOfRow("buy_maker"), "Ctrl+Alt+B", "the old default of Buy is the new default");
  assert.equal(await keyOfRow("reverse"), "", "Reverse Position lost the key it had by default");
  assert.equal(await keyOfRow("close_25"), "Ctrl+Alt+Y", "a key of the person's own is kept");
  assert.match(await desk.text("[data-hotkey-count]"), /1 changed/);
  await closeSetup();
  // the old key fires nothing, the new one starts the Smart Maker
  await desk.clearRequests();
  await press(desk, "Shift+B");
  await desk.run(2);
  assert.equal((await request("/api/chase/start")).length, 0, "Shift+B trades nothing any more");
  await press(desk, "Ctrl+Alt+B");
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path.split("?")[0] === "/api/chase/start"), { what: "the Smart Maker on Ctrl+Alt+B" });
  await desk.post("/api/cancel-all", {});
  // the person now chooses Shift+B for Buy by hand: from the current version on it is a choice, and it stays
  await openSetup("hotkeys");
  await desk.page.click(() => document.querySelector('[data-hotkey-row="buy_maker"] [data-hotkey-record]'));
  await desk.page.waitFor(() => document.querySelector('[data-hotkey-row="buy_maker"]')?.hasAttribute("data-recording"), { what: "recording" });
  await press(desk, "Shift+B");
  await desk.page.waitFor(() => document.querySelector('[data-hotkey-row="buy_maker"]')?.dataset.hotkeyKey === "Shift+B", { what: "Shift+B chosen" });
  await desk.page.waitFor(() => JSON.parse(localStorage.getItem("kerf.sandbox.prefs") || "{}").sections?.hotkeys?.bindings?.buy_maker === "Shift+B", { what: "the choice saved" });
  const section = await savedHotkeys();
  assert.deepEqual(section, { v: 3, bindings: { close_25: "Ctrl+Alt+Y", buy_maker: "Shift+B" } }, "the third version of the section (v1.2.0), the old default dropped, the choices kept");
  await closeSetup();
  // a reload: the choice is still there, and Shift+B starts the Smart Maker
  await desk.page.goto(`${desk.server.url}/?seed=42&frozen=1`);
  await desk.page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()), { what: "the desk" });
  await desk.run(8);
  await openSetup("hotkeys");
  await desk.page.waitFor(() => document.querySelector("[data-hotkey-editor]") !== null, { what: "the editor" });
  assert.equal(await keyOfRow("buy_maker"), "Shift+B", "a choice of the current version is not migrated");
  assert.equal(await keyOfRow("close_25"), "Ctrl+Alt+Y");
  assert.deepEqual(errors(), []);
});

test("every new default reaches the page: pressed in the browser, each one fires its action and the old single-Shift and Alt+Shift keys fire nothing", { skip }, async () => {
  await desk.open({ width: 1440, height: 900, labs: false, prefs: EXEC_ON });
  await desk.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 3000 });
  await desk.run(4);
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.desk().state().positions.some((p) => p.coin === "HYPE"), { what: "a position on HYPE" });
  const routes = { buy_maker: "/api/chase/start", sell_maker: "/api/chase/start", stop_to_be: "/api/positions/breakeven", chase_exit: "/api/positions/chase-exit", quick_close_25: "/api/positions/chase-exit" };
  const keys = { buy_maker: "Ctrl+Alt+B", sell_maker: "Ctrl+Alt+S", stop_to_be: "Ctrl+Alt+E", chase_exit: "Ctrl+Alt+Q", quick_close_25: "Ctrl+Alt+A" };
  // the old keys of the same actions: nothing is sent, not even the refusal of a blocked key
  await desk.clearRequests();
  for (const old of ["Shift+B", "Shift+S", "Shift+E", "Shift+R", "Shift+1", "Shift+X", "Shift+4", "Shift+Q", "Shift+A", "Alt+Shift+B", "Alt+Shift+S", "Alt+Shift+E", "Alt+Shift+1", "Alt+Shift+X", "Alt+Shift+4", "Alt+Shift+Q", "Alt+Shift+A"]) await press(desk, old);
  await desk.run(2);
  for (const route of new Set(Object.values(routes).concat(["/api/positions/reverse", "/api/order/market"]))) assert.equal((await desk.requests(route)).length, 0, `${route} from a single Shift or Alt+Shift`);
  for (const [id, text] of Object.entries(keys)) {
    await desk.clearRequests();
    await press(desk, text);
    await desk.page.waitFor((route) => window.__KERF_SANDBOX__.requests.some((r) => r.path.split("?")[0] === route), { args: [routes[id]], what: `${text} (${id}) to send ${routes[id]}` });
    await desk.post("/api/cancel-all", {});
    if (id !== "buy_maker" && id !== "sell_maker" && !(await desk.state()).positions.some((p) => p.coin === "HYPE")) {
      await desk.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 3000 });
      await desk.run(4);
    }
  }
  assert.deepEqual(errors(), []);
});
