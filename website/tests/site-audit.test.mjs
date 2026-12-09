// The built site as a visitor's browser gets it: dist/ served by a small static server that applies
// dist/_headers (the Content-Security-Policy included) and maps /demo and /demo/ the way the host
// does, then loaded in headless Chrome. Every request, every Content-Security-Policy violation and
// every console error is recorded; the audit asks for none outside the server, none violated and
// none logged, and for HTTP 200 on the three addresses.
//
// Builds nothing: run it after `npm run build` (`npm run build && npm test`, as CI does). Without a
// dist/ or without Chrome, Chromium or Edge (CHROME_PATH names another one) it is skipped, with the
// reason.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
// the project's own headless-browser harness: the sandbox's tests of ui/ drive Chrome with it too
import { findBrowser, launch } from "../../ui/tests/browser.mjs";
// what the desk was rebuilt with, walked on the simulated core (its own file: it is long)
import { walkTheDesk } from "./desk-walk.mjs";

const SITE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST = path.join(SITE, "dist");
const browser = findBrowser();
const built = existsSync(path.join(DIST, "demo", "index.html")) && existsSync(path.join(DIST, "index.html"));
const skip = !built ? "no dist/ yet: run `npm run build` first" : browser ? false : "no Chrome, Chromium or Edge on this machine (set CHROME_PATH to run the browser tests)";

// ---------------------------------------------------------------------------------------------
// the host: Cloudflare Pages, in the little that matters here

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
};

/** `_headers`: a path pattern on a line of its own, the headers of that pattern indented below it. */
export function parseHeaders(text) {
  const rules = [];
  let rule = null;
  for (const raw of text.split(/\r?\n/)) {
    if (raw.trim() === "" || raw.trim().startsWith("#")) continue;
    if (/^\S/.test(raw)) {
      rule = { pattern: raw.trim(), headers: [] };
      rules.push(rule);
    } else if (rule) {
      const colon = raw.indexOf(":");
      assert.ok(colon > 0, `a header line without a name: ${raw}`);
      rule.headers.push([raw.slice(0, colon).trim(), raw.slice(colon + 1).trim()]);
    }
  }
  return rules;
}

/** `*` is a splat: it matches anything, slashes included. */
const matches = (pattern, pathname) => new RegExp(`^${pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`).test(pathname);

/** The headers the host adds to a path: every rule that matches, a header named twice joined with ", ". */
export function headersFor(rules, pathname) {
  const out = new Map();
  for (const rule of rules) {
    if (!matches(rule.pattern, pathname)) continue;
    for (const [name, value] of rule.headers) {
      const key = name.toLowerCase();
      out.set(key, out.has(key) ? `${out.get(key)}, ${value}` : value);
    }
  }
  return out;
}

/** `_redirects`: `from to [status]` per line; none is the usual case. */
function parseRedirects(file) {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"))
    .map((line) => {
      const [from, to, status = "301"] = line.split(/\s+/);
      return { from, to, status: Number(status) };
    });
}

/**
 * Resolves a path to a file the way the host does: the file itself, then `<path>.html` (a clean
 * URL), then `<path>/index.html` for a path that ends in a slash. `.html` addresses are not served
 * as such: they go to the clean one. Returns `{ file }`, or `{ redirect, status }`, or `null`.
 */
export function resolveLikeTheHost(root, pathname, redirects = []) {
  for (const rule of redirects) if (rule.from === pathname) return { redirect: rule.to, status: rule.status };
  const inside = (relative) => {
    const file = path.resolve(root, `.${relative}`);
    return file.startsWith(root) && existsSync(file) && !file.endsWith(path.sep) ? file : null;
  };
  if (pathname.endsWith("/")) {
    const index = inside(`${pathname}index.html`);
    return index ? { file: index } : null;
  }
  if (pathname.endsWith(".html")) return existsSync(path.join(root, pathname)) ? { redirect: pathname.slice(0, -".html".length) || "/", status: 308 } : null;
  const exact = inside(pathname);
  if (exact && !statLooksLikeDirectory(exact)) return { file: exact };
  const clean = inside(`${pathname}.html`);
  if (clean) return { file: clean };
  // a folder with an index and no page of its own at that address: the slash is added
  return inside(`${pathname}/index.html`) ? { redirect: `${pathname}/`, status: 308 } : null;
}

function statLooksLikeDirectory(file) {
  return existsSync(path.join(file, "index.html")) || path.extname(file) === "";
}

/** Serves dist/ on 127.0.0.1 with the host's headers. Resolves with the server's address and what it was asked. */
async function serveLikeTheHost() {
  const rules = parseHeaders(readFileSync(path.join(DIST, "_headers"), "utf8"));
  const redirects = parseRedirects(path.join(DIST, "_redirects"));
  const answered = [];
  const server = http.createServer((request, response) => {
    const url = new URL(request.url, "http://x");
    const pathname = decodeURIComponent(url.pathname);
    const found = resolveLikeTheHost(DIST, pathname, redirects);
    const headers = headersFor(rules, pathname);
    const send = (status, body, type, extra = {}) => {
      answered.push({ path: pathname, status });
      const fields = Object.fromEntries(headers);
      response.writeHead(status, { ...fields, "content-type": type, ...extra });
      response.end(body);
    };
    if (!found) return send(404, "not found", "text/plain; charset=utf-8");
    if ("redirect" in found) return send(found.status, "", "text/plain; charset=utf-8", { location: found.redirect });
    send(200, readFileSync(found.file), TYPES[path.extname(found.file)] ?? "application/octet-stream");
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    answered,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

// ---------------------------------------------------------------------------------------------
// the audit

let host;
let page;
/** every address of the audit: what it asked for, what it was answered, what the page did */
const audit = [];

before(async () => {
  if (skip) return;
  host = await serveLikeTheHost();
  page = await launch(browser, { width: 1600, height: 900 });
  // a Content-Security-Policy violation is an event of the page: it is collected as it happens
  await page.cdp("Page.addScriptToEvaluateOnNewDocument", {
    source: `window.__violations = [];
      document.addEventListener("securitypolicyviolation", (event) => window.__violations.push({ directive: event.violatedDirective, blocked: event.blockedURI, source: event.sourceFile || "", sample: event.sample || "" }), true);`,
  });
});

after(async () => {
  await page?.close();
  await host?.close();
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** `kind` of a request URL against the server: a request to the server, an inline URI that makes none, or a request to somebody else */
function classify(url) {
  if (url.startsWith("data:") || url.startsWith("blob:") || url.startsWith("about:")) return "inline";
  return url.startsWith(`${host.origin}/`) || url === host.origin ? "local" : "foreign";
}

/**
 * Opens an address, lets the page settle, and returns what the audit keeps of it. The page driver opens /demo with the Experimental / Labs
 * modules on (`withLabs` in ui/tests/browser.mjs: the walks below use KERF Script, Pairs / Spread and the Edge Radar); `labs: false` opens it
 * as it ships.
 */
async function visit(address, { labs } = {}) {
  page.requests.length = 0;
  page.errors.length = 0;
  page.console.length = 0;
  await page.goto(`${host.origin}${address}`, { labs });
  await page.waitFor(() => document.readyState === "complete", { what: "the page to load" });
  // a click scrolls its target into view first: the page's smooth scrolling would move it after the pointer was aimed
  await page.evaluate(() => {
    document.documentElement.style.scrollBehavior = "auto";
  });
  await sleep(400);
  return { address, document: page.requests.find((request) => request.type === "Document") };
}

/** What the page did since the visit began. */
async function report(visited, extra = {}) {
  const violations = await page.evaluate(() => window.__violations ?? []);
  const requests = page.requests.map((request) => ({ ...request, kind: classify(request.url) }));
  const row = {
    address: visited.address,
    status: visited.document?.status ?? null,
    requests: requests.filter((request) => request.kind !== "inline").length,
    foreign: requests.filter((request) => request.kind === "foreign").map((request) => `${request.method} ${request.url}`),
    sockets: requests.filter((request) => request.method === "WS").map((request) => request.url),
    failed: requests.filter((request) => request.failed || (request.status ?? 200) >= 400).map((request) => `${request.url} -> ${request.failed ?? request.status}`),
    violations,
    errors: [...page.errors],
    ...extra,
  };
  audit.push(row);
  return row;
}

const findButton = (pattern, scope) => {
  const re = new RegExp(pattern, "i");
  const root = scope ? document.querySelector(scope) : document;
  return [...(root?.querySelectorAll('button, [role="tab"], a') ?? [])].filter((b) => b.offsetParent !== null && !b.disabled && re.test(b.textContent.trim())).sort((a, b) => a.textContent.length - b.textContent.length)[0];
};
const press = async (pattern, scope = "") => {
  await page.click(findButton, pattern, scope);
  await sleep(250);
};
const key = async (name, code, windowsVirtualKeyCode, modifiers = 0) => {
  for (const type of ["rawKeyDown", "keyUp"]) await page.cdp("Input.dispatchKeyEvent", { type, key: name, code, windowsVirtualKeyCode, modifiers });
  await sleep(250);
};
const text = () => page.evaluate(() => document.body.innerText);
/** the text of an element of the page, whitespace folded; "" when there is none */
const textOf = (selector) => page.evaluate((s) => document.querySelector(s)?.innerText.replace(/\s+/g, " ").trim() ?? "", selector);
const exists = (selector) => page.evaluate((s) => document.querySelector(s) !== null, selector);
/** types into a field of the page as a user does: focus, select, then the browser's own text input */
const typeInto = async (selector, value) => {
  assert.ok(await page.evaluate((s) => { const el = document.querySelector(s); if (!el) return false; el.focus(); el.select(); return true; }, selector), `no field: ${selector}`);
  await page.cdp("Input.insertText", { text: value });
  await sleep(100);
};
/** a choice in a select of the page */
const choose = async (selector, value) => {
  await page.evaluate((s, v) => {
    const select = document.querySelector(s);
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(select, v);
    select.dispatchEvent(new Event("change", { bubbles: true }));
  }, selector, value);
  await sleep(150);
};
/** a CSV of one-minute bars, dropped on a zone as a file is */
const csvOfBars = (count) => {
  const rows = ["time,open,high,low,close,volume"];
  let px = 100;
  for (let i = 0; i < count; i += 1) {
    const open = px;
    px *= 1 + Math.sin(i / 7) * 0.004 + 0.0008;
    rows.push(`${new Date(Date.UTC(2026, 10, 1) + i * 60_000).toISOString()},${open.toFixed(3)},${(Math.max(open, px) * 1.001).toFixed(3)},${(Math.min(open, px) * 0.999).toFixed(3)},${px.toFixed(3)},${10 + (i % 9)}`);
  }
  return rows.join("\n");
};

test("the host: /, /demo, /demo/, /docs and /docs/ answer 200 and the headers of dist/_headers are the server's", { skip }, async () => {
  const rules = parseHeaders(readFileSync(path.join(DIST, "_headers"), "utf8"));
  const everywhere = headersFor(rules, "/demo");
  const csp = everywhere.get("content-security-policy");
  assert.ok(csp && csp.includes("default-src 'none'") && csp.includes("connect-src 'self' https://cloudflareinsights.com;"), "the policy of dist/_headers is the one applied");
  assert.ok(headersFor(rules, "/assets/x.js").get("cache-control")?.includes("immutable"), "a more specific block adds its own header");
  // the layout the deploy relies on: both addresses are files, so neither redirects
  assert.ok(existsSync(path.join(DIST, "demo.html")) && existsSync(path.join(DIST, "demo", "index.html")));
  assert.equal(readFileSync(path.join(DIST, "demo.html"), "utf8"), readFileSync(path.join(DIST, "demo", "index.html"), "utf8"), "one page at both addresses");
  // the Docs page lives at both addresses the same way
  assert.equal(readFileSync(path.join(DIST, "docs.html"), "utf8"), readFileSync(path.join(DIST, "docs", "index.html"), "utf8"), "one docs page at both addresses");
  for (const address of ["/", "/demo", "/demo/", "/docs", "/docs/"]) {
    const given = await fetch(`${host.origin}${address}`, { redirect: "manual" });
    assert.equal(given.status, 200, address);
    assert.equal(given.headers.get("content-security-policy"), csp, `${address} carries the policy`);
    assert.equal(given.headers.get("x-content-type-options"), "nosniff", address);
    assert.match(given.headers.get("content-type"), /^text\/html/, address);
  }
  const demo = await (await fetch(`${host.origin}/demo`)).text();
  assert.match(demo, /<title>KERF - Interactive Sandbox<\/title>/);
  assert.equal(demo, await (await fetch(`${host.origin}/demo/`)).text(), "/demo and /demo/ are the same page");
  assert.notEqual(demo, await (await fetch(`${host.origin}/`)).text(), "the product page is another page");
});

test("/: the product page loads from this server alone, its workspaces switch and a screenshot opens full size", { skip }, async () => {
  const visited = await visit("/");
  assert.match(await text(), /KERF/);
  // the demo is one click from the first screen
  assert.ok(await page.evaluate(`Boolean((${findButton})("Try Interactive Demo"))`), "the demo button is in the hero");
  // the screenshots are this site's own files: switch to another workspace and open its picture full size
  const tabs = await page.evaluate(() => document.querySelectorAll('[aria-label="Terminal workspaces"] [role="tab"]').length);
  assert.equal(tabs, 4, "the four workspaces of the showcase");
  await page.click((index) => document.querySelectorAll('[aria-label="Terminal workspaces"] [role="tab"]')[index], 1);
  await sleep(300);
  await page.click(() => document.querySelector('[aria-label^="Open the full-size screenshot"]'));
  await page.waitFor(() => Boolean(document.querySelector("dialog[open] img")?.complete), { what: "the full-size screenshot" });
  const shown = await page.evaluate(() => document.querySelector("dialog[open] img").currentSrc);
  assert.match(shown, /\/media\/[\w-]+\.webp$/, "the picture is a file of this site");
  await key("Escape", "Escape", 27);
  const row = await report(visited);
  assert.equal(row.status, 200);
});

test("/demo: the desk on its simulated core; Setup, the command palette, a chart timeframe and a tab", { skip }, async () => {
  const visited = await visit("/demo");
  await page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]').length === 4, { what: "the desk on its simulated core" });
  const first = await text();
  assert.match(first, /interactive sandbox/i);
  assert.match(first, /simulated market data/i);
  assert.match(first, /no exchange connection/i);
  await sleep(1500);
  // Setup: the Account & Mode tab, then Feeds & MCP (in Advanced), where the webhook says why it is not here
  await press("^Setup$");
  // the sandbox says what it is in the title of Setup too (v1.1.4: it used to say "mainnet")
  assert.match(await text(), /Setup\s*·\s*sandbox/i);
  // a visitor's first Setup: the account is three steps, and the demo starts with the preset Simulated account, so no wallet is needed to walk it (the walk below
  // goes to the end: the lockdown modal where a wallet or LIVE is asked for)
  assert.match(await textOf("[data-step-rail]"), /^1\. Wallet ✓ Connected Simulated account · 0x0000\.\.\.00a0 → 2\. Trade-Only Agent ✓ Verified .* → 3\. Go Live /);
  assert.equal(await exists("[data-fee-tier-card]"), true, "the VIP Fee Tier card is there without a wallet");
  assert.equal(await exists("[data-wallet-connect]"), false, "and no wallet to connect");
  await press("^Feeds & MCP");
  await press("^Advanced$");
  await page.waitFor(() => /Local automation API/i.test(document.body.innerText), { what: "the extensions tab" });
  await press("^Test API Connection|^Test API");
  await page.waitFor(() => /The API is off|switch it on/i.test(document.body.innerText), { what: "the self-test's answer" });
  await press("^Close$", "[data-overlay]");
  // the command palette: Ctrl+K opens it, a command runs, Escape closes it
  await key("k", "KeyK", 75, 2);
  await page.waitFor(() => Boolean(document.querySelector('[role="dialog"] input, [data-overlay] input')), { what: "the command palette" });
  await page.evaluate(() => {
    const input = document.querySelector('[role="dialog"] input, [data-overlay] input');
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
    set.call(input, "pairs");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await sleep(250);
  await key("Escape", "Escape", 27);
  // a chart timeframe: the candles of the selected market in 5-minute bars (Market Pulse is on the Smart Maker tab)
  await press("^Smart Maker");
  await press("^Candles$");
  await press("^5m$");
  await page.waitFor(() => document.querySelectorAll("canvas").length > 0, { what: "the chart's canvas" });
  assert.ok((await page.evaluate(() => window.__KERF_SANDBOX__.requests.map((r) => r.path + JSON.stringify(r.body)))).some((entry) => entry.includes("/api/candles/watch") && entry.includes('"5m"')), "the chart asked the simulated core for 5-minute candles");
  // tabs: a main tab and a bottom tab
  await press("^Pairs / Spread");
  await press("^Analytics");
  await sleep(500);
  // KERF Script: the engine is a WebAssembly module compiled in the page, which the policy allows and nothing more;
  // the library comes from it and a script runs over the simulated market
  await press("^Scripts$");
  await page.waitFor(() => document.querySelectorAll("[data-library-item]").length === 18, { what: "the script library, from the engine compiled in the page" });
  await press("^Run$");
  await page.waitFor(() => /\d+ bars/.test(document.querySelector("[data-script-status]")?.innerText ?? ""), { what: "a script's run" });
  assert.deepEqual(await page.evaluate(() => window.__violations ?? []), [], "compiling the engine broke no policy");
  await walkTheNewFeatures();
  const row = await report(visited, { sandboxRequests: await page.evaluate(() => window.__KERF_SANDBOX__.requests.filter((r) => !r.ok).map((r) => `${r.path}: ${r.error}`)) });
  assert.equal(row.status, 200);
  assert.deepEqual(row.sandboxRequests, [], "the simulated core refused nothing the walk asked for");
});

/**
 * What the desk added in its last rounds, on the simulated market and under the real policy: the three cockpit
 * modes, the panel links, the X-Ray tape with its whales and liquidation magnets, OBI, VPIN and absorptions, the
 * Toxicity Guard switch, the open interest profile, the instant TPO, the rule builder (a rule fires on the
 * simulated flow), the MCP Inspector (answered by the simulator) and a CSV import with its preview. The audit
 * that follows asks for no request outside the server, no policy violation and no console error.
 */
async function walkTheNewFeatures() {
  const mode = () => page.evaluate(() => document.querySelector("[data-cockpit-switch]").dataset.cockpit);
  const flip = async (name) => {
    await press(`^${name}$`, "[data-cockpit-switch]");
    await sleep(400);
  };
  // the three cockpit modes, each with what it puts on the page
  await press("^Smart Maker");
  await flip("Clean");
  assert.equal(await mode(), "clean");
  assert.ok(!(await exists("[data-flow-signals]")), "CLEAN has no flow strip");
  await flip("Scalper");
  assert.equal(await mode(), "scalper");
  assert.ok(await exists('[data-dom-extra="tape"]'), "SCALPER has the tape under the ladder");
  // the order book card's strip: the imbalance as one bar with both shares
  assert.match(await page.evaluate(() => document.querySelector("[data-obi-bar]")?.getAttribute("aria-label") ?? ""), /^Order book imbalance: (bids \d+%, asks \d+%|not known yet)$/, "the book card has its imbalance bar");
  await flip("Orderflow");
  assert.equal(await mode(), "orderflow");
  assert.ok(await exists('[data-dom-extra="xray"]'), "ORDERFLOW has X-Ray under the ladder");
  // VPIN, OBI and absorptions, from the simulated book and prints
  await page.waitFor(() => /OBI/.test(document.querySelector("[data-flow-signals]")?.innerText ?? "") && /VPIN/.test(document.querySelector("[data-flow-signals]")?.innerText ?? ""), { what: "the flow strip" });
  // the X-Ray tape: whales with the account's intent
  await page.waitFor(() => document.querySelectorAll("[data-xray-row]").length > 0, { timeout: 30_000, what: "a whale on the X-Ray tape" });
  assert.match(await textOf("[data-xray-row]"), /BUY|SELL/i, "a large taker order");
  // panel linking: the book card joins Lime, and the chip says so
  await page.click(() => document.querySelector('[data-link-chip="book"]'));
  await sleep(200);
  await page.click(() => document.querySelector('[data-link-choice="lime"]'));
  await sleep(200);
  assert.equal(await page.evaluate(() => document.querySelector('[data-link-chip="book"]').dataset.link), "lime");
  await page.cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await page.cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await sleep(200);
  // the studies: liquidation magnets, absorption markers, the open interest profile, the Whale VWAP, the TPO. The chart's tools are
  // behind the Tools switch of the chart's row (closed until it is pressed, pinned open once it is): open them if they are not
  if (!(await exists("[data-chart-tools]"))) {
    await page.click(() => document.querySelector("[data-chart-tools-toggle]"));
    await page.waitFor(() => Boolean(document.querySelector("[data-chart-tools]")), { what: "the chart's tools" });
  }
  await press("^Studies", "[data-chart-tools]");
  await page.waitFor(() => Boolean(document.querySelector("[data-studies-menu]")), { what: "the Studies menu" });
  for (const study of ["tpo", "oiProfile", "magnets", "absorption", "whaleVwap"]) {
    await page.click((id) => document.querySelector(`[data-study="${id}"]`), study);
    await sleep(150);
  }
  await page.cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await page.cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  // v1.2.1: Tools is a menu that hangs over the chart while it is open, and the chart's legend row (and scale bar) are under it, hidden: close it, as a trader does
  if (await exists("[data-chart-tools-over]")) {
    await page.click(() => document.querySelector("[data-chart-tools-toggle]"));
    await page.waitFor(() => !document.querySelector("[data-chart-tools-over]"), { what: "the Tools menu to close" });
  }
  await page.waitFor(() => ["absorption", "oi", "whale", "notes"].every((id) => document.querySelector(`[data-legend-chip="${id}"]`)), { timeout: 30_000, what: "the legend chips of the studies" });
  // the recorder of the sandbox samples the open interest every 5 s of the page's own clock: the chip says "nothing recorded in this range" until two samples with prints between them are in
  await page.waitFor(() => /^OI L /.test(document.querySelector('[data-legend-chip="oi"]')?.innerText ?? ""), { timeout: 45_000, what: "the open interest profile's chip to carry its net longs and shorts" });
  assert.match(await textOf('[data-legend-chip="oi"]'), /^OI L (0|[+-][\d.]+[KMB]?) S (0|[+-][\d.]+[KMB]?)$/, "the open interest profile's net longs and shorts");
  assert.match(await page.evaluate(() => document.querySelector("[data-flow-notes]").innerText), /TPO from Hyperliquid's 30m candles/, "the instant TPO says where it comes from");
  assert.match(await page.evaluate(() => document.querySelector("[data-flow-notes]").innerText), /magnets: positions read by X-Ray/, "the magnets say whose positions they are");
  // the Toxicity Guard is a switch under the Smart Maker form's execution tuning, off by default
  await press("Advanced execution", "main");
  await page.waitFor(() => Boolean(document.querySelector("[data-toxicity-guard]")), { what: "the Toxicity Guard's switch" });
  assert.equal(await page.evaluate(() => document.querySelector('[data-toxicity-guard] [role="switch"]')?.getAttribute("aria-checked")), "false");
  await page.click(() => document.querySelector('[data-toxicity-guard] [role="switch"]'));
  await sleep(150);
  assert.equal(await page.evaluate(() => document.querySelector('[data-toxicity-guard] [role="switch"]').getAttribute("aria-checked")), "true", "the Toxicity Guard switches on");
  await flip("Orderflow");
  // the rule builder: a rule on a price above 1 is true at once, and fires on the simulated flow
  await press("^Rules", '[data-bottom-panel] [role="tablist"]');
  await press("^New rule$", "[data-rules-tab]");
  await typeInto('[data-rule-editor] input[aria-label="Rule name"]', "Above one");
  await typeInto('[data-rule-editor] [data-editor-triggers] input[type="number"]', "1");
  await press("^Add rule$", "[data-rule-editor]");
  await page.waitFor(() => !document.querySelector("[data-rule-editor]") && document.querySelectorAll("[data-fire-row]").length > 0, { timeout: 30_000, what: "the rule to fire" });
  assert.match(await textOf("[data-fire-row]"), /Above one/, "the rule fired on the simulated flow");
  // the MCP Inspector: answered by the simulator, nothing leaves the page
  await press("^Setup$", "header");
  await page.waitFor(() => Boolean(document.querySelector("[data-setup]")), { what: "Setup" });
  await press("^Feeds & MCP", "[data-setup]");
  await page.waitFor(() => Boolean(document.querySelector("[data-mcp-inspector-tool]")), { what: "the Inspector" });
  assert.equal(await textOf("[data-mcp-inspector-note]"), "Sandbox: answered by the simulator");
  await typeInto('[data-mcp-field="coin"]', "BTC");
  await press("^Run$", "[data-mcp-inspector]");
  await page.waitFor(() => document.querySelector("[data-mcp-result]")?.dataset.mcpOutcome === "ok", { what: "the first tool's answer" });
  assert.match(await textOf("[data-mcp-tree]"), /coin: "BTC"/);
  await choose("[data-mcp-inspector-tool]", "get_portfolio_risk");
  await press("^Run$", "[data-mcp-inspector]");
  await page.waitFor(() => document.querySelector("[data-mcp-result] [data-mcp-result-tool]")?.innerText === "get_portfolio_risk", { what: "the second tool's answer" });
  assert.match(await textOf("[data-mcp-tree]"), /mode: "paper"/);
  // the audit log is a row with its calls folded under Details: it counts them, and they are listed once it is unfolded
  assert.match(await textOf("[data-mcp-audit]"), /^Audit log · \d+ /, "the audit log counts the calls");
  await press("The calls$", "[data-mcp-audit]");
  await page.waitFor(() => document.querySelectorAll("[data-mcp-audit-row]").length > 0, { what: "the calls of the audit log" });
  assert.match(await textOf("[data-mcp-audit]"), /get_portfolio_risk/, "the calls are in the audit log");
  await press("^Close$", "[data-overlay]");
  // a CSV import: dropped on the Backtester's data source, with what the desk made of it
  await press("^Scripts$", '[data-bottom-panel] [role="tablist"]');
  await press("^Backtest", "main");
  await page.waitFor(() => Boolean(document.querySelector("[data-import-panel]")), { what: "the data source" });
  await page.evaluate((csv) => {
    const data = new DataTransfer();
    data.items.add(new File([csv], "btc-1m.csv", { type: "text/plain" }));
    document.querySelector("[data-import-panel]").dispatchEvent(new DragEvent("drop", { dataTransfer: data, bubbles: true, cancelable: true }));
  }, csvOfBars(400));
  await page.waitFor(() => Boolean(document.querySelector("[data-dataset]")), { what: "the imported file" });
  assert.match(await textOf("[data-dataset]"), /^btc-1m\.csv · 400 bars of 1m · 2026-11-01 Remove$/i);
  await press("^Preview$", "[data-import-panel]");
  const preview = await textOf("[data-import-preview]");
  for (const line of ["File btc-1m.csv (CSV)", "From 2026-11-01 00:00 UTC", "Bars 400 of 1m", "Columns time, open, high, low, close, volume", "Skipped no row"]) assert.ok(preview.includes(line), `the preview says ${line}: ${preview}`);
  await page.evaluate(() => document.querySelector("main")?.scrollTo?.(0, 0));
}

test("/demo/: the same page at the slash address, the same walk of its main controls", { skip }, async () => {
  const visited = await visit("/demo/");
  await page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]').length === 4, { what: "the desk on its simulated core" });
  await sleep(1000);
  await press("^Setup$");
  await press("^Close$", "[data-overlay]");
  await key("k", "KeyK", 75, 2);
  await page.waitFor(() => Boolean(document.querySelector('[role="dialog"] input, [data-overlay] input')), { what: "the command palette" });
  await key("Escape", "Escape", 27);
  await press("^Smart Maker");
  await press("^Candles$");
  await press("^15m$");
  await press("^HIP-3 Guard");
  await sleep(500);
  const row = await report(visited);
  assert.equal(row.status, 200);
});

for (const address of ["/docs", "/docs/"]) {
  test(`${address}: the Docs page loads from this server alone and draws its sections`, { skip }, async () => {
    const visited = await visit(address);
    await page.waitFor(() => document.querySelectorAll("main section[data-doc-section]").length >= 5, { what: "the sections of the Docs page" });
    assert.match(await text(), /KERF documentation/);
    const row = await report(visited);
    assert.equal(row.status, 200);
  });
}

test("/demo as it ships: the focused core - two main tabs and the Replay Lab, none of the Labs modules, one switch in Setup -> Workspace that shows them", { skip }, async () => {
  await visit("/");
  await page.evaluate(() => localStorage.clear());
  await visit("/demo?seed=42&frozen=1", { labs: false });
  const tabs = () => page.evaluate(() => [...document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]')].map((tab) => tab.textContent.replace(/\s+\d+\s*$/, "").trim()));
  const bottom = () => page.evaluate(() => [...document.querySelectorAll("[data-bottom-panel] [data-tab]")].map((tab) => tab.textContent.replace(/\s+\d+\s*$/, "").trim()));
  await page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]').length === 2, { what: "the demo's desk with two main tabs" });
  assert.deepEqual(await tabs(), ["Smart Maker & Ladder", "HIP-3 Guard"]);
  const labels = await bottom();
  assert.ok(labels.includes("Replay Lab") && !labels.includes("Scripts") && !labels.includes("News"), `the bottom tabs: ${labels.join(", ")}`);
  await sleep(800);
  const words = await text();
  for (const word of ["Edge Radar", "Pairs / Spread", "KERF Script", "News-to-Trade"]) assert.ok(!words.includes(word), `"${word}" is not on the demo as it ships`);
  // the switch is in Setup -> Workspace; one click shows the four modules without a reload
  await page.evaluate(() => (window.__shipped = 1));
  await press("^Setup$");
  await press("^Workspace");
  assert.equal(await exists('[data-setup-control="labs"]'), true, "the switch is in Setup -> Workspace");
  await page.click(() => document.querySelector('[data-setup-control="labs"] [role="switch"]'));
  await sleep(300);
  await press("^Close$", "[data-overlay]");
  assert.deepEqual(await tabs(), ["Edge Radar", "Pairs / Spread", "Smart Maker & Ladder", "HIP-3 Guard"]);
  assert.equal(await page.evaluate(() => window.__shipped), 1, "no reload");
  assert.deepEqual(page.errors, [], "no console error");
  assert.deepEqual(page.requests.filter((request) => classify(request.url) === "foreign").map((request) => request.url), [], "no request to another host");
});

const WALK_ADDRESS = "/demo?seed=42&frozen=1&walk=1";

test("/demo with the clock held: the rebuilt desk walked end to end - the chart moved and traded on, the partial closes and Chase Exit, the order ticket, the Tilt Guard and its head-room, the command palette, the workspace, Setup and its wizard to the simulated LIVE and back, the X-Ray tape and the Whale Dossier", { skip }, async () => {
  // a clean browser: no saved workspace and no hint seen, as for a first visit
  await visit("/");
  await page.evaluate(() => localStorage.clear());
  const visited = await visit(WALK_ADDRESS);
  const done = await walkTheDesk(page, host.origin);
  assert.deepEqual(done, ["chart navigation", "trading on the chart", "partial closes and Chase Exit", "the order ticket", "Tilt Guard", "the command palette", "the workspace", "Setup", "the Setup wizard", "the Whale Dossier"]);
  const refused = await page.evaluate(() => window.__KERF_SANDBOX__.requests.filter((r) => !r.ok).map((r) => `${r.path}: ${r.error}`));
  // the one refusal the walk asked for: a new entry while the Tilt Guard's lock runs, in the guard's words
  assert.deepEqual(
    refused.map((line) => line.replace(/\d+:\d\d/, "mm:ss")),
    refused.length === 0 ? [] : ["/api/order/market: Tilt Guard: new entries are locked for mm:ss more (1 losing trade in a row). Closing positions, reduce-only orders and FLATTEN ALL stay available"],
    "the simulated core refused nothing but what the walk asked for",
  );
  const row = await report(visited);
  assert.equal(row.status, 200);
});

test("the audit: no request to any host but this server, no Content-Security-Policy violation, no console error, 200 for each address", { skip }, () => {
  assert.deepEqual(audit.map((row) => row.address), ["/", "/demo", "/demo/", "/docs", "/docs/", WALK_ADDRESS], "all five addresses and the walk of the rebuilt desk were loaded");
  const lines = audit.map((row) => `${row.address.padEnd(7)} status ${row.status}  requests ${row.requests}  foreign ${row.foreign.length}  sockets ${row.sockets.length}  csp violations ${row.violations.length}  console errors ${row.errors.length}  failed ${row.failed.length}`);
  console.log(`site audit (each line: one address)\n  ${lines.join("\n  ")}`);
  for (const row of audit) {
    assert.equal(row.status, 200, `${row.address}: HTTP status`);
    assert.ok(row.requests > 0, `${row.address}: the page loaded its own files`);
    assert.deepEqual(row.foreign, [], `${row.address}: requests to a host other than this server`);
    assert.deepEqual(row.sockets, [], `${row.address}: a WebSocket was opened`);
    assert.deepEqual(row.violations, [], `${row.address}: Content-Security-Policy violations`);
    assert.deepEqual(row.errors, [], `${row.address}: console errors`);
    assert.deepEqual(row.failed, [], `${row.address}: requests that failed`);
  }
  // everything the demo loaded is one of the build's own files
  const served = host.answered.map((entry) => entry.path);
  assert.ok(served.every((pathname) => !pathname.startsWith("//") && !/^\/https?:/.test(pathname)), "no proxied address");
  assert.ok(host.answered.filter((entry) => entry.status >= 400).every((entry) => entry.path === "/favicon.ico"), "the server answered no 4xx but the browser's own favicon probe");
});
