// (the screen audit of 1.3.0, U-5) Every way to open a position passes one guard. The page's requests and the core's routes are read here from their
// sources, and each has to be named: an entry (ENTRY_ROUTES of src/pressGuard.ts, asked by `post` before it sends) or one of the others below. A new
// route that is in neither fails, and so does an entry sent around `post`.
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import { ENTRY_ROUTES, isEntryRoute } from "../src/pressGuard.ts";

/** What changes something and opens nothing by itself. Before a line is added here: can the request open a position, or start what will? Then it is an entry. */
const OTHERS = `
  # reads, previews, estimates
  /api/accounts/discover /api/accounts/overview /api/accounts/preview /api/carry/preview /api/copy/preview /api/cost/estimate /api/entry/preview /api/impact
  /api/ladder/preview /api/order/plan /api/pairs/stats /api/positions/stress /api/size-pct /api/twap/preview /api/script/backtest /api/script/bars /api/script/run
  /api/candles/watch /api/pairs/watch /api/radar/view /api/venues /api/xray/dossier /api/diagnostics /api/markets/refresh
  # takes off, closes, only reduces, protects
  /api/bots/cancel /api/bots/pause /api/bots/:id/stop /api/cancel-all /api/cancel-market /api/chase/cancel /api/copy/align /api/copy/flatten-all /api/copy/stop
  /api/dismiss /api/entry/cancel /api/flatten-all /api/flatten/force /api/iceberg/cancel /api/ladder/cancel /api/ladder/pull /api/oneclick/cancel-level
  /api/orders/cancel /api/orders/cancel-last /api/pairs/close /api/positions/breakeven /api/positions/bulk /api/positions/chase-close /api/positions/chase-exit
  /api/positions/close /api/positions/flatten /api/positions/protect /api/positions/stop /api/proposals/:id/reject /api/script/strategy/stop /api/twap/cancel
  /api/rules/pause /api/rules/remove /api/guard/drill /api/guard/oracle-stop
  # moves an order that rests already
  /api/entry/move /api/ladder/move /api/orders/move
  # settings; those that let something trade later (a rule, a bot, the 1-click lock) say the same thing twice when they are sent twice, or are an ActionButton's
  /api/accounts/remove /api/accounts/save /api/accounts/select /api/alerts /api/alerts/remove /api/bots /api/bots/:id /api/bots/:id/checklist/reset /api/bots/:id/name
  /api/bots/:id/options /api/bots/:id/resume /api/bots/:id/token /api/bots/:id/world /api/bots/resume /api/copy/config /api/copy/followers/add /api/crash-mode
  /api/dms /api/extensions/config /api/extensions/module /api/extensions/reload /api/extensions/rotate-hook-secret /api/extensions/rotate-token
  /api/extensions/self-test /api/extensions/status /api/flatten/config /api/guard/config /api/guard/profile /api/guard/watch /api/guard/weekend
  /api/keep-awake /api/leverage /api/live/lock /api/live/unlock /api/mcp/config /api/mcp/rotate-token /api/mcp/token /api/oneclick/arm /api/prefs
  /api/priority/allow /api/proposals/settings /api/read-endpoints /api/read-endpoints/test /api/record/size /api/reference-feeds /api/referral/apply
  /api/risk /api/rules/enable /api/rules/save /api/scripts/remove /api/scripts/save /api/select /api/session /api/tilt/config
  /api/top-traders/config /api/top-traders/switch /api/ui/takeover /api/xray/alert-next /api/xray/config /api/xray/watch
  # the desk itself: windows, layouts, looks, records, the first run
  /api/config/open-folder /api/demo /api/desks/stop /api/drill/reconnect /api/import /api/import/remove /api/l2/open-folder
  /api/l2/record/start /api/l2/record/stop /api/l2/recordings/delete /api/l2/replay/cancel /api/l2/replay/start /api/layouts/remove /api/layouts/rename
  /api/layouts/save /api/look-proposals/:id/apply /api/look-proposals/:id/undo /api/onboarding/account /api/onboarding/agent /api/onboarding/builder
  /api/onboarding/check /api/onboarding/connect-link /api/onboarding/submit /api/onboarding/typed-data /api/proposals/simulate /api/quit /api/theme
  /api/theme/background /api/theme/file /api/ticket/open /api/window/browser /api/window/notifications /api/window/notifications/test /api/window/show
  # the tunnel to the person's own server: an ssh of this computer starts or ends and the browser opens that desk; nothing is sent to an exchange
  /api/remote/connect /api/remote/disconnect /api/remote/open /api/remote/trust
`;
const others = new Set(OTHERS.split("\n").filter((line) => !line.trim().startsWith("#")).flatMap((line) => line.trim().split(/\s+/)).filter(Boolean));

const SRC = new URL("../src/", import.meta.url);
const CORE = new URL("../../crates/kerf/src/", import.meta.url);

/** The page's sources by their path under src/, without the simulated core of the demo (it answers these routes). */
function sources(folder = "") {
  return readdirSync(new URL(folder || ".", SRC), { withFileTypes: true }).flatMap((e) => {
    if (e.isDirectory()) return e.name === "demo" ? [] : sources(`${folder}${e.name}/`);
    return /\.tsx?$/.test(e.name) ? [[folder + e.name, readFileSync(new URL(folder + e.name, SRC), "utf8")]] : [];
  });
}
/** Without its comments: they name routes too. */
const code = (text) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
const page = sources().map(([file, text]) => [file, code(text)]);
/** Without its test modules: a server they start in the place of the exchange has routes too. */
const shipped = (rust) => rust.replace(/^#\[cfg\(test\)\]\r?\nmod \w+ \{[\s\S]*?^\}/gm, "");
const plain = (route) => route.split("?")[0].replace(/\$\{(?:[^{}]|\{[^}]*\})*\}/g, ":id");

test("every request of the page that changes something is an entry or one of the others", () => {
  const unknown = [];
  let seen = 0;
  for (const [file, text] of page) {
    for (const [, route] of text.matchAll(/\b(?:post|postFile|del|send)(?:<[^()]*>)?\(\s*(?:"(?!GET)[A-Z]+",\s*)?["`](\/api\/[^"`]+)["`]/g)) {
      seen += 1;
      if (!isEntryRoute(plain(route)) && !others.has(plain(route))) unknown.push(`${file}: ${route}`);
    }
  }
  assert.ok(seen > 150, `the page's requests are found (${seen})`);
  assert.deepEqual(unknown, [], "an entry goes to ENTRY_ROUTES (src/pressGuard.ts); anything else is named above");
});

test("every route of the core that changes something is an entry or one of the others", { skip: !existsSync(CORE) && "no sources of the core here" }, () => {
  const unknown = [];
  const routes = new Set();
  for (const file of readdirSync(CORE).filter((name) => name.endsWith(".rs") && !/test|mock/.test(name))) {
    for (const [, route, handlers] of shipped(readFileSync(new URL(file, CORE), "utf8")).matchAll(/\.route\(\s*"([^"]+)",\s*([\s\S]*?)\)\s*(?=\.|;|\n)/g)) {
      // what programs call (their own tokens, no screen) has no press to repeat
      if (!/\b(?:post|put|delete)\(/.test(handlers) || /^\/(?:hl|api\/ext\/v1|api\/hook)\//.test(route)) continue;
      routes.add(route);
      if (!isEntryRoute(route) && !others.has(route)) unknown.push(`${file}: ${route}`);
    }
  }
  assert.ok(routes.size > 120, `the core's routes are found (${routes.size})`);
  assert.deepEqual(unknown, []);
  assert.deepEqual(ENTRY_ROUTES.filter((route) => !routes.has(route)), [], "an entry the core does not have");
  assert.deepEqual(ENTRY_ROUTES.filter((route) => others.has(route)), []);
});

test("an entry leaves the page through post, and post asks the guard first", () => {
  // the one entry whose route is chosen before it is sent: RiskBoxPanel's placeBox posts `order.path`
  const chosen = { "riskBox.ts": 4 };
  const around = [];
  const found = new Set();
  for (const [file, text] of page) {
    if (file === "pressGuard.ts") continue;
    // the list of what waits for the page's number (STARTS_TRADING): names, and it sends nothing itself
    if (file === "sessions.ts") {
      assert.doesNotMatch(text, /\b(?:post|postFile|del|send|fetch)\s*(?:<[^()]*>)?\(/, "sessions.ts sends nothing");
      continue;
    }
    let named = 0;
    for (const m of text.matchAll(/["`](\/api\/[^"`]+)["`]/g)) {
      const route = plain(m[1]);
      if (!isEntryRoute(route)) continue;
      found.add(route.includes(":id") ? "/api/proposals/:id/confirm" : route);
      if (/(?:\bpost(?:<(?:[^<>]|<[^<>]*>)*>)?\(\s*|=== )$/.test(text.slice(0, m.index))) continue;
      // the bots' routes answer in their own JSON and leave through `send` of botsDeskApi.ts, which asks the guard as `post` does (below)
      if (file === "botsDeskApi.ts" && /\bsend<\w+>\("POST", $/.test(text.slice(0, m.index))) continue;
      named += 1;
      if (!(file in chosen)) around.push(`${file}: ${route}`);
    }
    if (file in chosen) assert.equal(named, chosen[file], `${file} names its routes in as many places as before`);
  }
  assert.deepEqual(around, []);
  assert.deepEqual([...found].sort(), [...ENTRY_ROUTES], "each entry of the list has its place on the page");
  assert.match(page.find(([file]) => file === "components/RiskBoxPanel.tsx")[1], /await post<[^(]*>\(order\.path, order\.body, undefined, by\)/);
  // what talks to the core beside `post`: none of them names an entry (above), and nothing new does it unseen
  const doors = page.filter(([, text]) => /\brawRequest\(|\btransport\.fetch\(|(?<![.\w])fetch\(/.test(text)).map(([file]) => file);
  assert.deepEqual(doors.sort(), ["botClient.ts", "botsDeskApi.ts", "components/McpInspector.tsx", "store.ts"]);
  const store = page.find(([file]) => file === "store.ts")[1];
  const body = store.slice(store.indexOf("export function post<"));
  const asks = body.indexOf("admitEntry(path, body,");
  assert.ok(asks > 0 && body.indexOf("return Promise.reject(new RepeatedPress())") > asks && body.indexOf("request<T>(") > body.indexOf("RepeatedPress"), "asked before it is sent");
  // the bots' door: every POST of it to an entry asks the same guard before it is sent, and a repeat is not sent
  const bots = page.find(([file]) => file === "botsDeskApi.ts")[1];
  const send = bots.slice(bots.indexOf("async function send<"), bots.indexOf("export const botsApi"));
  const guard = send.indexOf('method === "POST" && isEntryRoute(path) ? admitEntry(path, body)');
  assert.ok(guard > 0 && send.indexOf("throw new RepeatedPress()") > guard && send.indexOf("rawRequest(path, init)") > send.indexOf("RepeatedPress"), "the bots' door asks before it sends");
});
