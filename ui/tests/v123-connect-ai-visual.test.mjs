// v1.2.3: Connect your AI in the desk page, in headless Chrome on the simulated core, at 1366x768, 1280x720 and 1920x1080. The panel in each of its states
// (the sandbox, MCP off with no token yet, on and read-only, on and may propose, the test failing as 403, 404 and unreachable, a view-only window), the
// entry in Desk Health, the palette rows, the way in from Setup, the keyboard (Tab goes round inside, Esc closes, the focus comes back), the links,
// and that no secret is ever on the page. The logic is in v123-connect-ai.test.mjs. Screenshots go to KERF_SHOTS (kerf-shots in the temporary folder without it), connect-*.png.
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v123-connect-ai");
});

after(async () => {
  await desk?.stop();
});

const SIZES = [
  [1366, 768],
  [1280, 720],
  [1920, 1080],
];
const SHOTS = process.env.KERF_SHOTS ? path.resolve(process.env.KERF_SHOTS) : path.join(tmpdir(), "kerf-shots");
const PANEL = "[data-connect-ai]";
const SECRET = "SECRET-TOKEN-VALUE";

/** A picture of the desk with the panel open: its top (the three steps from the first), or, with `end`, its bottom (the test and what it found). */
const shot = async (name, size, end = false) => {
  mkdirSync(SHOTS, { recursive: true });
  await desk.page.evaluate((e) => {
    const body = document.querySelector("[data-connect-ai] .modal-body");
    body.scrollTop = e ? body.scrollHeight : 0;
  }, end);
  await desk.settled();
  await desk.page.screenshot(path.join(SHOTS, `connect-${name}${end ? "-tested" : ""}-${size[0]}x${size[1]}.png`));
};

/** The page's clipboard keeps what it is given, so a test can read what Copy copied. */
const spyClipboard = () =>
  desk.page.evaluate(() => {
    window.__copied = [];
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (text) => void window.__copied.push(text) } });
  });

/**
 * The page talks to a real desk's MCP routes: the desk's own settings (a switch is kept, the first switch-on makes the token), the token route,
 * and the endpoint, which the simulator answers unless `fail` says the desk refuses (403, 404) or does not answer. Read-only is passed on to the
 * simulator, so the tools it lists are the ones the switch allows.
 */
const fakeRealDesk = (initial = {}) =>
  desk.page.evaluate((init, secret) => {
    const transport = window.__KERF_TRANSPORT__;
    const orig = transport.__orig ?? (transport.__orig = transport.fetch.bind(transport));
    const fake = (window.__fakeMcp = { enabled: false, read_only: true, token: false, fail: null, tokenCalls: 0, configCalls: 0, ...init });
    const ok = (data) => Promise.resolve({ status: 200, json: () => Promise.resolve({ ok: true, data }) });
    const rpc = (status, message) => Promise.resolve({ status, json: () => Promise.resolve({ jsonrpc: "2.0", id: null, error: { code: -32001, message } }), headers: { get: () => null } });
    const gated = ["run_script_backtest", "propose_order", "get_proposals", "get_agent_scorecard", "propose_theme", "propose_layout"];
    const view = async () => {
      const base = (await (await orig("/api/mcp")).json()).data;
      return {
        ...base,
        enabled: fake.enabled,
        read_only: fake.read_only,
        token_hint: fake.token ? "ab12\u2026" : null,
        http: { url: "http://127.0.0.1:8787/mcp" },
        stdio: { command: "C:\\kerf\\kerf.exe", args: ["--mcp", "--config", "C:\\kerf\\kerf.toml"] },
        client_config: { mcpServers: { kerf: { command: "C:\\kerf\\kerf.exe", args: ["--mcp", "--config", "C:\\kerf\\kerf.toml"] } } },
        tools: base.tools.map((t) => ({ ...t, enabled: fake.enabled && (!gated.includes(t.name) || !fake.read_only), why_off: null })),
      };
    };
    transport.fetch = async (path, init) => {
      const route = path.split("?")[0];
      if (route === "/api/mcp") return ok(await view());
      if (route === "/api/mcp/config") {
        fake.configCalls += 1;
        const body = JSON.parse(init.body);
        if (typeof body.enabled === "boolean") {
          fake.enabled = body.enabled;
          if (body.enabled) fake.token = true;
        }
        if (typeof body.read_only === "boolean") {
          fake.read_only = body.read_only;
          await orig("/api/mcp/config", { method: "POST", headers: init.headers, body: JSON.stringify({ read_only: body.read_only }) });
        }
        return ok(await view());
      }
      if (route === "/api/mcp/token") return (fake.tokenCalls += 1, fake.token) ? ok({ token: secret }) : Promise.resolve({ status: 400, json: () => Promise.resolve({ ok: false, error: "switch MCP on first: that makes its token" }) });
      if (route === "/mcp") {
        if (fake.fail === "unreachable") return Promise.reject(new TypeError("Failed to fetch"));
        if (fake.fail === 403 || !fake.enabled) return rpc(403, "MCP is off in this desk: switch it on in Setup -> MCP");
        if (fake.fail === 404) return rpc(404, "no such MCP session: it ended, or this desk started again");
      }
      return orig(path, init);
    };
  }, initial, SECRET);

const setFake = (patch) => desk.page.evaluate((p) => Object.assign(window.__fakeMcp, p), patch);

/** The desk at a size; `real`: it is a real desk's MCP (the sandbox's lockdown and its MCP refusals are off). */
async function openDesk(size, { real = false, fake = {} } = {}) {
  const [width, height] = size;
  await desk.open({ width, height, labs: false });
  if (real) {
    await desk.asRealDesk();
    await fakeRealDesk(fake);
  }
  await spyClipboard();
  await desk.run(2);
}

const panelUp = () => desk.page.waitFor((p) => document.querySelector(`${p} [data-connect-step="check"]`) !== null, { args: [PANEL], what: "the Connect your AI panel" });
const panelGone = () => desk.page.waitFor((p) => document.querySelector(p) === null, { args: [PANEL], what: "the panel closed" });

/** From the top bar: Desk Health, its "Connect your AI" row. */
async function openFromHealth() {
  await desk.page.click(() => document.querySelector("[data-desk-health]"));
  await desk.page.waitFor(() => document.querySelector('[data-health-row="connect-ai"]') !== null, { what: "the entry in Desk Health" });
  await desk.page.click(() => document.querySelector('[data-health-row="connect-ai"]'));
  await panelUp();
  await desk.settled();
}

/** From the palette, typing what a newcomer types. */
async function openFromPalette(words = "connect your ai") {
  await desk.palette(words);
  await desk.page.waitFor(() => document.querySelector('[data-command="connect-ai"]') !== null, { what: "the palette row" });
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-command]").dataset.command), "connect-ai", `"${words}" puts it first`);
  await desk.key("Enter");
  await panelUp();
  await desk.settled();
}

const text = (sel) => desk.text(`${PANEL} ${sel}`);
const attr = (sel, name) => desk.page.evaluate((s, n) => document.querySelector(s)?.getAttribute(n) ?? null, `${PANEL} ${sel}`, name);
const state = () => desk.page.evaluate((p) => document.querySelector(p).dataset.connectState, PANEL);
const switchOf = (which) => `[data-connect-switch="${which}"] [role="switch"]`;
const checked = async (which) => (await attr(switchOf(which), "aria-checked")) === "true";
const press = async (sel) => {
  await desk.page.click((p, s) => document.querySelector(`${p} ${s}`), PANEL, sel);
  await desk.frame();
};
const waitState = (value) => desk.page.waitFor((p, v) => document.querySelector(p)?.dataset.connectState === v, { args: [PANEL, value], what: `the panel in state ${value}` });

/** The panel stands inside the window with its foot in view; its body may scroll, nothing else does. */
async function inWindow(where) {
  const box = await desk.page.evaluate((p) => {
    const card = document.querySelector(p).getBoundingClientRect();
    const foot = document.querySelector(`${p} .modal-ft`).getBoundingClientRect();
    const body = document.querySelector(`${p} .modal-body`);
    return { left: Math.round(card.left), top: Math.round(card.top), right: Math.round(card.right), bottom: Math.round(card.bottom), footBottom: Math.round(foot.bottom), width: innerWidth, height: innerHeight, scrolls: body.scrollHeight > body.clientHeight, sideways: body.scrollWidth > body.clientWidth + 1 };
  }, PANEL);
  assert.ok(box.left >= 0 && box.right <= box.width && box.top >= 0 && box.bottom <= box.height, `${where}: the panel is inside the window ${JSON.stringify(box)}`);
  assert.ok(box.footBottom <= box.height, `${where}: the foot with its two links is in view`);
  assert.equal(box.sideways, false, `${where}: no sideways scroll`);
  return box;
}

/** A picture of the desk with no panel: the Desk Health popover, the palette. */
const plainShot = async (name, size) => {
  mkdirSync(SHOTS, { recursive: true });
  await desk.settled();
  await desk.page.screenshot(path.join(SHOTS, `connect-${name}-${size[0]}x${size[1]}.png`));
};

const noToken = async (where) => {
  const everything = await desk.page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }) + document.documentElement.outerHTML + [...document.querySelectorAll("[title]")].map((e) => e.title).join("\n"));
  assert.ok(!everything.includes(SECRET), `${where}: the token is not in the page, its storage, its tooltips or its screen`);
};

const closePanel = async () => {
  await desk.key("Escape");
  await panelGone();
};

for (const size of SIZES) {
  const [width, height] = size;
  const at = `${width}x${height}`;

  test(`${at}: the sandbox: the panel says what answers, the server cannot be switched, the simulator passes the test, and Read-only's twin works`, { skip }, async () => {
    await openDesk(size);
    await openFromHealth();
    assert.equal(await state(), "sandbox");
    assert.match(await text("[data-connect-banner=sandbox]"), /^Sandbox: the MCP server is a part of the desk \(kerf\.exe\) and does not run in this browser page\./);
    assert.equal(await text("[data-connect-intro]"), "An AI assistant proposes an order, you confirm it with a key, KERF sends it. The assistant cannot place an order, change one or cancel one.");
    // step 1: the server switch is out of reach, with its reason; the second switch is the sandbox's own Read-only
    assert.equal(await attr(switchOf("enabled"), "aria-disabled"), "true");
    assert.equal(await attr(switchOf("enabled"), "title"), "not available in the browser sandbox");
    assert.equal(await checked("enabled"), false);
    assert.match(await text('[data-connect-switch="enabled"] [data-setting-hint]'), /^Not in this sandbox: a server cannot run in a browser page\./);
    assert.equal(await checked("propose"), false);
    assert.equal(await text('[data-connect-switch="propose"] [data-setting-hint]'), "Off: the assistant reads market data, your journal and your risk, and nothing else.");
    // step 2: the stdio block can be copied (it is an example here); the HTTP block has no token to copy
    assert.equal(await attr('[data-connect-copy="http"] button.btn', "disabled") !== null, true, "HTTP Copy is out of reach");
    assert.equal(await attr('[data-connect-copy="http"] button.btn', "title"), "No token in the sandbox");
    assert.match(await text("[data-connect-token]"), /^No token in the sandbox: it has no server to hold one\.$/);
    await desk.page.click((p) => document.querySelector(`${p} [data-connect-copy="stdio"] button.btn`), PANEL);
    await desk.page.waitFor(() => window.__copied.length === 1, { what: "the stdio block on the clipboard" });
    const copied = await desk.page.evaluate(() => window.__copied[0]);
    assert.deepEqual(JSON.parse(copied), { mcpServers: { kerf: { command: "kerf", args: ["--mcp", "--config", "kerf.toml"] } } }, "the ready mcpServers block");
    await shot("sandbox", size);
    // step 3: the simulator answers the test, and says so
    assert.equal(await text("[data-connect-step=check] [data-setting-hint]"), "Answered by the simulator in this browser, as the Inspector's calls are. It runs no tool.");
    await press("[data-connect-test]");
    await desk.page.waitFor((p) => document.querySelector(`${p} [data-connect-result]`) !== null, { args: [PANEL], what: "the result" });
    assert.equal(await attr("[data-connect-result]", "data-connect-result"), "ok");
    assert.match(await text("[data-connect-summary]"), /^Connected as kerf-inspector\. KERF .* offers 7 tools; none can propose\.$/);
    assert.equal(await text("[data-connect-simulated]"), "Answered by the simulator in this browser sandbox: no real server is behind it.");
    assert.match(await text("[data-connect-can]"), /^An agent can Read the desk \(7 tools\)/i);
    assert.match(await text("[data-connect-not-now]"), /Propose an order: switch May propose orders on in step 1\./);
    assert.match(await text("[data-connect-cannot]"), /^An agent cannot Place, change or cancel an order\..*Confirm or reject a proposal.*See another agent's proposals or scorecard row/i);
    await inWindow(`${at} sandbox`);
    await desk.probe(`${at}: the panel in the sandbox`, PANEL);
    await shot("sandbox", size, true);
    // the second switch: a result is about the switches as they were, so it goes; the new test lists the proposal tools
    await press(switchOf("propose"));
    await waitState("sandbox");
    await desk.page.waitFor((p) => document.querySelector(`${p} [data-connect-result]`) === null && document.querySelector(`${p} [data-connect-switch="propose"] [role="switch"]`).getAttribute("aria-checked") === "true", { args: [PANEL], what: "the switch and the result cleared" });
    assert.match(await text('[data-connect-switch="propose"] [data-setting-hint]'), /^On: the assistant may also propose orders; each one waits for your key and is never sent without it\.$/);
    await press("[data-connect-test]");
    await desk.page.waitFor((p) => document.querySelector(`${p} [data-connect-result=ok]`) !== null, { args: [PANEL], what: "the second result" });
    assert.match(await text("[data-connect-summary]"), /offers \d+ tools; 3 can propose \(propose_order, propose_theme, propose_layout\)\.$/);
    assert.match(await text("[data-connect-can]"), /Propose an order\. It waits for your key and expires if you do not decide\./);
    await inWindow(`${at} sandbox, may propose`);
    await desk.probe(`${at}: the sandbox, may propose`, PANEL);
    await shot("sandbox-propose", size, true);
    // the panel is Setup's switch seen from another place: Setup shows Read-only OFF now
    await closePanel();
    assert.deepEqual(desk.page.errors, [], "no console error");
  });

  test(`${at}: a real desk with MCP off and no token yet: the steps say what to do first, nothing can be tested or copied that would fail`, { skip }, async () => {
    await openDesk(size, { real: true });
    await openFromHealth();
    assert.equal(await state(), "off");
    assert.equal(await attr("[data-connect-banner=sandbox]", "data-connect-banner"), null, "no sandbox words on a real desk");
    assert.equal(await checked("enabled"), false);
    assert.equal(await attr(switchOf("enabled"), "aria-disabled"), null, "the switch can be pressed");
    assert.equal(await text('[data-connect-switch="enabled"] [data-setting-hint]'), "Off: nothing listens, so no assistant can reach this desk.");
    assert.equal(await text("[data-connect-token]"), "No token yet: it is made the first time MCP is switched on. Switch it on in step 1. Works once MCP is on.");
    assert.equal(await attr('[data-connect-copy="http"] button.btn', "title"), "No token yet: switch MCP on in step 1");
    assert.equal(await attr('[data-connect-copy="stdio"] button.btn', "disabled"), null, "the stdio block can be copied now");
    // the stdio block carries this desk's config path, through the same line Setup shows
    assert.equal(await text('[data-connect-copy="stdio"] [data-setting-hint]'), "kerf.exe --mcp --config kerf.toml");
    assert.equal(await attr("[data-connect-test]", "disabled") !== null, true, "no test while nothing listens");
    assert.equal(await text("[data-connect-step=check] [data-setting-hint]"), "Switch MCP on first: the test calls the same endpoint an assistant does.");
    assert.equal(await attr("[data-connect-result]", "data-connect-result"), null, "no result");
    await inWindow(`${at} off`);
    await desk.probe(`${at}: the panel with MCP off`, PANEL);
    await shot("off", size);
    await noToken(`${at} off`);
    assert.deepEqual(desk.page.errors, [], "no console error");
  });

  test(`${at}: switching on makes the token, the test passes read-only and again with may propose, Copy fetches the token for the clipboard alone`, { skip }, async () => {
    await openDesk(size, { real: true });
    await openFromHealth();
    await press(switchOf("enabled"));
    await waitState("read-only");
    assert.equal(await desk.page.evaluate(() => window.__fakeMcp.configCalls), 1, "one call of the desk's own route, the one Setup makes");
    assert.equal(await checked("enabled"), true);
    assert.equal(await text('[data-connect-switch="enabled"] [data-setting-hint]'), "On: an assistant that holds the token can reach this desk. It answers on this machine only.");
    assert.equal(await text("[data-connect-token]"), "The token (ab12\u2026) is never shown in full. Copy fetches it for that one copy. Rotate it in Setup, Feeds & MCP.");
    assert.equal(await attr('[data-connect-copy="http"] button.btn', "disabled"), null, "HTTP Copy works now");
    // the fold shows the token masked
    await desk.openDetails(PANEL);
    assert.equal(await text('[data-connect-copy="http"] pre'), "URL: http://127.0.0.1:8787/mcp Authorization: Bearer ab12\u2026");
    assert.match(await text('[data-connect-copy="stdio"] pre'), /"mcpServers": \{ "kerf": \{ "command": "C:\\\\kerf\\\\kerf\.exe", "args": \[ "--mcp", "--config", "C:\\\\kerf\\\\kerf\.toml" \] \} \}/);
    // no token has been asked for yet: it is fetched when Copy is pressed, and goes to the clipboard alone
    const tokenCalls = () => desk.page.evaluate(() => window.__fakeMcp.tokenCalls);
    assert.equal(await tokenCalls(), 0);
    await desk.page.click((p) => document.querySelector(`${p} [data-connect-copy="http"] button.btn`), PANEL);
    await desk.page.waitFor(() => window.__copied.length === 1, { what: "the HTTP block on the clipboard" });
    assert.equal(await desk.page.evaluate(() => window.__copied[0]), `http://127.0.0.1:8787/mcp\nAuthorization: Bearer ${SECRET}`);
    assert.equal(await desk.page.evaluate((p) => document.querySelector(`${p} [data-connect-copy="http"] button.btn`).textContent.trim(), PANEL), "Copied");
    assert.equal(await tokenCalls(), 1, "one token, for the one copy");
    await noToken(`${at} after Copy`);
    await shot("read-only", size);
    // read-only: the test passes with reads alone
    await press("[data-connect-test]");
    await desk.page.waitFor((p) => document.querySelector(`${p} [data-connect-result=ok]`) !== null, { args: [PANEL], what: "the result" });
    assert.match(await text("[data-connect-summary]"), /^Connected as kerf-inspector\. KERF .* offers 7 tools; none can propose\.$/);
    assert.equal(await attr("[data-connect-simulated]", "data-connect-simulated"), null, "a real desk does not say simulator");
    await noToken(`${at} after the test`);
    await inWindow(`${at} on, read-only`);
    await desk.probe(`${at}: on and read-only, tested`, PANEL);
    await shot("read-only", size, true);
    // may propose: the same call Setup's Read-only makes, the other way round
    await press(switchOf("propose"));
    await waitState("propose");
    assert.equal(await desk.page.evaluate(() => window.__fakeMcp.read_only), false, "the desk holds Read-only off");
    await desk.page.waitFor((p) => document.querySelector(`${p} [data-connect-result]`) === null, { args: [PANEL], what: "the old result gone" });
    await press("[data-connect-test]");
    await desk.page.waitFor((p) => document.querySelector(`${p} [data-connect-result=ok]`) !== null, { args: [PANEL], what: "the second result" });
    assert.match(await text("[data-connect-summary]"), /offers \d+ tools; 3 can propose \(propose_order, propose_theme, propose_layout\)\.$/);
    assert.deepEqual(await desk.page.evaluate((p) => [...document.querySelectorAll(`${p} [data-connect-can] > ul:first-of-type > li`)].map((li) => li.textContent.split(/[.:(]/)[0].trim()), PANEL), ["Read the desk", "Run a KERF Script backtest over a market's history", "Propose an order", "Read what became of its own proposals, and its own scorecard row"]);
    await inWindow(`${at} on, may propose`);
    await desk.probe(`${at}: on and may propose, tested`, PANEL);
    await shot("propose", size, true);
    // Setup shows the same two settings: one source of truth
    await closePanel();
    await desk.press("^Setup$", "header");
    await desk.page.waitFor(() => document.querySelector("[data-setup-body]") !== null, { what: "Setup" });
    await desk.page.evaluate(() => [...document.querySelectorAll("[data-setup-tab-button]")].find((b) => b.dataset.setupTabButton === "feeds").click());
    await desk.page.waitFor(() => document.querySelector("[data-mcp-panel]") !== null, { what: "Feeds & MCP" });
    assert.equal(await desk.page.evaluate(() => document.querySelector('[data-mcp-switch="enabled"] [role="switch"]').getAttribute("aria-checked")), "true");
    assert.equal(await desk.page.evaluate(() => document.querySelector('[data-mcp-switch="read-only"] [role="switch"]').getAttribute("aria-checked")), "false", "Read-only OFF is may propose ON");
    assert.match(await desk.text('[data-setup-row="mcp-connect"] [data-state]'), /^can propose$/i, "the word of Setup's first card is the entry's word");
    assert.deepEqual(desk.page.errors, [], "no console error");
  });

  test(`${at}: the test fails in words that say what to do: 403, 404 and a desk that does not answer; the panel stays usable`, { skip }, async () => {
    await openDesk(size, { real: true, fake: { enabled: true, token: true, read_only: false } });
    await openFromHealth();
    const fail = async (fake, kind, words) => {
      await setFake({ fail: fake });
      await press("[data-connect-test]");
      await desk.page.waitFor((p, k) => document.querySelector(`${p} [data-connect-result=fail][data-connect-fail=${k}]`) !== null, { args: [PANEL, kind], what: `the ${kind} failure` });
      assert.match(await text("[data-connect-result]"), words);
      assert.equal(await attr("[data-connect-result]", "role"), "alert", "a failure is announced");
      await inWindow(`${at} ${kind}`);
      await desk.probe(`${at}: the test failed (${kind})`, PANEL);
    };
    await fail(403, "off", /^The desk refused \(403\): MCP is off\. Switch MCP on in step 1, then test again\.$/);
    await shot("fail-403", size, true);
    await fail(404, "missing", /^The desk answered 404: it has no MCP endpoint at this address, or it forgot the test's session twice in a row\. Restart KERF, then test again\.$/);
    await shot("fail-404", size, true);
    await fail("unreachable", "unreachable", /^The desk did not answer\. Check that KERF is running and that this window shows a live connection \(the dot in the top bar\), then test again\.$/);
    await shot("fail-unreachable", size, true);
    // and a new test, once the desk answers, passes
    await setFake({ fail: null });
    await press("[data-connect-test]");
    await desk.page.waitFor((p) => document.querySelector(`${p} [data-connect-result=ok]`) !== null, { args: [PANEL], what: "the test passing again" });
    assert.equal(await attr("[data-connect-result=ok]", "data-connect-fail"), null);
    assert.deepEqual(desk.page.errors, [], "no console error");
  });

  test(`${at}: a view-only window switches and tests as Setup does, says a proposal is confirmed only in the window that has the control, and has a Take Control Here button`, { skip }, async () => {
    await openDesk(size, { real: true, fake: { enabled: true, token: true, read_only: true } });
    await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().send({ t: "ui_sessions", count: 2, controller: 999 }));
    await desk.page.waitFor(() => /View-only/.test(document.body.innerText), { what: "the view-only banner" });
    await openFromHealth();
    assert.equal(await state(), "read-only");
    assert.match(await text("[data-connect-banner=view-only]"), /^View-only window: another KERF window has control, so a proposal can be confirmed only there\. The switches and the test work here as in Setup\. Take Control Here$/i);
    assert.match(await text("[data-connect-take-control]"), /^take control here$/i, "and the button that ends it, in the panel");
    // the switches are Setup's: settings are not controller-only on this desk, so they work here and the desk takes the change
    for (const which of ["enabled", "propose"]) assert.equal(await attr(switchOf(which), "aria-disabled"), null, `${which} can be pressed`);
    await press(switchOf("propose"));
    await waitState("propose");
    assert.equal(await desk.page.evaluate(() => window.__fakeMcp.read_only), false, "the desk took the change from a view-only window");
    await press(switchOf("propose"));
    await waitState("read-only");
    assert.equal(await desk.page.evaluate(() => window.__fakeMcp.read_only), true);
    // reading goes on: the test runs
    await press("[data-connect-test]");
    await desk.page.waitFor((p) => document.querySelector(`${p} [data-connect-result=ok]`) !== null, { args: [PANEL], what: "the test in a view-only window" });
    await inWindow(`${at} view-only`);
    await desk.probe(`${at}: the panel in a view-only window`, PANEL);
    await shot("view-only", size);
    await shot("view-only", size, true);
    // the button asks the desk for the control, as the banner's does
    await press("[data-connect-take-control]");
    await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/ui/takeover"), { what: "the takeover request" });
    // Setup's own switches in the same window are in reach too: the panel matches them
    await closePanel();
    await desk.press("^Setup$", "header");
    await desk.page.waitFor(() => document.querySelector("[data-setup-body]") !== null, { what: "Setup" });
    await desk.page.evaluate(() => [...document.querySelectorAll("[data-setup-tab-button]")].find((b) => b.dataset.setupTabButton === "feeds").click());
    await desk.page.waitFor(() => document.querySelector("[data-mcp-panel]") !== null, { what: "Feeds & MCP" });
    for (const which of ["enabled", "read-only"]) assert.equal(await desk.page.evaluate((w) => document.querySelector(`[data-mcp-switch="${w}"] [role="switch"]`).getAttribute("aria-disabled"), which), null, `Setup's ${which} switch is in reach in a view-only window`);
    // the window gets the control back: the banner goes
    await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().send({ t: "ui_sessions", count: 1, controller: 999 }));
    assert.deepEqual(desk.page.errors, [], "no console error");
  });

  test(`${at}: the entry is in Desk Health and the palette, not a new button of the top bar; the keys go round inside the panel, Esc closes it and the focus comes back`, { skip }, async () => {
    await openDesk(size, { real: true, fake: { enabled: true, token: true, read_only: true } });
    const barBefore = await desk.page.evaluate(() => ({ buttons: document.querySelectorAll("header button").length, fits: document.querySelector("header").scrollWidth <= document.querySelector("header").clientWidth + 1, words: document.querySelector("header").innerText }));
    assert.ok(barBefore.fits, "the top bar fits");
    assert.ok(!/connect your ai/i.test(barBefore.words), "no button of the bar says it");
    // the row: its status word
    await desk.page.click(() => document.querySelector("[data-desk-health]"));
    await desk.page.waitFor(() => document.querySelector('[data-health-row="connect-ai"] [data-health-value]')?.textContent === "Read-only", { what: "the entry's word" });
    assert.equal(await desk.page.evaluate(() => document.querySelector('[data-health-row="connect-ai"]').closest("section").getAttribute("aria-label")), "AI and bots");
    assert.equal(await desk.text('[data-health-row="connect-ai"]'), "Connect your AI An agent proposes, you confirm Read-only");
    await setFake({ read_only: false });
    await desk.page.waitFor(() => document.querySelector('[data-health-row="connect-ai"] [data-health-value]')?.textContent === "Can propose", { what: "the word follows the desk", timeout: 10_000 });
    await plainShot("health-entry", size);
    await setFake({ enabled: false });
    await desk.page.waitFor(() => document.querySelector('[data-health-row="connect-ai"] [data-health-value]')?.textContent === "Off", { what: "Off", timeout: 10_000 });
    await setFake({ enabled: true });
    await desk.key("Escape");
    // the bar has not changed by opening and closing it
    const barAfter = await desk.page.evaluate(() => ({ buttons: document.querySelectorAll("header button").length, fits: document.querySelector("header").scrollWidth <= document.querySelector("header").clientWidth + 1 }));
    assert.deepEqual(barAfter, { buttons: barBefore.buttons, fits: true });
    // the keyboard: from the palette, Tab goes round inside the panel and reaches every control
    await desk.palette("connect");
    await desk.page.waitFor(() => document.querySelector('[data-command="connect-ai"]') !== null, { what: "the palette row" });
    await plainShot("palette", size);
    await desk.key("Escape");
    await desk.page.waitFor(() => document.querySelector('[data-overlay] input[placeholder^="Search"]') === null, { what: "the palette closed" });
    await openFromPalette();
    assert.equal(await desk.page.evaluate(() => document.activeElement.hasAttribute("data-modal-close")), true, "the focus starts on Close");
    // since the UI audit fix every modal dialog of the page (this one included) has two more stops after its own controls: CANCEL ALL and FLATTEN ALL of the
    // bar, which its veil leaves open (header/killPass.ts). The focus may be in the panel or on those two, and nowhere else.
    const reached = [];
    const kills = [];
    for (let i = 0; i < 40; i += 1) {
      await desk.page.cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
      await desk.page.cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
      const now = await desk.page.evaluate((p) => {
        const el = document.activeElement;
        const name = el.getAttribute("aria-label") || el.textContent.trim().slice(0, 24) || el.tagName;
        return { inside: document.querySelector(p).contains(el), kill: Boolean(el.closest("[data-kill-switches]")), id: name, close: el.hasAttribute("data-modal-close") };
      }, PANEL);
      assert.equal(now.inside || now.kill, true, "the focus never leaves the panel, but for the two kill switches");
      if (now.close) break;
      if (now.kill) kills.push(now.id.toLowerCase());
      else {
        assert.equal(kills.length, 0, "the kill switches are the last stops, after every control of the panel");
        reached.push(now.id);
      }
    }
    assert.equal(kills.length, 2, `CANCEL ALL and FLATTEN ALL are the two stops after the panel's controls (${kills.join(" | ")})`);
    assert.match(kills[0], /cancel all/);
    assert.match(kills[1], /flatten all/);
    const every = await desk.page.evaluate((p) => [...document.querySelectorAll(`${p} button:not(:disabled), ${p} [role="switch"], ${p} a[href], ${p} select, ${p} input`)].filter((el) => el.offsetParent !== null && !el.hasAttribute("data-modal-close")).length, PANEL);
    assert.equal(reached.length, every, `Tab reaches each of the ${every} controls once, then comes back to Close (${reached.join(" | ")})`);
    // Esc: closes the panel and the focus goes back to where the entry lives
    await desk.key("Escape");
    await panelGone();
    await desk.page.waitFor(() => document.activeElement?.hasAttribute("data-desk-health"), { what: "the focus on the Desk Health button" });
    // and the other way in, from Desk Health
    await openFromHealth();
    await closePanel();
    await desk.page.waitFor(() => document.activeElement?.hasAttribute("data-desk-health"), { what: "the focus back on Desk Health" });
    assert.deepEqual(desk.page.errors, [], "no console error");
  });

  test(`${at}: from Setup the same panel opens above it and gives the focus back; its links leave both; the paper offer links to the switch in Setup instead of copying it`, { skip }, async () => {
    await openDesk(size, { real: true, fake: { enabled: true, token: true, read_only: false } });
    await desk.press("^Setup$", "header");
    await desk.page.waitFor(() => document.querySelector("[data-setup-body]") !== null, { what: "Setup" });
    await desk.page.evaluate(() => [...document.querySelectorAll("[data-setup-tab-button]")].find((b) => b.dataset.setupTabButton === "feeds").click());
    await desk.page.waitFor(() => document.querySelector("[data-mcp-connect-open]") !== null, { what: "the Connect your AI card in Setup" });
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-mcp-panel] [data-setup-row]").dataset.setupRow), "mcp-connect", "it is the first card");
    await desk.page.click(() => document.querySelector("[data-mcp-connect-open]"));
    await panelUp();
    assert.equal(await desk.exists("[data-setup-body]"), true, "Setup stays under it");
    // Esc closes the panel only; the focus goes back to Setup's button
    await desk.key("Escape");
    await panelGone();
    assert.equal(await desk.exists("[data-setup-body]"), true, "Setup is still open");
    await desk.page.waitFor(() => document.activeElement?.hasAttribute("data-mcp-connect-open"), { what: "the focus back on Setup's button" });
    // the switch pressed in the panel is the one Setup shows
    await desk.page.click(() => document.querySelector("[data-mcp-connect-open]"));
    await panelUp();
    await press(switchOf("propose"));
    await waitState("read-only");
    await desk.page.evaluate(() => document.querySelector("[data-modal-close]").click());
    await panelGone();
    await desk.page.waitFor(() => document.querySelector('[data-mcp-switch="read-only"] [role="switch"]')?.getAttribute("aria-checked") === "true", { what: "Setup following the panel" });
    // the paper offer: one sentence and a link, not a second switch
    await desk.page.click(() => document.querySelector("[data-mcp-connect-open]"));
    await panelUp();
    assert.equal(await text("[data-connect-paper] p"), "Try it in Paper first: let an agent propose with auto-confirm on, read its scorecard, then let it propose in Live, where every order waits for your key.");
    assert.equal(await text("[data-connect-auto-note]"), "Off: every proposal waits for you.");
    assert.equal(await desk.page.evaluate((p) => document.querySelectorAll(`${p} [data-connect-paper] [role="switch"]`).length, PANEL), 0, "the switch is not copied here");
    await desk.post("/api/proposals/settings", { auto_confirm_paper: true });
    await desk.run(2);
    await desk.page.waitFor((p) => /^On: in Paper an agent's proposal is confirmed at once/.test(document.querySelector(`${p} [data-connect-auto-note]`)?.textContent ?? ""), { args: [PANEL], what: "the note following the setting" });
    await desk.post("/api/proposals/settings", { auto_confirm_paper: false });
    await press("[data-connect-auto]");
    await panelGone();
    await desk.page.waitFor(() => document.querySelector('[data-setup-control="agent-proposals"]') !== null && document.querySelector("[data-proposal-auto]") !== null, { what: "Setup on the Agent proposals card" });
    assert.equal(await desk.exists("[data-setup-body]"), true);
    // Open proposals: the PROPOSALS tab, with Setup out of the way
    await desk.page.evaluate(() => document.querySelector("[data-mcp-connect-open]").scrollIntoView({ block: "center" }));
    await desk.frame();
    await desk.page.click(() => document.querySelector("[data-mcp-connect-open]"));
    await panelUp();
    await press("[data-connect-proposals]");
    await panelGone();
    await desk.page.waitFor(() => document.querySelector("[data-proposals-tab]") !== null && document.querySelector("[data-setup-body]") === null, { what: "the PROPOSALS tab, Setup closed" });
    // Agent scorecard: the Agents mode of the Execution Scorecard
    await openFromHealth();
    await press("[data-connect-scorecard]");
    await panelGone();
    await desk.page.waitFor(() => document.querySelector('[aria-label="Execution scorecard"] [data-agents-tab], [aria-label="Execution scorecard"] [data-empty-state]') !== null, { what: "the agent scorecard" });
    assert.deepEqual(desk.page.errors, [], "no console error");
  });
}

test("the palette: typing what a newcomer types finds the panel, the scorecard and the proposals", { skip }, async () => {
  await openDesk([1366, 768], { real: true, fake: { enabled: true, token: true, read_only: false } });
  const first = async (words) => {
    await desk.palette(words);
    await desk.frame();
    return desk.page.evaluate(() => document.querySelector("[data-command]")?.dataset.command);
  };
  assert.equal(await first("connect your ai"), "connect-ai");
  assert.equal(await first("connect"), "connect-ai");
  assert.equal(await first("mcp"), "setup:mcp", "the MCP panel of Setup is still first for its own name");
  assert.equal(await first("open agent scorecard"), "scorecard:agents");
  assert.equal(await first("agent scorecard"), "scorecard:agents");
  assert.equal(await first("open proposals"), "bottom:proposals");
  await desk.palette("open agent scorecard");
  await desk.key("Enter");
  await desk.page.waitFor(() => document.querySelector('[aria-label="Execution scorecard"] [data-agents-tab], [aria-label="Execution scorecard"] [data-empty-state]') !== null, { what: "the Agents view of the scorecard" });
  assert.deepEqual(desk.page.errors, [], "no console error");
});

// ---- v1.2.3, the newcomer's way in: one button on a PAPER desk

/** The page takes the desk for one that is LIVE (its hello says so); everything else of the simulated core stays. */
const sayLive = () =>
  desk.page.evaluate(() => {
    const box = window.__KERF_SANDBOX__;
    const was = box.mangle;
    box.mangle = (message) => {
      const out = was ? was(message) : message;
      return out.t === "hello" ? { ...out, exec_mode: "live", mode: "live" } : out;
    };
    const core = box.desk();
    core.send(core.hello());
  });

test("1366x768: on a PAPER desk one Turn on button switches MCP on and lets an assistant propose, the test runs by itself and says it in plain words, the HTTP form is folded", { skip }, async () => {
  await openDesk([1366, 768], { real: true });
  await openFromHealth();
  assert.equal(await state(), "off");
  assert.equal(await desk.exists(`${PANEL} [data-connect-turn-on]`), true, "the one button is there");
  assert.match(await text("[data-connect-turn-on-row]"), /^Paper desk: one press turns MCP on and lets an assistant propose orders\. An assistant can only propose; you confirm each order here\. Turn on$/i);
  // the honest line is on screen from the start; the HTTP form is folded under its own words, the stdio block is the one to copy
  assert.match(await text("[data-connect-intro]"), /The assistant cannot place an order, change one or cancel one\.$/);
  assert.equal(await attr('[data-details="connect-http"]', "data-details-open"), "0", "folded");
  assert.match(await text('[data-details="connect-http"] [data-details-toggle]'), /My assistant uses HTTP instead$/);
  assert.equal(await desk.page.evaluate((p) => document.querySelector(`${p} [data-connect-copy="stdio"] button.btn`).offsetParent !== null, PANEL), true, "the block to copy is in view");
  // one press: both switches in one call, then the test, by itself
  await press("[data-connect-turn-on]");
  await waitState("propose");
  await desk.page.waitFor((p) => document.querySelector(`${p} [data-connect-result=ok]`) !== null, { args: [PANEL], what: "the test ran by itself", timeout: 20_000 });
  assert.deepEqual(await desk.page.evaluate(() => [window.__fakeMcp.configCalls, window.__fakeMcp.enabled, window.__fakeMcp.read_only]), [1, true, false], "one call of the desk's own route sets both");
  assert.equal(await desk.exists(`${PANEL} [data-connect-turn-on]`), false, "the button is gone once it did its work");
  assert.equal(await text("[data-connect-plain]"), "It works: an assistant can reach this desk, read it and propose orders. Each proposal waits for you; the assistant cannot place an order itself.");
  assert.match(await text("[data-connect-summary]"), /^Connected as kerf-inspector\. KERF .* 3 can propose \(propose_order, propose_theme, propose_layout\)\.$/);
  assert.match(await text("[data-connect-cannot]"), /Place, change or cancel an order\./, "what an agent cannot do stays on screen");
  await noToken("after Turn on");
  assert.deepEqual(desk.page.errors, [], "no console error");
});

test("1366x768: on a LIVE desk the two switches stay as they were and there is no combined button", { skip }, async () => {
  await openDesk([1366, 768], { real: true });
  await sayLive();
  await desk.page.waitFor(() => document.querySelector("header [data-mode-chip]")?.dataset.modeChip === "live", { what: "the desk saying LIVE" });
  await desk.run(2);
  await openFromHealth();
  assert.equal(await state(), "off");
  assert.equal(await desk.exists(`${PANEL} [data-connect-turn-on]`), false, "no combined button on a LIVE desk");
  assert.equal(await desk.exists(`${PANEL} [data-connect-turn-on-row]`), false);
  assert.equal(await desk.page.evaluate((p) => document.querySelectorAll(`${p} [data-connect-switch] [role="switch"]`).length, PANEL), 2, "the two switches are there");
  // each switch is still its own press and its own call
  await press(switchOf("enabled"));
  await waitState("read-only");
  assert.deepEqual(await desk.page.evaluate(() => [window.__fakeMcp.configCalls, window.__fakeMcp.enabled, window.__fakeMcp.read_only]), [1, true, true], "the first switch alone: still read-only");
  assert.equal(await desk.exists(`${PANEL} [data-connect-result]`), false, "no test by itself on a LIVE desk");
  assert.deepEqual(desk.page.errors, [], "no console error");
});
