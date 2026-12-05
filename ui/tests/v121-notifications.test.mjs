// Desktop notifications, the page's side (v1.2.1): one choice of three, Off / Critical only / All, in the header's Desk Health next to the
// execution sounds and in Setup -> Workspace. The choice goes to the desk (`POST /api/window/notifications {"mode"}`), which says it back
// in `hello.window.notify_mode`; the notifications themselves are raised by the desk's own window under the name KERF (the core's tests hold
// the titles, the logo and that Off raises none: crates/kerf/src/window.rs, app.rs). This file holds what the page does:
//
//   1. the page never raises a system notification itself, in any mode (no `new Notification`, no permission asked), whatever happens;
//   2. the switch in Desk Health: three equal segments, the default is Critical only, one request per press, the desk's answer is shown;
//   3. Setup -> Workspace: the same switch with what the choice sends, why a browser tab sends none, and a test notification;
//   4. a refused choice keeps the old one and says why.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v121-notifications");
});

after(async () => {
  await desk?.stop();
});

const errors = () => desk.page.errors.filter((e) => !/favicon/i.test(e));
const ROUTE = "/api/window/notifications";
const HEALTH = '[role="dialog"][aria-label="Desk Health & Guardrails"]';
const click = (selector) => desk.page.click((s) => document.querySelector(s), selector);
const appears = (selector, what = selector) => desk.page.waitFor((s) => document.querySelector(s) !== null, { args: [selector], what });

/** A `Notification` that only counts: what the page would have raised, and whether it asked for the permission. */
const watchNotifications = () =>
  desk.page.evaluate(() => {
    window.__raised = [];
    window.__asked = 0;
    class Counted {
      constructor(title, options) {
        window.__raised.push({ title, options });
      }
      static permission = "granted";
      static requestPermission() {
        window.__asked += 1;
        return Promise.resolve("granted");
      }
    }
    Object.defineProperty(window, "Notification", { value: Counted, configurable: true, writable: true });
  });
const raised = () => desk.page.evaluate(() => ({ raised: window.__raised, asked: window.__asked }));

/** The desk as its own window says it: shown natively, and accepted by Windows as a sender unless the choice is Off. */
const asNativeWindow = () =>
  desk.page.evaluate(() => {
    window.__KERF_SANDBOX__.mangle = (message) =>
      message.t === "hello" ? { ...message, window: { ...message.window, shown: "native", native_built: true, notifications: message.window?.notify_mode !== "off" } } : message;
  });
const mode = (scope) => desk.page.evaluate((s) => document.querySelector(`${s} [data-notify-switch]`)?.dataset.notifyMode ?? null, scope);
const press = async (scope, value) => {
  await click(`${scope} [data-notify-option="${value}"]`);
  await desk.frame();
};
const waitMode = (scope, value) =>
  desk.page.waitFor((s, v) => document.querySelector(`${s} [data-notify-switch]`)?.dataset.notifyMode === v && document.querySelector(`${s} [data-notify-option="${v}"]`)?.getAttribute("aria-pressed") === "true", {
    args: [scope, value],
    what: `the switch on ${value}`,
  });
const openHealth = async () => {
  await click("[data-desk-health]");
  await appears(HEALTH, "the Desk Health popover");
  await desk.frame();
};
const openWorkspaceTab = async () => {
  await click("header [data-setup-button]");
  await appears("[data-setup]", "Setup");
  await click('[data-setup-tab-button="workspace"]');
  await appears("[data-setup] [data-notify-settings]", "the notifications block of the Workspace tab");
  await desk.frame();
};

test("the page never raises a system notification itself: Off, Critical Only or All, with fills, a guard lock and a cancel of everything on the way", { skip }, async () => {
  for (const choice of ["all", "critical", "off"]) {
    // a desk of its own for each choice: a Tilt Guard lock of the one before cannot be loosened
    await desk.open({ width: 1920, height: 1080 });
    await watchNotifications();
    await asNativeWindow();
    await desk.post(ROUTE, { mode: choice });
    await desk.frame();
    assert.equal(await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk() !== null), true);
    // fills, a losing trade under a hard Tilt Guard (a critical alert), a cancel of everything
    await desk.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 2000 });
    await desk.post("/api/order/market", { coin: "ETH", is_buy: false, usd: 400 });
    await desk.run(16);
    await desk.post("/api/tilt/config", { mode: "hard", daily_max_loss_usd: null, daily_max_loss_pct: null, max_consecutive_losses: 1, revenge_multiplier: 2, revenge_window_min: 30, cooldown_min: 20, day_start_utc_hour: 0 });
    await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().simulateLosingTrade());
    await desk.run(8);
    await desk.post("/api/cancel-all");
    await desk.run(8);
    const seen = await raised();
    assert.deepEqual(seen.raised, [], `${choice}: the page constructed no Notification`);
    assert.equal(seen.asked, 0, `${choice}: the page asked for no permission`);
    assert.deepEqual(errors(), [], `${choice}: no console error`);
  }
});

for (const [width, height] of [
  [1920, 1080],
  [1280, 720],
]) {
  test(`${width}x${height}: Desk Health has the switch next to the execution sounds: three equal segments, Critical only by default, one request per press`, { skip }, async () => {
    await desk.open({ width, height });
    await asNativeWindow();
    await openHealth();
    const ROW = `${HEALTH} [data-health-row="notifications"]`;
    await appears(ROW, "the Desktop notifications row");
    const found = await desk.page.evaluate((h) => {
      const rows = [...document.querySelectorAll(`${h} [data-health-row]`)].map((el) => el.dataset.healthRow);
      const row = document.querySelector(`${h} [data-health-row="notifications"]`);
      const options = [...row.querySelectorAll("[data-notify-option]")];
      const box = document.querySelector(h).getBoundingClientRect();
      return {
        afterSound: rows.indexOf("notifications") === rows.indexOf("sound") + 1,
        name: row.innerText.replace(/\s+/g, " ").trim(),
        labels: options.map((b) => b.textContent.trim()),
        widths: options.map((b) => b.getBoundingClientRect().width),
        inside: options.every((b) => b.getBoundingClientRect().right <= box.right + 0.5 && b.scrollWidth <= b.clientWidth + 1),
      };
    }, HEALTH);
    assert.equal(found.afterSound, true, "right after the Execution sounds row");
    assert.match(found.name, /^Desktop notifications/, "named Desktop notifications");
    assert.deepEqual(found.labels, ["Off", "Critical Only", "All"]);
    assert.ok(Math.max(...found.widths) - Math.min(...found.widths) <= 2, `segments within 2 px: ${found.widths.join(", ")}`);
    assert.equal(found.inside, true, "every label whole and inside the popover");
    assert.equal(await mode(ROW), "critical", "Critical only is the default");

    await desk.clearRequests();
    await press(ROW, "all");
    await waitMode(ROW, "all");
    let sent = await desk.requests(ROUTE);
    assert.deepEqual(sent.map((r) => [r.method, r.body]), [["POST", { mode: "all" }]], "one request, the mode alone");
    // the choice that is already on asks nothing
    await press(ROW, "all");
    assert.equal((await desk.requests(ROUTE)).length, 1, "pressing the chosen one sends nothing");
    await press(ROW, "off");
    await waitMode(ROW, "off");
    sent = await desk.requests(ROUTE);
    assert.deepEqual(sent.map((r) => r.body), [{ mode: "all" }, { mode: "off" }]);
    // the desk keeps it: a page opened again hears it in hello
    assert.equal(await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk() !== null), true);
    await desk.key("Escape");
    await openHealth();
    assert.equal(await mode(ROW), "off", "the choice is the desk's, not the popover's");
    await desk.probe(`${width}x${height} Desk Health with the notifications row`, HEALTH);
    assert.deepEqual(errors(), [], "no console error");
  });
}

test("Setup -> Workspace: the switch, what the choice sends, why a browser tab sends none, and the test notification of the desk's window", { skip }, async () => {
  await desk.open({ width: 1280, height: 720 });
  await openWorkspaceTab();
  const BLOCK = "[data-setup] [data-notify-settings]";
  // a desk in a browser tab: the choice is kept, nothing is sent here, and the page says so
  assert.equal(await mode(BLOCK), "critical");
  assert.match(await desk.text(`${BLOCK} [data-notify-summary]`), /^Critical alerts only/);
  assert.match(await desk.text(`${BLOCK} [data-notify-blocker]`), /come from the KERF window.*browser tab.*saved/i);
  assert.equal(await desk.page.evaluate((s) => document.querySelector(`${s} [data-notify-test]`).disabled, BLOCK), true, "no test notification from a browser tab");

  // the desk's own window
  await asNativeWindow();
  await press(BLOCK, "all");
  await waitMode(BLOCK, "all");
  assert.match(await desk.text(`${BLOCK} [data-notify-summary]`), /^Every alert and every fill/);
  assert.equal(await desk.exists(`${BLOCK} [data-notify-blocker]`), false, "nothing stands in the way in the window");
  assert.equal(await desk.page.evaluate((s) => document.querySelector(`${s} [data-notify-test]`).disabled, BLOCK), false);
  await press(BLOCK, "off");
  await waitMode(BLOCK, "off");
  assert.match(await desk.text(`${BLOCK} [data-notify-summary]`), /^No Windows notifications\. Toasts inside KERF stay\./);

  // the test notification: the desk's answer, in words either way
  await desk.clearRequests();
  await click(`${BLOCK} [data-notify-test]`);
  await appears(`${BLOCK} [data-notify-test-note]`, "the note of the test");
  assert.equal((await desk.requests(`${ROUTE}/test`)).length, 1, "one request");
  assert.match(await desk.text(`${BLOCK} [data-notify-test-note]`), /window/i, "the simulated desk has no window and says so");
  await desk.page.evaluate(() => {
    window.__KERF_SANDBOX__.mangleAnswer = (path) => (path === "/api/window/notifications/test" ? { sent: true } : undefined);
  });
  await click(`${BLOCK} [data-notify-test]`);
  await desk.page.waitFor((s) => /^Sent\./.test(document.querySelector(`${s} [data-notify-test-note]`)?.textContent ?? ""), { args: [BLOCK], what: "the test sent" });
  assert.match(await desk.text(`${BLOCK} [data-notify-test-note]`), /titled KERF.*KERF logo/);
  await desk.probe("Setup Workspace with the notifications block", "[data-setup]");
  assert.deepEqual(errors(), [], "no console error");
});

test("a choice the desk refuses is not shown as made: the old one stays and the reason is printed", { skip }, async () => {
  await desk.open({ width: 1280, height: 720 });
  await asNativeWindow();
  await openWorkspaceTab();
  const BLOCK = "[data-setup] [data-notify-settings]";
  await desk.page.evaluate(() => {
    const transport = window.__KERF_TRANSPORT__;
    const real = transport.fetch;
    transport.fetch = (path, init) =>
      path === "/api/window/notifications" ? Promise.resolve({ status: 500, json: () => Promise.resolve({ ok: false, error: "kerf.toml could not be written: access is denied" }) }) : real(path, init);
  });
  await press(BLOCK, "all");
  await appears(`${BLOCK} [data-notify-error]`, "the reason");
  assert.match(await desk.text(`${BLOCK} [data-notify-error]`), /could not be written/);
  assert.equal(await mode(BLOCK), "critical", "the choice is still the desk's");
  assert.deepEqual(
    errors().filter((e) => !/500/.test(e)),
    [],
    "no console error of the page's own",
  );
});
