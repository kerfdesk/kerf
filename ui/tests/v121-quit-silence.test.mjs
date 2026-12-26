// v1.2.1, silence after QUIT ENGINE in every window of the desk. Seen in the live session of v1.2.0: QUIT ENGINE in one tab left the other tabs
// and the pop-outs of the same desk knocking on the closed port once a second, each attempt an error in the browser's log.
//
// Now a quit is one thing for all of them. The engine says it on every socket before it stops ("engine_quit"); the window that asked tells the
// others of its browser on a BroadcastChannel and under a localStorage key (the flag a window reads when its own connection ends, and a
// `storage` event where there is no channel). Each window then shows the same "KERF Stopped" screen, asks for nothing and opens no socket until
// someone comes back to it or another window says an engine answers again. A connection that ends with no quit announced is a crash, and is
// retried once a second as before; a quit the engine refused announces nothing.
//
// The sandbox gives every page a simulated engine of its own, so "the one engine of the desk exits" is played to each further window by hand
// (`engineExits`): with its word on the socket, or silently (the connection simply ends), which leaves the flag as the only thing to read.
//
// In headless Chrome at 1920x1080, every test fails on any pageerror / console.error in any of the windows.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, sleep, startDesk } from "./desk-page.mjs";

let desk;
/** the further windows a test opened: closed after it */
let opened = [];

before(async () => {
  if (skip) return;
  desk = await startDesk("v121-quit-silence");
});

after(async () => {
  await desk?.stop();
});

const FLAG = "kerf.engineQuit";
const errorsOf = (page) => page.errors.filter((e) => !/favicon/i.test(e));
const gotIt = (page) => page.evaluate(() => document.querySelectorAll("button").forEach((b) => /^got it$/i.test(b.textContent.trim()) && b.click()));

/** A further window of the same desk in the same browser: a tab of the desk, or (`&pop=...`) a pop-out. `noChannel`: a browser with no BroadcastChannel. */
async function openWindow(extra = "", { noChannel = false } = {}) {
  const page = await desk.page.newPage();
  opened.push(page);
  await page.viewport(1920, 1080);
  if (noChannel) await page.cdp("Page.addScriptToEvaluateOnNewDocument", { source: "delete window.BroadcastChannel;" });
  await page.goto(`${desk.server.url}/?seed=42&frozen=1${extra}`, { labs: false });
  await page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && (document.querySelector('nav[aria-label="Main tabs"]') !== null || document.querySelector("[data-popout]") !== null), { what: `the window ${extra || "of the desk"} on its simulated core` });
  await page.evaluate(() => window.__KERF_SANDBOX__.run(8));
  await gotIt(page);
  return page;
}

async function closeOpened() {
  for (const page of opened) await page.close();
  opened = [];
}

/** Every request and every socket a window asks its transport for from now on, with whether the stopped screen was up. */
const watch = (page) =>
  page.evaluate(() => {
    window.__asked = [];
    window.__sockets = [];
    const transport = window.__KERF_SANDBOX__.transport;
    const fetch = transport.fetch.bind(transport);
    transport.fetch = (route, init) => {
      window.__asked.push({ what: `${init?.method ?? "GET"} ${route.split("?")[0]}`, stopped: document.querySelector("[data-stopped-screen]") !== null });
      return fetch(route, init);
    };
    const socket = transport.socket.bind(transport);
    transport.socket = (url) => {
      window.__sockets.push({ stopped: document.querySelector("[data-stopped-screen]") !== null });
      return socket(url);
    };
  });
const sockets = (page) => page.evaluate(() => window.__sockets.length);
const askedWhileStopped = (page) => page.evaluate(() => window.__asked.filter((r) => r.stopped).map((r) => r.what));
const stoppedScreen = (page) => page.evaluate(() => document.querySelector("[data-stopped-screen]")?.innerText.replace(/\s+/g, " ").trim() ?? null);
const waitStopped = (page, what) => page.waitFor(() => document.querySelector("[data-stopped-screen]") !== null, { what: `the stopped screen in ${what}`, timeout: 8000 });
const waitBack = (page, what) =>
  page.waitFor(() => document.querySelector("[data-stopped-screen]") === null && Boolean(window.__KERF_SANDBOX__.desk()) && (document.querySelector('nav[aria-label="Main tabs"]') !== null || document.querySelector("[data-popout]") !== null), {
    what: `${what} back on the engine`,
    timeout: 10000,
  });

/**
 * The engine this window is connected to exits, as the one engine of the desk does for every window of it: with its word on the socket, or
 * (`silent`) with the connection simply ending - a frame that was never read, a socket that was already gone.
 */
const engineExits = (page, { silent = false } = {}) =>
  page.evaluate((quiet) => {
    const box = window.__KERF_SANDBOX__;
    if (quiet) box.mangle = (message) => (message.t === "engine_quit" ? { t: "nothing" } : message);
    box.post("/api/quit");
    // the next engine speaks plainly again
    setTimeout(() => (box.mangle = null), 50);
  }, silent);

/** QUIT ENGINE in the first window: the header's button, then the dialog's. */
async function quitInTheFirstWindow() {
  await desk.page.click(() => document.querySelector("header [data-quit-button]"));
  await desk.page.waitFor(() => document.querySelector("[data-quit-dialog]") !== null, { what: "the confirmation" });
  await desk.frame();
  await desk.page.click(() => document.querySelector("[data-quit-confirm]"));
}

test("QUIT ENGINE in one window: the other tab and the pop-out show KERF Stopped, ask nothing and open no socket; an engine started again brings all three back", { skip }, async () => {
  await desk.open({ width: 1920, height: 1080, labs: false });
  await gotIt(desk.page);
  const tab = await openWindow();
  const pop = await openWindow("&pop=positions");
  const windows = [
    [desk.page, "the window that quit"],
    [tab, "the other tab"],
    [pop, "the pop-out"],
  ];
  try {
    for (const [page] of windows) await watch(page);
    await quitInTheFirstWindow();
    // the one engine says it to every window it serves, and exits
    await engineExits(tab);
    await engineExits(pop);
    for (const [page, what] of windows) {
      await waitStopped(page, what);
      assert.match(await stoppedScreen(page), /^KERF stopped /i, `${what}: the clean stopped screen`);
    }
    // nothing listens on the engine's port now: no window knocks, however long the screen stands
    await sleep(2300);
    for (const [page, what] of windows) {
      assert.equal(await sockets(page), 0, `${what}: no socket is asked for while the stopped screen stands`);
      assert.deepEqual(await askedWhileStopped(page), [], `${what}: nothing is asked of the engine once the stopped screen is up`);
      assert.deepEqual(errorsOf(page), [], `${what}: no console error`);
    }
    assert.equal(
      await desk.page.evaluate(() => window.__asked.filter((r) => r.what === "POST /api/quit").length),
      1,
      "exactly one quit went out",
    );
    assert.match((await tab.evaluate((key) => localStorage.getItem(key), FLAG)) ?? "", /"word":"quit"/, "the shared flag says the engine has quit");

    // the engine is started again: the window someone comes back to finds it, and tells the others
    await desk.page.click(() => document.querySelector("[data-stopped-reconnect]"));
    for (const [page, what] of windows) await waitBack(page, what);
    assert.equal(await tab.evaluate((key) => localStorage.getItem(key), FLAG), null, "an engine that answers clears the flag");
    for (const [page, what] of windows) {
      assert.equal(await sockets(page), 1, `${what}: one look for the engine brought it back`);
      assert.deepEqual(errorsOf(page), [], `${what}: no console error with the engine back`);
    }
  } finally {
    await closeOpened();
  }
});

test("a window whose connection simply ends reads the quit from the shared flag: with a BroadcastChannel, and with the storage event alone", { skip }, async () => {
  await desk.open({ width: 1920, height: 1080, labs: false });
  await gotIt(desk.page);
  const tab = await openWindow();
  const plain = await openWindow("", { noChannel: true });
  assert.equal(await plain.evaluate(() => typeof BroadcastChannel), "undefined", "the third window has no BroadcastChannel");
  const windows = [
    [desk.page, "the window that quit"],
    [tab, "the other tab"],
    [plain, "the tab with no BroadcastChannel"],
  ];
  try {
    for (const [page] of windows) await watch(page);
    await quitInTheFirstWindow();
    await waitStopped(desk.page, "the window that quit");
    // the storage event has had its turn in the other windows; then their connection ends with no word from the engine
    await sleep(150);
    await engineExits(tab, { silent: true });
    await engineExits(plain, { silent: true });
    for (const [page, what] of windows) {
      await waitStopped(page, what);
      assert.match(await stoppedScreen(page), /^KERF stopped /i, `${what}: the clean stopped screen`);
    }
    await sleep(2300);
    for (const [page, what] of windows) {
      assert.equal(await sockets(page), 0, `${what}: a quit is not retried`);
      assert.deepEqual(await askedWhileStopped(page), [], `${what}: nothing is asked of the engine once the stopped screen is up`);
      assert.deepEqual(errorsOf(page), [], `${what}: no console error`);
    }
    // an engine again: the tab with a channel hears the first window, the one without comes back when someone returns to it
    await desk.page.click(() => document.querySelector("[data-stopped-reconnect]"));
    await waitBack(desk.page, "the window that quit");
    await waitBack(tab, "the other tab");
    assert.match(await stoppedScreen(plain), /^KERF stopped /i, "no channel: this tab waits for someone to come back to it");
    await plain.evaluate(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitBack(plain, "the tab with no BroadcastChannel");
    for (const [page, what] of windows) assert.deepEqual(errorsOf(page), [], `${what}: no console error with the engine back`);
  } finally {
    await closeOpened();
  }
});

test("no quit, no stopped screen: a connection that ends on its own is retried a second later, a refused quit announces nothing, and a quit of another engine stops nobody", { skip }, async () => {
  await desk.open({ width: 1920, height: 1080, labs: false });
  await gotIt(desk.page);
  const tab = await openWindow();
  try {
    await watch(tab);
    // 1. the engine of the first window refuses the quit: the dialog keeps the reason, the flag is taken back
    await desk.page.evaluate(() => {
      const transport = window.__KERF_SANDBOX__.transport;
      const real = transport.fetch.bind(transport);
      window.__refuse = true;
      transport.fetch = (route, init) => (route === "/api/quit" && window.__refuse ? Promise.resolve({ status: 500, json: () => Promise.resolve({ ok: false, error: "refused for the test: the engine is busy" }) }) : real(route, init));
    });
    await quitInTheFirstWindow();
    await desk.page.waitFor(() => /did not confirm the quit/.test(document.querySelector("[data-quit-dialog]")?.innerText ?? ""), { what: "the refusal in the dialog" });
    await sleep(150);
    assert.equal(await tab.evaluate((key) => localStorage.getItem(key), FLAG), null, "a refused quit leaves no flag");
    // the other tab's connection ends now, for a reason of its own: that is a crash, retried a second later
    await engineExits(tab, { silent: true });
    await tab.waitFor(() => window.__sockets.length === 1 && Boolean(window.__KERF_SANDBOX__.desk()), { what: "the other tab's own retry", timeout: 5000 });
    assert.equal(await stoppedScreen(tab), null, "a connection that ends with no quit shows no stopped screen");
    assert.deepEqual(errorsOf(tab), [], "the other tab: no console error");

    // 2. the quit goes through in the first window; the other tab is on an engine of its own (two tabs of the /demo page), which runs on
    await desk.page.evaluate(() => {
      window.__refuse = false;
    });
    await desk.page.click(() => document.querySelector("[data-quit-confirm]"));
    await waitStopped(desk.page, "the window that quit");
    await sleep(1500);
    assert.equal(await stoppedScreen(tab), null, "the other tab's engine did not stop: it stays on its desk");
    assert.equal(await tab.evaluate(() => Boolean(window.__KERF_SANDBOX__.desk()) && !window.__KERF_SANDBOX__.desk().stopped), true, "and its engine runs");
    assert.equal(await sockets(tab), 1, "with no further socket");
    assert.deepEqual(errorsOf(desk.page), [], "the window that quit: no console error");
    assert.deepEqual(errorsOf(tab), [], "the other tab: no console error");
  } finally {
    await closeOpened();
  }
});
