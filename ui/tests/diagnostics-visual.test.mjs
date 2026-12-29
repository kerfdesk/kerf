// "Report bug" and "Copy diagnostics" on the page, in headless Chrome on the desk's simulated core: the Help dialog (the Keyboard shortcuts
// window), Setup (Feeds & MCP, Support & Engine, and Account & Mode, Advanced) and Ctrl+K. Copy diagnostics puts the report with its
// `client:` section on the clipboard; Report bug asks to open exactly the bug form of the repository (through the desk window's own
// channel, or as a new tab in a browser) and the page makes no request at all.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("diagnostics");
});

after(async () => {
  await desk?.stop();
});

/** Runs in the page: a clipboard that keeps what it is given, the desk window's IPC channel (or none: a browser tab) and a window.open that opens nothing. */
function fakes(withIpc) {
  window.__copied = [];
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (text) => void window.__copied.push(text) } });
  window.__sent = [];
  window.__opened = [];
  if (withIpc) window.ipc = { postMessage: (message) => void window.__sent.push(message) };
  else delete window.ipc;
  window.open = (...args) => (window.__opened.push(args), null);
}

const SETUP = "[data-overlay] .modal";
const HELP = "[data-hotkey-help]";

/** The address the bug form must have on this page: the demo, this browser, KERF 1.3.1 (written out here, not computed by the code under test). */
async function expectedUrl() {
  const ua = await desk.page.evaluate(() => navigator.userAgent);
  const os = /Windows/.test(ua) ? "Windows" : /Mac OS X|Macintosh/.test(ua) ? "macOS" : "Linux";
  const browser = /Edg\/(\d+)/.test(ua) ? `Edge ${ua.match(/Edg\/(\d+)/)[1]}` : `Chrome ${ua.match(/Chrome\/(\d+)/)[1]}`;
  return `https://github.com/kerfdesk/kerf/issues/new?template=bug_report.yml&mode=${encodeURIComponent("Browser demo")}&version=${encodeURIComponent(`KERF 1.3.1 · Browser demo · ${os} · ${browser}`)}`;
}

const buttonsIn = (scope) => desk.page.evaluate((s) => [...document.querySelectorAll(`${s} button`)].filter((b) => b.offsetParent !== null).map((b) => b.textContent.replace(/\s+/g, " ").trim()), scope);

/** Presses a control by its words, and waits for the page to have copied or sent something */
const copiedCount = () => desk.page.evaluate(() => window.__copied.length);
const sentCount = () => desk.page.evaluate(() => window.__sent.length);

async function openHelp() {
  await desk.page.click(() => document.querySelector('[aria-label="Help and hotkeys"]'));
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-hotkey-help]")), { what: "the Keyboard shortcuts dialog" });
  await desk.settled();
}
async function closeHelp() {
  await desk.key("Escape");
  await desk.page.waitFor(() => !document.querySelector("[data-hotkey-help]"), { what: "the dialog closed" });
}
const openSetup = async () => {
  await desk.press("^Setup$", "header");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-setup]")), { what: "Setup" });
};
const goTab = async (id) => {
  await desk.page.click((t) => document.querySelector(`[data-setup-tab-button="${t}"]`), id);
  await desk.page.waitFor((t) => document.querySelector(`[data-setup-tab-button="${t}"]`)?.getAttribute("aria-selected") === "true", { args: [id], what: `the ${id} tab` });
  await desk.frame();
};
const goLevel = async (value) => {
  await desk.page.click((v) => document.querySelector(`[data-setup] [data-level="${v}"]`), value);
  await desk.page.waitFor((v) => document.querySelector("[data-setup-level]")?.dataset.setupLevel === v, { args: [value], what: `${value} level` });
  await desk.frame();
};

/** The report that reached the clipboard: the desk's part first, then `client:` with the page's own facts. */
function assertReport(text, width, height, where) {
  assert.ok(text.startsWith("KERF 1.3.1 (website sandbox)\n"), `${where}: the desk's own text first`);
  assert.match(text, /\nnetwork: none · mode: demo \(simulated market, simulated execution\)\n/, `${where}: the mode is the demo`);
  const client = text.slice(text.indexOf("\n\nclient:\n") + 2);
  assert.ok(client.startsWith("client:\n"), `${where}: a client section`);
  assert.match(client, /\n  KERF 1.3.1 · mode: demo\n/);
  assert.ok(client.includes(`\n  window: ${width}x${height} @ 1x\n`), `${where}: the window size`);
  assert.match(client, /\n  user agent: Mozilla\/5\.0 .*Chrome\/\d+/);
  assert.match(client, /\n  desk connection \(websocket\): open\n/);
  assert.match(client, /\n  recent errors and warnings/);
  assert.ok(!/0x[0-9a-fA-F]{8,}/.test(text), `${where}: no address or key`);
}

test("the Keyboard shortcuts dialog has Report bug and Copy diagnostics in its foot; Copy diagnostics copies the report with its client section, Report bug asks the window to open the bug form, and nothing is requested", { skip }, async () => {
  for (const [width, height] of [[1920, 1080], [1280, 720]]) {
    const at = `${width}x${height}`;
    await desk.open({ width, height });
    await desk.page.evaluate(fakes, true);
    await openHelp();
    assert.deepEqual((await buttonsIn(`${HELP} .modal-ft`)), ["Report bug", "Copy diagnostics"], `${at}: the foot of the dialog`);
    await desk.probe(`${at} · Help with the report controls`, HELP);

    // something for the ring to say: a warning and an error event of the page
    await desk.page.evaluate(() => {
      console.warn("probe warning for the report");
      window.dispatchEvent(new ErrorEvent("error", { message: "probe error event for the report" }));
    });
    await desk.clearRequests();
    await desk.press("^Copy diagnostics$", HELP);
    await desk.page.waitFor(() => window.__copied.length === 1, { what: "the report on the clipboard" });
    const text = await desk.page.evaluate(() => window.__copied[0]);
    assertReport(text, width, height, at);
    assert.match(text, /\n    \S+ warning: probe warning for the report\n/, `${at}: the ring has the warning`);
    assert.match(text, /\n    \S+ error: probe error event for the report(\n|$)/, `${at}: and the error`);
    assert.equal((await desk.requests("/api/diagnostics")).length, 1, `${at}: the desk's part was asked once`);
    assert.ok(text.indexOf("recent errors and warnings (oldest first") > 0 && text.indexOf("probe warning") < text.indexOf("probe error event"), `${at}: oldest first`);

    // Report bug: the window's channel gets one message, a browser tab opens nothing, no request leaves the page
    desk.page.requests.length = 0;
    await desk.press("^Report bug", HELP);
    await desk.page.waitFor(() => window.__sent.length === 1, { what: "the open request to the window" });
    const sent = await desk.page.evaluate(() => window.__sent);
    assert.deepEqual(sent, [JSON.stringify({ open: await expectedUrl() })], `${at}: exactly the expected bug form`);
    assert.deepEqual(await desk.page.evaluate(() => window.__opened), [], `${at}: the window's channel is used, not a tab`);
    await desk.run(2);
    assert.deepEqual(desk.page.requests.map((request) => request.url), [], `${at}: no network request`);
    await closeHelp();
  }
});

test("in a browser tab (no window channel) Report bug opens the bug form in a new tab, with no opener", { skip }, async () => {
  await desk.open({ width: 1536, height: 864 });
  await desk.page.evaluate(fakes, false);
  await openHelp();
  desk.page.requests.length = 0;
  await desk.press("^Report bug", HELP);
  await desk.page.waitFor(() => window.__opened.length === 1, { what: "the new tab" });
  assert.deepEqual(await desk.page.evaluate(() => window.__opened), [[await expectedUrl(), "_blank", "noopener,noreferrer"]]);
  assert.deepEqual(await desk.page.evaluate(() => window.__sent), []);
  assert.deepEqual(desk.page.requests.map((request) => request.url), [], "no network request");
  // the button names the address and does not carry it as a link
  assert.equal(await desk.page.evaluate(() => document.querySelectorAll(`[data-hotkey-help] a[href]`).length), 0, "no anchor to an outside address");
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-hotkey-help] [data-external-link]").getAttribute("data-external-link")), await expectedUrl());
  assert.match(await desk.page.evaluate(() => document.querySelector("[data-hotkey-help] [data-external-link]").title), /Opens in your browser: https:\/\/github\.com\/kerfdesk\/kerf\/issues\/new\?template=bug_report\.yml/);
});

test("Setup: Report bug stands next to Copy sanitized diagnostics in Support & Engine and in Config file and diagnostics", { skip }, async () => {
  for (const [width, height] of [[1920, 1080], [1280, 720]]) {
    const at = `${width}x${height}`;
    await desk.open({ width, height });
    await desk.page.evaluate(fakes, true);
    await openSetup();
    await goTab("feeds");
    await goLevel("advanced");
    await desk.page.waitFor(() => Boolean(document.querySelector('[data-setup-control="diagnostics"]')), { what: "the diagnostics block" });
    assert.deepEqual((await buttonsIn('[data-setup-control="diagnostics"]')).filter((text) => text !== "" && !/Details/.test(text)), ["Report bug", "Copy sanitized diagnostics"], `${at}: Feeds & MCP, Support & Engine`);
    await desk.probe(`${at} · Setup Feeds & MCP with Report bug`, SETUP);
    // Copy sanitized diagnostics is the same action as Copy diagnostics: the same report, with its client section
    await desk.press("^Copy sanitized diagnostics$", '[data-setup-control="diagnostics"]');
    await desk.page.waitFor(() => window.__copied.length === 1, { what: "the report on the clipboard" });
    assertReport(await desk.page.evaluate(() => window.__copied[0]), width, height, `${at} · Setup`);
    // Report bug from Setup
    desk.page.requests.length = 0;
    await desk.press("^Report bug", '[data-setup-control="diagnostics"]');
    await desk.page.waitFor(() => window.__sent.length === 1, { what: "the open request" });
    assert.deepEqual(await desk.page.evaluate(() => window.__sent), [JSON.stringify({ open: await expectedUrl() })]);
    await desk.run(2);
    assert.deepEqual(desk.page.requests.map((request) => request.url), [], `${at}: no network request`);
    // Account & Mode, Advanced: the folded Config file and diagnostics
    await goTab("account");
    await desk.page.waitFor(() => Boolean(document.querySelector('[data-setup-control="config-folder"]')), { what: "the config folder fold" });
    await desk.page.click(() => document.querySelector('[data-setup-control="config-folder"] [data-fold-toggle]'));
    await desk.frame();
    const fold = await buttonsIn('[data-setup-control="config-folder"] [data-setting-card], [data-setup-control="config-folder"]');
    assert.ok(fold.includes("Copy sanitized diagnostics") && fold.includes("Report bug"), `${at}: Account & Mode, Advanced: ${fold.join(" | ")}`);
    await desk.probe(`${at} · Setup Account & Mode with Report bug`, SETUP);
    await desk.key("Escape");
  }
});

test("Ctrl+K: Report bug is a command next to Copy sanitized diagnostics, and runs the same open", { skip }, async () => {
  await desk.open({ width: 1536, height: 864 });
  await desk.page.evaluate(fakes, true);
  await desk.palette("report bug");
  await desk.page.waitFor(() => [...document.querySelectorAll("[data-overlay] [data-command]")].some((el) => el.dataset.command === "report-bug"), { what: "the command" });
  const rows = await desk.paletteRows();
  const row = rows.find((candidate) => candidate.id === "report-bug");
  assert.ok(row && !row.off, "Report bug is a row and can run");
  assert.match(row.text, /Report bug/);
  await desk.key("Enter");
  await desk.page.waitFor(() => window.__sent.length === 1, { what: "the open request" });
  assert.deepEqual(await desk.page.evaluate(() => window.__sent), [JSON.stringify({ open: await expectedUrl() })]);
  // its neighbour is still there, under its old words
  await desk.page.evaluate(() => (window.__sent.length = 0));
  await desk.palette("sanitized diagnostics");
  await desk.page.waitFor(() => [...document.querySelectorAll("[data-overlay] [data-command]")].some((el) => el.dataset.command === "diagnostics"), { what: "the diagnostics command" });
  assert.match((await desk.paletteRows()).find((candidate) => candidate.id === "diagnostics").text, /Copy sanitized diagnostics/);
  await desk.key("Enter");
  await desk.page.waitFor(() => window.__copied.length === 1, { what: "the report on the clipboard" });
  assertReport(await desk.page.evaluate(() => window.__copied[0]), 1536, 864, "Ctrl+K");
});

test("a desk that does not answer /api/diagnostics still copies the client section, and says the desk's part could not be read", { skip }, async () => {
  await desk.open({ width: 1536, height: 864 });
  await desk.page.evaluate(fakes, true);
  // the simulated core answers every route but this one with what it always says
  await desk.page.evaluate(() => {
    const core = window.__KERF_SANDBOX__.desk();
    const was = core.request.bind(core);
    core.request = (method, path, ...rest) => (path === "/api/diagnostics" ? { status: 500, body: { ok: false, error: "the core is busy" } } : was(method, path, ...rest));
  });
  await openHelp();
  await desk.press("^Copy diagnostics$", HELP);
  await desk.page.waitFor(() => window.__copied.length === 1, { what: "a report on the clipboard" });
  const copied = await desk.page.evaluate(() => window.__copied[0]);
  assert.ok(copied.startsWith("desk report: could not be read"), copied.slice(0, 120));
  assert.ok(copied.includes("\n\nclient:\n  KERF 1.3.1 · mode: demo\n"));
  assert.ok(!copied.includes("the core is busy"), "the reason's words are not put in the report");
  // the toast says so, in a warning
  await desk.page.waitFor(() => /Diagnostics copied without the desk's own part/.test(document.body.textContent), { what: "the warning toast" });
});
