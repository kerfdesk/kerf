// The /demo page: where it lives, what it may load, and what the build must leave in dist/.
// Run: npm test. The checks of the built files run after `npm run build`; without a dist/ they
// are skipped, with the reason.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { DEMO_PATH, GITHUB_REPO_URL, RELEASES_URL, RELEASE_STATUS, VERSION } from "../src/config.ts";
// what the page says of the desk is checked against the desk's own tables
import { INTERVALS } from "../../ui/src/chart.ts";
import { LIQ_AMBER_PCT, LIQ_RED_PCT } from "../../ui/src/dossier.ts";
import { ACTIONS } from "../../ui/src/hotkeyCatalog.ts";
import { chipText } from "../../ui/src/modeLine.ts";
import { mainLabel, STEP_TITLES } from "../../ui/src/setupSteps.ts";
import { ROOM_AMBER, ROOM_ASK, TILT_TOGGLE_LABEL } from "../../ui/src/tilt.ts";
import { ACTION_WORDS } from "../../ui/src/xrayTape.ts";

const SITE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (file) => readFileSync(path.join(SITE, file), "utf8");
const built = existsSync(path.join(SITE, "dist/demo/index.html"));
const skip = built ? false : "no dist/ yet: run `npm run build` first";

// every host a link of the sandbox may point at: the repository and the exchange's own pages
// (Setup links to them); the last two are XML namespaces, not addresses that are ever opened
// Strings of the libraries, never fetched: the SVG namespace, React's error pages, and of
// lightweight-charts its license URL and the logo link the desk switches off (attributionLogo:
// false; ui/tests/chart-views.test.mjs checks that no chart carries a link).
// api.hyperliquid.xyz is a text of the Connect a bot dialog (the line a bot's config has before it points at KERF): never a request, the site audit sees every request
const KNOWN_HOSTS = ["github.com", "app.hyperliquid.xyz", "app.hyperliquid-testnet.xyz", "api.hyperliquid.xyz", "www.w3.org", "reactjs.org", "react.dev", "www.apache.org", "www.tradingview.com"];

test("the demo lives at /demo and the product page links to it next to the download", () => {
  assert.equal(DEMO_PATH, "/demo");
  const hero = read("src/components/Hero.tsx");
  assert.match(hero, /href=\{RELEASES_URL\}[\s\S]{0,80}Download[\s\S]{0,400}Try it right here[\s\S]{0,400}href=\{DEMO_PATH\}[\s\S]{0,300}Try the demo/, "the demo follows the download in the hero: in the page on a wide screen, a link on a narrow one");
  assert.match(read("src/components/QuickStart.tsx"), /href: DEMO_PATH, label: "Demo"/, "and every page has it in the footer");
  assert.equal(RELEASES_URL, `${GITHUB_REPO_URL}/releases/latest`);
});

test("the sandbox strip says what the page is, and offers the way home and the download", () => {
  const strip = read("src/demo/SandboxStrip.tsx");
  for (const fact of ["Interactive sandbox", "Simulated market data", "No wallet", "No exchange connection"]) assert.ok(strip.includes(`"${fact}"`), fact);
  // the website counts page views (Cloudflare Web Analytics), so the strip no longer claims a page with no outside request; it says whose analytics that is
  assert.ok(!/zero external requests/i.test(strip), "the strip does not claim a page with no outside request");
  assert.ok(strip.includes("The website itself measures page views and load times with Cloudflare Web Analytics, which sets no cookies; the KERF application has no telemetry."), "the strip's note names the website's analytics and the application's none");
  assert.ok(!/nothing[^.]*is sent anywhere/i.test(strip), "and it does not say that the page sends nothing: the analytics script reports about the page it runs in");
  assert.match(strip, /href="\/"/);
  assert.match(strip, /href=\{RELEASES_URL\}/);
  // the desk's own line under its bar says the same: on this page it is said once
  assert.match(read("src/demo/demo.css"), /\[data-sandbox-banner\] \{\s*display: none;/);
  assert.match(readFileSync(new URL("../../ui/src/components/desk/DeskBar.tsx", import.meta.url), "utf8"), /data-sandbox-banner/, "the desk still names that line so");
});

test("the Content-Security-Policy stays strict for every page: nothing inline, no eval; WebAssembly may be compiled; the only hosts it names beside this site are the two of Cloudflare Web Analytics", () => {
  const headers = read("public/_headers");
  const everyPage = headers.split(/\n(?=\/)/).find((block) => block.startsWith("/*"));
  const csp = everyPage.split("\n").find((line) => line.trim().startsWith("Content-Security-Policy:"));
  for (const directive of ["default-src 'none'", "style-src 'self'", "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'"]) assert.ok(csp.includes(directive), `${directive} is gone from the policy`);
  const directives = csp.replace("Content-Security-Policy:", "").split(";").map((directive) => directive.trim()).filter(Boolean);
  // the sandbox compiles the KERF Script engine (a WebAssembly module): 'wasm-unsafe-eval' allows that and no JavaScript eval.
  // Cloudflare Web Analytics (put into the HTML at Cloudflare's edge, not by this repository) loads one script from a host of its own
  const scripts = directives.find((directive) => directive.startsWith("script-src "));
  assert.deepEqual(scripts.split(/\s+/), ["script-src", "'self'", "'wasm-unsafe-eval'", "https://static.cloudflareinsights.com"], "script-src is this site, WebAssembly compilation and the analytics script's host, nothing else");
  assert.ok(!directives.filter((directive) => directive !== scripts).join(" ").includes("wasm-unsafe-eval"), "'wasm-unsafe-eval' is in script-src and nowhere else");
  // ...and it reports to /cdn-cgi/rum of this origin, or to cloudflareinsights.com where a page is not proxied: no other connection
  const connects = directives.find((directive) => directive.startsWith("connect-src "));
  assert.deepEqual(connects.split(/\s+/), ["connect-src", "'self'", "https://cloudflareinsights.com"], "connect-src is this site and the analytics endpoint, nothing else");
  const tokens = directives.flatMap((directive) => directive.split(/\s+/).slice(1));
  assert.ok(!tokens.includes("'unsafe-inline'") && !tokens.includes("'unsafe-eval'"), "nothing inline and no eval");
  assert.deepEqual(tokens.filter((token) => /^(https?|wss?):/.test(token)).sort(), ["https://cloudflareinsights.com", "https://static.cloudflareinsights.com"], "the policy names these two hosts and no other");
  assert.ok(!tokens.some((token) => token.includes("*")), "and no wildcard");
  // the comment above the policy says whose script that is and that the application has none of it
  assert.match(headers, /Cloudflare Web Analytics[\s\S]*sets no cookie[\s\S]*no part of the KERF\s+# application, which has no telemetry/);
});

test("the demo is the terminal's own interface on the simulated core, mounted before the store connects", () => {
  const entry = read("src/demo/main.tsx");
  const imports = [...entry.matchAll(/^import .* from "(.+)";$/gm)].map((match) => match[1]);
  assert.equal(imports[0], "../../../ui/src/demo/mount", "the simulated transport is installed by the first import");
  assert.match(read("src/demo/demo.css"), /@import "\.\.\/\.\.\/\.\.\/ui\/src\/index\.css";/, "the terminal's stylesheet, not a copy of it");
  assert.match(read("tailwind.demo.config.js"), /from "\.\.\/ui\/tailwind\.config\.js"/, "the terminal's design tokens, not a copy of them");
});

/** The text of a string constant of a source file: its "..." or '...' literal, read as JavaScript reads it (and nothing else is evaluated). */
function stringConstant(source, name) {
  const literal = String.raw`("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*')`;
  const found = source.match(new RegExp(String.raw`const ${name}\s*=\s*` + literal + String.raw`\s*;`));
  return found ? vm.runInNewContext(found[1]) : undefined;
}

test("the chart's own styles, which the chart would inject as an inline <style>, are in the demo's stylesheet whole and the chart is told so", () => {
  // ui/src/chartView.ts adds them as one <style> element (OVERLAY_STYLE and CURSOR_STYLE) unless one with its id is there; the policy forbids inline styles
  const chart = readFileSync(path.join(SITE, "../ui/src/chartView.ts"), "utf8");
  const id = stringConstant(chart, "STYLE_ID");
  const overlay = stringConstant(chart, "OVERLAY_STYLE");
  const cursors = stringConstant(chart, "CURSOR_STYLE");
  assert.ok(id && overlay && cursors, "the chart's style injection is where this test looks for it: STYLE_ID, OVERLAY_STYLE and CURSOR_STYLE, each one plain string literal");
  assert.match(chart, /style\.textContent = OVERLAY_STYLE \+ CURSOR_STYLE;/, "and both texts are what the chart puts in its <style>");
  assert.match(chart, /document\.getElementById\(STYLE_ID\)\) return;/, "and it adds nothing when the element is already in the page");
  const css = read("src/demo/demo.css");
  assert.ok(css.includes(overlay), "demo.css has the whole of OVERLAY_STYLE: the chasing ring, and the legend and scale bar that step aside under the tools");
  assert.ok(css.includes(cursors), "demo.css has the whole of CURSOR_STYLE: the cursor of a held or grabbable line");
  // nothing of the chart's styles is left in the sheet from an older build of the chart
  const rest = css.replace(overlay, "").replace(cursors, "");
  assert.ok(!/data-chart-cursor|data-chart-chasing|kerf-chasing|data-chart-tools-over/.test(rest), "no other copy of the chart's rules (an older one) is in demo.css");
  const entry = read("src/demo/main.tsx");
  assert.ok(entry.includes(`marker.id = "${id}"`), "the entry puts the element the chart looks for in the page before the chart is made");
  assert.ok(entry.indexOf(`marker.id = "${id}"`) < entry.indexOf("mountSandbox(root"), "and before the desk is mounted");
});

/** The files of dist/assets a built page loads: what its HTML names, and what those scripts name in turn (the desk is a chunk loaded on demand). */
function assetsOf(html) {
  const names = new Set(readdirSync(path.join(SITE, "dist/assets")));
  const found = new Set();
  const queue = [...html.matchAll(/(?:src|href)="\/assets\/([\w.-]+)"/g)].map((match) => match[1]);
  while (queue.length > 0) {
    const name = queue.pop();
    if (found.has(name) || !names.has(name)) continue;
    found.add(name);
    if (name.endsWith(".js")) for (const match of read(`dist/assets/${name}`).matchAll(/["'`](?:\.\/|\/?assets\/)([\w.-]+\.(?:js|css))["'`]/g)) queue.push(match[1]);
  }
  return [...found];
}

test("dist: the demo's own stylesheet carries the chart's rules (the ring of a chased order, the cursors of a held line), so the chart injects no style", { skip }, () => {
  const html = read("dist/demo/index.html");
  const sheets = assetsOf(html).filter((name) => name.endsWith(".css"));
  assert.ok(sheets.length >= 2, "the page's stylesheet and the desk's");
  const css = sheets.map((sheet) => read(`dist/assets/${sheet}`)).join("\n");
  for (const rule of [/@keyframes kerf-chasing/, /\[data-chart-chasing\]/, /\[data-chart-cursor=["']?row-resize["']?\]/, /\[data-chart-cursor=["']?ns-resize["']?\]/, /\[data-chart-cursor=["']?crosshair["']?\]/, /\[data-chart-cursor=["']?ew-resize["']?\]/, /\[data-chart-tools-over\]/]) assert.match(css, rule, `the built stylesheet has ${rule}`);
  assert.ok(!/<style[\s>]/.test(html), "and the page has no <style> of its own");
});

test("dist: /demo and /demo/ are both files (200 on Cloudflare Pages with no redirect) and the same page", { skip }, () => {
  const nested = read("dist/demo/index.html");
  assert.equal(read("dist/demo.html"), nested);
  assert.match(nested, /<title>KERF for Hyperliquid - interactive demo<\/title>/);
  assert.ok(existsSync(path.join(SITE, "dist/_headers")), "the headers file is deployed with the pages");
});

test("dist: both pages load only this site's own files, by absolute path, with nothing inline", { skip }, () => {
  for (const file of ["dist/index.html", "dist/demo/index.html"]) {
    const html = read(file);
    // what the browser loads: every src, and the href of a <link> (the canonical link is an address, not a file). The links of the text are not loaded
    const sources = [...html.matchAll(/\ssrc="([^"]+)"/g), ...html.matchAll(/<link(?! rel="canonical")[^>]*\shref="([^"]+)"/g)].map((match) => match[1]);
    assert.ok(sources.length >= 3, `${file}: a script, a stylesheet and an icon`);
    for (const source of sources) assert.match(source, /^\/(assets\/[\w.-]+\.(js|css|woff2)|media\/[\w.-]+\.webp|favicon\.svg)$/, `${file} loads ${source}`);
    // data for search engines (application/ld+json) is no script: nothing runs it, and the policy has no say in it
    assert.ok(!/<script(?![^>]*\bsrc=)(?! type="application\/ld\+json">)[^>]*>/.test(html), `${file}: an inline script`);
    assert.ok(!/<style[\s>]|\sstyle="/.test(html), `${file}: inline style`);
  }
});

test("dist: the demo's scripts name no host but the repository and the exchange's pages", { skip }, () => {
  const html = read("dist/demo/index.html");
  const scripts = assetsOf(html).filter((name) => name.endsWith(".js"));
  for (const part of ["demo-", "main-", "react-", "charts-"]) assert.ok(scripts.some((name) => name.startsWith(part)), `the demo loads ${part}*.js`);
  const hosts = new Set();
  for (const script of scripts) for (const match of read(`dist/assets/${script}`).matchAll(/(?:https?|wss?):\/\/([a-z0-9.-]+\.[a-z]{2,})/gi)) hosts.add(match[1].toLowerCase());
  const unknown = [...hosts].filter((host) => !KNOWN_HOSTS.includes(host));
  assert.deepEqual(unknown, [], `the demo bundle names ${unknown.join(", ")}`);
  // the styles carry no web font and no remote image
  const styles = readdirSync(path.join(SITE, "dist/assets")).filter((name) => name.endsWith(".css"));
  for (const style of styles) assert.ok(!/url\(\s*["']?(https?:|\/\/|data:font)/i.test(read(`dist/assets/${style}`)), `${style} loads something remote`);
});

test("the product page says what the desk opens as: four modes, and Edge Radar, Pairs / Spread, News-to-Trade and KERF Script as Labs modules behind one switch", () => {
  const lead = read("src/components/Capabilities.tsx").replace(/\s+/g, " ");
  assert.ok(!lead.includes("four tabs of the desk"), "the old sentence about four tabs is gone");
  assert.ok(lead.includes("four modes: Trading (F2"), "the modes of a clean desk");
  assert.ok(!lead.includes("two tabs"), "not the two tabs of 1.2.3");
  assert.ok(lead.includes("Edge Radar, Pairs / Spread, News-to-Trade and KERF Script are Labs modules, off until you switch them on in Setup -&gt; Workspace"), "the Labs modules and the switch");
  assert.ok(lead.includes("Experimental / Labs modules"), "the switch by its name");
  const readme = read("README.md");
  assert.ok(!readme.includes("simulated LIVE") && !readme.includes("LIVE (SIMULATED)"), "the README no longer describes a simulated LIVE walk");
  assert.ok(readme.includes("Simulation only"), "the README names the lockdown modal");
});

test("the product page's feature list names what the desk added, as the build has it: MCP is read-only, reference feeds and News-to-Trade are opt-in, the Toxicity Guard is off", () => {
  const cards = read("src/components/Capabilities.tsx").replace(/\s+/g, " ");
  const said = [
    // the three cockpit modes and panel linking
    "Clean is the chart large", "Scalper is the DOM ladder", "Orderflow is the chart with Footprint, VPVR and CVD", "Panel linking", "Blue, Lime, Amber, Violet or none", ">On-exchange<", ">Local<",
    // the order flow
    "Weighted book imbalance (OBI), VPIN and absorptions", "X-Ray tape", "Liquidation magnets draw where the positions X-Ray has read", "open interest profile of new longs, new shorts", "instant TPO profile", "Whale VWAP",
    // rules, news, MCP, the import
    "No-code rules", "News-to-Trade", "Aggregated Perp Pulse", "A local MCP server", "Setup has an Inspector", "Import a CSV or Parquet file of bars", "what it made of the file",
  ];
  for (const words of said) assert.ok(cards.includes(words), `the feature list says "${words}"`);
  // what it promises, and what it does not
  assert.ok(cards.includes("It only reads until you switch Read-only off") && cards.includes("no tool can place, change or cancel an order"), "MCP only reads until Read-only is switched off, and no tool places an order");
  assert.ok(cards.includes("only you confirm it"), "an agent only proposes: a person confirms");
  assert.ok(cards.includes("It is off until you switch it on"), "MCP is off until switched on");
  assert.ok(cards.includes("are opt-in: start the desk with <N>--allow-reference-feeds</N>"), "reference feeds and News-to-Trade are opt-in");
  assert.ok(cards.includes("They never send."), "a headline never sends by itself");
  assert.ok(cards.includes("sends real orders only when you mark it live"), "a rule is live only when marked so");
  assert.ok(cards.includes("Toxicity Guard, off by default"), "the Toxicity Guard is off by default");
  assert.ok(cards.includes("did not improve the 5 s markout"), "and the page says why");
  assert.ok(cards.includes("X-Ray reads the accounts it found, not the whole market, and its zones are not exchange data"), "X-Ray says whose positions they are");
  assert.ok(cards.includes("nothing is uploaded"), "everything stays on the machine");
  // a claim the build does not keep is not made: the chart is drawn by Lightweight Charts, bundled into the page
  assert.ok(!/no charting library|plain canvas|KERF's own code on a plain canvas/i.test(cards), "the chart is not said to be a plain canvas");
  assert.ok(cards.includes("Lightweight Charts"), "the chart library is named");
  const ui = JSON.parse(read("../ui/package.json"));
  assert.equal(ui.dependencies["lightweight-charts"], "5.3.0", "and it is a dependency of the desk's page");
  // no claim of a live trade, a result or a number the build cannot show
  const listed = cards.slice(cards.indexOf("const CARDS"), cards.indexOf("export function Capabilities"));
  assert.ok(!/guarantee|profit|alpha|returns?\b|outperform/i.test(listed.replace(/PnL|Saved vs Native|take-profit/g, "")), "no promise of a result");
  // the one opt-in beside the two-host lock is on the Security card, with the badge that says it is on
  const security = read("src/components/Security.tsx").replace(/\s+/g, " ");
  assert.ok(security.includes("Three things can add to it, and each is off until you ask for it. Reference prices (<C>--allow-reference-feeds</C>") && security.includes("<C>stats-data.hyperliquid.xyz</C>. And read endpoints are addresses you type in yourself"), "the lock names its three opt-ins");
  assert.ok(security.includes("<C>Ref prices on</C> while it runs"), "and the badge");
  // the lock is an allowlist, said the way crates/hl-core/src/endpoints.rs has it: two hosts by default, the market-data hosts of the other venues
  // behind the switch (a gate of its own that asks the switch first), no host for News-to-Trade (the desk fetches no news), everything else refused
  assert.ok(security.includes("The engine checks every outgoing address against an allowlist before it is opened. By default the list is two hosts: <C>api.hyperliquid.xyz</C> and <C>api.hyperliquid-testnet.xyz</C>."), "the allowlist and what it holds by default");
  assert.ok(security.includes("only then are the market-data hosts of Binance, Bybit, OKX and Coinbase allowed: read-only public quotes, with no key."), "the other venues need the switch");
  assert.ok(security.includes("News-to-Trade adds no host:") && security.includes("the desk takes them only while the same switch is on"), "News-to-Trade opens nothing and is behind the same switch");
  assert.ok(security.includes("Any other address is refused before it is opened."), "and every other address is refused");
  const endpoints = read("../crates/hl-core/src/endpoints.rs").replace(/\s+/g, " ");
  assert.ok(endpoints.includes('pub const ALLOWED_HOSTS: [&str; 2] = ["api.hyperliquid.xyz", "api.hyperliquid-testnet.xyz"];'), "the code's default list is those two hosts");
  assert.ok(endpoints.includes("pub fn check_reference_url(url: &str) -> Result<()> { if !reference_feeds_allowed() { return Err("), "the reference hosts are refused until the switch is on");
  assert.ok(endpoints.includes('if ALLOWED_HOSTS.contains(&host.as_str()) {') && endpoints.includes("is not on the allow-list"), "and an address outside the list is an error before any connection");
  assert.ok(read("../crates/kerf/src/core_news.rs").includes("self.news_insert(params, test, hl_core::endpoints::reference_feeds_allowed())"), "a headline is taken only while the switch is on");
  // the trust model and the features moved from the README to docs/ (the README is a short page now)
  const readme = read("../docs/trust-model.md").replace(/\s+/g, " ");
  assert.ok(readme.includes("- An allowlist of hosts. Every outgoing HTTP and WebSocket URL is checked against it before it is opened") && readme.includes("By default the list is two hosts, `api.hyperliquid.xyz` and `api.hyperliquid-testnet.xyz`"), "docs/trust-model.md says the same of the list");
  assert.ok(readme.includes("News-to-Trade adds no host:") && readme.includes("Any other address is refused before it is opened."), "and of News-to-Trade and of every other address");
  const features = read("../docs/features.md").replace(/\s+/g, " ");
  assert.ok(features.includes("the exchange's own liquidation price (`liquidationPx`, as of the last read) and the distance to it in percent"), "docs/features.md's dossier names the exchange's own liquidation price, as the page does");
  assert.ok(!/the exact liquidation price/.test(features) && !/the exact liquidation price/.test(readme), "and calls it exact nowhere");
});

test("the MCP Inspector goes through the sandbox's transport and never the browser's network: the page's own request function, answered by the simulator at /mcp", () => {
  const inspector = readFileSync(path.join(SITE, "../ui/src/components/McpInspector.tsx"), "utf8");
  assert.ok(inspector.includes("rawRequest(\"/mcp\""), "the Inspector asks through the store's request");
  assert.ok(!/\bfetch\(|XMLHttpRequest|sendBeacon|new WebSocket|EventSource/.test(inspector), "and not by the browser's own network calls");
  const store = readFileSync(path.join(SITE, "../ui/src/store.ts"), "utf8");
  assert.match(store, /export function rawRequest\([\s\S]*?\{\s*return transport\.fetch\(path, init\);\s*\}/, "rawRequest is the transport's fetch, which the sandbox replaces");
  const transport = readFileSync(path.join(SITE, "../ui/src/demo/transport.ts"), "utf8");
  assert.match(transport, /if \(path === "\/mcp"\) return Promise\.resolve\(mcp\(/, "the sandbox answers /mcp itself");
  const simulator = readFileSync(path.join(SITE, "../ui/src/demo/mcp.ts"), "utf8");
  assert.ok(!/\bfetch\(|XMLHttpRequest|WebSocket/.test(simulator), "the simulator makes no request either");
  for (const tool of ["get_market_microstructure", "get_orderflow_profile", "get_whale_activity", "analyze_trade_journal", "get_portfolio_risk", "run_script_backtest", "propose_order", "get_proposals", "get_agent_scorecard", "propose_theme", "propose_layout"]) assert.ok(simulator.includes(`name: "${tool}"`), `the simulator has ${tool}`);
  // v1.2.3: what each tool says of itself is the real core's rule (crates/kerf/src/mcp.rs): read-only unless the tool creates, and none is destructive
  assert.ok(simulator.includes("readOnlyHint: !t.creates, destructiveHint: false"), "a tool says it is read-only unless it creates, and none says it is destructive");
  assert.ok(!/destructiveHint: (?!false)/.test(simulator), "no tool is destructive anywhere in the simulator");
  assert.ok(/"readOnlyHint": !t\.creates,\s+"destructiveHint": false/.test(read("../crates/kerf/src/mcp.rs")), "the real core says the same of its tools");
  // the tools that create are propose_order and the two that propose a look, and each only makes a proposal that a person decides: its call returns the queue's answer and nothing else
  assert.ok(simulator.includes("creates: CREATING_TOOLS.includes(tool.name)"));
  assert.deepEqual([...(/const CREATING_TOOLS[^=]*= \[([^\]]*)\]/.exec(simulator)?.[1] ?? "").matchAll(/"([a-z_]+)"/g)].map((m) => m[1]), ["propose_order", "propose_theme", "propose_layout"], "exactly three tools create anything: a proposal");
  const lookCalls = simulator.slice(simulator.indexOf('case "propose_theme": {'), simulator.indexOf('case "get_proposals": {'));
  assert.ok(lookCalls.includes('return host.proposeLook("theme", args, client);') && lookCalls.includes('return host.proposeLook("layout", args, client);') && !/host\.(post|ask|read|propose)\(/.test(lookCalls), "a look is handed to the queue of looks and no route is called");
  const proposeCall = simulator.slice(simulator.indexOf('case "propose_order": {'), simulator.indexOf('case "get_proposals": {'));
  assert.ok(proposeCall.includes("return host.propose(args, client);") && !/host\.(post|ask|read)\(/.test(proposeCall), "propose_order hands the proposal to the queue and calls no order route");
  assert.ok(simulator.includes("It does NOT place it: the proposal waits in the desk's queue, the person confirms or rejects it"), "its description says it does not place the order");
  assert.ok(simulator.includes("No tool places, changes or cancels an order: propose_order only puts a proposal in the desk's queue, and a person confirms or rejects it."), "and the server's instructions say so");
  // the simulated server is named as the real one is, with ", simulated" inside the brackets
  const named = /"title": "(KERF desk \([^"]+\))"/.exec(read("../crates/kerf/src/mcp.rs"))?.[1];
  assert.equal(named, "KERF desk (an agent proposes, a person confirms)", "the real server's name");
  assert.ok(simulator.includes(`serverInfo: { name: "kerf", title: "${named.slice(0, -1)}, simulated)"`), "the simulated server's name is the real one with ', simulated'");
  assert.ok(!/place_order|cancel_order|modify_order|"order"\s*:/.test(simulator), "and there is no tool that orders");
});

test("the sandbox's desk has every new feature in its page: the three cockpit modes, the panel links, X-Ray with its tape and magnets, the flow signals, the Toxicity Guard, the open interest profile, the TPO, the rules, the MCP Inspector and the import preview", () => {
  const ui = (file) => readFileSync(path.join(SITE, "../ui/src", file), "utf8");
  const wanted = [
    ["components/workspace/WorkspaceBar.tsx", "CockpitSwitch"],
    ["components/CockpitSwitch.tsx", "data-cockpit-switch"],
    ["components/LinkChip.tsx", "data-link-chip"],
    ["components/XrayPanel.tsx", "data-xray-row"],
    ["components/BookSignals.tsx", "data-flow-signals"],
    ["components/ChasePanel.tsx", "data-toxicity-guard"],
    ["analysis.ts", "oiProfile"],
    ["analysis.ts", "tpo"],
    ["components/RulesTab.tsx", "data-rules-tab"],
    ["components/McpInspector.tsx", "data-mcp-inspector"],
    ["components/ImportPanel.tsx", "data-import-preview"],
    ["components/ChartLegends.tsx", "data-legend-chip"],
    ["components/BottomPanel.tsx", "data-bottom-more"],
  ];
  for (const [file, word] of wanted) assert.ok(ui(file).includes(word), `${file} has ${word}`);
});

test("the sandbox's desk has what the last rebuild added: the chart's navigation and trading, the workspace, Setup in five tabs with its search and hotkey editor, the command palette, the Whale Dossier, the Tilt Guard, the partial closes and Chase Exit", () => {
  const ui = (file) => readFileSync(path.join(SITE, "../ui/src", file), "utf8");
  const wanted = [
    // the chart moved like TradingView's, and traded on
    ["components/ChartScaleBar.tsx", "data-chart-scale-button"],
    ["components/ChartScaleBar.tsx", "data-chart-hint"],
    ["chartView.ts", "data-chart-scale"],
    ["chartView.ts", "chartPlate"],
    ["chartTrade.ts", "after fees"],
    // the workspace
    ["components/workspace/WorkspaceView.tsx", "data-ws-divider"],
    ["components/workspace/AddPanelMenu.tsx", "data-add-kind"],
    ["components/workspace/WorkspaceDialogs.tsx", "data-ws-save-name"],
    // Setup, the hotkey editor and the palette
    ["components/SetupModal.tsx", "data-setup-search"],
    ["components/SetupModal.tsx", "data-setup-tab-button"],
    ["components/HotkeyEditor.tsx", "data-hotkey-record"],
    ["components/CommandPalette.tsx", "data-command"],
    // the dossier, the guard, the closes
    ["components/WalletDossier.tsx", "data-dossier-simulated"],
    ["components/TiltGuard.tsx", "data-tilt-guard"],
    // v1.2.1: the top bar's chips are rows of the Desk Health popover; the Tilt Guard's row is built in header/health.ts
    ["components/header/health.ts", "data-tilt-chip"],
    ["components/PositionActions.tsx", "data-close-share"],
    ["components/PositionActions.tsx", "data-chase-exit"],
    ["components/PositionActions.tsx", "data-chase-fallback"],
  ];
  for (const [file, word] of wanted) assert.ok(ui(file).includes(word), `${file} has ${word}`);
  // the one control that is the sandbox's own, and only its: it is on the strip of this site, not in the desk's sources
  assert.ok(read("src/demo/SandboxStrip.tsx").includes("Simulate a losing trade"), "the strip has the simulated losing trade");
  const deskSources = readdirSync(path.join(SITE, "../ui/src/components"), { recursive: true }).filter((name) => /\.tsx$/.test(name));
  for (const name of deskSources) assert.ok(!/Simulate a losing trade/.test(readFileSync(path.join(SITE, "../ui/src/components", name), "utf8")), `${name}: the sandbox's own control is not in the desk's components`);
});

test("the sandbox's desk has Setup as three steps with its unlock dialog, the order ticket's summary and one action, the tape's lines, the dossier's scale and the head-room in the top bar, and the sandbox answers the unlock in its own labelled way", () => {
  const ui = (file) => readFileSync(path.join(SITE, "../ui/src", file), "utf8");
  const wanted = [
    // Setup, Account & Mode: three steps, one main button, the dialog that unlocks mainnet LIVE
    ["setupSteps.ts", "export function wizardOf"],
    ["components/setup/AccountTab.tsx", "data-step-rail"],
    ["components/setup/WalletStep.tsx", "data-address-field"],
    ["components/setup/AgentStep.tsx", "data-agent-verified"],
    ["components/setup/LiveStep.tsx", "data-unlock-open"],
    ["components/setup/LiveStep.tsx", "data-live-kind"],
    // v1.2.3: the last check is the last step of the Connect Wallet window (wizard/LiveCheck.tsx, built from the dialog that was here), not a dialog of its own
    ["components/wizard/LiveCheck.tsx", "data-unlock-dialog"],
    ["components/wizard/LiveCheck.tsx", "data-unlock-confirm"],
    ["components/wizard/LiveCheck.tsx", "/api/live/unlock"],
    ["components/setup/AccountAdvanced.tsx", "data-account-advanced"],
    // the order ticket: groups, the summary, the one action
    ["components/TicketSummary.tsx", "data-ticket-summary"],
    ["components/TicketSummary.tsx", "data-ticket-group"],
    ["components/ChasePanel.tsx", "data-ticket-foot"],
    ["components/ChasePanel.tsx", "data-action-order"],
    ["ticket.ts", "export function feeLine"],
    // what the book, the chart's tag and the task card say of an order that follows the touch, and the 1-click chip
    ["chasing.ts", "CHASING BID"],
    ["components/ChasePanel.tsx", "data-chasing-tag"],
    ["components/MarketPanel.tsx", "data-one-click-chip"],
    ["components/BookSignals.tsx", "data-obi-bar"],
    // the X-Ray tape: a badge and a bar on each line; the dossier's liquidation scale
    ["xrayTape.ts", "Open long"],
    ["components/XrayPanel.tsx", "data-xray-heat"],
    ["components/XrayPanel.tsx", "data-xray-whales"],
    ["components/WalletDossier.tsx", "data-liq-scale"],
    ["components/WalletDossier.tsx", "data-dossier-flat"],
    // the top bar's head-room, apart from the lock
    ["components/header/health.ts", "data-tilt-room"],
    ["components/header/health.ts", "data-tilt-chip"],
    // the palette's commands
    ["commands.ts", 'label: "Unlock Live Mode"'],
    ["commands.ts", "Lock to Paper"],
    ["commands.ts", 'label: "Switch Account"'],
    ["commands.ts", 'label: "Flatten All"'],
    ["commands.ts", 'label: "Reset chart scale"'],
    ["tilt.ts", `TILT_TOGGLE_LABEL = "Toggle Tilt Guard"`],
    // the sandbox: it answers the unlock and the lock, looks an address up, and refuses what only the desk can do, in plain words
    ["demo/sim.ts", 'case "/api/live/unlock"'],
    ["demo/sim.ts", 'case "/api/live/lock"'],
    ["demo/sim.ts", 'case "/api/accounts/preview"'],
    ["demo/sim.ts", "opening the config folder: the browser sandbox has no config folder"],
  ];
  for (const [file, word] of wanted) assert.ok(ui(file).includes(word), `${file} has ${word}`);
  // the LIVE that the sandbox reaches is said to be simulated, in the top bar, in the step, in the dialog and on the agent's line; the real one is not
  assert.equal(chipText("live", "mainnet", true), "Live · simulated");
  assert.equal(chipText("live", "mainnet"), "Live · mainnet", "and the desk's own LIVE is not");
  assert.equal(chipText("paper", "mainnet", true), "Paper");
  for (const [file, words] of [
    ["components/setup/LiveStep.tsx", "Simulated Live: the sandbox walks the real steps and sends nothing to an exchange."],
    ["components/wizard/LiveCheck.tsx", "Sandbox: this walks the real steps on a simulated desk. Nothing is written to a config and nothing is sent anywhere."],
    ["components/setup/AgentStep.tsx", "Simulated: the sandbox signs nothing and keeps no key."],
    ["components/WalletDossier.tsx", "Nothing on this card is a real account: the sandbox makes it up from the address"],
  ]) assert.ok(ui(file).includes(words), `${file} says: ${words}`);
  // the three steps and the way back are the desk's own words, which the product page quotes
  assert.deepEqual(Object.values(STEP_TITLES), ["Wallet", "Trade-only agent", "Go live"]);
  assert.equal(mainLabel("lock", { network: "mainnet" }, "none"), "Lock to Paper");
  assert.equal(mainLabel("unlock", { network: "mainnet" }, "none"), "Unlock & go live on mainnet");
  // the last step wants two ticks and the word LIVE, as the page says
  const dialog = ui("components/wizard/LiveCheck.tsx");
  assert.equal(stringConstant(dialog, "UNLOCK_WORD"), "LIVE");
  assert.equal([...dialog.match(/UNLOCK_TICKS = \[([^\]]*)\]/s)[1].matchAll(/"[^"]+"/g)].length, 2, "two ticks");
  // none of the new screens reaches the network by itself: every request is the store's, which the sandbox answers in the page
  const raw = /\bfetch\(|XMLHttpRequest|sendBeacon|new WebSocket|EventSource|\bimportScripts\b/;
  for (const file of ["components/setup/AccountTab.tsx", "components/setup/AccountAdvanced.tsx", "components/setup/AgentStep.tsx", "components/setup/LiveStep.tsx", "components/wizard/LiveCheck.tsx", "components/setup/WalletStep.tsx", "components/TicketSummary.tsx", "components/BookSignals.tsx", "components/XrayPanel.tsx", "components/WalletDossier.tsx", "ticket.ts", "chasing.ts", "xrayTape.ts", "dossier.ts"]) assert.ok(!raw.test(ui(file)), `${file} makes no request of its own`);
});

test("the product page tells the new screens as built: Setup's three steps and the unlock dialog, the palette's commands, the X-Ray tape's lines, the dossier's scale and the head-room before a lock", () => {
  // JSX text as the page reads it: one space between words, the explicit spaces of the markup as spaces
  const cards = read("src/components/Capabilities.tsx").replace(/\{" "\}/g, " ").replace(/\s+/g, " ");
  const said = [
    // Setup, Account & Mode
    `Account &amp; Mode is three steps, ${STEP_TITLES.wallet}, ${STEP_TITLES.agent} and ${STEP_TITLES.live}, each with one status and the page with one main button: the next thing to do.`,
    "Your wallet gives the address on a page in your browser, or you paste it; either way you see what is available on the account before it is saved.",
    "Mainnet Live is unlocked on the page: the last step of the Connect wallet window shows the account, its balance and the limits in force, and wants two ticks and the word <N>LIVE</N>.",
    `There is no file to edit and no restart, and ${mainLabel("lock", { network: "mainnet" }, "none")} closes the lock again in one click.`,
    // the palette
    `Unlock Live Mode (it opens that last step and sends nothing itself), ${mainLabel("lock", { network: "mainnet" }, "none")}, Switch Account, ${TILT_TOGGLE_LABEL} and Flatten All are commands too.`,
    // the X-Ray tape and the dossier
    "Each print is one line: a badge for what the account did, its size with a bar against the largest on the tape, and size chips with a whales-only switch that the desk remembers.",
    "X-Ray tape: the large taker orders with the account behind each, and what it did with its position (open, add, close, flip, liquidation), marked",
    `on a scale from the liquidation price to the entry that turns amber under <N>${LIQ_AMBER_PCT}%</N> and red under <N>${LIQ_RED_PCT}%</N>`,
    // the head-room before a lock
    `The room that is left (the day&rsquo;s loss against its limit and the losing streak against its count) is always a row of the Desk Health &amp; Guardrails popover, behind the three dots of the top bar. It comes into the top bar as a chip only when it needs the eye, amber from <N>${Math.round(ROOM_AMBER * 100)}%</N> and red from <N>${Math.round(ROOM_ASK * 100)}%</N>.`,
  ];
  for (const words of said) assert.ok(cards.includes(words), `the feature list says "${words}"`);
  // what the tape's badge can say is what the page lists: open, add, close, flip and liquidation
  for (const word of ["Open long", "Add short", "Close", "Flip", "Liq"]) assert.ok(ACTION_WORDS.includes(word), `the tape has a badge for ${word}`);
  // the palette's commands are in the desk's table, under the words the page uses
  const commands = readFileSync(path.join(SITE, "../ui/src/commands.ts"), "utf8");
  for (const label of ["Unlock Live Mode", "Switch Account", "Flatten All"]) assert.ok(commands.includes(`label: "${label}"`), `the palette has ${label}`);
  // no claim of a result, a fill or a live trade in what the new sentences say
  const text = cards.slice(cards.indexOf("const CARDS"), cards.indexOf("export function Capabilities"));
  assert.ok(!/guaranteed|will fill|always fills|better than|faster than|outperform|best-in-class/i.test(text), "no superlative and no promise of a fill");
});

test("the sandbox walk of the audit covers each part of the rebuilt desk, and the audit counts it", () => {
  const walk = read("tests/desk-walk.mjs");
  for (const step of ["chart navigation", "trading on the chart", "partial closes and Chase Exit", "the order ticket", "Tilt Guard", "the command palette", "the workspace", "Setup", "the Setup wizard", "the Whale Dossier"]) assert.ok(walk.includes(`step("${step}"`), `the walk has a step: ${step}`);
  // what each step drives, by the controls it names
  for (const needle of ["[data-chart-hint]", "scaleButton(desk, \"fit\")", "modClick", "after fees", "[data-chase-exit]", "[data-close-share=", "[data-tilt-choice=\"hard\"]", "[data-simulate-loss]", "[data-tilt-chip]", "chart:tf:4h", "setup:tab:hotkeys", "workspace:apply:Clean", "[data-ws-divider]", "maximise", "[data-add-panel]", "[data-ws-save-name]", "[data-setup-search]", "[data-hotkey-record]", "[data-dossier-simulated]", "/api/ladder/move", "/api/orders/move"]) assert.ok(walk.includes(needle), `the walk drives ${needle}`);
  // the new screens: the ticket's summary and its one action, the one-click chip, the head-room, the palette's commands, the wizard on the preset account and the lockdown modal where a wallet or LIVE was asked for, the VIP Fee Tier card, the tape's lines and the dossier's scale
  for (const needle of ["[data-ticket-summary]", "maker-start", "/api/chase/start", "[data-one-click-chip]", "[data-chasing-tag=", "[data-tilt-room]", "tilt-toggle", "flatten-all", "go-live", "lock-paper", "[data-address-field]", "[data-demo-lock", "[data-fee-tier-card]", "Simulated account", "Download KERF", "/api/live/unlock", "/api/session", "[data-xray-heat]", "[data-xray-whales]", "[data-liq-scale]"]) assert.ok(walk.includes(needle), `the walk drives ${needle}`);
  // the sandbox never goes LIVE: the walk asserts the mode stays PAPER and no switch is sent, and it no longer walks the unlock dialog
  assert.ok(!walk.includes("[data-unlock-confirm]"), "the walk no longer confirms an unlock in the sandbox");
  const audit = read("tests/site-audit.test.mjs");
  assert.ok(audit.includes("walkTheDesk(page, host.origin)"), "the audit runs the walk");
  assert.ok(audit.includes("WALK_ADDRESS"), "and counts its requests, violations and console errors with the others");
});

test("the product page tells what the desk does now, as built: the chart, the workspace, Setup and the hotkeys, the Whale Dossier, the Tilt Guard, the partial closes and Chase Exit", () => {
  const cards = read("src/components/Capabilities.tsx").replace(/\s+/g, " ");
  const said = [
    // the chart moved and traded on
    "drag it to pan time and price together", "scroll the wheel to zoom around the bar under the cursor", "drag either axis to scale it", "double-click for Auto", "A scale bar in the corner has Auto, Fit, Reset and Lock",
    "<N>Shift+Click</N> places a limit at the clicked price", "a plate follows it with the price, the size, the distance from the last price and, for a stop or a take-profit, the P&amp;L it would realize after fees",
    // the workspace
    "put any panel anywhere", "join another panel as a tab", "maximise a panel", "pop it out into a window of its own", "as many saved layouts as you like (Save layout as), exported and imported as JSON files",
    // Setup, the hotkeys, the palette
    "Setup has five tabs", "a search that finds a control by what it does", "Basic / All settings", "rebindable hotkeys", "is shown on both rows and is not saved until you choose Replace", "an action that sends an order cannot sit on a bare letter",
    "opens a command palette over everything",
    // the dossier
    "Whale Dossier", "the exchange&rsquo;s own liquidation price (<N>liquidationPx</N>, as of the last read) and how far it is from the mark", "within a request budget", "an alert on the wallet&rsquo;s next trade", "Mirror and Fade", "only with 1-click unlocked",
    // the guard and the closes
    "Tilt Guard: a daily loss limit", "a cooldown after a losing streak", "a cap on the size of the next entry after a loss", "It never stands in the way of closing", "It is off by default", "a hard lock cannot be lifted from the desk until it ends",
    "One-click closes, at market and reduce-only", "on a position&rsquo;s row in the positions table", "behind the row&rsquo;s three dots", "Chase Exit: a reduce-only Smart Maker that follows the best bid or ask", "pays no taker fee and never goes to market", "it makes no promise of a fill",
  ];
  for (const words of said) assert.ok(cards.includes(words), `the feature list says "${words}"`);
  // the numbers on the page are the desk's own: the timeframes of the chart and the count of the hotkeys
  assert.deepEqual(INTERVALS, ["1m", "5m", "15m", "30m", "1h", "4h", "1d"]);
  assert.ok(cards.includes("Seven timeframes, <N>1m</N> to <N>1d</N>, on the keys <N>1</N> to <N>7</N>"), "seven timeframes, 1m to 1d, on the keys 1 to 7");
  assert.equal(ACTIONS.length, 82, "the desk's catalogue has 82 actions");
  assert.ok(cards.includes(`<N>${ACTIONS.length}</N> rebindable hotkeys`), "the page counts the hotkeys the desk has");
  // no claim the build does not keep: no promise of a fill, no result, no other product named as worse
  const text = cards.slice(cards.indexOf("const CARDS"), cards.indexOf("export function Capabilities"));
  assert.ok(!/guaranteed fill|will fill|always fills|better than|faster than|beats\b|outperform|best-in-class|the fastest/i.test(text), "no superlative and no promise of a fill");
  assert.ok(/no promise of a fill/.test(text), "and Chase Exit says it may not fill");
  // the quick start points at the keys that open the palette and Setup, and says the guard is off until it is switched on
  const start = read("src/components/QuickStart.tsx").replace(/\s+/g, " ");
  assert.ok(start.includes("<Code>Ctrl+K</Code> opens the command palette") && start.includes("<Code>Ctrl+,</Code> opens Setup"), "the quick start names the palette and Setup keys");
  assert.ok(ACTIONS.find((action) => action.id === "palette").default === "Ctrl+K" && ACTIONS.find((action) => action.id === "open_setup").default === "Ctrl+,", "and they are the desk's default keys");
  assert.ok(start.includes("the Tilt Guard is off until you turn it on"), "the Tilt Guard is off until it is turned on");
  // the screenshots were taken again on this build (website/README.md says how): no note of an earlier build beside them
  assert.ok(!/captured before/.test(read("src/components/Hero.tsx")), "no note of stale screenshots");
  assert.ok(read("README.md").includes("captured on 2026-12-24"), "the capture date of the screenshots is in the README");
  // the status of the release is written for one version and names it itself: put together from the VERSION constant it said of
  // v1.2.2 what had been true of v1.2.1, so a new version has to rewrite it. The record of the mainnet runs is in the repository's docs/verification.md.
  const config = read("src/config.ts");
  const declared = config.split("\n").find((line) => line.startsWith("export const RELEASE_STATUS = ")) ?? "";
  assert.ok(declared.length > 0 && !declared.includes("${"), "the status is a plain string with no constant inside");
  assert.ok(RELEASE_STATUS.startsWith(`${VERSION} `), `the status is about ${VERSION}: "${RELEASE_STATUS.slice(0, 40)}..."`);
  // the block that holds it is headed by what it is, a short status, not by a promise of what was run
  assert.ok(start.includes("</span> Release status </summary>"), "the block is headed Release status");
  // the two savings rows say which fee tier their rates are of
  const economics = read("src/components/Economics.tsx");
  assert.ok(economics.includes(`label: "Maker fill of a Passive TWAP or a bot's Smart Maker vs taker on Hyperliquid directly, HIP-3 growth mode, base fee tier",`), "HIP-3 growth mode: the base fee tier");
  assert.ok(economics.includes(`label: "Maker fill of a Passive TWAP or a bot's Smart Maker vs taker on Hyperliquid directly, standard perps, base fee tier",`), "standard perps: the base fee tier");
});

test("the GitHub organisation reads kerfdesk everywhere in ui/ and website/ (the BroadcastChannel kerf-desk-form is a channel, not an organisation)", () => {
  const roots = ["../ui/src", "../ui/tests", "src", "tests", "demo", "public"].map((folder) => path.join(SITE, folder));
  const files = [path.join(SITE, "README.md"), path.join(SITE, "index.html"), path.join(SITE, "../ui/package.json"), path.join(SITE, "../ui/index.html"), path.join(SITE, "../ui/sandbox.html"), path.join(SITE, "package.json")];
  const walkFolder = (folder) =>
    existsSync(folder)
      ? readdirSync(folder, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? walkFolder(path.join(folder, entry.name)) : /\.(ts|tsx|mjs|css|html|json|md|svg|txt)$/.test(entry.name) ? [path.join(folder, entry.name)] : []))
      : [];
  const offenders = [];
  for (const file of [...roots.flatMap(walkFolder), ...files.filter(existsSync)]) {
    const text = readFileSync(file, "utf8").replace(/kerf-desk-form/g, "");
    if (/kerf-desk\//.test(text) || /github\.com\/(?!kerfdesk\b)[\w.-]*kerf/i.test(text)) offenders.push(path.relative(SITE, file));
  }
  assert.deepEqual(offenders, [], "an organisation other than kerfdesk");
  assert.equal(GITHUB_REPO_URL, "https://github.com/kerfdesk/kerf");
});
