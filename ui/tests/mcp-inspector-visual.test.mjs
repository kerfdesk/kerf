// The MCP Inspector of Setup -> MCP in a real browser, on the desk's simulated core: the tool picker, the form
// drawn from the tool's schema, a form that is refused on the page before anything is sent, a tool that is
// run (the data as a tree that opens and closes, with the time and the size of the answer), a tool's own
// error, the calls in the panel's audit log, and, as on a real desk, the token that comes from the page's own
// route for one call and is never on screen. At 1920x1080, 1536x864 and 1280x720 with no overflow, no Error
// Boundary and no console error.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { VIEWPORTS, skip, startDesk } from "./desk-page.mjs";
import { chooseIn, optionsIn } from "./select-drive.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("mcp-inspector");
});

after(async () => {
  await desk?.stop();
});

const SETUP = "[data-overlay] .modal";
const INSPECTOR = "[data-mcp-inspector]";

const openMcp = async () => {
  await desk.press("^Setup$", "header");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-overlay] .modal")), { what: "Setup" });
  await desk.press("^Feeds & MCP", SETUP);
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-mcp-inspector-tool]")), { what: "the Inspector's tools" });
  await desk.run(2);
};
/** a choice in a Select of the page */
const choose = (selector, value) => chooseIn(desk.page, selector, value);
const field = (name) => `${INSPECTOR} [data-mcp-field="${name}"]`;
const rpcCalls = () => desk.requests("/mcp");
const toolNames = async () => (await optionsIn(desk.page, "[data-mcp-inspector-tool]")).map((o) => o.value);
const run = async () => {
  const before = (await rpcCalls()).length;
  await desk.press("^Run$", INSPECTOR);
  await desk.page.waitFor((n) => window.__KERF_SANDBOX__.requests.filter((r) => r.path === "/mcp").length > n && !document.querySelector("[data-mcp-inspector-run]").disabled, { args: [before], what: "the call to come back" });
  await desk.frame();
};

test("in the sandbox the Inspector is labelled as answered by the simulator, lists the seven readers, and draws the form of a tool from its schema", { skip }, async () => {
  for (const [width, height] of VIEWPORTS) {
    const at = `${width}x${height}`;
    await desk.open({ width, height });
    await openMcp();
    assert.equal(await desk.text("[data-mcp-inspector-note]"), "Answered by the simulator", `${at}: it says what answers`);
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-mcp-inspector]").dataset.mcpInspectorMode), "sandbox");
    assert.equal(await desk.page.evaluate(() => document.querySelector('[data-mcp-switch="enabled"] [role="switch"]').getAttribute("aria-checked")), "false", `${at}: the server switch stays off`);
    assert.deepEqual(await toolNames(), ["get_market_microstructure", "get_orderflow_profile", "get_whale_activity", "analyze_trade_journal", "get_portfolio_risk", "estimate_cost", "explain_fill"], `${at}: read-only is on, so no backtest`);
    // a session of its own, then the list: what an assistant does first
    assert.deepEqual((await rpcCalls()).map((r) => r.body.method), ["initialize", "tools/list"], `${at}: initialize, then tools/list`);
    assert.equal((await rpcCalls())[0].body.params.clientInfo.name, "kerf-inspector");
    assert.deepEqual((await rpcCalls()).map((r) => r.headers.authorization), [undefined, undefined], `${at}: no token in the sandbox: there is no server to hold one`);
    assert.equal((await desk.requests("/api/mcp/token")).length, 0, `${at}: and none was asked for`);
    // the fields of the first tool, from its schema: coin is required, levels has its range and default
    assert.deepEqual(await desk.page.evaluate(() => [...document.querySelectorAll("[data-mcp-field]")].map((el) => [el.dataset.mcpField, el.hasAttribute("data-select") ? el.dataset.value : el.value])), [["coin", ""], ["levels", "10"]], `${at}: the form`);
    assert.match(await desk.text(`${INSPECTOR} [data-mcp-inspector-fields]`), /^coin required levels from 1 to 20, default 10$/, `${at}: what each field asks`);
    assert.match(await desk.page.evaluate(() => document.querySelector('[data-mcp-field="levels"]').title), /^book levels a side - integer · from 1 to 20, default 10 · optional$/, `${at}: and its tooltip`);
    assert.match(await desk.text("[data-mcp-inspector-about]"), /^Order book imbalance, VPIN, absorptions and spread/);
    // another tool has another form: a choice of a few words is a select, a number that may be anything has no default
    await choose("[data-mcp-inspector-tool]", "analyze_trade_journal");
    assert.deepEqual(await desk.page.evaluate(() => [...document.querySelectorAll("[data-mcp-field]")].map((el) => (el.hasAttribute("data-select") ? [el.dataset.mcpField, "SELECT", el.dataset.value] : [el.dataset.mcpField, el.tagName, el.value]))), [["range", "SELECT", "30d"], ["coin", "INPUT", ""]]);
    assert.deepEqual((await optionsIn(desk.page, '[data-mcp-field="range"]')).map((o) => o.value), ["", "session", "7d", "30d", "all"], `${at}: an optional choice can be left unset`);
    await choose("[data-mcp-inspector-tool]", "get_portfolio_risk");
    assert.match(await desk.text(INSPECTOR), /This tool takes no arguments\./, `${at}: a tool with none says so`);
    await desk.probe(`${at} · the Inspector`, SETUP);
  }
});

test("a form that cannot be sent is refused on the page, field by field, and sends nothing; a number out of its range names the range", { skip }, async () => {
  await desk.open({ width: 1280, height: 720 });
  await openMcp();
  const before = (await rpcCalls()).length;
  await desk.press("^Run$", INSPECTOR);
  assert.equal(await desk.text(`${INSPECTOR} [data-mcp-inspector-problems]`), "coin is required");
  assert.equal(await desk.page.evaluate(() => document.querySelector('[data-mcp-field="coin"]').getAttribute("aria-invalid")), "true", "the field is marked");
  await desk.typeInto(field("coin"), "BTC");
  await desk.typeInto(field("levels"), "99");
  await desk.press("^Run$", INSPECTOR);
  assert.equal(await desk.text(`${INSPECTOR} [data-mcp-inspector-problems]`), "levels must be from 1 to 20");
  await desk.typeInto(field("levels"), "2.5");
  await desk.press("^Run$", INSPECTOR);
  assert.equal(await desk.text(`${INSPECTOR} [data-mcp-inspector-problems]`), "levels must be a whole number");
  assert.equal((await rpcCalls()).length, before, "nothing was sent");
  assert.ok(!(await desk.exists("[data-mcp-result]")));
  await desk.probe("the refusal", SETUP);
});

test("a tool is run: the data of the answer is a tree that opens and closes with the time and the size of the call, a tool's own error is shown in its words, and the calls are in the audit log", { skip }, async () => {
  for (const [width, height] of VIEWPORTS) {
    const at = `${width}x${height}`;
    await desk.open({ width, height, coin: "BTC" });
    await desk.run(200);
    await openMcp();
    await desk.typeInto(field("coin"), "BTC");
    await desk.typeInto(field("levels"), "3");
    await run();
    const sent = (await rpcCalls()).at(-1);
    assert.deepEqual(sent.body, { jsonrpc: "2.0", id: sent.body.id, method: "tools/call", params: { name: "get_market_microstructure", arguments: { coin: "BTC", levels: 3 } } }, `${at}: the arguments as typed, the numbers as numbers`);
    assert.equal(sent.ok, true, sent.error);
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-mcp-result]").dataset.mcpOutcome), "ok");
    assert.match(await desk.text("[data-mcp-result-state]"), /^ok$/i);
    assert.equal(await desk.text("[data-mcp-result-tool]"), "get_market_microstructure");
    assert.match(await desk.text("[data-mcp-result-took]"), /^\d+ ms$|^\d\.\d s$/, `${at}: the time it took`);
    assert.match(await desk.text("[data-mcp-result-size]"), /^\d(\.\d)? KB$/, `${at}: and its size`);
    // the tree: the root and the first level are open, the book's lists are closed
    assert.match(await desk.text("[data-mcp-tree]"), /^▾ \{ 18 keys \} coin: "BTC" name: "BTC" network: "mainnet" kind: "perp" followed: true /);
    const nodes = () => desk.count("[data-mcp-tree] [data-json-node]");
    const leaves = () => desk.count("[data-mcp-tree] [data-json-leaf]");
    const openAtFirst = await leaves();
    assert.ok(await desk.page.evaluate(() => [...document.querySelectorAll("[data-mcp-tree] [data-json-node] > button")].some((b) => b.getAttribute("aria-expanded") === "false")), `${at}: lists that are closed`);
    await desk.press("^Expand all$", "[data-mcp-result]");
    assert.ok((await leaves()) > openAtFirst, `${at}: Expand all opens every level`);
    assert.ok(await desk.page.evaluate(() => [...document.querySelectorAll("[data-mcp-tree] [data-json-node] > button")].every((b) => b.getAttribute("aria-expanded") === "true")));
    await desk.press("^Collapse all$", "[data-mcp-result]");
    assert.equal(await leaves(), 0, `${at}: Collapse all closes them`);
    assert.equal(await nodes(), 1, "only the root");
    // one node by hand
    await desk.page.click(() => document.querySelector("[data-mcp-tree] [data-json-node] > button"));
    await desk.frame();
    assert.ok((await leaves()) > 0, `${at}: a click opens a node`);
    await desk.probe(`${at} · a result`, SETUP);

    // the tool's own error: it ran and failed, and says why
    await desk.typeInto(field("coin"), "NOPE");
    await run();
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-mcp-result]").dataset.mcpOutcome), "tool-error");
    assert.match(await desk.text("[data-mcp-result-state]"), /^the tool failed$/i);
    assert.equal(await desk.text("[data-mcp-text]"), "there is no market NOPE on mainnet");
    assert.ok(!(await desk.exists("[data-mcp-tree]")), `${at}: no tree for an error`);
    assert.equal(await desk.page.evaluate(() => getComputedStyle(document.querySelector("[data-mcp-result-state]")).color !== getComputedStyle(document.querySelector("[data-mcp-result-tool]")).color), true, `${at}: an error is its own colour`);
    await desk.probe(`${at} · an error`, SETUP);

    // a second tool, with no arguments: the portfolio's risk
    await choose("[data-mcp-inspector-tool]", "get_portfolio_risk");
    assert.ok(!(await desk.exists("[data-mcp-result]")), `${at}: the last answer is not left under another tool`);
    await run();
    assert.equal(await desk.text("[data-mcp-result-tool]"), "get_portfolio_risk");
    assert.match(await desk.text("[data-mcp-tree]"), /network: "mainnet" mode: "paper"/);
    const risk = (await rpcCalls()).at(-1);
    assert.deepEqual(risk.body.params, { name: "get_portfolio_risk", arguments: {} });

    // the audit log of the panel: every call, newest first, by the client that identified itself
    await desk.page.waitFor(() => document.querySelectorAll("[data-mcp-audit-row]").length >= 5, { what: "the audit log" });
    // the audit log and the clients are rows with their Details folded: they are read open
    await desk.openDetails("[data-mcp-panel]");
    const rows = await desk.page.evaluate(() => [...document.querySelectorAll("[data-mcp-audit-row]")].map((r) => [r.dataset.mcpAuditRow, r.innerText.replace(/\s+/g, " ").trim()]));
    assert.match(rows[0][1], /kerf-inspector http get_portfolio_risk \{\} ok /, `${at}: the newest call first`);
    assert.equal(rows[1][0], "error", `${at}: a tool that failed is its own colour`);
    assert.match(rows[1][1], /get_market_microstructure \{"coin":"NOPE","levels":3\} there is no market NOPE on mainnet/);
    assert.match(await desk.text("[data-mcp-clients]"), /kerf-inspector 1\.0\.0 http (now|\d+ s ago)/, `${at}: the clients list names it`);
    assert.deepEqual((await desk.page.evaluate(() => window.__KERF_SANDBOX__.requests.filter((r) => r.path === "/mcp" && r.body.method !== "tools/call").map((r) => r.body.method))), ["initialize", "tools/list"], `${at}: one session, not one for each call`);
    assert.equal(page_errors(), 0);
  }
});

const page_errors = () => desk.page.errors.length;

test("run_script_backtest is offered only when read-only is switched off, and runs the script on the sandbox's engine: a script is a box of its own, a config is JSON", { skip }, async () => {
  await desk.open({ width: 1536, height: 864, coin: "BTC" });
  await desk.run(300);
  await openMcp();
  assert.ok(!(await toolNames()).includes("run_script_backtest"));
  await desk.press("Read-only", '[data-mcp-switch="read-only"]');
  // the list is read by opening it: the tools are in it when the desk's view has them on
  for (let tries = 0; tries < 40 && !(await toolNames()).includes("run_script_backtest"); tries += 1) await desk.run(1);
  assert.ok((await toolNames()).includes("run_script_backtest"), "the backtest tool is in the list");
  assert.deepEqual((await rpcCalls()).map((r) => r.body.method), ["initialize", "tools/list", "initialize", "tools/list"], "the list is read again when the switch changes");
  await choose("[data-mcp-inspector-tool]", "run_script_backtest");
  assert.deepEqual(await desk.page.evaluate(() => [...document.querySelectorAll("[data-mcp-field]")].map((el) => (el.hasAttribute("data-select") ? [el.dataset.mcpField, "SELECT", el.dataset.value] : [el.dataset.mcpField, el.tagName, el.value]))), [["source", "TEXTAREA", ""], ["coin", "INPUT", ""], ["interval", "SELECT", "15m"], ["bars", "INPUT", "500"], ["inputs", "TEXTAREA", ""], ["config", "TEXTAREA", ""]]);
  await desk.typeInto(field("source"), "enter_long(close > sma(close, 5))\nexit_long(close < sma(close, 5))");
  await desk.typeInto(field("coin"), "BTC");
  await choose(field("interval"), "5m");
  await desk.typeInto(field("bars"), "200");
  await desk.typeInto(field("config"), '{"use_funding": false}');
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.desk() !== null && document.querySelector('[data-mcp-field="config"]').value.length > 0, { what: "the form" });
  await run();
  const sent = (await rpcCalls()).at(-1);
  assert.deepEqual(sent.body.params.arguments, { source: "enter_long(close > sma(close, 5))\nexit_long(close < sma(close, 5))", coin: "BTC", interval: "5m", bars: 200, config: { use_funding: false } });
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-mcp-result]").dataset.mcpOutcome), "ok", await desk.text("[data-mcp-text]"));
  assert.match(await desk.text("[data-mcp-tree]"), /ok: true/);
  assert.match(await desk.text("[data-mcp-tree]"), /note: "a backtest over simulated history: it placed no order"/);
  // JSON that is not JSON is refused on the page, with the parser's words
  await desk.typeInto(field("config"), "{use_funding: false}");
  await desk.press("^Run$", INSPECTOR);
  assert.match(await desk.text(`${INSPECTOR} [data-mcp-inspector-problems]`), /^config is not valid JSON: /);
  await desk.probe("the backtest form", SETUP);
});

test("propose_theme: the theme is a box of JSON under its own words and keys, JSON that does not parse is refused on the page and sends nothing, and a good one goes as an object and is proposed (or refused by the desk in the desk's words)", { skip }, async () => {
  for (const [width, height] of VIEWPORTS) {
    const at = `${width}x${height}`;
    await desk.open({ width, height, coin: "BTC" });
    await desk.run(200);
    await openMcp();
    await desk.press("Read-only", '[data-mcp-switch="read-only"]');
    for (let tries = 0; tries < 40 && !(await toolNames()).includes("propose_theme"); tries += 1) await desk.run(1);
    assert.ok((await toolNames()).includes("propose_theme"), `${at}: the tool is offered once read-only is off`);
    await choose("[data-mcp-inspector-tool]", "propose_theme");
    // the form: the theme is a box of JSON (not a line), the whole row, with the schema's words and its keys under it
    assert.deepEqual(await desk.page.evaluate(() => [...document.querySelectorAll("[data-mcp-field]")].map((el) => [el.dataset.mcpField, el.tagName])), [["theme", "TEXTAREA"], ["reason", "TEXTAREA"], ["ttl_seconds", "INPUT"]], `${at}: the fields (the reason may be 280 characters: a box too)`);
    assert.match(await desk.text('[data-mcp-field-about="theme"]'), /^the theme, as the theme file holds it .* - keys: name, author, colors, chart, fonts, shape, borders, panels, background, effects \(no others\)$/, `${at}: its words and its keys are in view`);
    const wide = await desk.page.evaluate(() => {
      const label = document.querySelector('[data-mcp-field="theme"]').closest("label").getBoundingClientRect();
      const row = document.querySelector("[data-mcp-inspector-fields]").getBoundingClientRect();
      return { label: label.width, row: row.width, rows: document.querySelector('[data-mcp-field="theme"]').rows };
    });
    assert.ok(wide.label >= wide.row - 1, `${at}: the box has the whole row (${wide.label} of ${wide.row})`);
    assert.equal(wide.rows, 6, `${at}: and room for a theme`);
    assert.equal(await desk.page.evaluate(() => document.querySelector('[data-mcp-field="theme"]').getAttribute("placeholder")), "{ }");
    const calls = (await rpcCalls()).length;
    // empty: required
    await desk.press("^Run$", INSPECTOR);
    assert.equal(await desk.text(`${INSPECTOR} [data-mcp-inspector-problems]`), "theme is required");
    // not JSON: refused on the page, the parser's words under the field, nothing sent
    await desk.typeInto(field("theme"), "{name: 'Dusk', colors: {bg: #101820}}");
    await desk.press("^Run$", INSPECTOR);
    assert.match(await desk.text(`${INSPECTOR} [data-mcp-inspector-problems]`), /^theme is not valid JSON: \S/, `${at}: refused`);
    // under the box the line names its argument too: the box above it is the only other place the name stands, and a person reading the red line alone has no subject
    assert.match(await desk.text('[data-mcp-field-problem="theme"]'), /^theme is not valid JSON: .+$/, `${at}: and said under the box, with the argument's name`);
    assert.equal(await desk.page.evaluate(() => document.querySelector('[data-mcp-field="theme"]').getAttribute("aria-invalid")), "true");
    await desk.typeInto(field("theme"), '["Dusk"]');
    await desk.press("^Run$", INSPECTOR);
    assert.equal(await desk.text(`${INSPECTOR} [data-mcp-inspector-problems]`), "theme must be a JSON object, like {}", `${at}: a list is not a theme`);
    assert.equal((await rpcCalls()).length, calls, `${at}: nothing was sent`);
    assert.ok(!(await desk.exists("[data-mcp-result]")));
    await desk.probe(`${at} · a theme that is not JSON`, SETUP);
    // good: the object goes as an object, and the desk proposes it
    await desk.typeInto(field("theme"), '{"name": "Dusk", "colors": {"bg": "#101820"}, "effects": {"animations": false}}');
    await desk.typeInto(field("reason"), "easier on the eyes at night");
    await run();
    const sent = (await rpcCalls()).at(-1);
    assert.deepEqual(sent.body.params, { name: "propose_theme", arguments: { theme: { name: "Dusk", colors: { bg: "#101820" }, effects: { animations: false } }, reason: "easier on the eyes at night" } }, `${at}: the theme went as an object, not as text`);
    assert.equal(typeof sent.body.params.arguments.theme, "object");
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-mcp-result]").dataset.mcpOutcome), "ok", await desk.text("[data-mcp-text]"));
    assert.ok(!(await desk.exists("[data-mcp-inspector-problems]")), `${at}: no problem line is left`);
    await desk.probe(`${at} · a theme proposed`, SETUP);
    // what the page does not judge, the desk does: a key it does not know comes back as the tool's own refusal, in its words
    await desk.typeInto(field("theme"), '{"nope": 1}');
    await run();
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-mcp-result]").dataset.mcpOutcome), "tool-error");
    assert.match(await desk.text("[data-mcp-text]"), /nope/, `${at}: the desk names the key`);
    assert.equal(page_errors(), 0);
  }
});

test("as on a real desk: the token comes from the page's own route for each call, rides in the Authorization header, and is never on the screen or kept; a tool the desk's view says is off is not offered; with the server off there is nothing to run", { skip }, async () => {
  await desk.open({ width: 1280, height: 720, coin: "BTC" });
  // the page is told it is talking to a desk, and the desk's view says the server is on with one tool off
  await desk.page.evaluate(() => {
    window.__KERF_SANDBOX__.mangleAnswer = new Function(
      "path",
      "data",
      `if (path === "/api/mcp/token") return { token: "SECRET-TOKEN-VALUE" };
       if (path === "/api/mcp") return { ...data, enabled: true, tools: data.tools.map((t) => ({ ...t, enabled: t.name !== "get_whale_activity", why_off: t.name === "get_whale_activity" ? "switched off" : null })) };
       return undefined;`,
    );
    const core = window.__KERF_SANDBOX__.desk();
    core.send({ ...core.hello(), sandbox: false });
  });
  await desk.run(2);
  await openMcp();
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-mcp-inspector]").dataset.mcpInspectorMode), "desk");
  assert.equal(await desk.text("[data-mcp-inspector-note]"), "Answered by this desk's MCP server, as an assistant's call is");
  assert.deepEqual(await toolNames(), ["get_market_microstructure", "get_orderflow_profile", "analyze_trade_journal", "get_portfolio_risk", "estimate_cost", "explain_fill"], "only the tools that are on");
  assert.equal((await desk.requests("/api/mcp/token")).length, 2, "a token for the session's two messages");
  assert.deepEqual((await rpcCalls()).map((r) => r.headers.authorization), ["Bearer SECRET-TOKEN-VALUE", "Bearer SECRET-TOKEN-VALUE"]);
  await desk.typeInto(field("coin"), "BTC");
  await run();
  assert.equal((await desk.requests("/api/mcp/token")).length, 3, "and one for the call");
  assert.equal((await rpcCalls()).at(-1).headers.authorization, "Bearer SECRET-TOKEN-VALUE");
  assert.equal((await rpcCalls()).at(-1).headers["content-type"], "application/json");
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-mcp-result]").dataset.mcpOutcome), "ok");
  const everything = await desk.page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }) + document.documentElement.outerHTML);
  assert.ok(!everything.includes("SECRET-TOKEN-VALUE"), "the token is not in the page, in its storage or on its screen");
  await desk.probe("a desk's Inspector", SETUP);
  // the server off: nothing to run, and nothing is sent
  await desk.page.evaluate(() => {
    window.__KERF_SANDBOX__.mangleAnswer = new Function("path", "data", `return path === "/api/mcp" ? { ...data, enabled: false } : undefined;`);
  });
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-mcp-inspector-off]")), { what: "the Inspector with the server off", timeout: 10_000 });
  assert.match(await desk.text("[data-mcp-inspector-off]"), /^The MCP server is off\s+Switch it on above to try its tools here/);
  assert.ok(!(await desk.exists("[data-mcp-inspector-run]")), "no Run while there is no server");
  await desk.page.evaluate(() => (window.__KERF_SANDBOX__.mangleAnswer = null));
});

test("the sandbox makes no request outside the page for any of it, and every control of the Inspector has its tooltip", { skip }, async () => {
  await desk.open({ width: 1920, height: 1080, coin: "BTC" });
  await openMcp();
  await desk.typeInto(field("coin"), "BTC");
  await run();
  assert.deepEqual(desk.page.requests.filter((r) => !r.url.startsWith(desk.server.url) && !r.url.startsWith("data:") && !r.url.startsWith("blob:")), [], "nothing leaves the page");
  const bare = await desk.page.evaluate(() => {
    const out = [];
    for (const el of document.querySelectorAll('[data-mcp-inspector] button, [data-mcp-inspector] select, [data-mcp-inspector] input, [data-mcp-inspector] textarea, [data-mcp-result] button')) {
      let tip = false;
      for (let n = el; n && n.getAttribute; n = n.parentElement) if (n.getAttribute("title")) tip = true;
      if (!tip) out.push(`<${el.tagName.toLowerCase()}> ${el.textContent.trim().slice(0, 24)}`);
    }
    return out;
  });
  assert.deepEqual(bare, [], "a tooltip on each");
});
