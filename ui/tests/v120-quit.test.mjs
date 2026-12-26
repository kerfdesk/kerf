// v1.2.0, finding 17 of the live session ("QUIT ENGINE from Setup: no /api/quit request within 3 s of the click"). What driving the real flow in the
// sandbox shows: the Setup button sends nothing by design, it only opens the confirmation (Setup closes, the dialog of the page stands on top);
// the request goes out from the dialog's own button, which carries the same words ("Quit engine") as the Setup button and the header's, took no
// focus and no Enter, so a driver that clicks "Quit engine" by name once never reaches it. And a core that exits before it answers made the page
// say "The engine did not confirm the quit". The dialog now: opens at once from Setup, on top of everything, the confirm button focused and
// marked `data-quit-confirm`; one click (or Enter) sends exactly ONE `POST /api/quit`; the button reads "Quitting…" and takes no second press; the
// page shows the stopped screen when the engine answered or when its connection dropped; an error answer keeps the dialog with the reason; Esc cancels.
//
// In headless Chrome on the sandbox at 1280x720 and 1920x1080, every test fails on any pageerror / console.error.
// KERF_SHOTS=<folder> saves screenshots. Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { skip, sleep, startDesk } from "./desk-page.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v120-quit");
});

after(async () => {
  await desk?.stop();
});

const SIZES = [
  [1280, 720],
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
const GOT_IT = () => desk.page.evaluate(() => document.querySelectorAll("button").forEach((b) => /^got it$/i.test(b.textContent.trim()) && b.click()));
const DIALOG = "[data-quit-dialog]";
const CONFIRM = "[data-quit-confirm]";

async function openDesk(size) {
  const [width, height] = size;
  await desk.open({ width, height });
  await GOT_IT();
  // what the page's transport is asked for at /api/quit, and how the engine answers (see `answer`)
  await desk.page.evaluate(() => {
    window.__quit = { calls: 0, mode: "real", delay: 0 };
    const transport = window.__KERF_SANDBOX__.transport;
    const real = transport.fetch.bind(transport);
    transport.fetch = (path, init) => {
      if (path !== "/api/quit") return real(path, init);
      const mode = window.__quit.mode;
      window.__quit.calls += 1;
      // an answer that comes after a while, so the dialog can be looked at while the request is out
      const later = (make) => new Promise((resolve) => setTimeout(() => resolve(make()), window.__quit.delay));
      if (mode === "drop") {
        // the core exits before it answers: the request is received (the core stops), the connection ends, nothing comes back
        real(path, init);
        return later(() => Promise.reject(new TypeError("Failed to fetch")));
      }
      if (mode === "refuse") return later(() => ({ status: 500, json: () => Promise.resolve({ ok: false, error: "refused for the test: the engine is busy" }) }));
      return later(() => real(path, init));
    };
  });
}
const answer = (mode, delay = 0) => desk.page.evaluate((m, d) => Object.assign(window.__quit, { mode: m, delay: d }), mode, delay);
const calls = () => desk.page.evaluate(() => window.__quit.calls);
const quitRequests = () => desk.requests("/api/quit");

/** Setup, Advanced, Feeds & MCP: the Quit engine row */
async function openSetupFeeds() {
  await desk.press("^Setup$", "header");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-setup]")), { what: "Setup" });
  await desk.page.click(() => document.querySelector('[data-level="advanced"]'));
  await desk.page.click(() => document.querySelector('[data-setup-tab-button="feeds"]'));
  await desk.page.waitFor(() => document.querySelector('[data-setup-control="quit"] [data-quit-open]') !== null, { what: "the Quit engine row" });
  await desk.settled();
}

const dialogState = () =>
  desk.page.evaluate(
    (dialog, confirm) => {
      const el = document.querySelector(dialog);
      if (!el) return null;
      const button = el.querySelector(confirm);
      const r = button.getBoundingClientRect();
      const at = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      const panel = el.querySelector('[role="dialog"]').getBoundingClientRect();
      return {
        setupOpen: document.querySelector("[data-setup]") !== null,
        focused: document.activeElement === button,
        label: button.textContent.trim(),
        disabled: button.disabled,
        onTop: at === button || button.contains(at),
        whole: panel.top >= 0 && panel.left >= 0 && panel.right <= innerWidth && panel.bottom <= innerHeight,
        error: el.querySelector('[role="alert"], [data-error-line]')?.textContent.trim() ?? "",
        text: el.innerText.replace(/\s+/g, " ").trim(),
        overlays: document.querySelectorAll("[data-overlay]").length,
      };
    },
    DIALOG,
    CONFIRM,
  );
const stoppedScreen = () => desk.page.evaluate(() => document.querySelector("[data-stopped-screen]")?.innerText.replace(/\s+/g, " ").trim() ?? null);

// (audit of 1.3.0, finding 13) the bots that trade LIVE: their orders that can open are taken off, their stops and positions stay
test("on a LIVE desk the dialog says how many orders of the bots go and what of them stays; on a PAPER desk it says nothing of them", { skip }, async () => {
  const read = () => desk.page.evaluate(() => ["[data-quit-bots]", "[data-quit-bots-left]"].map((s) => document.querySelector(s)?.innerText.replace(/\s+/g, " ").trim() ?? null));
  const show = async () => {
    await openSetupFeeds();
    await desk.page.click(() => document.querySelector('[data-setup-control="quit"] [data-quit-open]'));
    await desk.page.waitFor((d) => document.querySelector(d) !== null, { args: [DIALOG], what: "the confirmation" });
    await desk.settled();
  };
  await openDesk([1280, 720]);
  const bots = () =>
    desk.page.evaluate(() => {
      const transport = window.__KERF_SANDBOX__.transport;
      const real = transport.fetch.bind(transport);
      const held = (orders, opening, positions) => ({ held: { left: "x", way_out: "", orders, opening, positions } });
      const rows = [
        { mode: "live", state: held(3, 2, ["ETH"]) },
        { mode: "live", state: held(1, 1, []) },
        { mode: "paper", state: held(4, 4, ["BTC"]) },
      ];
      transport.fetch = (path, init) => (path === "/api/bots/state" ? Promise.resolve({ status: 200, json: () => Promise.resolve({ ok: true, bots: rows, now_ms: 0, door: {} }) }) : real(path, init));
    });
  await bots();
  await show();
  assert.deepEqual(await read(), [null, null], "PAPER");
  await desk.key("Escape");
  await desk.page.evaluate(() => {
    window.__KERF_SANDBOX__.mangle = (m) => (m.t === "hello" ? { ...m, exec_mode: "live", mode: "live", network: "mainnet", sandbox: false } : m);
  });
  await desk.restartCore();
  await desk.page.waitFor(() => document.querySelector("[data-mode-chip]")?.dataset.modeChip === "live", { what: "a LIVE desk", timeout: 10_000 });
  await show();
  await desk.page.waitFor(() => document.querySelector("[data-quit-bots]") !== null, { what: "the bots' lines" });
  const [gone, stays] = await read();
  assert.match(gone, /3 orders of bots that can open a position; KERF waits for the exchange to confirm/);
  assert.match(stays, /1 position of bots and 1 of their stops and closing orders: with KERF closed no bot trades/);
  const state = await dialogState();
  assert.equal(state.whole, true, "the dialog fits a 1280x720 window");
  assert.deepEqual(errors(), [], "no console error");
});

test("a LIVE desk that quits with orders resting says it is stopping, what it waits for and how long; then that it has stopped", { skip }, async () => {
  await openDesk([1280, 720]);
  await desk.page.evaluate(() => {
    window.__KERF_SANDBOX__.mangle = (m) => (m.t === "hello" ? { ...m, exec_mode: "live", mode: "live", network: "mainnet", sandbox: false } : m);
  });
  await desk.restartCore();
  await desk.page.waitFor(() => document.querySelector("[data-mode-chip]")?.dataset.modeChip === "live", { what: "a LIVE desk", timeout: 10_000 });
  await desk.post("/api/chase/start", { coin: "BTC", is_buy: true, usd: 500, offset_ticks: 2, max_chase_bps: 500, zero_overfill: true });
  await desk.run(4);
  await openSetupFeeds();
  await desk.page.click(() => document.querySelector('[data-setup-control="quit"] [data-quit-open]'));
  await desk.page.waitFor((d) => document.querySelector(d) !== null, { args: [DIALOG], what: "the confirmation" });
  await desk.settled();
  await desk.page.click(() => [...document.querySelectorAll("[data-quit-dialog] button")].find((b) => /quit/i.test(b.textContent)));
  await desk.page.waitFor(() => /KERF is stopping/i.test(document.querySelector("[data-stopped-title]")?.innerText ?? ""), { what: "the screen that says it is stopping" });
  assert.match(await desk.text("[data-stopped-screen]"), /takes (its resting order|its \d+ resting orders) off and waits for the exchange to confirm: up to 12 s/i);
  await desk.page.waitFor(() => /KERF stopped/i.test(document.querySelector("[data-stopped-title]").innerText), { what: "the stopped screen after the wait", timeout: 14_000 });
});

for (const size of SIZES) {
  const [width, height] = size;
  const at = `${width}x${height}`;

  test(`${at}: Setup's Quit engine opens the confirmation at once (Setup closes, the dialog is on top, its button is focused); it sends nothing; Esc cancels`, { skip }, async () => {
    await openDesk(size);
    await openSetupFeeds();
    await desk.clearRequests();
    await desk.page.click(() => document.querySelector('[data-setup-control="quit"] [data-quit-open]'));
    await desk.page.waitFor((d) => document.querySelector(d) !== null, { args: [DIALOG], what: "the confirmation" });
    await desk.frame();
    const state = await dialogState();
    assert.equal(state.setupOpen, false, "Setup is closed");
    assert.equal(state.focused, true, "the confirm button has the focus");
    assert.equal(state.onTop, true, "nothing stands over the confirm button");
    assert.equal(state.whole, true, JSON.stringify(state));
    assert.equal(state.label, "Quit engine");
    assert.match(state.text, /^Quit engine\? Removed now/i);
    assert.equal(await desk.page.evaluate(() => document.querySelector('[data-quit-dialog] [role="dialog"]').getAttribute("aria-modal")), "true");
    assert.equal((await quitRequests()).length, 0, "the Setup button sends nothing: the request goes out from the dialog");
    assert.equal(await calls(), 0);
    await shot(`e-${at}-8-quit-dialog`);
    // Esc cancels: no request, the desk is as it was
    await desk.key("Escape");
    await desk.page.waitFor((d) => document.querySelector(d) === null, { args: [DIALOG], what: "the dialog closed" });
    assert.equal(await desk.exists("[data-setup]"), false, "Setup does not come back");
    assert.equal((await quitRequests()).length, 0);
    assert.equal(await stoppedScreen(), null);
    // Cancel with the mouse is the same
    await openSetupFeeds();
    await desk.page.click(() => document.querySelector('[data-setup-control="quit"] [data-quit-open]'));
    await desk.page.waitFor((d) => document.querySelector(d) !== null, { args: [DIALOG], what: "the confirmation again" });
    await desk.press("^Cancel$", DIALOG);
    await desk.page.waitFor((d) => document.querySelector(d) === null, { args: [DIALOG], what: "the dialog closed" });
    assert.equal(await calls(), 0);
    assert.deepEqual(errors(), [], "no console error");
  });

  test(`${at}: one click on the dialog's button sends exactly ONE POST /api/quit, it reads Quitting… and takes no second press, then the stopped screen`, { skip }, async () => {
    await openDesk(size);
    await answer("real", 2500);
    await openSetupFeeds();
    await desk.page.click(() => document.querySelector('[data-setup-control="quit"] [data-quit-open]'));
    await desk.page.waitFor((d) => document.querySelector(d) !== null, { args: [DIALOG], what: "the confirmation" });
    await desk.frame();
    await desk.clearRequests();
    await desk.page.click(() => document.querySelector("[data-quit-confirm]"));
    await desk.page.waitFor((c) => /^quitting…$/i.test(document.querySelector(c)?.textContent.trim() ?? ""), { args: [CONFIRM], what: "Quitting…" });
    const busy = await dialogState();
    assert.deepEqual([busy.label, busy.disabled], ["Quitting…", true]);
    await shot(`e-${at}-9-quitting`);
    // a second press while the request is out: a click, Enter, a click on Cancel's place: nothing more is sent
    await desk.page.click(() => document.querySelector("[data-quit-confirm]"));
    await desk.key("Enter");
    await desk.key("Escape");
    assert.equal((await dialogState())?.label, "Quitting…", "Esc does not cancel a request that is out");
    assert.equal(await calls(), 1, "one request while it is out");
    await desk.page.waitFor(() => document.querySelector("[data-stopped-screen]") !== null, { what: "the stopped screen", timeout: 8000 });
    assert.match(await stoppedScreen(), /KERF Stopped/i);
    assert.equal(await calls(), 1, "exactly one request in all");
    assert.deepEqual(
      (await quitRequests()).map((r) => [r.method, r.ok]),
      [["POST", true]],
    );
    assert.equal(await desk.exists(DIALOG), false, "the dialog is gone behind the stopped screen");
    await shot(`e-${at}-10-stopped`);
    assert.deepEqual(errors(), [], "no console error");
  });

  test(`${at}: Enter confirms (the button has the focus); Tab keeps the focus between the two buttons; exactly one request`, { skip }, async () => {
    await openDesk(size);
    await openSetupFeeds();
    await desk.page.click(() => document.querySelector('[data-setup-control="quit"] [data-quit-open]'));
    await desk.page.waitFor((d) => document.querySelector(d) !== null, { args: [DIALOG], what: "the confirmation" });
    await desk.frame();
    // Tab goes to Cancel and back, never out of the dialog
    await desk.page.cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
    await desk.page.cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
    await desk.frame();
    assert.equal(await desk.page.evaluate(() => document.activeElement?.textContent.trim()), "Cancel");
    await desk.page.cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
    await desk.page.cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
    await desk.frame();
    assert.equal(await desk.page.evaluate(() => document.activeElement?.matches("[data-quit-confirm]")), true);
    await desk.clearRequests();
    await desk.key("Enter");
    await desk.page.waitFor(() => document.querySelector("[data-stopped-screen]") !== null, { what: "the stopped screen", timeout: 8000 });
    assert.equal(await calls(), 1);
    assert.equal((await quitRequests()).length, 1);
    assert.deepEqual(errors(), [], "no console error");
  });

  test(`${at}: Enter on Cancel cancels; the header's Quit and the palette open the same dialog`, { skip }, async () => {
    await openDesk(size);
    await desk.page.click(() => document.querySelector("header [data-quit-button]"));
    await desk.frame();
    await desk.page.waitFor((d) => document.querySelector(d) !== null, { args: [DIALOG], what: "the confirmation from the header" });
    await desk.frame();
    assert.equal((await dialogState()).focused, true);
    await desk.page.cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
    await desk.page.cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
    await desk.key("Enter");
    await desk.page.waitFor((d) => document.querySelector(d) === null, { args: [DIALOG], what: "Enter on Cancel closed it" });
    assert.equal(await calls(), 0, "Enter on Cancel is a cancel");
    await desk.palette("quit engine");
    await desk.key("Enter");
    await desk.page.waitFor((d) => document.querySelector(d) !== null, { args: [DIALOG], what: "the confirmation from the palette" });
    await desk.frame();
    assert.equal((await dialogState()).focused, true);
    await desk.key("Escape");
    await desk.page.waitFor((d) => document.querySelector(d) === null, { args: [DIALOG], what: "Esc closed it" });
    assert.equal(await calls(), 0);
    assert.deepEqual(errors(), [], "no console error");
  });

  test(`${at}: a core that exits before it answers is a quit: the connection drops, no answer comes, and the page shows the stopped screen (no "did not confirm")`, { skip }, async () => {
    await openDesk(size);
    await answer("drop", 150);
    await openSetupFeeds();
    await desk.page.click(() => document.querySelector('[data-setup-control="quit"] [data-quit-open]'));
    await desk.page.waitFor((d) => document.querySelector(d) !== null, { args: [DIALOG], what: "the confirmation" });
    await desk.frame();
    await desk.page.click(() => document.querySelector("[data-quit-confirm]"));
    await desk.page.waitFor(() => document.querySelector("[data-stopped-screen]") !== null, { what: "the stopped screen", timeout: 8000 });
    assert.match(await stoppedScreen(), /KERF Stopped/i);
    assert.doesNotMatch(await desk.page.evaluate(() => document.body.innerText), /did not confirm the quit/);
    assert.equal(await calls(), 1);
    assert.deepEqual(errors(), [], "no console error");
  });

  test(`${at}: an error answer keeps the dialog with the reason, the button is back and the next press sends again`, { skip }, async () => {
    await openDesk(size);
    await answer("refuse", 100);
    await openSetupFeeds();
    await desk.page.click(() => document.querySelector('[data-setup-control="quit"] [data-quit-open]'));
    await desk.page.waitFor((d) => document.querySelector(d) !== null, { args: [DIALOG], what: "the confirmation" });
    await desk.frame();
    await desk.page.click(() => document.querySelector("[data-quit-confirm]"));
    await desk.page.waitFor((d) => /did not confirm the quit/.test(document.querySelector(d)?.innerText ?? ""), { args: [DIALOG], what: "the refusal in the dialog" });
    const refused = await dialogState();
    assert.match(refused.text, /The engine did not confirm the quit\. refused for the test: the engine is busy/);
    assert.deepEqual([refused.label, refused.disabled], ["Quit engine", false], "the button is back");
    assert.equal(await stoppedScreen(), null, "an error answer is no quit");
    assert.equal(await calls(), 1);
    await shot(`e-${at}-11-quit-refused`);
    // the next press goes through
    await answer("real", 0);
    await desk.page.click(() => document.querySelector("[data-quit-confirm]"));
    await desk.page.waitFor(() => document.querySelector("[data-stopped-screen]") !== null, { what: "the stopped screen", timeout: 8000 });
    assert.equal(await calls(), 2);
    assert.deepEqual(errors(), [], "no console error");
  });
}

// ---- the page asks an engine that has quit for nothing ----
//
// Seen in the v1.2.0 paper rehearsal on the real engine: at every clean quit the browser logged "Failed to load resource: 400" for
// /api/candles/watch. The desk unmounts behind the stopped screen, the candle chart that unmounts with it tells the engine to stop its
// candle feed, and an engine that is stopping refuses what does not reduce risk. The page now drops what it would ask between the confirmed quit
// and the next socket that opens (a new engine).
//
// Seen in the first live run on Mainnet: after the quit the page's socket came back once a second, and the browser logged every attempt at the
// closed port ("WebSocket connection to ... failed: net::ERR_CONNECTION_REFUSED") for as long as the tab stayed open. After a confirmed quit
// the page now does not knock on its own: it looks for an engine once when RECONNECT is pressed on the stopped screen, when the tab gets the
// focus or comes back into view, and when another tab of the desk says an engine is up. A look that finds none leaves the stopped screen as it
// was. (A connection that drops with no quit - a crash, a restart - is retried once a second as before.)

/**
 * The page's transport, watched: every request it is handed from now on, with the time and whether the stopped screen was up, and every socket
 * it is asked for. `window.__noEngine`: nothing listens yet - a socket asked for then closes at once, as one to a closed port does.
 */
const watchTransport = () =>
  desk.page.evaluate(() => {
    window.__asked = [];
    window.__sockets = [];
    window.__noEngine = false;
    const transport = window.__KERF_SANDBOX__.transport;
    const real = transport.fetch.bind(transport);
    transport.fetch = (route, init) => {
      window.__asked.push({ at: Math.round(performance.now()), what: `${init?.method ?? "GET"} ${route.split("?")[0]}`, stopped: document.querySelector("[data-stopped-screen]") !== null, body: typeof init?.body === "string" ? init.body : null });
      return real(route, init);
    };
    const socket = transport.socket.bind(transport);
    transport.socket = (url) => {
      window.__sockets.push({ at: Math.round(performance.now()), stopped: document.querySelector("[data-stopped-screen]") !== null, found: !window.__noEngine });
      if (!window.__noEngine) return socket(url);
      const closed = { onopen: null, onclose: null, onmessage: null };
      setTimeout(() => closed.onclose?.call(closed, new Event("close")), 0);
      return closed;
    };
    // what this page says to the other tabs of the desk
    window.__said = [];
    window.__listener = new BroadcastChannel("kerf-engine-up");
    window.__listener.onmessage = (event) => window.__said.push(event.data);
  });
const asked = () => desk.page.evaluate(() => window.__asked);
const sockets = () => desk.page.evaluate(() => window.__sockets);
const noEngine = (none) =>
  desk.page.evaluate((n) => {
    window.__noEngine = n;
  }, none);
/** What the browser says of the tab: in view, or in the background. */
const visibility = (state) =>
  desk.page.evaluate((s) => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => s });
    document.dispatchEvent(new Event("visibilitychange"));
  }, state);

/** How the page comes back from the stopped screen once an engine runs again. */
const BACK = {
  // the stopped screen's own button
  "RECONNECT is pressed": () => desk.page.click(() => document.querySelector("[data-stopped-reconnect]")),
  // the trader comes back to the tab
  "the tab gets the focus": () =>
    desk.page.evaluate(() => {
      window.dispatchEvent(new Event("focus"));
    }),
  // a tab in the background is brought into view
  "the tab comes back into view": () => visibility("visible"),
  // another tab of the desk has connected to the new engine and says so
  "another tab says an engine is up": () =>
    desk.page.evaluate(() => {
      const channel = new BroadcastChannel("kerf-engine-up");
      channel.postMessage("up");
      setTimeout(() => channel.close(), 500);
    }),
};

for (const [how, back] of [
  ["answered", "RECONNECT is pressed"],
  ["dropped", "the tab gets the focus"],
  ["answered", "the tab comes back into view"],
  ["dropped", "another tab says an engine is up"],
]) {
  test(`1920x1080, the candle chart on screen, the quit ${how}: nothing is asked of the engine after it and no socket is opened on its own; the desk is back when ${back}, and the new engine is asked again`, { skip }, async () => {
    await desk.open({ width: 1920, height: 1080, prefs: { "kerf.pulseChart": "candles" }, labs: false });
    await desk.page.waitFor(() => document.querySelector("[data-chart-market]") !== null, { what: "the candle chart" });
    await GOT_IT();
    await desk.run(4);
    await desk.settled();
    // the chart watches its candles on this engine: its stop is what the unmounting desk would send
    const watching = await desk.page.evaluate(() => window.__KERF_SANDBOX__.requests.filter((r) => r.path === "/api/candles/watch" && r.body?.coin).length);
    assert.ok(watching >= 1, "the chart asked for its candles");
    await watchTransport();
    if (how === "dropped") {
      // the core exits before it answers: the request is received (the core stops), the connection ends, nothing comes back
      await desk.page.evaluate(() => {
        const transport = window.__KERF_SANDBOX__.transport;
        const watched = transport.fetch;
        transport.fetch = (route, init) => {
          if (route !== "/api/quit") return watched(route, init);
          watched(route, init);
          return new Promise((_, reject) => setTimeout(() => reject(new TypeError("Failed to fetch")), 150));
        };
      });
    }
    await desk.page.click(() => document.querySelector("header [data-quit-button]"));
    await desk.frame();
    await desk.page.waitFor((d) => document.querySelector(d) !== null, { args: [DIALOG], what: "the confirmation" });
    await desk.frame();
    await desk.page.click(() => document.querySelector("[data-quit-confirm]"));
    await desk.page.waitFor(() => document.querySelector("[data-stopped-screen]") !== null, { what: "the stopped screen", timeout: 8000 });
    // the desk has unmounted, and its last asks have had their turn
    await desk.frame();
    await sleep(250);
    const list = await asked();
    const quitAt = list.findIndex((r) => r.what === "POST /api/quit");
    assert.ok(quitAt >= 0, "the quit went out");
    assert.equal(list.filter((r) => r.what === "POST /api/quit").length, 1, "once");
    assert.deepEqual(
      list.filter((r) => r.stopped).map((r) => r.what),
      [],
      `nothing reaches the transport once the stopped screen is up: ${JSON.stringify(list.slice(quitAt))}`,
    );
    assert.deepEqual(errors(), [], "no console error");
    // nothing listens on the engine's port now, and a browser logs every attempt at a closed port as an error: the page does not knock on its
    // own, however long the screen stands (it used to, a second after its socket closed and every second from then on)
    await sleep(2300);
    assert.deepEqual(await sockets(), [], "no socket is asked for while the stopped screen stands");
    const screen = await stoppedScreen();
    assert.match(screen, /KERF Stopped/i);
    assert.match(screen, /this tab reconnects when you return to it/i, "the screen says how to come back");
    assert.match(screen, /Reconnect/i, "and has the button for it");
    await shot(`e-1920x1080-16-stopped-${how}`);
    if (back === "RECONNECT is pressed") {
      // pressed while no engine runs yet: one look, the screen stays, and the look does not turn into a retry once a second
      await noEngine(true);
      await BACK[back]();
      await sleep(1400);
      assert.deepEqual(
        (await sockets()).map((s) => s.found),
        [false],
        "one look per press, and no retry after it",
      );
      assert.match(await stoppedScreen(), /KERF Stopped/i, "no engine found: the stopped screen stays");
      await BACK[back]();
      await sleep(300);
      assert.equal((await sockets()).length, 2, "the next press looks again");
      await noEngine(false);
    }
    if (back === "the tab gets the focus" || back === "the tab comes back into view") {
      // a tab in the background does not look: it is not what the trader came back to
      await visibility("hidden");
      await desk.page.evaluate(() => {
        window.dispatchEvent(new Event("focus"));
      });
      await sleep(300);
      assert.deepEqual(await sockets(), [], "a hidden tab does not look");
      if (back === "the tab gets the focus") await desk.page.evaluate(() => Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" }) && undefined);
    }
    // the engine is started again (the sandbox makes a new one when the page's socket comes back): one look brings the desk back
    const looks = (await sockets()).length;
    await BACK[back]();
    await desk.page.waitFor(() => document.querySelector("[data-stopped-screen]") === null && document.querySelector("[data-chart-market]") !== null, { what: `the desk again, on the new engine, when ${back}`, timeout: 10000 });
    assert.equal((await sockets()).filter((s) => s.stopped).length, looks + 1, "one look for the engine brought the desk back");
    // and the page says so to the other tabs of the desk: one left on the stopped screen comes back with it
    await desk.page.waitFor(() => window.__said.includes("up"), { what: "the page saying an engine is up", timeout: 4000 });
    await desk.run(6);
    await desk.page.waitFor(() => window.__asked.some((r) => r.what === "POST /api/candles/watch" && !r.stopped && /"coin":"HYPE"/.test(r.body ?? "") && r.at > window.__asked.find((q) => q.what === "POST /api/quit").at), { what: "the chart asking the new engine for its candles", timeout: 8000 });
    await desk.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 25 });
    assert.equal((await desk.requests("/api/order/market")).filter((r) => r.ok).length, 1, "a command goes through again");
    // the page is on its engine again: coming back to the tab asks for no further socket of the desk's own
    const after = (await sockets()).length;
    await desk.page.evaluate(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await desk.page.click(() => document.querySelector("[data-chart-market]"));
    await sleep(300);
    assert.equal((await sockets()).length, after, "a connected page does not look again");
    assert.deepEqual(errors(), [], "no console error with the engine back");
  });
}
