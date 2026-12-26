// The MCP section of Setup, Keep Awake (the chip, the switch, the palette), and the offline data import in
// the Backtester and in Bar Replay, in a real browser on the desk's simulated core. What a browser cannot
// do (an MCP server, keeping a computer awake, Parquet) is said in plain words and nothing is made up.
// Each view at 1920x1080, 1536x864 and 1280x720 with no overflow, no Error Boundary, no console error.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { VIEWPORTS, csvOf, skip, startDesk } from "./desk-page.mjs";
import { chooseIn } from "./select-drive.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("setup-awake-import");
});

after(async () => {
  await desk?.stop();
});

const mangle = (source) => desk.page.evaluate((code) => (window.__KERF_SANDBOX__.mangle = new Function("message", code)), source);
const unmangle = () => desk.page.evaluate(() => (window.__KERF_SANDBOX__.mangle = null));
/** rewrites the answer of a route that went well (the sandbox cannot make an audit log: a test gives the panel one) */
const answerWith = (source) => desk.page.evaluate((code) => (window.__KERF_SANDBOX__.mangleAnswer = new Function("path", "data", code)), source);

const openSetup = async () => {
  await desk.press("^Setup$", "header");
  await desk.page.waitFor(() => Boolean(document.querySelector('[data-overlay] .modal')), { what: "Setup" });
};
const setupTab = async (pattern) => {
  await desk.press(pattern, "[data-overlay] .modal");
  await desk.run(2);
};
const SETUP = "[data-overlay] .modal";

// MCP

test("Setup's MCP section in the sandbox: the server cannot run in a browser, and the page says so; the tools, the copy blocks and the audit log are there with nothing made up", { skip }, async () => {
  for (const [width, height] of VIEWPORTS) {
    const at = `${width}x${height}`;
    await desk.open({ width, height });
    await openSetup();
    await setupTab("^Feeds & MCP");
    await desk.page.waitFor(() => Boolean(document.querySelector("[data-mcp-panel][data-mcp-enabled]")), { what: "the panel" });
    // each part of the panel is a row; the technical text is in its Details, read open
    assert.equal(await desk.page.evaluate(() => [...document.querySelectorAll("[data-mcp-panel] [data-details]")].every((el) => el.dataset.detailsOpen === "0")), true, `${at}: folded to begin with`);
    await desk.openDetails("[data-mcp-panel]");
    assert.match(await desk.text("[data-mcp-never]"), /KERF serves a local MCP server so an AI assistant can read the desk and propose orders\. An agent can only propose an order: a person places it, on this page\. No tool places, changes or cancels an order by itself\./, `${at}: an agent only proposes`);
    assert.match(await desk.text("[data-mcp-sandbox]"), /does not run in this browser\. The paths below are examples\./, `${at}: the sandbox says so`);
    assert.equal(await desk.page.evaluate(() => document.querySelector('[data-mcp-switch="enabled"] [role="switch"]').getAttribute("aria-disabled")), "true", `${at}: the switch is off and cannot be used`);
    assert.equal(await desk.page.evaluate(() => document.querySelector('[data-mcp-switch="enabled"] [role="switch"]').getAttribute("aria-checked")), "false");
    assert.equal(await desk.page.evaluate(() => document.querySelector('[data-mcp-switch="read-only"] [role="switch"]').getAttribute("aria-checked")), "true", `${at}: read-only is on by default`);
    assert.match(await desk.text("[data-mcp-read-only-note]"), /^Read-only is on: the assistant reads market data/);
    assert.deepEqual(await desk.page.evaluate(() => [...document.querySelectorAll("[data-mcp-tool]")].map((el) => [el.dataset.mcpTool, el.dataset.enabled])), [["get_market_microstructure", "0"], ["get_orderflow_profile", "0"], ["get_whale_activity", "0"], ["analyze_trade_journal", "0"], ["get_portfolio_risk", "0"], ["estimate_cost", "0"], ["explain_fill", "0"], ["run_script_backtest", "0"], ["propose_order", "0"], ["get_proposals", "0"], ["get_agent_scorecard", "0"], ["propose_theme", "0"], ["propose_layout", "0"]], `${at}: the thirteen tools, all off while the server is`);
    assert.match(await desk.text('[data-mcp-tool="get_whale_activity"]'), /off get_whale_activity MCP is off/i, `${at}: why a tool is off`);
    assert.match(await desk.text('[data-mcp-copy="stdio"] pre'), /^\{\s*"mcpServers": \{\s*"kerf": \{\s*"command": "kerf",\s*"args": \[\s*"--mcp",/, `${at}: the ready block for Cursor, pretty-printed`);
    assert.match(await desk.text('[data-mcp-copy="http"] pre'), /^URL: http:\/\/127\.0\.0\.1:8787\/mcp Authorization: Bearer <token>$/, `${at}: the HTTP form, no token on screen`);
    // the page's own inspector, opened with the details, is a client by its name once the panel has read the list again (every 2 s)
    assert.match(await desk.text("[data-mcp-clients]"), /No assistant has called the server yet\s+Connect one|1 assistant called the server\. kerf-inspector 1\.0\.0 http/);
    assert.match(await desk.text("[data-mcp-audit]"), /Audit log · (0 Every call of an assistant.*No calls yet|1 Every call of an assistant.*kerf-inspector http initialize)/i);
    await desk.probe(`${at} · MCP`, SETUP);
    // the switch refuses in the sandbox's words if it is forced; the read-only switch is kept
    await desk.clearRequests();
    await desk.press("Read-only", '[data-mcp-switch="read-only"]');
    await desk.page.waitFor(() => document.querySelector('[data-mcp-switch="read-only"] [role="switch"]')?.getAttribute("aria-checked") === "false", { what: "read-only off" });
    assert.deepEqual((await desk.requests("/api/mcp/config")).at(-1).body, { read_only: false });
    assert.match(await desk.text("[data-mcp-read-only-note]"), /^Read-only is off: the assistant may also propose an order \(propose_order\) and run a KERF Script backtest/, `${at}: what turning it off allows (the simulated desk was started with --mcp-allow-backtest, so read-only is the one switch left)`);
  }
});

test("the MCP panel with a working server (the page is given what the sandbox cannot make): clients, an audit log coloured by result and filtered by tool, the token copied only on request", { skip }, async () => {
  await desk.open({ width: 1280, height: 720 });
  const now = Date.now();
  await answerWith(`if (path !== "/api/mcp") return data;
    const row = (t, tool, ok, error) => ({ t_ms: ${now} - t * 1000, client: "cursor", transport: "stdio", method: tool ? "tools/call" : "initialize", tool, args: tool ? '{"coin":"BTC"}' : "{}", ok, error, ms: 14 + t, bytes: 1800 + t });
    return { ...data, enabled: true, read_only: false, backtest_flag: true, token_hint: "ab12\\u2026",
      tools: data.tools.map((t) => ({ ...t, enabled: t.name !== "run_script_backtest" || true, why_off: null })),
      clients: [{ name: "cursor", version: "0.9.1", transport: "stdio", last_ms: ${now} - 4000 }],
      audit: [row(1, "get_market_microstructure", true, null), row(2, "run_script_backtest", false, "read-only is on"), row(3, null, true, null), row(4, "get_whale_activity", true, null)] };`);
  await openSetup();
  await setupTab("^Feeds & MCP");
  await desk.page.waitFor(() => document.querySelector("[data-mcp-panel]")?.dataset.mcpEnabled === "1" && document.querySelectorAll("[data-mcp-audit] [data-details-toggle]").length === 1, { what: "the working server" });
  await desk.openDetails("[data-mcp-panel]");
  assert.equal(await desk.page.evaluate(() => document.querySelector('[data-mcp-switch="enabled"] [role="switch"]').getAttribute("aria-checked")), "true");
  assert.match(await desk.text("[data-mcp-read-only-note]"), /^Read-only is off: the assistant may also propose an order \(propose_order\) and run a KERF Script backtest/, "with the start flag, turning read-only off allows proposals and backtests");
  assert.match(await desk.text("[data-mcp-tools] .num.text-read"), /^13 of 13 tools on$/);
  assert.match(await desk.text("[data-mcp-clients]"), /cursor 0\.9\.1 stdio (now|\d+ s ago)/);
  assert.equal(await desk.count('[data-mcp-audit-row="ok"]'), 3);
  assert.equal(await desk.count('[data-mcp-audit-row="error"]'), 1, "a failed call is its own colour");
  assert.match(await desk.text('[data-mcp-audit-row="error"]'), /run_script_backtest .* read-only is on/);
  assert.match(await desk.text('[data-mcp-copy="http"] pre'), /Authorization: Bearer ab12…$/, "the hint, never the token");
  // the filter by tool
  await chooseIn(desk.page, '[data-mcp-audit] [data-select][aria-label="Show the calls of one tool"]', "get_whale_activity");
  await desk.frame();
  assert.equal(await desk.count("[data-mcp-audit-row]"), 1);
  assert.match(await desk.text("[data-mcp-audit-row]"), /get_whale_activity/);
  await desk.probe("MCP working", SETUP);
  // Copy fetches the token only now
  await desk.clearRequests();
  await desk.page.evaluate(() => {
    window.__copied = null;
    Object.defineProperty(navigator, "clipboard", { value: { writeText: async (text) => void (window.__copied = text) }, configurable: true });
  });
  assert.equal((await desk.requests("/api/mcp/token")).length, 0, "nothing asked for the token yet");
  await answerWith(`return path === "/api/mcp/token" ? { token: "SECRET-TOKEN-VALUE" } : path === "/api/mcp" ? { ...data, enabled: true } : data;`);
  await desk.press("^Copy$", '[data-mcp-copy="http"]');
  await desk.page.waitFor(() => window.__copied !== null, { what: "the clipboard" });
  assert.equal(await desk.page.evaluate(() => window.__copied), "http://127.0.0.1:8787/mcp\nAuthorization: Bearer SECRET-TOKEN-VALUE");
  assert.equal((await desk.requests("/api/mcp/token")).length, 1);
  assert.ok(!(await desk.text(SETUP)).includes("SECRET-TOKEN-VALUE"), "the token is never on screen");
  assert.ok(!(await desk.page.evaluate(() => JSON.stringify({ ...localStorage }))).includes("SECRET-TOKEN-VALUE"), "and never stored by the page");
  await desk.page.evaluate(() => (window.__KERF_SANDBOX__.mangleAnswer = null));
});

// KEEP AWAKE

test("Keep Awake in the sandbox is not available and says so in Setup and in the palette; the chip is there only while the desk keeps the computer awake, amber with the error when the system did not take it", { skip }, async () => {
  for (const [width, height] of VIEWPORTS) {
    const at = `${width}x${height}`;
    await desk.open({ width, height });
    assert.ok(!(await desk.exists("[data-awake]")), `${at}: no chip while it is off`);
    await openSetup();
    // Keep Awake is on the Workspace tab of Setup
    await setupTab("^Workspace");
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-keep-awake]").dataset.keepAwakeState), "unavailable");
    assert.match(await desk.text("[data-keep-awake]"), /^Keep this computer awake while KERF runs: Off Not available in the browser/, `${at}: Setup`);
    assert.equal(await desk.page.evaluate(() => document.querySelector('[data-keep-awake] [role="switch"]').getAttribute("aria-disabled")), "true");
    await desk.probe(`${at} · Setup`, SETUP);
    await desk.key("Escape");
    // the palette lists both rows and says why they do nothing here
    await desk.palette("awake");
    const rows = (await desk.paletteRows()).filter((row) => row.id.startsWith("awake:"));
    assert.deepEqual(rows.map((r) => [r.id, r.off]), [["awake:toggle", true], ["awake:screen", true]], `${at}: both rows are off`);
    assert.match(rows[0].text, /Keep this computer awake while KERF runs.*not available in the browser/, `${at}: with the reason in place of the hint`);
    await desk.key("Escape");
  }
  // a desk that does it: a row of Desk Health, and a chip of the bar only when the system did not take it
  await desk.open({});
  await mangle('return message.t === "state" ? { ...message, keep_awake: { on: true, display: true, active: true, method: "SetThreadExecutionState", error: null } } : message;');
  // the page learns it is not talking to the sandbox: the hello is sent again, as a core does when a session starts
  await desk.page.evaluate(() => {
    const core = window.__KERF_SANDBOX__.desk();
    core.send({ ...core.hello(), sandbox: false });
  });
  await desk.run(4);
  assert.equal(await desk.exists("header [data-awake]"), false, "it works: no chip in the bar");
  await desk.page.click(() => document.querySelector("[data-desk-health]"));
  await desk.page.waitFor(() => document.querySelector('[data-health-row="awake"]') !== null, { what: "the row" });
  assert.equal(await desk.page.evaluate(() => document.querySelector('[data-health-row="awake"] [role="switch"]').getAttribute("aria-checked")), "true");
  assert.equal(await desk.text('[data-health-row="awake"] [data-health-value]'), "On");
  assert.match(await desk.page.evaluate(() => document.querySelector('[data-health-row="awake"]').title), /keeps this computer awake while it runs \(SetThreadExecutionState\), and the screen on/);
  // an overlay is not probed against the screen under it
  await desk.key("Escape");
  await desk.probe("Keep Awake row");
  await mangle('return message.t === "state" ? { ...message, keep_awake: { on: true, display: false, active: false, method: null, error: "Windows refused SetThreadExecutionState" } } : message;');
  await desk.run(4);
  await desk.page.waitFor(() => document.querySelector("header [data-awake]") !== null, { what: "the amber chip" });
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-awake]").dataset.tone), "warn");
  assert.match(await desk.page.evaluate(() => document.querySelector("[data-awake]").title), /did not take it: Windows refused SetThreadExecutionState\./);
  assert.match(await desk.text("[data-awake]"), /Awake\?/, "a failure always says it");
  await desk.probe("AWAKE? chip");
  await unmangle();
});

// COMMANDS

test("the palette: Open Rules and News, pause and resume all rules, and Open the MCP panel (Setup on its MCP section)", { skip }, async () => {
  await desk.open({});
  const palette = (query) => desk.palette(query);
  await palette("open rules");
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-command]").dataset.command), "bottom:rules");
  await desk.key("Enter");
  assert.ok(await desk.exists("[data-rules-tab]"), "Open Rules");
  await palette("open news");
  await desk.key("Enter");
  assert.ok(await desk.exists("[data-news-tab]"), "Open News");
  await palette("pause all rules");
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-command]").dataset.command), "rules:pause");
  await desk.key("Enter");
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/rules/pause"), { what: "the pause" });
  assert.deepEqual((await desk.requests("/api/rules/pause")).at(-1).body, { paused: true });
  await palette("resume all rules");
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-command]").dataset.command), "rules:pause", "the same row now resumes");
  await desk.key("Enter");
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.filter((r) => r.path === "/api/rules/pause").length === 2, { what: "the resume" });
  assert.deepEqual((await desk.requests("/api/rules/pause")).at(-1).body, { paused: false });
  await palette("mcp");
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-command]").dataset.command), "setup:mcp");
  await desk.key("Enter");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-mcp-panel]")), { what: "Setup on its MCP section" });
  assert.equal(await desk.page.evaluate(() => document.querySelector('[data-overlay] .modal [data-setup-tab-button][aria-selected="true"]')?.dataset.setupTabButton), "feeds");
  // opened any other way, Setup comes back on the tab it was left on
  await desk.key("Escape");
  await desk.press("^Setup$", "header");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-mcp-panel]")), { what: "the tab it was left on" });
});

// DATA IMPORT

test("the Backtester imports a CSV by a drop, lists it, runs over it on the default fees and says so; Parquet is refused in the sandbox's words; a file can be removed", { skip }, async () => {
  for (const [width, height] of VIEWPORTS) {
    const at = `${width}x${height}`;
    // the Backtester needs a script that trades: the draft the page keeps of the one being edited
    await desk.open({ width, height, prefs: { "kerf.scripts.draft": JSON.stringify({ name: "Cross", source: "enter_long(close > sma(close, 5))\nexit_long(close < sma(close, 5))" }) } });
    await desk.bottomTab("^Scripts");
    await desk.press("^Backtest", "main");
    assert.ok(await desk.exists("[data-import-panel]"), `${at}: the data source is on the Backtester`);
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-import-panel]").dataset.importSource), "market", `${at}: a market by default`);
    await desk.press("^Accepted columns$", "[data-import-panel]");
    const help = await desk.text("[data-import-help]");
    for (const word of ["time, timestamp, date, datetime, open_time, t or ts", "open, high, low, close", "price stands for close", "buy_volume and sell_volume", "oi, funding", "Parquet"]) assert.ok(help.includes(word), `${at}: the help says ${word}`);
    await desk.press("^Imported file$", "[data-import-panel]");
    assert.match(await desk.text("[data-import-empty]"), /No file is imported yet\s+Pick one or drop it here\./);
    // an empty list blocks a run with the reason
    await desk.press("^Run backtest$", "[data-backtest]");
    await desk.page.waitFor(() => document.querySelector("[data-backtest] [data-error-line]"), { what: "the reason" });
    assert.match(await desk.text("[data-backtest] [data-error-line]"), /no file is imported yet: import a CSV or Parquet file first/, `${at}: the reason`);
    // a Parquet file: the desk reads it, not the sandbox
    await desk.dropFile("[data-import-panel]", "btc.parquet", "PAR1");
    await desk.page.waitFor(() => document.querySelector("[data-import-panel] [data-error-line]"), { what: "the refusal" });
    assert.equal(await desk.text("[data-import-panel] [data-error-line]"), "Parquet files are read by the desk, not in the browser sandbox", `${at}: the sandbox's words`);
    // a name that is no file of bars is refused before it is sent
    await desk.clearRequests();
    await desk.dropFile("[data-import-panel]", "notes.docx", "x");
    await desk.page.waitFor(() => /a file is \.csv or \.parquet/.test(document.querySelector("[data-import-panel] [data-error-line]")?.textContent ?? ""), { what: "the page's own refusal" });
    assert.equal((await desk.requests("/api/import")).filter((r) => r.method === "POST").length, 0, `${at}: nothing was sent`);
    // a CSV
    await desk.dropFile("[data-import-panel]", "btc-1m.csv", csvOf(400));
    await desk.page.waitFor(() => document.querySelector("[data-dataset]"), { what: "the dataset" });
    assert.match(await desk.text("[data-dataset]"), /^btc-1m\.csv · 400 bars of 1m · 2026-11-01 Remove$/i, `${at}: listed`);
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-import-panel]").dataset.importSource), "file", `${at}: the file is the source now`);
    const posted = (await desk.requests("/api/import")).filter((r) => r.method === "POST").at(-1);
    assert.equal(posted.ok, true, posted.error);
    assert.equal(posted.path, "/api/import?name=btc-1m.csv&format=csv", `${at}: the file name and its format in the query`);
    assert.deepEqual(posted.body, { file_bytes: csvOf(400).length }, `${at}: the raw bytes are the body`);
    await desk.probe(`${at} · import`);
    await desk.press("^Run backtest$", "[data-backtest]");
    await desk.page.waitFor(() => document.querySelector("[data-backtest-report]"), { what: "the report", timeout: 30_000 });
    assert.match(await desk.text("[data-backtest-subject]"), /^Cross · btc-1m\.csv \(imported\) · \d+ bars$/, `${at}: the report names the file`);
    const run = (await desk.requests("/api/script/backtest")).at(-1);
    assert.equal(run.ok, true, run.error);
    assert.equal(typeof run.body.dataset, "string", `${at}: the dataset id is in the request`);
    assert.ok(run.body.coin && run.body.interval, `${at}: with the market and interval, as the request always has them`);
    assert.match(await desk.text("[data-backtest-fees]"), /taker 4\.5 bps, no KERF fee \(default rates: an imported file belongs to no market of your account\)/, `${at}: the fees`);
    await desk.probe(`${at} · report over a file`);
    // remove
    await desk.press("^Remove$", "[data-dataset]");
    await desk.page.waitFor(() => !document.querySelector("[data-dataset]"), { what: "the file gone" });
    assert.match(await desk.text("[data-import-empty]"), /No file is imported yet/);
  }
});

test("Bar Replay takes its bars from an imported file through a switch of the source, and the market comes back with it", { skip }, async () => {
  for (const [width, height] of VIEWPORTS) {
    const at = `${width}x${height}`;
    await desk.open({ width, height });
    await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
    await desk.press("^Candles$");
    await desk.page.waitFor(() => Boolean(document.querySelector("main [data-axis-rows]")?.dataset.axisRows), { what: "the candle chart" });
    await desk.press("^Replay$", "main");
    await desk.page.waitFor(() => document.querySelector("[data-replay-bar] [data-import-panel]"), { what: "the replay bar" });
    await desk.page.waitFor(() => /bar \d+ of \d+/.test(document.querySelector("[data-replay-cursor]")?.textContent ?? ""), { what: "the market's bars" });
    assert.match(await desk.text("[data-replay-cursor]"), /bar \d+ of (499|500)/, `${at}: the market's own history`);
    await desk.press("^Imported file$", "[data-replay-bar]");
    await desk.page.waitFor(() => document.querySelector("[data-replay-bar] [data-replay-error]"), { what: "the reason" });
    assert.match(await desk.text("[data-replay-error]"), /no file is imported yet/, `${at}: no file, no replay of it, and the reason`);
    await desk.dropFile("[data-replay-bar] [data-import-panel]", "btc-1m.csv", csvOf(300));
    await desk.page.waitFor(() => /bar \d+ of 300/.test(document.querySelector("[data-replay-cursor]")?.textContent ?? ""), { what: "the file's bars", timeout: 15_000 });
    const bars = (await desk.requests("/api/script/bars")).filter((r) => typeof r.body?.dataset === "string").at(-1);
    assert.ok(bars, `${at}: the bars were asked of the file`);
    assert.equal(bars.ok, true, bars.error);
    assert.equal(bars.body.coin, "HYPE", `${at}: with the chart's market, as the request always has it`);
    await desk.probe(`${at} · replay over a file`);
    // play one bar: the cursor moves over the file
    await desk.press("^\\+1 bar$", "[data-replay-bar]");
    await desk.run(2);
    assert.match(await desk.text("[data-replay-cursor]"), /bar \d+ of 300/);
    // back to the market
    await desk.press("^Hyperliquid market$", "[data-replay-bar]");
    await desk.page.waitFor(() => /bar \d+ of (499|500)/.test(document.querySelector("[data-replay-cursor]")?.textContent ?? ""), { what: "the market again", timeout: 15_000 });
    await desk.probe(`${at} · replay over the market again`);
  }
});
