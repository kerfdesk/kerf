// The website's sandbox against the desk it stands in for: every route of the desk's local API
// (crates/kerf/src/api.rs and ext_api.rs::ui_router) is in a table of what the sandbox does with
// it, and the main action of every feature is driven through the simulated core and checked for
// the shape of the answer the core gives (docs/api-spec.md section 9, the handlers in crates/).
// Then the page itself is walked in a headless browser: each feature's main action, no console
// error. Run: npm test. The walk needs Chrome, Chromium or Edge and is skipped without one.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { DemoDesk } from "../src/demo/sim.ts";
import { loadScriptEngineSync } from "../src/demo/scriptEngine.ts";
import { parseReplay } from "../src/replay.ts";
import { findBrowser, launch, serve } from "./browser.mjs";

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const NOW = 1_795_800_000_000;

// ---------------------------------------------------------------------------------------------
// the desk, and a way to say what an answer looks like

/** every route (and method) the tests below sent to a simulated core: the last test checks the table against it */
const driven = new Set();

function desk(seed = 7, warmupTicks = 400) {
  const sim = new DemoDesk({ seed, now: NOW, warmupTicks });
  const messages = [];
  sim.attach((message) => messages.push(message));
  const answer = (method, route, body = {}, raw) => {
    // a route with a number in its path is the one route of the table (`/api/proposals/:id/confirm`)
    driven.add(`${method} ${route.split("?")[0].replace(/^(\/api\/proposals)\/[^/]+\/(confirm|reject)$/, "$1/:id/$2").replace(/^(\/api\/look-proposals)\/[^/]+(\/(?:apply|undo))?$/, "$1/:id$2")}`);
    return sim.request(method, route, body, raw);
  };
  const ok = (route, body = {}) => {
    const given = answer("POST", route, body);
    assert.equal(given.body.ok, true, `${route} ${JSON.stringify(body)}: ${given.body.error}`);
    assert.equal(given.status, 200, route);
    return given.body.data;
  };
  const read = (route) => {
    const given = answer("GET", route);
    assert.equal(given.body.ok, true, `${route}: ${given.body.error}`);
    return given.body.data;
  };
  /** the message of a refusal, in the core's envelope: a 400 with `ok: false` and a plain string */
  const refused = (route, body = {}, status = 400) => {
    const given = answer("POST", route, body);
    assert.equal(given.body.ok, false, `${route} ${JSON.stringify(body)} should have been refused`);
    assert.equal(given.status, status, route);
    assert.equal(typeof given.body.error, "string", route);
    return given.body.error;
  };
  const run = (ticks) => {
    for (let i = 0; i < ticks; i += 1) sim.tick();
  };
  /** the simulated underlying of a market moves by `factor`; the next ticks follow it */
  const jump = (coin, factor) => {
    sim.groups.get(sim.byCoin.get(coin).group).u *= factor;
  };
  /** a position of about `usd` on a market, filled by a Smart Maker */
  const open = (coin, isBuy, usd) => {
    ok("/api/chase/start", { coin, is_buy: isBuy, usd, offset_ticks: -1, max_chase_bps: 500, zero_overfill: true });
    for (let i = 0; i < 2400; i += 1) {
      sim.tick();
      if (sim.state().chases.every((c) => c.outcome)) break;
    }
    const position = sim.state().positions.find((p) => p.coin === coin);
    assert.ok(position, `no position on ${coin}`);
    return position;
  };
  const mark = (coin) => sim.byCoin.get(coin).mid;
  return { sim, messages, answer, ok, read, refused, run, jump, open, mark };
}

const N = "number";
const S = "string";
const B = "boolean";
const ANY = Symbol("any");
const nullable = (template) => ({ nullable: template });
const oneOf = (...values) => (value) => values.includes(value);

/** `value` has what `template` names, nothing else is asked of it: a key is there and has its type; `[t]` is a list whose every item is a `t` */
function shaped(value, template, where = "$") {
  if (template === ANY) return;
  if (template === N) return assert.ok(typeof value === "number" && Number.isFinite(value), `${where} is ${JSON.stringify(value)}, not a number`);
  if (template === S) return assert.equal(typeof value, "string", `${where} is ${JSON.stringify(value)}, not a string`);
  if (template === B) return assert.equal(typeof value, "boolean", `${where} is ${JSON.stringify(value)}, not a boolean`);
  if (template === null) return assert.equal(value, null, `${where} is ${JSON.stringify(value)}, not null`);
  if (typeof template === "function") return assert.ok(template(value), `${where} is ${JSON.stringify(value)}`);
  if (template && template.nullable !== undefined) return value === null ? undefined : shaped(value, template.nullable, where);
  if (Array.isArray(template)) {
    assert.ok(Array.isArray(value), `${where} is not a list`);
    return value.forEach((item, i) => shaped(item, template[0], `${where}[${i}]`));
  }
  assert.ok(value !== null && typeof value === "object" && !Array.isArray(value), `${where} is not an object`);
  for (const [key, inner] of Object.entries(template)) {
    assert.ok(key in value, `${where}.${key} is missing (has ${Object.keys(value).join(", ")})`);
    shaped(value[key], inner, `${where}.${key}`);
  }
}

/** an answer that is exactly these keys */
const keysOf = (value, keys, where = "answer") => assert.deepEqual(Object.keys(value).sort(), [...keys].sort(), `${where}: its keys`);

const COVERAGE = { intervals: [[N, N]], first_ms: nullable(N) };

// ---------------------------------------------------------------------------------------------
// the table: every route of the desk's local API and what the sandbox does with it
//
//   simulated  the sandbox answers it with simulated behaviour, in the core's envelope and shapes
//   refused    the page uses it and the sandbox refuses it in the core's envelope, saying why: it
//              needs the real desk (a wallet, a config file, a window of its own, a local server)
//   link       a download link of the page: the page builds the file itself (ui/src/demo/install.ts)
//   socket     the page's WebSocket: the page talks to an in-page core instead
//   unused     the page never sends it; it is for a second launch of the desk. `simulated: true`
//              says that the sandbox answers it all the same

const MATRIX = {
  "GET /ws": { kind: "socket" },
  "GET /api/health": { kind: "simulated", note: "a page whose socket was refused asks it whether a KERF runs (ui/src/signIn.ts); the core answers it outside its envelope, and so does the sandbox" },
  "GET /api/ui/sessions": { kind: "unused", simulated: false, why: "the page learns the open windows from the ui_sessions push of its socket" },
  "POST /api/copy/align": { kind: "refused", why: /^aligning a follower: the sandbox never has a group direction desync/ },
  "POST /api/quit": { kind: "simulated" },
  "POST /api/window/show": { kind: "unused", simulated: true, why: "a second launch brings the desk's own window forward" },
  "GET /api/layouts": { kind: "simulated" },
  "GET /api/prefs": { kind: "simulated" },
  "POST /api/prefs": { kind: "simulated" },
  "POST /api/layouts/save": { kind: "simulated" },
  "POST /api/layouts/rename": { kind: "simulated" },
  "POST /api/layouts/remove": { kind: "simulated" },
  "POST /api/window/browser": { kind: "refused", why: /^the sandbox has no desk window to leave: it is this page/ },
  "POST /api/window/notifications": { kind: "simulated", note: "the choice is kept for the page and said in the hello; a browser tab sends no system notification" },
  "POST /api/window/notifications/test": { kind: "simulated", note: "answers as the core does for a desk with no window of its own: only the KERF window sends one" },
  "POST /api/markets/refresh": { kind: "simulated", note: "the sandbox lists a fixed set of markets: the read finds the same ones" },
  "POST /api/onboarding/check": { kind: "simulated", note: "the simulated account is approved once it is bound" },
  "POST /api/oneclick/arm": { kind: "simulated" },
  "POST /api/oneclick/order": { kind: "simulated" },
  "POST /api/order/limit": { kind: "simulated", note: "through the touch it fills whole at the touch: the sandbox's book has no depth of its own" },
  "POST /api/oneclick/cancel-level": { kind: "simulated" },
  "POST /api/accounts/save": { kind: "refused", why: /^saving an account: the sandbox has no config file/ },
  "POST /api/accounts/select": { kind: "refused", why: /^switching account: the sandbox has its one simulated paper account/ },
  "POST /api/accounts/remove": { kind: "refused", why: /^removing an account: the sandbox keeps no saved accounts/ },
  "POST /api/accounts/overview": { kind: "simulated" },
  "POST /api/accounts/discover": { kind: "simulated" },
  "POST /api/accounts/preview": { kind: "simulated", note: "any well-formed address is a master account with the simulated paper balance, labelled simulated" },
  "POST /api/config/open-folder": { kind: "refused", why: /^opening the config folder: the browser sandbox has no config folder/ },
  "POST /api/ui/takeover": { kind: "refused", why: /^taking control of the desk: the sandbox is one window/ },
  "POST /api/select": { kind: "simulated" },
  "POST /api/chase/start": { kind: "simulated" },
  "POST /api/chase/cancel": { kind: "simulated" },
  "POST /api/chase/take": { kind: "simulated", note: "what is left is taken at the simulated book, as the urgency's own take" },
  "POST /api/ladder/preview": { kind: "simulated" },
  "POST /api/ladder/start": { kind: "simulated" },
  "POST /api/ladder/pull": { kind: "simulated" },
  "POST /api/ladder/cancel": { kind: "simulated" },
  "POST /api/ladder/move": { kind: "simulated" },
  "POST /api/order/plan": { kind: "simulated" },
  "POST /api/iceberg/start": { kind: "simulated" },
  "POST /api/iceberg/cancel": { kind: "simulated" },
  "POST /api/positions/reverse": { kind: "simulated" },
  "POST /api/positions/chase-close": { kind: "simulated" },
  "POST /api/entry/start": { kind: "simulated" },
  "POST /api/entry/preview": { kind: "simulated" },
  "POST /api/entry/cancel": { kind: "simulated" },
  "POST /api/entry/move": { kind: "simulated" },
  "POST /api/radar/view": { kind: "simulated" },
  "POST /api/pairs/watch": { kind: "simulated" },
  "POST /api/risk": { kind: "simulated" },
  "POST /api/cancel-all": { kind: "simulated" },
  "POST /api/flatten-all": { kind: "simulated" },
  "GET /api/flatten/config": { kind: "simulated" },
  "GET /api/exec-log": { kind: "simulated" },
  "POST /api/flatten/config": { kind: "simulated" },
  "POST /api/flatten/force": { kind: "simulated" },
  "POST /api/pairs/start": { kind: "simulated" },
  "POST /api/pairs/stats": { kind: "simulated" },
  "POST /api/positions/bulk": { kind: "simulated" },
  "POST /api/positions/stress": { kind: "simulated" },
  "GET /api/record/status": { kind: "simulated" },
  "POST /api/record/size": { kind: "simulated" },
  "POST /api/alerts": { kind: "simulated" },
  "POST /api/alerts/remove": { kind: "simulated" },
  "GET /api/record/trades": { kind: "simulated" },
  "GET /api/record/books": { kind: "simulated" },
  "GET /api/record/flow": { kind: "simulated" },
  "GET /api/record/oi-profile": { kind: "simulated" },
  "POST /api/basket": { kind: "simulated" },
  "POST /api/pairs/close": { kind: "simulated" },
  "POST /api/carry/preview": { kind: "simulated" },
  "POST /api/dms": { kind: "simulated" },
  "POST /api/impact": { kind: "simulated" },
  "POST /api/cost/estimate": { kind: "unused", simulated: true, why: "the MCP tool estimate_cost and scripts ask it; the page's own fee line is worked out by the same module in the page (src/cost.ts)" },
  "GET /api/cost/fill": { kind: "unused", simulated: true, why: "the MCP tool explain_fill asks it; the sandbox keeps no mid of the send, so that part of its answer is null" },
  "POST /api/ticket/open": { kind: "simulated", note: "answers the mid now; the core keeps it for the fills of the ticket's order" },
  "POST /api/guard/oracle-stop": { kind: "simulated" },
  "POST /api/guard/config": { kind: "simulated" },
  "POST /api/guard/profile": { kind: "simulated" },
  "POST /api/guard/weekend": { kind: "simulated" },
  "POST /api/guard/watch": { kind: "simulated" },
  "POST /api/guard/drill": { kind: "simulated" },
  "POST /api/orders/cancel": { kind: "simulated" },
  "POST /api/positions/flatten": { kind: "unused", simulated: true, why: "the page closes with /api/positions/close, 100%, and flattens everything with /api/flatten-all" },
  "POST /api/positions/close": { kind: "simulated" },
  "POST /api/order/market": { kind: "simulated", note: "an IOC through the touch within the slippage cap: the sandbox fills it at the touch at once" },
  "POST /api/orders/cancel-last": { kind: "simulated" },
  "POST /api/positions/chase-exit": { kind: "simulated" },
  "POST /api/positions/stop": { kind: "simulated" },
  "POST /api/dismiss": { kind: "simulated" },
  "POST /api/session": { kind: "simulated", note: "PAPER is where the sandbox is; LIVE and another network are refused in plain words" },
  "POST /api/live/unlock": { kind: "simulated", note: "opens the simulated mainnet lock and, with go_live, the simulated desk says LIVE: nothing is written, nothing is sent" },
  "POST /api/live/lock": { kind: "simulated", note: "closes the simulated lock; a simulated LIVE desk comes back in PAPER" },
  "POST /api/onboarding/account": { kind: "simulated", note: "binds an address as a simulated account: nothing is signed" },
  "POST /api/onboarding/agent": { kind: "simulated", note: "the simulated account's agent key: nothing is generated" },
  "POST /api/onboarding/connect-link": { kind: "refused", why: /^connecting a wallet: the sandbox has no wallet and no system browser to open a link in/ },
  "GET /connect-wallet": { kind: "unused", simulated: false, why: "the desk opens it in the system browser with a one-time token; the sandbox has no system browser and no token" },
  "GET /api/desks": { kind: "simulated" },
  "POST /api/desks/start": { kind: "simulated" },
  "POST /api/desks/stop": { kind: "simulated" },
  "GET /api/copy": { kind: "simulated" },
  "POST /api/copy/config": { kind: "simulated" },
  "POST /api/copy/start": { kind: "simulated" },
  "POST /api/copy/stop": { kind: "simulated" },
  "POST /api/copy/preview": { kind: "simulated", note: "each simulated follower's order is made by the very rule of a follower's desk (planCopyOrder), nothing is sent" },
  "POST /api/copy/flatten-all": { kind: "simulated", note: "the group is the leader and the followers of the copy; the report says what each simulated desk did" },
  "GET /api/l2/status": { kind: "simulated" },
  "GET /api/l2/recordings": { kind: "simulated", note: "a folder with one whole simulated recording in it; a recording runs on the simulated clock" },
  "POST /api/l2/record/start": { kind: "simulated" },
  "POST /api/l2/record/stop": { kind: "simulated" },
  "POST /api/l2/recordings/delete": { kind: "simulated" },
  "POST /api/l2/open-folder": { kind: "simulated", note: "answers the folder's path; the sandbox opens no window" },
  "POST /api/l2/replay/start": { kind: "simulated", note: "a replay whose numbers are made from its settings: the same every time" },
  "GET /api/l2/replay": { kind: "simulated" },
  "POST /api/l2/replay/cancel": { kind: "simulated" },
  "POST /api/onboarding/typed-data": { kind: "refused", why: /^approvals: the sandbox has no wallet to sign them in/ },
  "POST /api/onboarding/submit": { kind: "refused", why: /^approvals: the sandbox has no wallet to sign them in/ },
  "POST /api/onboarding/builder": { kind: "refused", why: /not available in the sandbox/, note: "a developer build's route: a release build has none" },
  "POST /api/diagnostics": { kind: "simulated" },
  "POST /api/drill/reconnect": { kind: "simulated" },
  "GET /api/session.csv": { kind: "link" },
  "POST /api/leverage": { kind: "simulated" },
  "POST /api/positions/breakeven": { kind: "simulated" },
  "GET /api/positions/breakeven": { kind: "simulated", note: "the preview of BE: the stop the button would place and the round trip's cost, from the account's own taker rate and tier; nothing is placed" },
  "GET /api/fills/history": { kind: "simulated", note: "about forty simulated fills of the market over the last days, at prices inside the chart's own bars, with this session's fills among them once" },
  "POST /api/copy/followers/add": { kind: "simulated", note: "a sub-account of the simulated master joins the settings as a follower that is switched off; an account that was not saved is saved first" },
  "POST /api/demo": { kind: "unused", simulated: true, why: "the READY TO EXECUTE card had a Run $1,000 Paper Demo button; v1.1.3 removed it (the ticket's own button is the one execute button)" },
  "POST /api/candles/watch": { kind: "simulated" },
  "POST /api/twap/start": { kind: "simulated" },
  "POST /api/twap/preview": { kind: "simulated" },
  "POST /api/twap/cancel": { kind: "simulated" },
  "POST /api/venues": { kind: "simulated" },
  "POST /api/positions/protect": { kind: "simulated" },
  "POST /api/size-pct": { kind: "simulated" },
  "POST /api/cancel-market": { kind: "simulated" },
  "POST /api/orders/move": { kind: "simulated" },
  "GET /api/journal": { kind: "simulated" },
  "GET /api/journal.csv": { kind: "link" },
  "GET /api/analytics": { kind: "simulated" },
  "GET /api/analytics.csv": { kind: "link" },
  "GET /api/analytics/leaks": { kind: "simulated", note: "the Leak Audit of the sandbox's own fills; it keeps no spread of the send, so Spread is not measured and Slippage is the whole distance from the mid" },
  "GET /api/analytics/leaks.csv": { kind: "link" },
  "GET /api/cost/today": { kind: "simulated", note: "the day's fees and what the maker fills saved, from the sandbox's fills" },
  "GET /api/cost/accuracy": { kind: "simulated", note: "no order of the sandbox keeps an estimate: zero orders, no medians" },
  "GET /api/cost/receipt": { kind: "refused", why: /^the receipt of an order \(its estimate next to its fills\): not available in the sandbox/ },
  "GET /api/queue/fit": { kind: "simulated", note: "the model of the recorded tapes, with no orders of its own: the sandbox's fills say nothing of a market's queue" },
  "GET /api/priority": { kind: "simulated", note: "paper sends nothing to an exchange: no cancel carries the fast flag and nothing is held" },
  "POST /api/priority/allow": { kind: "simulated", note: "paper holds nothing back: the answer is the same half minute" },
  "GET /api/analytics/tca": { kind: "simulated", note: "the Execution Leak Audit of the sandbox's own fills, the same range words as /api/analytics" },
  "GET /api/fee-tier": { kind: "simulated", note: "a simulated account's 14-day volume and referral state; the rule is the core's" },
  "POST /api/referral/apply": { kind: "simulated", note: "PAPER refuses in the core's words; nothing is signed, nothing is sent" },
  "GET /api/reference-feeds": { kind: "simulated", note: "the switch flips in place; the sandbox reads no other venue" },
  "GET /api/top-traders": { kind: "simulated", note: "a made-up leaderboard and the positions of its best, off until the switch is turned on with consent; no host is contacted" },
  "POST /api/top-traders/config": { kind: "simulated", note: "count 1 to 50, window, alerts, and a refresh once in five minutes, with the core's words for what it refuses" },
  "GET /api/top-traders/switch": { kind: "simulated", note: "the same path answers POST: consent_required without consent, the flag wins over a switch off; the sandbox contacts no host" },
  "POST /api/extensions/status": { kind: "simulated" },
  "POST /api/extensions/config": { kind: "refused", why: /^the sandbox runs no automation API/ },
  "POST /api/extensions/rotate-token": { kind: "refused", why: /^the sandbox runs no automation API/ },
  "POST /api/extensions/rotate-hook-secret": { kind: "refused", why: /^the sandbox has no webhook: download KERF/ },
  "POST /api/extensions/reload": { kind: "simulated" },
  "POST /api/extensions/module": { kind: "refused", why: /^extension modules: the sandbox reads no folder of \*\.kerf\.json files/ },
  "POST /api/extensions/self-test": { kind: "simulated" },
  "POST /api/bots/pause": { kind: "simulated", note: "the simulated bots (src/demo/bots.ts) are held; the sandbox has no program that calls the API, so the chip is empty until bots are started (?bots=1)" },
  "POST /api/bots/resume": { kind: "simulated" },
  "POST /api/bots/cancel": { kind: "simulated" },
  "POST /api/script/run": { kind: "simulated" },
  "POST /api/script/backtest": { kind: "simulated" },
  "GET /api/script/library": { kind: "simulated" },
  "POST /api/script/bars": { kind: "simulated" },
  "GET /api/scripts": { kind: "simulated" },
  "POST /api/scripts/save": { kind: "simulated" },
  "POST /api/scripts/remove": { kind: "simulated" },
  "GET /api/script/strategies": { kind: "simulated" },
  "POST /api/script/strategy/start": { kind: "simulated" },
  "POST /api/script/strategy/stop": { kind: "simulated" },
  "GET /api/xray": { kind: "simulated" },
  "POST /api/xray/config": { kind: "simulated" },
  "POST /api/xray/watch": { kind: "simulated" },
  "POST /api/xray/dossier": { kind: "simulated" },
  "POST /api/xray/alert-next": { kind: "simulated" },
  "GET /api/tilt": { kind: "simulated" },
  "POST /api/tilt/config": { kind: "simulated" },
  "GET /api/rules": { kind: "simulated" },
  "POST /api/rules/save": { kind: "simulated" },
  "POST /api/rules/remove": { kind: "simulated" },
  "POST /api/rules/pause": { kind: "simulated" },
  "POST /api/rules/enable": { kind: "simulated" },
  "GET /api/crash-mode": { kind: "simulated", note: "Crash Mode: the surge detector of the desk on the simulated market data, the person's choice (auto or off) and, for the tests, a storm generator" },
  "POST /api/news/test": { kind: "simulated" },
  "POST /api/keep-awake": { kind: "simulated" },
  "GET /api/import": { kind: "simulated" },
  "POST /api/import": { kind: "simulated" },
  "POST /api/import/remove": { kind: "simulated" },
  // the MCP server is a part of the desk: the sandbox shows the panel with the server off, and refuses to start it or to make a token
  "GET /api/mcp": { kind: "simulated" },
  // the person's own info API addresses: the list is empty in the sandbox, testing one needs the desk and its key store
  "GET /api/read-endpoints": { kind: "simulated" },
  "POST /api/read-endpoints/test": { kind: "refused", why: /^read endpoints: the sandbox reads its simulated market itself/ },
  "POST /api/mcp/config": { kind: "simulated" },
  "POST /api/mcp/token": { kind: "simulated" },
  "POST /api/mcp/rotate-token": { kind: "simulated" },
  // the agents' proposals (v1.2.3): the queue the desk keeps, with the real core's rules, answered in the core's shapes and words; the agent itself is not in a browser tab, so a test (or the Setup block's test button) proposes
  "GET /api/proposals": { kind: "simulated" },
  "POST /api/proposals/settings": { kind: "simulated" },
  "GET /api/proposals/scorecard": { kind: "simulated" },
  "POST /api/proposals/:id/confirm": { kind: "simulated" },
  "POST /api/proposals/:id/reject": { kind: "simulated" },
  // the themes and layouts an agent proposes (v1.2.3): a queue of their own beside the orders', answered in the core's shapes and words; a theme is applied through the theme above, a layout through the layouts' save
  "GET /api/look-proposals/:id": { kind: "simulated" },
  "POST /api/look-proposals/:id/apply": { kind: "simulated" },
  "POST /api/look-proposals/:id/undo": { kind: "simulated" },
  // the theme file: kept in memory (it names no background picture, so the picture's route answers as the core does when none is named)
  "GET /api/theme": { kind: "simulated", note: "the same path answers POST (save) and DELETE (back to the default)" },
  "GET /api/theme/background": { kind: "simulated" },
  "GET /api/theme/file": { kind: "refused", why: /^exporting the theme: the sandbox keeps no kerf-theme.toml/ },
};

/** the routes the desk's router lists, from the Rust source: the table is checked against it */
function routesOfTheDesk() {
  const crates = path.join(UI, "..", "crates", "kerf", "src");
  const api = path.join(crates, "api.rs");
  if (!existsSync(api)) return null;
  const routes = new Set();
  const take = (file, from, to) => {
    const source = readFileSync(file, "utf8");
    const start = source.indexOf(from);
    const text = source.slice(start, to ? source.indexOf(to, start) : undefined);
    // rustfmt puts a long route on three lines: the path may follow the parenthesis on a new line
    for (const match of text.matchAll(/\.route\(\s*"([^"]+)",\s*(get|post)\(/g)) routes.add(`${match[2].toUpperCase()} ${match[1]}`);
    // one path with both methods: get(a).post(b)
    for (const match of text.matchAll(/\.route\(\s*"([^"]+)",\s*get\(\w+\)\s*\.post\(/g)) routes.add(`POST ${match[1]}`);
  };
  take(api, "pub fn router(", "// Another builder address");
  take(path.join(crates, "ext_api.rs"), "pub fn ui_router()", "fn status_of");
  // the MCP panel's routes
  take(path.join(crates, "mcp.rs"), "pub fn ui_router()");
  // the developer builds' route, in a block of its own
  const builder = readFileSync(api, "utf8").match(/\.route\(\s*"(\/api\/onboarding\/builder)",\s*(post)\(/);
  if (builder) routes.add(`POST ${builder[1]}`);
  // the automation API and the webhook are for scripts, not for the page
  for (const route of [...routes]) if (route.includes("/api/ext/v1") || route.includes("/api/hook/v1")) routes.delete(route);
  return routes;
}

test("the table has every route of the desk's local API, and nothing the desk does not have", (t) => {
  const routes = routesOfTheDesk();
  if (!routes) return t.skip("no crates/ next to ui/: the desk's router cannot be read");
  assert.ok(routes.size > 80, `only ${routes.size} routes were read from the desk's router`);
  const missing = [...routes].filter((route) => !(route in MATRIX));
  const extra = Object.keys(MATRIX).filter((route) => !routes.has(route));
  assert.deepEqual(missing, [], `routes of the desk the sandbox table does not name: ${missing.join(", ")}`);
  assert.deepEqual(extra, [], `routes of the table the desk does not have: ${extra.join(", ")}`);
});

/** every string of the page's own sources (not the sandbox's) */
function pageSources() {
  const out = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const file = path.join(dir, name);
      if (statSync(file).isDirectory()) {
        if (file !== path.join(UI, "src", "demo")) walk(file);
      } else if (/\.(ts|tsx)$/.test(name)) out.push(readFileSync(file, "utf8"));
    }
  };
  walk(path.join(UI, "src"));
  return out.join("\n");
}

test("a route the page never sends is marked so, and a route the page sends is not marked so", () => {
  const sources = pageSources();
  for (const [route, row] of Object.entries(MATRIX)) {
    const [, pathOf] = route.split(" ");
    // the page names a route in quotes or in a template string, with its query after it
    // a route with a number in its path (`/api/proposals/:id/confirm`) is built by the page in a template string: `/api/proposals/${id}/confirm`
    const built = pathOf.includes("/:") && new RegExp("[`\"']" + pathOf.replace(/[.*+?^${}()|[\]\\]/g, (c) => "\\" + c).replace(/:[a-z]+/g, "\\$\\{[^}]+\\}")).test(sources);
    const used = built || sources.includes(`"${pathOf}`) || sources.includes(`\`${pathOf}`) || sources.includes(`'${pathOf}`) || sources.includes(`href="${pathOf}`);
    if (row.kind === "socket") assert.ok(sources.includes("/ws"), route);
    else if (row.kind === "unused") assert.ok(!used, `${route} is used by the page: it cannot be "unused" (${row.why})`);
    else assert.ok(used, `${route} is not used by the page: mark it "unused" and say why`);
  }
});

test("a route the sandbox cannot have refuses in the core's envelope and says why, whatever it is asked", () => {
  const d = desk();
  for (const [route, row] of Object.entries(MATRIX)) {
    if (row.kind !== "refused") continue;
    const [method, route_] = route.split(" ");
    for (const body of [{}, { anything: 1 }, { name: "x", address: "0x00000000000000000000000000000000000000a1", exec_mode: "live" }]) {
      const given = d.answer(method, route_, body);
      assert.equal(given.body.ok, false, route);
      assert.equal(given.status, 400, route);
      assert.equal(typeof given.body.error, "string", route);
      assert.match(given.body.error, row.why, route);
      assert.match(given.body.error, /not available in the sandbox - download KERF to use it on testnet or mainnet$|^the sandbox has no (webhook|desk window)/, `${route}: it says that the sandbox lacks it, and where to get it`);
    }
  }
  // a route nobody has is refused the same way, never thrown
  const unknown = d.answer("POST", "/api/nope", {});
  assert.equal(unknown.status, 400);
  assert.match(unknown.body.error, /^nope: not available in the sandbox/);
  // one desk, after all that: nothing changed
  assert.equal(d.sim.state().positions.length, 0);
});

// ---------------------------------------------------------------------------------------------
// the order forms

test("Smart Maker: start answers its id, a cancel answers it again and a second one changes nothing; unknown ids say what the core says", () => {
  const d = desk();
  assert.deepEqual(d.ok("/api/select", { coin: "HYPE" }), { selected: "HYPE" });
  const { id } = d.ok("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 1000, offset_ticks: 8 });
  assert.equal(typeof id, "number");
  d.run(40);
  assert.deepEqual(d.ok("/api/chase/cancel", { id }), { id });
  d.run(8);
  assert.equal(d.sim.state().chases.find((c) => c.id === id).outcome, "canceled");
  assert.deepEqual(d.ok("/api/chase/cancel", { id }), { id }, "a task that is over stays over");
  // TAKE: what is left of a resting order is taken at the book, and the task is done
  const resting = d.ok("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 1000, offset_ticks: 8 });
  d.run(10);
  assert.deepEqual(d.ok("/api/chase/take", { id: resting.id }), { id: resting.id, taking: true });
  d.run(8);
  const taken = d.sim.state().chases.find((c) => c.id === resting.id);
  assert.equal(taken.outcome, "done");
  assert.equal(d.refused("/api/chase/take", { id: resting.id }), "this order has already ended");
  assert.equal(d.refused("/api/chase/take", { id: 987654 }), "no such Smart Maker order");
  assert.equal(d.refused("/api/chase/cancel", { id: 9999 }), "no such chase");
  assert.equal(d.refused("/api/select", { coin: "NOPE" }), "unknown market NOPE");
  // a finished task leaves the list when it is dismissed, once; what is still running cannot be
  const running = d.ok("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 1000, offset_ticks: 8 }).id;
  assert.equal(d.refused("/api/dismiss", { id: running }), "only finished engines can be dismissed");
  assert.deepEqual(d.ok("/api/dismiss", { id }), { ok: true });
  assert.equal(d.refused("/api/dismiss", { id }), "only finished engines can be dismissed");
  const demo = d.ok("/api/demo", { coin: "ETH" });
  assert.deepEqual(demo, { id: demo.id, coin: "ETH", usd: 1000 });
});

test("the book impact: what a taker pays against what a Smart Maker would", () => {
  const d = desk();
  const impact = d.ok("/api/impact", { coin: "HYPE", is_buy: true, usd: 5000 });
  shaped(impact, { coin: S, is_buy: B, size: N, notional_usd: N, mid: N, touch_px: N, touch_usd: N, maker_px: N, sweep_vwap: nullable(N), sweep_worst_px: nullable(N), sweep_levels: N, book_complete: B, impact_bps: nullable(N), half_spread_bps: N, taker_fee_bps: N, maker_fee_bps: N, builder_fee_bps: N, taker_cost_usd: N, taker_cost_bps: N, maker_cost_usd: N, maker_cost_bps: N, est_savings_usd: N, est_savings_bps: N });
  assert.ok(impact.est_savings_usd > 0 && impact.taker_cost_usd > impact.maker_cost_usd);
  assert.equal(d.refused("/api/impact", { coin: "HYPE", is_buy: true, usd: 0 }), "enter a size");
});

test("the cost of an order three ways, and a fill taken apart: the builder rule in the answers", () => {
  const d = desk();
  const COST = { notional_usd: N, exchange_fee_usd: N, builder_fee_usd: N, priority_fee_usd: N, unpriced_fees: N, slippage_usd: N, slippage_notional_usd: N, delay_usd: N, delay_notional_usd: N, missed_usd: N, funding_usd: N, fills: N };
  const WAY = { method: S, fills_as: S, fill_px: N, cost: COST, fees_usd: N, kerf_fee_usd: N, slippage_usd: N, total_usd: N, total_bps: nullable(N), usd_per_million: nullable(N), note: nullable(S) };
  const answer = d.ok("/api/cost/estimate", { coin: "HYPE", is_buy: true, usd: 5000, method: "algo" });
  shaped(answer, { coin: S, name: S, is_buy: B, size: N, notional_usd: N, mid: N, book_complete: B, rates: { taker_bps: N, maker_bps: N, kerf_bps: N, kerf_tier: S }, estimate: WAY, ways: [WAY], t_ms: N });
  const [taker, limit, algo] = answer.ways;
  assert.deepEqual(answer.ways.map((way) => way.method), ["taker", "limit", "algo"]);
  assert.equal(answer.estimate.method, "algo");
  // KERF's fee is in the algorithm's order alone
  assert.deepEqual([taker.kerf_fee_usd, limit.kerf_fee_usd], [0, 0]);
  assert.ok(algo.kerf_fee_usd > 0 && Math.abs(algo.fees_usd - limit.fees_usd - algo.kerf_fee_usd) < 1e-9);
  assert.ok(taker.total_usd > algo.total_usd && algo.total_usd > limit.total_usd);
  assert.match(limit.note, /^manual order - no KERF fee/);
  // a limit through the touch takes
  const crossing = d.ok("/api/cost/estimate", { coin: "HYPE", is_buy: true, usd: 5000, method: "limit", limit_px: answer.mid * 1.01 });
  assert.deepEqual([crossing.estimate.method, crossing.estimate.fills_as, crossing.estimate.kerf_fee_usd], ["limit", "taker", 0]);
  assert.equal(d.refused("/api/cost/estimate", { coin: "HYPE", is_buy: true, usd: 0 }), "enter a size");
  assert.equal(d.refused("/api/cost/estimate", { coin: "HYPE", is_buy: true, usd: 100, method: "fast" }), "method is taker, limit or algo");
  shaped(d.ok("/api/ticket/open", { coin: "HYPE" }), { coin: S, mid: N, t_ms: N });
  // a market order of the person's own: a taker fill, no KERF fee, and the words say so
  d.ok("/api/order/market", { coin: "HYPE", is_buy: true, usd: 500 });
  assert.equal(d.sim.state().session.builder_fees_usd, 0, "a manual taker order carries no builder code");
  const explained = d.read("/api/cost/fill?tid=1");
  shaped(explained, { tid: N, t_ms: N, time_utc: S, coin: S, name: S, owner: S, is_buy: B, px: N, size: N, notional_usd: N, maker: B, mid_at_send: nullable(N), mid_at_open: nullable(N), trigger_px: nullable(N), cost: COST, fees: { exchange_usd: N, builder_usd: N, priority_usd: N }, total_usd: N, total_bps: nullable(N), slippage_bps: nullable(N), delay_bps: nullable(N), stop_overrun_usd: nullable(N), fee_saved_vs_taker_usd: nullable(N), markouts: [{ horizon_s: N, bps: nullable(N), usd: nullable(N) }], realized_pnl_usd: nullable(N), lines: [S], network: S, mode: S });
  assert.deepEqual([explained.maker, explained.fees.builder_usd, explained.fee_saved_vs_taker_usd], [false, 0, null]);
  assert.match(explained.lines[1], /no KERF fee on this fill$/);
});

test("sizing: risk, the share buttons and the order plan follow the leverage the market is set to and the account's free margin", () => {
  const d = desk();
  // /api/risk: the formula of crates/hl-engines/src/risk.rs, at the leverage the market is set to
  const risk = d.ok("/api/risk", { coin: "HYPE", is_buy: true, risk_usd: 20, stop_pct: 1 });
  keysOf(risk, ["size", "notional_usd", "margin_usd", "leverage", "leverage_source", "loss_at_stop_usd", "fees_usd", "stop_px"]);
  shaped(risk, { size: S, notional_usd: N, margin_usd: N, leverage: N, leverage_source: S, loss_at_stop_usd: N, fees_usd: N, stop_px: N });
  assert.ok(risk.loss_at_stop_usd <= 20 && risk.loss_at_stop_usd > 19.5, "the size is the largest whose loss at the stop stays within the risk");
  assert.ok(risk.stop_px < d.mark("HYPE"), "a buy's stop is below the price");
  assert.equal(d.ok("/api/risk", { coin: "HYPE", is_buy: false, risk_usd: 20, stop_pct: 1 }).stop_px > d.mark("HYPE"), true, "a sell's stop is above");
  d.ok("/api/leverage", { coin: "HYPE", leverage: 5, cross: false });
  const five = d.ok("/api/risk", { coin: "HYPE", is_buy: true, risk_usd: 20, stop_pct: 1 });
  assert.equal(five.leverage, 5);
  assert.ok(Math.abs(five.margin_usd - five.notional_usd / 5) < 1e-6);
  assert.equal(d.ok("/api/risk", { coin: "HYPE", is_buy: true, risk_usd: 20, stop_pct: 1, leverage: 3 }).leverage, 3, "the leverage asked for wins");
  const taker = d.ok("/api/risk", { coin: "HYPE", is_buy: true, risk_usd: 20, stop_pct: 1, maker: false });
  assert.ok(taker.fees_usd / taker.notional_usd > risk.fees_usd / risk.notional_usd, "a taker entry costs more in fees");
  const pair = d.ok("/api/risk", { coin: "ETH", leg_b: "BTC", risk_usd: 50, stop_pct: 1, beta: 0.5 });
  keysOf(pair, ["usd_per_leg", "notional_b_usd", "margin_usd", "leverage_source", "loss_at_stop_usd", "exit_fees_usd"]);
  assert.equal(pair.loss_at_stop_usd, 50);
  assert.ok(Math.abs(pair.notional_b_usd - pair.usd_per_leg * 0.5) < 1e-9);
  assert.equal(d.refused("/api/risk", { coin: "HYPE", risk_usd: 0, stop_pct: 1 }), "enter the dollar amount you are willing to lose");
  assert.equal(d.refused("/api/risk", { coin: "HYPE", risk_usd: 5, stop_pct: 100 }), "stop distance must be between 0 and 100%");
  assert.match(d.refused("/api/risk", { coin: "HYPE", risk_usd: 0.05, stop_pct: 1 }), /below the \$10 minimum; raise the risk or tighten the stop$/);

  // /api/size-pct: a share of the free margin at the market's leverage, 5% kept back
  d.ok("/api/leverage", { coin: "HYPE", leverage: 10, cross: true });
  const share = d.ok("/api/size-pct", { coin: "HYPE", pct: 50 });
  keysOf(share, ["usd", "available_usd", "leverage", "cross", "leverage_source", "note"]);
  assert.equal(share.available_usd, 100_000, "no position yet: the whole paper balance is free");
  assert.ok(Math.abs(share.usd - 100_000 * 0.95 * 0.5 * 10) < 1e-6);
  assert.equal(share.note, "50% of $100000 paper balance at 10x cross, 5% kept for fees and slippage");
  const perLeg = d.ok("/api/size-pct", { coin: "HYPE", pct: 50, leg_b: "ETH", beta: 1 });
  assert.ok(Math.abs(perLeg.usd - share.usd / 2) < 1e-6, "a pair needs margin on both legs");
  const spot = d.ok("/api/size-pct", { coin: "@107", pct: 10 });
  assert.deepEqual({ ...spot, usd: undefined, note: undefined }, { usd: undefined, available_usd: 10_000, leverage: 1, cross: false, leverage_source: "paper", note: undefined });
  assert.match(spot.note, /^10% of \$10000 paper spot USDC, no leverage on spot, 5% kept for fees and slippage$/);
  assert.equal(d.refused("/api/size-pct", { coin: "HYPE", pct: 0 }), "the share must be between 0 and 100 %");
  assert.equal(d.refused("/api/size-pct", { coin: "HYPE", pct: 101 }), "the share must be between 0 and 100 %");
  // a position holds margin: the free margin, and the share of it, shrink
  d.open("HYPE", true, 20_000);
  const after = d.ok("/api/size-pct", { coin: "HYPE", pct: 50 });
  assert.ok(after.available_usd < 100_000 - 1_900, `the margin of the position is held: ${after.available_usd}`);
  assert.equal(after.available_usd, d.ok("/api/accounts/overview").accounts[0].withdrawable, "the same free margin as the accounts overview");

  // /api/order/plan: the four modes; the account is the simulated one
  const plan = (body) => d.ok("/api/order/plan", { coin: "ETH", is_buy: true, ...body });
  const planShape = { size: S, notional_usd: N, required_margin_usd: N, leverage: N, leverage_source: S, est_max_loss_usd: nullable(N), reward_usd: nullable(N), rr: nullable(N), fees_usd: N, margin_ok: nullable(B), warnings: [S], entry_px: N, entry_fee_bps: N, exit_fee_bps: N, fees_source: oneOf("account", "base") };
  const eth = d.mark("ETH");
  for (const body of [
    { mode: "notional_usd", value: 1000 },
    { mode: "size", value: 0.5 },
    { mode: "risk_usd", value: 25, stop_px: eth * 0.99, tp_px: eth * 1.03 },
    { mode: "risk_pct_equity", value: 0.5, stop_px: eth * 0.99 },
  ]) {
    const planned = plan(body);
    keysOf(planned, Object.keys(planShape));
    shaped(planned, planShape);
  }
  const risky = plan({ mode: "risk_usd", value: 25, stop_px: eth * 0.99, tp_px: eth * 1.03 });
  assert.ok(risky.est_max_loss_usd > 24 && risky.est_max_loss_usd <= 25 + 1e-9);
  assert.ok(risky.rr > 2.5, "a 3% target against a 1% stop and the fees");
  const equity = d.ok("/api/accounts/overview").accounts[0].account_value;
  const byEquity = plan({ mode: "risk_pct_equity", value: 0.5, stop_px: eth * 0.99 });
  assert.ok(Math.abs(byEquity.est_max_loss_usd - equity * 0.005) < equity * 0.005 * 0.02, "0.5% of the account's own equity now");
  assert.equal(plan({ mode: "notional_usd", value: 1_000_000 }).margin_ok, false, "more than the free margin holds");
  assert.match(d.refused("/api/order/plan", { coin: "ETH", is_buy: true, mode: "risk_usd", value: 10 }), /set the stop-loss/);
  assert.match(d.refused("/api/order/plan", { coin: "ETH", is_buy: true, mode: "nonsense", value: 10 }), /unknown sizing mode/);
});

test("leverage and margin mode: set per market, bounded by the market, no cross where the market has none", () => {
  const d = desk();
  assert.deepEqual(d.ok("/api/leverage", { coin: "ETH", leverage: 7, cross: false }), { coin: "ETH", leverage: 7, cross: false, simulated: true });
  assert.match(d.refused("/api/leverage", { coin: "ETH", leverage: 0, cross: true }), /^ETH allows 1x to \d+x$/);
  assert.match(d.refused("/api/leverage", { coin: "ETH", leverage: 500, cross: true }), /^ETH allows 1x to \d+x$/);
  assert.match(d.refused("/api/leverage", { coin: "@107", leverage: 2, cross: true }), /spot market/);
  const only = d.messages.find((message) => message.t === "markets").markets.find((market) => market.only_isolated);
  assert.ok(only, "the sandbox lists a market that allows isolated margin only");
  assert.equal(d.ok("/api/leverage", { coin: only.coin, leverage: 2, cross: true }).cross, false, "asked for cross, given isolated");
  d.ok("/api/select", { coin: "ETH" });
  assert.deepEqual({ value: d.sim.state().selected.leverage.value, cross: d.sim.state().selected.leverage.cross }, { value: 7, cross: false });
});

test("Passive TWAP: the preview and the start answer as the core does, a cancel answers its id", () => {
  const d = desk();
  const body = { coin: "HYPE", is_buy: true, usd: 2000, duration_min: 10 };
  const preview = d.ok("/api/twap/preview", body);
  shaped(preview, { slices: N, slice_interval_ms: N, slice_usd: N, total_usd: N, est_saved_bps: N, est_saved_usd: N, taker_cost_bps: N, passive_cost_bps: N, book_complete: B, taker_fee_bps: N, maker_fee_bps: N, builder_fee_bps: N });
  const started = d.ok("/api/twap/start", body);
  keysOf(started, ["id", "venues", "slices", "slice_interval_ms"]);
  assert.deepEqual(started.venues, ["HYPE"]);
  assert.equal(started.slices, preview.slices);
  d.run(80);
  const twap = d.sim.state().twaps.find((t) => t.id === started.id);
  assert.ok(twap && twap.slices_released >= 1);
  assert.deepEqual(d.ok("/api/twap/cancel", { id: started.id }), { id: started.id });
  assert.equal(d.sim.state().twaps.find((t) => t.id === started.id).outcome, "canceled");
  assert.deepEqual(d.ok("/api/twap/cancel", { id: started.id }), { id: started.id }, "a TWAP that is over stays over");
  assert.equal(d.refused("/api/twap/cancel", { id: 9999 }), "no such TWAP");
  assert.match(d.refused("/api/twap/start", { coin: "HYPE", is_buy: true, usd: 5, duration_min: 10 }), /minimum value of \$10/);
});

// the order flow signals, the Toxicity Guard and Adaptive Slice, in the shapes of the core (crates/kerf/src/core_micro.rs, maker_chase.rs, passive_twap.rs)

const MICRO = { coin: S, obi: nullable(N), vpin: nullable(N), vpin_buckets: N, vpin_window: N, vpin_filling: N, bucket_usd: N, absorbing: nullable(oneOf("bid", "ask")), absorptions: [{ side: oneOf("bid", "ask"), px: N, hit_usd: N, shown_usd: N, at_ms: N }] };
const TOXICITY = { enabled: B, state: oneOf("none", "retreat", "pause"), ticks: N, until_ms: nullable(N), vpin: nullable(N), obi: nullable(N), stats: { retreats: N, pauses: N, absorption_returns: N } };
const ADAPTIVE = { depth_share: N, depth_bps: N, min_interval_ms: N, max_interval_ms: N, max_slice_usd: nullable(N), pace_cap: N };
const ADAPTIVE_LAST = { depth_usd: N, obi: nullable(N), spread_bps: nullable(N), urgency: N, slice_usd: N, interval_ms: N, held_to_schedule: B, pace_capped: B };

test("order flow: state.micro of the selected market, the Toxicity Guard of a Smart Maker and the Adaptive Slice of a Passive TWAP answer in the core's shapes", () => {
  const d = desk();
  d.run(200);
  const state = d.sim.state();
  shaped(state.micro, MICRO);
  assert.equal(state.micro.coin, state.selected.coin);
  assert.ok(state.micro.obi >= -1 && state.micro.obi <= 1);
  assert.equal(state.micro.vpin_window, 10);
  d.ok("/api/select", { coin: "ETH" });
  assert.equal(d.sim.state().micro.coin, "ETH", "the signals follow the selected market");
  // a Smart Maker that did not ask for the guard has it off, and carries the same fields
  const plain = d.ok("/api/chase/start", { coin: "ETH", is_buy: true, usd: 300, offset_ticks: 20 });
  shaped(d.sim.state().chases.find((c) => c.id === plain.id).toxicity, TOXICITY);
  assert.equal(d.sim.state().chases.find((c) => c.id === plain.id).toxicity.enabled, false);
  // one that asked: its settings are the core's defaults for what it leaves out
  const guarded = d.ok("/api/chase/start", { coin: "ETH", is_buy: true, usd: 300, offset_ticks: 20, toxicity: { enabled: true, vpin_high: 0.7 } });
  d.run(8);
  const chase = d.sim.state().chases.find((c) => c.id === guarded.id);
  shaped(chase.toxicity, TOXICITY);
  assert.equal(chase.toxicity.enabled, true);
  assert.match(d.refused("/api/chase/start", { coin: "ETH", is_buy: true, usd: 300, toxicity: { vpin_high: "high" } }), /^toxicity\.vpin_high: invalid type: string "high", expected f64$/);
  assert.match(d.refused("/api/chase/start", { coin: "ETH", is_buy: true, usd: 300, toxicity: { hold_ms: -5 } }), /^toxicity\.hold_ms: invalid type: integer `-5`, expected u64$/);
  // the Passive TWAP: the settings are echoed, what the last slice was made of follows its first slice
  const body = { coin: "HYPE", is_buy: true, usd: 3000, duration_min: 5, adaptive: { depth_share: 0.02, depth_bps: 20, max_slice_usd: 400 } };
  shaped(d.ok("/api/twap/preview", body), { slices: N, slice_interval_ms: N, slice_usd: N, total_usd: N, est_saved_bps: N, est_saved_usd: N, taker_cost_bps: N, passive_cost_bps: N, book_complete: B, taker_fee_bps: N, maker_fee_bps: N, builder_fee_bps: N });
  const started = d.ok("/api/twap/start", body);
  const first = d.sim.state().twaps.find((t) => t.id === started.id);
  shaped(first.adaptive, ADAPTIVE);
  assert.deepEqual(first.adaptive, { depth_share: 0.02, depth_bps: 20, min_interval_ms: 5000, max_interval_ms: 60000, max_slice_usd: 400, pace_cap: 4 });
  d.run(8);
  const twap = d.sim.state().twaps.find((t) => t.id === started.id);
  shaped(twap.adaptive_last, ADAPTIVE_LAST);
  const even = d.ok("/api/twap/start", { coin: "HYPE", is_buy: true, usd: 3000, duration_min: 5 });
  const plainTwap = d.sim.state().twaps.find((t) => t.id === even.id);
  assert.equal(plainTwap.adaptive, null);
  assert.equal(plainTwap.adaptive_last, null);
  // what the core refuses, in its words (the preview checks the settings too, though it does not use them)
  for (const route of ["/api/twap/start", "/api/twap/preview"]) {
    const ask = (adaptive) => d.refused(route, { coin: "HYPE", is_buy: true, usd: 3000, duration_min: 5, adaptive });
    assert.equal(ask({ depth_share: 0 }), "the depth share of a slice is above 0 and at most 1");
    assert.equal(ask({ depth_share: 1.2 }), "the depth share of a slice is above 0 and at most 1");
    assert.equal(ask({ depth_bps: 0.5 }), "the depth is read within 1 to 500 bps of the mid");
    assert.equal(ask({ depth_bps: 501 }), "the depth is read within 1 to 500 bps of the mid");
    assert.equal(ask({ min_interval_ms: 4000 }), "slices are at least 5 s apart, and the longest gap is at least the shortest");
    assert.equal(ask({ min_interval_ms: 20000, max_interval_ms: 10000 }), "slices are at least 5 s apart, and the longest gap is at least the shortest");
    assert.equal(ask({ max_slice_usd: 10 }), "a slice may be capped at $12.50 or more");
    assert.equal(ask({ pace_cap: 0.5 }), "a slice may run 1 to 20 times the even pace");
    assert.equal(ask({ pace_cap: 21 }), "a slice may run 1 to 20 times the even pace");
    assert.match(ask({ pace_cap: null }), /^adaptive\.pace_cap: invalid type: null, expected f64$/);
  }
});

test("the venue advisor: the listings of one contract by other deployers; a market with none says so", () => {
  const d = desk();
  const nvda = d.ok("/api/venues", { coin: "xyz:NVDA", is_buy: true, usd: 2000 });
  keysOf(nvda, ["coin", "taker", "advice", "rows", "valid_venues", "split", "mismatched"]);
  shaped(nvda, { coin: S, rows: [{ coin: S, current: B, cost: { price_bps: N, fee_bps: N, funding_bps: N, total_bps: N }, depth_usd: N, spread_bps: N, growth_mode: B, isolated_only: B }], valid_venues: N, split: B, mismatched: N });
  assert.ok(nvda.rows.length >= 2 && nvda.rows.filter((row) => row.current).length === 1);
  assert.equal(nvda.rows[0].coin, "xyz:NVDA", "the market the order is for is the first row");
  if (nvda.advice) shaped(nvda.advice, { coin: S, saves_bps: N, saves_usd: N, isolated_only: B, growth_mode: B, price_bps: N, fee_bps: N, funding_bps: N, label: S });
  // a contract with one listing compares only with itself
  const alone = d.ok("/api/venues", { coin: "ETH", is_buy: true, usd: 2000 });
  assert.equal(alone.advice, null);
  assert.equal(alone.valid_venues, 1);
  assert.equal(alone.split, false);
  assert.deepEqual(alone.rows.map((row) => [row.coin, row.current]), [["ETH", true]]);
  // the cheaper listing of a contract is advised from the dearer one, and not the other way round
  const dearer = d.ok("/api/venues", { coin: "io:NVDA", is_buy: true, usd: 2000 });
  assert.equal(dearer.advice.coin, "xyz:NVDA");
  assert.ok(dearer.advice.saves_bps >= 1.5);
  assert.match(dearer.advice.label, /^Better venue: xyz:NVDA saves \+\d+\.\d bps \(\$[\d.]+k? on \$2k\)$/);
  assert.equal(nvda.advice, null, "xyz:NVDA is the cheapest listing");
  assert.equal(d.refused("/api/venues", { coin: "xyz:NVDA", is_buy: true, usd: 0 }), "enter a size");
});

// ---------------------------------------------------------------------------------------------
// the scaled ladder, the breakout entry, the iceberg

test("scaled ladder: the preview, the start, a move of its bounds, a pull and a cancel, with the core's answers", () => {
  const d = desk();
  const mid = d.mark("HYPE");
  const body = { coin: "HYPE", is_buy: true, total_usd: 2000, orders: 5, start_bps: 5, end_bps: 50, tp_bps: 20 };
  const preview = d.ok("/api/ladder/preview", body);
  keysOf(preview, ["levels", "total_usd", "maker_fee_bps", "fees_if_filled_usd", "reference", "risk"]);
  shaped(preview, { levels: [{ px: S, sz: S, usd: N, dist_bps: N }], total_usd: N, maker_fee_bps: N, fees_if_filled_usd: N, reference: S, risk: nullable(ANY) });
  assert.equal(preview.levels.length, 5);
  assert.ok(Math.abs(preview.total_usd - 2000) < 40, "the grid is cut to the lot");
  assert.ok(preview.levels.every((level, i, all) => i === 0 || Number(level.px) < Number(all[i - 1].px)), "a buy grid goes down from the best bid");
  const started = d.ok("/api/ladder/start", body);
  assert.deepEqual(Object.keys(started), ["id"]);
  d.run(8);
  const ladder = d.sim.state().ladders.find((l) => l.id === started.id);
  assert.equal(ladder.levels.filter((level) => level.state === "resting").length, 5);
  // the bounds dragged on the chart: the unfilled levels are pulled and go out again between the new bounds
  const moved = d.ok("/api/ladder/move", { id: started.id, start_px: mid * 0.995, end_px: mid * 0.985 });
  assert.deepEqual(moved, { id: started.id, asked: started.id, moving: true });
  assert.equal(d.sim.state().ladders.find((l) => l.id === started.id).phase, "pulled", "the old grid is off the book");
  d.run(60);
  const after = d.sim.state().ladders.find((l) => l.id !== started.id && l.phase === "working");
  assert.ok(after, "the grid goes out again, as a ladder of its own");
  const resting = after.levels.filter((level) => level.state === "resting").map((level) => Number(level.px));
  assert.equal(resting.length, 5, "as many levels as it had");
  assert.ok(Math.max(...resting) <= mid * 0.9951 && Math.min(...resting) >= mid * 0.9849, `the grid is between the new bounds: ${resting}`);
  // a pull by the id the grid had before the move acts on the grid that is current
  assert.deepEqual(d.ok("/api/ladder/pull", { id: started.id }), { id: after.id, asked: started.id, move_dropped: false });
  d.run(8);
  assert.equal(d.sim.state().ladders.find((l) => l.id === after.id).levels.filter((level) => level.state === "resting").length, 0);
  assert.deepEqual(d.ok("/api/ladder/cancel", { id: after.id }), { id: after.id, asked: after.id, move_dropped: false });
  assert.equal(d.refused("/api/ladder/pull", { id: 9999 }), "no such ladder");
  assert.equal(d.refused("/api/ladder/cancel", { id: 9999 }), "no such ladder");
  assert.equal(d.refused("/api/ladder/preview", { ...body, start_bps: 5, end_bps: 5 }), "start and end are the same price - give the ladder a range");
});

test("breakout entry: the preview and both trigger modes, a move of the level and a cancel", () => {
  const d = desk();
  const mark = d.mark("HYPE");
  const level = Number((mark * 1.01).toFixed(3));
  const shape = { coin: S, is_buy: B, cross: oneOf("up", "down"), level: S, limit_px: S, size: S, notional_usd: N, price: N, trigger: oneOf("mark price", "book mid"), distance_pct: N, loss_at_stop_usd: nullable(N), risk_usd: nullable(N), confirm_readings: N, confirm_ms: N, natural: B, trigger_mode: oneOf("local", "exchange"), notice: nullable(S) };
  const preview = d.ok("/api/entry/preview", { coin: "HYPE", is_buy: true, level, usd: 1000, style: "ioc", trigger: "local" });
  keysOf(preview, Object.keys(shape));
  shaped(preview, shape);
  assert.equal(preview.cross, "up");
  assert.ok(preview.distance_pct > 0.9 && preview.distance_pct < 1.1);
  // this desk watches the price and sends at the cross; on Hyperliquid the trigger rests on the exchange
  const local = d.ok("/api/entry/start", { coin: "HYPE", is_buy: true, level, usd: 1000, style: "ioc", trigger: "local" });
  keysOf(local, [...Object.keys(shape), "id"]);
  assert.equal(local.trigger_mode, "local");
  assert.ok(local.confirm_readings >= 1);
  const moved = d.ok("/api/entry/move", { id: local.id, level: Number((mark * 1.02).toFixed(3)) });
  keysOf(moved, ["id", "level", "limit_px", "size"]);
  assert.equal(moved.id, local.id);
  assert.deepEqual(d.ok("/api/entry/cancel", { id: local.id }), { id: local.id });
  const exchange = d.ok("/api/entry/start", { coin: "HYPE", is_buy: true, level, usd: 1000, style: "ioc", trigger: "exchange" });
  assert.equal(exchange.trigger_mode, "exchange");
  assert.equal(typeof exchange.notice, "string");
  assert.equal(exchange.confirm_readings, 0, "the exchange confirms nothing: it fires at the trigger");
  assert.ok(d.sim.state().entries.some((entry) => entry.id === exchange.id), "the arming is listed");
  assert.match(d.refused("/api/entry/move", { id: exchange.id, level: Number((mark * 1.02).toFixed(3)) }), /rests on Hyperliquid/);
  d.ok("/api/entry/cancel", { id: exchange.id });
  // the trigger and the cross: a level the price is already beyond is refused, in the core's words
  assert.ok(d.refused("/api/entry/start", { coin: "HYPE", is_buy: true, level: mark * 0.9, cross: "up", usd: 1000, style: "ioc" }).length > 10);
  assert.equal(d.refused("/api/entry/cancel", { id: 9999 }), "no such entry");
});

test("iceberg: one slice rests at a time and the total is never exceeded; the start and the cancel answer as the core does", () => {
  const d = desk();
  const px = Number((d.sim.byCoin.get("HYPE").bid - 20 * d.sim.byCoin.get("HYPE").tick).toFixed(3));
  const started = d.ok("/api/iceberg/start", { coin: "HYPE", is_buy: true, px, total_sz: 20, display_sz: 2, variance_pct: 10, tif: "alo" });
  keysOf(started, ["id", "px", "total_sz", "display_sz"]);
  shaped(started, { id: N, px: S, total_sz: S, display_sz: S });
  d.run(16);
  const iceberg = d.sim.state().icebergs.find((i) => i.id === started.id);
  assert.ok(iceberg && iceberg.state === "working");
  assert.deepEqual(d.ok("/api/iceberg/cancel", { id: started.id }), { id: started.id });
  assert.ok(d.refused("/api/iceberg/cancel", { id: 9999 }).length > 5);
  assert.ok(d.refused("/api/iceberg/start", { coin: "HYPE", is_buy: true, px, total_sz: 20, display_sz: 30 }).length > 5);
});

// ---------------------------------------------------------------------------------------------
// pairs and carry

test("pairs: the statistics, the chart of a pair, a synchronized entry and a close", () => {
  const d = desk();
  const stats = d.ok("/api/pairs/stats", { leg_a: "ETH", leg_b: "BTC", interval: "1h", bars: 120 });
  shaped(stats, { points: N, from_ms: N, to_ms: N, ratio: N, ratio_mean: N, beta: N, correlation: N, hedge: N, spread_mean: N, spread_std: N, z: N, z_now: N, half_life_bars: nullable(N), interval: oneOf("15m", "1h"), bars_asked: N, hedge_mode: oneOf("beta", "dollar_neutral"), net_funding_apr_pct: { long_spread: N, short_spread: N }, legs: { leg_a: { coin: S, name: S, mid: N, funding_hourly: N, spot: B }, leg_b: { coin: S, name: S, mid: N, funding_hourly: N, spot: B } } });
  assert.equal(stats.points, 120);
  assert.ok(Math.abs(stats.net_funding_apr_pct.long_spread + stats.net_funding_apr_pct.short_spread) < 1e-9, "going long the spread earns what going short pays");
  assert.equal(d.ok("/api/pairs/stats", { leg_a: "ETH", leg_b: "BTC", hedge: "dollar_neutral" }).hedge_mode, "dollar_neutral");
  assert.ok(d.refused("/api/pairs/stats", { leg_a: "ETH", leg_b: "ETH" }).length > 5, "a pair of one market is no pair");
  assert.ok(d.refused("/api/pairs/stats", { leg_a: "@107", leg_b: "BTC" }).length > 5, "a spot leg is no spread");
  // the chart of a pair: the same market twice is refused, empty legs stop it
  assert.deepEqual(d.ok("/api/pairs/watch", { leg_a: "ETH", leg_b: "BTC", long_spread: true, beta: 1 }), { ok: true });
  assert.equal(d.messages.findLast((message) => message.t === "pair_pulse_init").leg_a, "ETH");
  assert.equal(d.refused("/api/pairs/watch", { leg_a: "ETH", leg_b: "ETH" }), "the two legs must be different markets");
  assert.deepEqual(d.ok("/api/pairs/watch", { leg_a: "", leg_b: "" }), { ok: true });
  assert.deepEqual(d.messages.findLast((message) => message.t === "pair_pulse_init"), { t: "pair_pulse_init", leg_a: "", leg_b: "", points: [] });
  assert.equal(d.refused("/api/pairs/watch", { leg_a: "NOPE", leg_b: "BTC" }), "unknown market NOPE");
  // a synchronized entry sends an IOC on each leg in the same step, and the pair can be closed
  const started = d.ok("/api/pairs/start", { leg_a: "ETH", leg_b: "BTC", long_spread: true, usd_per_leg: 1000, beta: 1, kind: "spread", entry: "synchronized", hedge: "dollar_neutral" });
  assert.deepEqual(Object.keys(started), ["id"]);
  d.run(40);
  const pair = d.sim.state().pairs.find((p) => p.id === started.id);
  assert.ok(pair, "the pair is listed");
  assert.equal(pair.config.entry, "synchronized");
  assert.equal(Number(pair.config.beta), 1);
  assert.ok(d.sim.state().positions.some((p) => p.coin === "ETH") && d.sim.state().positions.some((p) => p.coin === "BTC"), "both legs are open");
  assert.deepEqual(d.ok("/api/pairs/close", { id: started.id, mode: "taker" }), { id: started.id });
  d.run(40);
  assert.deepEqual(d.sim.state().positions, [], "the close leaves nothing");
  assert.equal(d.refused("/api/pairs/close", { id: 9999 }), "no such pair");
  assert.match(d.refused("/api/pairs/start", { leg_a: "@107", leg_b: "BTC", usd_per_leg: 1000, kind: "spread" }), /^a spread pairs two perps: for a spot leg against its perp, start a Cash & Carry$/);
});

test("Cash & Carry: the preview, the start and the Unwind", () => {
  const d = desk();
  const preview = d.ok("/api/carry/preview", { spot: "@107", perp: "HYPE", usd: 1000 });
  shaped(preview, { spot: S, perp: S, name: S, base_sz: N, spot_usd: N, perp_margin_usd: N, leverage: N, account_mode: oneOf("standard", "unified"), spot_usdc_available: nullable(N), perps_available: nullable(N), funds_ok: B, reason: nullable(S), basis_bps: N, funding_apr_pct: N, funding_avg_apr_pct: nullable(N), entry_cost_bps: N, round_trip_cost_bps: N, breakeven_hours: nullable(N) });
  assert.equal(preview.funds_ok, true);
  const tooBig = d.ok("/api/carry/preview", { spot: "@107", perp: "HYPE", usd: 50_000 });
  assert.equal(tooBig.funds_ok, false);
  assert.match(tooBig.reason, /^Spot USDC is short by \$/);
  const started = d.ok("/api/pairs/start", { leg_a: "@107", leg_b: "HYPE", usd_per_leg: 1000, kind: "carry" });
  assert.deepEqual(Object.keys(started), ["id"]);
  d.run(400);
  const state = d.sim.state();
  assert.ok(state.positions.find((p) => p.coin === "HYPE").szi < 0, "the perp leg is short");
  assert.ok(state.spot.holdings.some((h) => h.token === "HYPE"), "the spot leg is held");
  d.ok("/api/pairs/close", { id: started.id, mode: "taker" });
  d.run(200);
  assert.deepEqual(d.sim.state().positions, []);
  assert.deepEqual(d.sim.state().spot.holdings, []);
});

// ---------------------------------------------------------------------------------------------
// positions: close, reverse, stops, breakeven, protection, bulk, basket, stress

test("closing: a share at market or as a maker, the whole market flatten, breakeven, an exchange stop and the protector", () => {
  const d = desk(21);
  const position = d.open("HYPE", true, 4000);
  const size = Number(position.szi);
  // the exchange stop: placed ({id}), then moved ({id, moved: true}); a stop on the wrong side fires at once and is refused
  const stop = d.ok("/api/positions/stop", { coin: "HYPE", stop_pct: 2, tp_pct: 3 });
  assert.deepEqual(Object.keys(stop), ["id"]);
  assert.deepEqual(d.ok("/api/positions/stop", { coin: "HYPE", stop_pct: 1.5 }), { id: stop.id, moved: true });
  assert.match(d.refused("/api/positions/stop", { coin: "HYPE", stop_px: d.mark("HYPE") * 1.01 }), /^a long's stop must stay below the price/);
  assert.equal(d.refused("/api/positions/stop", { coin: "HYPE" }), "enter a stop distance or a stop price");
  // breakeven: the entry plus the round-trip fees (the way out at the taker rate: a stop carries no builder code; the way in as the opening fills paid it), on the tick grid toward profit
  assert.match(d.refused("/api/positions/breakeven", { coin: "HYPE" }), /^the long is not far enough in profit for a breakeven stop: breakeven after fees is /);
  d.jump("HYPE", 1.01);
  d.run(80);
  const entry = d.sim.state().positions.find((p) => p.coin === "HYPE").entry_px;
  const be = d.ok("/api/positions/breakeven", { coin: "HYPE" });
  keysOf(be, ["id", "moved", "stop_px", "buffer_bps", "entry_px", "round_trip_bps", "fee_tier"]);
  assert.equal(be.fee_tier, "standard");
  assert.equal(be.id, stop.id);
  assert.equal(be.moved, true);
  assert.equal(be.entry_px, entry);
  assert.ok(be.stop_px > entry && Math.abs((be.stop_px / entry - 1) * 10_000 - be.buffer_bps) < 1e-6);
  const market = d.sim.byCoin.get("HYPE");
  // the way out costs a taker's fee; the way in what the opening fills paid, at most a taker's
  const out = market.takerBps;
  assert.ok(be.round_trip_bps >= out - 1e-6 && be.round_trip_bps <= 2 * out + 1e-6, `${be.round_trip_bps} bps for the round trip, the way out alone ${out}`);
  assert.ok(be.buffer_bps >= be.round_trip_bps - 1e-6 && be.buffer_bps < be.round_trip_bps + (market.tick / entry) * 10_000 + 1e-6, `${be.buffer_bps} bps against a round trip of ${be.round_trip_bps}`);
  assert.equal(d.sim.state().stops[0].sl.trigger_px, String(be.stop_px));
  // the protector: auto-BE and a trail are armed on the position, and taken away with null
  const armed = d.ok("/api/positions/protect", { coin: "HYPE", protect: { mode: "auto_be", trigger_pct: 1 } });
  shaped(armed, { coin: S, is_long: B, mode: S, state: S, badge: S, entry_px: N, trigger_px: nullable(N), trigger: oneOf("profit", "tp1", "profit_or_tp1", "activation", "at_once"), breakeven_px: nullable(N), stop_px: nullable(N), peak_px: nullable(N), mark_px: nullable(N), moves: N, refused: N, last_move_ms: nullable(N), message: S, config: ANY, started_ms: N, finished_ms: nullable(N), events: [{ t_ms: N, kind: S, text: S }] });
  assert.equal(armed.trigger, "profit");
  assert.equal(typeof armed.breakeven_px, "number");
  // the new fields of an Auto-BE: a trigger in bps, the first take-profit, an offset beyond the fees
  const tp1 = d.ok("/api/positions/protect", { coin: "HYPE", protect: { mode: "auto_be", trigger_pct: 0, trigger_bps: 40, offset_bps: 10, after_tp1: true } });
  assert.deepEqual([tp1.trigger, tp1.config.after_tp1, tp1.config.trigger_bps], ["profit_or_tp1", true, 40]);
  assert.equal(d.refused("/api/positions/protect", { coin: "HYPE", protect: { mode: "auto_be", trigger_pct: 1, trigger_bps: 40 } }), "set the breakeven trigger in percent or in bps, not both");
  assert.deepEqual(d.ok("/api/positions/protect", { coin: "HYPE", protect: null }), { ok: true });
  const trail = d.ok("/api/positions/protect", { coin: "HYPE", protect: { mode: "trail", activate_pct: 0, trail_pct: 1, min_step_bps: 5 } });
  assert.equal(trail.mode, "trail");
  assert.equal(trail.breakeven_px, null);
  assert.equal(d.refused("/api/positions/protect", { coin: "ETH", protect: { mode: "auto_be", trigger_pct: 1 } }), "no position on this market");
  d.ok("/api/positions/protect", { coin: "HYPE", protect: null });
  // a share at market is a taker's size; a share under $10 is refused before anything is sent
  assert.match(d.refused("/api/positions/close", { coin: "HYPE", fraction: 0.001 }), /^(0% of this position is \$[\d.]+: Hyperliquid refuses a partial close under \$10 - close 100% at market \(allowed below \$10\) or a larger share|the position is too small to split - close 100%)$/);
  assert.equal(d.refused("/api/positions/close", { coin: "HYPE", fraction: 1.5 }), "close between 1% and 100% of the position");
  assert.equal(d.refused("/api/positions/close", { coin: "HYPE", fraction: 0 }), "close between 1% and 100% of the position");
  const quarter = d.ok("/api/positions/close", { coin: "HYPE", fraction: 0.25 });
  assert.deepEqual(Object.keys(quarter), ["size"]);
  d.run(8);
  const left = Number(d.sim.state().positions.find((p) => p.coin === "HYPE").szi);
  assert.ok(Math.abs(left - size * 0.75) < size * 0.01, `${left} is three quarters of ${size}`);
  // a maker close is a reduce-only Smart Maker: {id}
  const maker = d.ok("/api/positions/close", { coin: "HYPE", fraction: 0.5, maker: true });
  assert.deepEqual(Object.keys(maker), ["id"]);
  d.ok("/api/chase/cancel", { id: maker.id });
  // one market's position closed at once
  assert.deepEqual(d.ok("/api/positions/flatten", { coin: "HYPE" }), { ok: true });
  d.run(8);
  assert.equal(d.sim.state().positions.length, 0);
  assert.equal(d.refused("/api/positions/flatten", { coin: "HYPE" }), "no position on this market");
  assert.equal(d.refused("/api/positions/close", { coin: "HYPE", fraction: 1 }), "no position on this market");
  assert.equal(d.refused("/api/positions/breakeven", { coin: "HYPE" }), "no position on this market");
});

test("the trading hotkeys' routes: a market order within a slippage cap, Cancel Last and Chase Exit answer in the core's shapes and refuse in its words", () => {
  const d = desk(23);
  const m = d.sim.byCoin.get("HYPE");
  // market order: a size in dollars or in coins, an IOC priced through the touch by the cap
  const bought = d.ok("/api/order/market", { coin: "HYPE", is_buy: true, usd: 300 });
  shaped(bought, { coin: S, side: oneOf("buy"), size: S, limit_px: S, slippage_bps: N, notional_usd: N, reduce_only: B });
  keysOf(bought, ["coin", "side", "size", "limit_px", "slippage_bps", "notional_usd", "reduce_only"]);
  assert.equal(bought.slippage_bps, 50, "the cap is 50 bps unless the caller names one");
  assert.ok(Number(bought.limit_px) > m.ask && Number(bought.limit_px) <= m.ask * 1.0051 + m.tick, `the limit ${bought.limit_px} is the ask ${m.ask} plus the cap`);
  d.run(4);
  assert.ok(Number(d.sim.state().positions.find((p) => p.coin === "HYPE").szi) > 0, "the buy filled");
  const capped = d.ok("/api/order/market", { coin: "HYPE", is_buy: true, size: Number(bought.size), slippage_bps: 5 });
  assert.equal(capped.slippage_bps, 5);
  // a sell through the touch with reduce-only never opens a short: it is cut to what the position holds
  const sold = d.ok("/api/order/market", { coin: "HYPE", is_buy: false, usd: 100_000, reduce_only: true });
  assert.equal(sold.side, "sell");
  assert.equal(sold.reduce_only, true);
  d.run(4);
  assert.equal(d.sim.state().positions.length, 0, "the whole position went and nothing more");
  assert.equal(d.refused("/api/order/market", { coin: "HYPE", is_buy: false, usd: 300, reduce_only: true }), "no position on this market to reduce on that side");
  assert.equal(d.refused("/api/order/market", { coin: "HYPE", is_buy: true }), "enter a size");
  assert.equal(d.refused("/api/order/market", { coin: "HYPE", is_buy: true, usd: 5 }), "order must be worth at least $10");
  assert.equal(d.refused("/api/order/market", { coin: "HYPE", is_buy: true, usd: 300, slippage_bps: 900 }), "the slippage cap is 1 to 500 bps");
  assert.equal(d.refused("/api/order/market", { coin: "HYPE", is_buy: true, usd: 300, slippage_bps: 0 }), "the slippage cap is 1 to 500 bps");
  assert.equal(d.refused("/api/order/market", { coin: "@107", is_buy: true, usd: 300, reduce_only: true }), "a spot order cannot be reduce-only: sell the tokens you hold");
  assert.match(d.refused("/api/order/market", { coin: "NOPE", is_buy: true, usd: 300 }), /^unknown market NOPE/);
  // stale data holds a new order back
  d.ok("/api/drill/reconnect", {});
  assert.match(d.refused("/api/order/market", { coin: "HYPE", is_buy: true, usd: 300 }), /^HYPE: market data is stale \(.+\) - new orders wait until it is live again$/);
  d.run(40);

  // Cancel Last: the newest resting order, never an exchange stop or take-profit
  const open = d.open("HYPE", true, 2000);
  d.ok("/api/positions/stop", { coin: "HYPE", stop_pct: 2, tp_pct: 3 });
  assert.equal(d.refused("/api/orders/cancel-last", {}), "no resting order to cancel", "the stops are not the last order");
  assert.equal(d.refused("/api/orders/cancel-last", { coin: "HYPE" }), "no resting order on HYPE to cancel");
  d.ok("/api/oneclick/arm", { on: true });
  const first = Number((m.bid - 6 * m.tick).toFixed(m.d));
  d.ok("/api/oneclick/order", { coin: "HYPE", is_buy: true, px: first, usd: 100 });
  d.run(1);
  d.ok("/api/oneclick/order", { coin: "HYPE", is_buy: true, px: Number((first - m.tick).toFixed(m.d)), usd: 100 });
  const newest = d.sim.state().orders.filter((o) => !o.tpsl).sort((a, b) => b.t_ms - a.t_ms || b.oid - a.oid)[0];
  const last = d.ok("/api/orders/cancel-last", { coin: "HYPE" });
  shaped(last, { oid: N, coin: S, name: S, side: oneOf("buy", "sell"), px: S, owner: S });
  assert.equal(last.oid, newest.oid, "the newest of two");
  assert.equal(last.side, "buy");
  assert.equal(last.owner, "manual");
  assert.equal(d.sim.state().orders.filter((o) => !o.tpsl).length, 1, "the older one stays");
  const older = d.ok("/api/orders/cancel-last", {});
  assert.notEqual(older.oid, last.oid);
  assert.equal(d.sim.state().orders.filter((o) => !o.tpsl).length, 0);
  // an order a task works stops the task
  const chase = d.ok("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 500, offset_ticks: 3, max_chase_bps: 5, zero_overfill: true });
  d.run(3);
  const routed = d.ok("/api/orders/cancel-last", {});
  assert.equal(routed.routed, `Smart Maker #${chase.id} stopped`);
  assert.ok(d.sim.state().chases.find((c) => c.id === chase.id).outcome, "the Smart Maker is over");
  d.ok("/api/cancel-all");

  // Chase Exit: a reduce-only Smart Maker that follows the touch, never at market
  assert.equal(d.refused("/api/positions/chase-exit", { coin: "ETH" }), "no position on this market");
  const exit = d.ok("/api/positions/chase-exit", { coin: "HYPE", fraction: 0.5 });
  shaped(exit, { id: N, size: S, side: oneOf("sell"), reduce_only: oneOf(true), passive: oneOf(true), max_chase_bps: N });
  keysOf(exit, ["id", "size", "side", "reduce_only", "passive", "max_chase_bps"]);
  assert.equal(exit.max_chase_bps, 10_000, "no limit unless the caller names one");
  assert.deepEqual(d.sim.state().chase_exits, [exit.id]);
  assert.ok(Math.abs(Number(exit.size) - Number(open.szi) / 2) < Number(open.szi) * 0.02, `${exit.size} is half of ${open.szi}`);
  assert.equal(d.refused("/api/positions/chase-exit", { coin: "HYPE" }), "a passive close is already working on this market: cancel it first");
  d.ok("/api/chase/cancel", { id: exit.id });
  assert.equal(d.refused("/api/positions/chase-exit", { coin: "HYPE", fraction: 1.5 }), "close between 1% and 100% of the position");
  assert.equal(d.refused("/api/positions/chase-exit", { coin: "HYPE", fraction: 0 }), "close between 1% and 100% of the position");
  assert.equal(d.refused("/api/positions/chase-exit", { coin: "HYPE", max_chase_bps: 0 }), "the chase limit is between 1 and 10000 bps");
  assert.match(d.refused("/api/positions/chase-exit", { coin: "@107" }), /^CHASE EXIT closes a perp position: HYPE\/USDC is a spot pair - sell it with Smart Maker$/);
  assert.match(d.refused("/api/positions/chase-exit", { coin: "HYPE", fraction: 0.001 }), /^0% of this position is \$[\d.]+: Hyperliquid refuses a partial close under \$10/);
  const whole = d.ok("/api/positions/chase-exit", { coin: "HYPE", max_chase_bps: 80 });
  assert.equal(whole.max_chase_bps, 80);
  assert.equal(Number(whole.size), Number(d.sim.state().positions.find((p) => p.coin === "HYPE").szi), "the whole position");
});

test("chase close, reverse, bulk, the basket and the stress test answer as the core does", () => {
  const d = desk(21);
  d.open("HYPE", true, 3000);
  d.open("SOL", false, 2000);
  const chase = d.ok("/api/positions/chase-close", { coin: "HYPE", fraction: 0.5, escalate_bps: 40 });
  keysOf(chase, ["id", "size", "escalate_bps"]);
  assert.equal(chase.escalate_bps, 40);
  d.ok("/api/chase/cancel", { id: chase.id });
  const reverse = d.ok("/api/positions/reverse", { coin: "SOL", keep_stop: false, slippage_bps: 50 });
  keysOf(reverse, ["id", "stop_carried"]);
  d.run(40);
  assert.ok(d.sim.state().positions.find((p) => p.coin === "SOL").szi > 0, "the short became a long");
  const trim = d.ok("/api/positions/bulk", { action: "trim", fraction: 0.5 });
  keysOf(trim, ["action", "closed", "skipped"]);
  shaped(trim, { action: S, closed: [{ coin: S, name: S, upnl: N, result: ANY }], skipped: [{ coin: S, name: S, why: S }] });
  assert.equal(trim.closed.length, 2);
  assert.ok(d.refused("/api/positions/bulk", { action: "nonsense" }).length > 5);
  const basket = d.ok("/api/basket", { legs: [{ coin: "ETH", is_buy: true, weight: 1 }, { coin: "BTC", is_buy: false, weight: 2 }], total_usd: 900, slippage_bps: 30 });
  shaped(basket, { legs: [{ coin: S, name: S, is_buy: B, usd: N, size: S, limit_px: S }] });
  assert.deepEqual(basket.legs.map((leg) => Math.round(leg.usd)), [300, 600], "the total is split by weight");
  const maker = d.ok("/api/basket", { legs: [{ coin: "ETH", is_buy: true }, { coin: "SOL", is_buy: true }], total_usd: 400, maker: true });
  shaped(maker, { legs: [{ coin: S, name: S, is_buy: B, usd: N, size: S, id: N }] });
  assert.ok(d.refused("/api/basket", { legs: [{ coin: "ETH", is_buy: true }], total_usd: 400 }).length > 5, "a basket has two to six legs");
  const stress = d.ok("/api/positions/stress", {});
  shaped(stress, { account_value_usd: N, scenarios: [{ shock_pct: N, pnl_change_usd: N, account_value_after_usd: N, cross_equity_after_usd: N, cross_maintenance_after_usd: N, cross_margin_ratio: nullable(N), cross_liquidated: B, positions: [{ coin: S, pnl_change_usd: N, notional_after_usd: N, isolated_equity_after_usd: nullable(N), liquidated: B }] }], cross_liquidation_shock_pct: nullable(N), positions: [{ coin: S, name: S, cross: B, margin: nullable(N), margin_from: S, max_leverage: N }], maintenance_rule: S });
  assert.deepEqual(stress.scenarios.map((s) => s.shock_pct), [-5, -10, -15, -25, 15], "the core's own five scenarios");
  assert.deepEqual(d.ok("/api/positions/stress", { shocks_pct: [-30, 40] }).scenarios.map((s) => s.shock_pct), [-30, 40]);
});

// ---------------------------------------------------------------------------------------------
// the DOM ladder: 1-click orders and moving a resting order

test("the ticket's Limit rests at its price without the 1-click lock, takes through the touch, and asks about a slip", () => {
  const d = desk();
  const m = d.sim.byCoin.get("HYPE");
  const at = (px, more = {}) => ({ coin: "HYPE", is_buy: true, px: Number(px.toFixed(m.d)), usd: 100, ...more });
  d.ok("/api/oneclick/arm", { on: false });
  const rests = d.ok("/api/order/limit", at(m.bid - 6 * m.tick));
  assert.deepEqual([rests.side, rests.crosses, rests.reduce_only], ["buy", false, false]);
  assert.equal(d.sim.state().orders.filter((o) => o.coin === "HYPE" && !o.tpsl).length, 1);
  assert.match(d.refused("/api/order/limit", at(m.ask, { post_only: true })), /would fill at once/);
  assert.match(d.refused("/api/order/limit", at(m.bid / 10)), /^far_price: .* below the market/);
  assert.match(d.refused("/api/order/limit", at(m.ask * 1.1)), /^far_price: .* through the best ask/);
  assert.equal(d.ok("/api/order/limit", at(m.bid / 10, { far_ok: true })).crosses, false);
  assert.match(d.refused("/api/order/limit", at(0)), /price above zero/);
  assert.match(d.refused("/api/order/limit", at(m.bid, { usd: 5 })), /at least \$10/);
  assert.match(d.refused("/api/order/limit", at(m.ask + 40 * m.tick, { reduce_only: true })), /no position|no position on this market/);
  assert.equal(d.ok("/api/order/limit", at(m.ask)).crosses, true);
  // a sell far under the market sells the dollars typed, counted where it fills
  const sold = d.ok("/api/order/limit", { ...at(m.bid / 2, { far_ok: true }), is_buy: false });
  assert.ok(Number(sold.size) * m.bid <= 100.01 && sold.notional_usd > 95 && sold.notional_usd <= 100.01, JSON.stringify(sold));
});

test("Cancel yours at a price where a task works ends the task and names it, as the core does", () => {
  const d = desk();
  const { id } = d.ok("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 1000, offset_ticks: 8 });
  d.run(8);
  const order = d.sim.state().orders.find((o) => o.coin === "HYPE" && !o.tpsl);
  assert.ok(order, "the task's order rests");
  assert.deepEqual(d.ok("/api/oneclick/cancel-level", { coin: "HYPE", px: Number(order.px) }), { canceled: 1, stopped: [`Smart Maker #${id} stopped`] });
  assert.equal(d.sim.state().chases.find((c) => c.id === id).outcome, "canceled");
});

test("the DOM ladder: 1-click is locked until armed, a click places a post-only order, a level is cleared, an order moves", () => {
  const d = desk();
  const m = d.sim.byCoin.get("HYPE");
  const px = Number((m.bid - 6 * m.tick).toFixed(m.d));
  assert.deepEqual(d.ok("/api/oneclick/arm", { on: false }), { one_click: false });
  assert.equal(d.refused("/api/oneclick/order", { coin: "HYPE", is_buy: true, px, usd: 100 }), "1-click trading is off - unlock it in the order book header first");
  assert.deepEqual(d.ok("/api/oneclick/arm", { on: true }), { one_click: true });
  assert.equal(d.sim.state().one_click, true);
  assert.deepEqual(d.ok("/api/oneclick/order", { coin: "HYPE", is_buy: true, px, usd: 100 }), { ok: true });
  assert.match(d.refused("/api/oneclick/order", { coin: "HYPE", is_buy: true, px: m.ask + m.tick, usd: 100 }), /^post-only order would cross the book/);
  assert.match(d.refused("/api/oneclick/order", { coin: "HYPE", is_buy: true, px, usd: 5 }), /minimum value of \$10/);
  const order = d.sim.state().orders.find((o) => o.coin === "HYPE" && !o.tpsl);
  assert.equal(order.movable, true);
  // a click on another price moves it: cancel and place again, post-only
  const moved = d.ok("/api/orders/move", { coin: "HYPE", kind: "limit", px: px - 4 * m.tick, oid: order.oid });
  assert.deepEqual(Object.keys(moved).sort(), ["kind", "moved", "px"]);
  assert.equal(moved.kind, "limit");
  assert.equal(moved.moved, 1);
  assert.equal(typeof moved.px, "string", "the price comes back as a wire string");
  assert.match(d.refused("/api/orders/move", { coin: "HYPE", kind: "limit", px: m.ask + m.tick, oid: d.sim.state().orders.find((o) => !o.tpsl).oid }), /must stay below the last price/);
  assert.deepEqual(d.ok("/api/oneclick/cancel-level", { coin: "HYPE", px: Number(moved.px) }), { canceled: 1 });
  assert.equal(d.refused("/api/oneclick/cancel-level", { coin: "HYPE", px: Number(moved.px) }), "no order of yours at this price");
  d.ok("/api/oneclick/order", { coin: "HYPE", is_buy: true, px, usd: 100 });
  const resting = d.sim.state().orders.find((o) => !o.tpsl);
  assert.deepEqual(d.ok("/api/orders/cancel", { coin: "HYPE", oid: resting.oid }), { ok: true });
  assert.equal(d.refused("/api/orders/cancel", { coin: "HYPE", oid: resting.oid }), "no such open order");
  assert.deepEqual(d.ok("/api/cancel-market", { coin: "HYPE" }), { engines: 0, orders: 0 });
  {
    // the answer carries the panic epoch it started (the core counts them up from 1)
    const { epoch, ...rest } = d.ok("/api/cancel-all");
    assert.deepEqual(rest, { engines: 0, orders: 0 });
    assert.ok(Number.isInteger(epoch) && epoch >= 1, "a kill switch starts an epoch");
  }
});

// ---------------------------------------------------------------------------------------------
// the recording and the flow, from the simulated tape

test("recording: the status, the trades, the books and the flow are one tape, read back as the core reads it", () => {
  const d = desk();
  d.run(200);
  const status = d.read("/api/record/status");
  keysOf(status, ["on", "dir", "written", "dropped", "bytes", "ring_bytes", "segments", "first_ms", "error", "markets", "free_bytes", "margin_bytes", "choices", "market_day_bytes", "network"]);
  assert.equal(status.on, true);
  assert.ok(status.written > 0 && status.markets.HYPE > 0);
  const trades = d.read("/api/record/trades?coin=HYPE&limit=50");
  keysOf(trades, ["coin", "from_ms", "to_ms", "trades", "coverage", "dropped", "truncated"]);
  shaped(trades, { coin: S, from_ms: N, to_ms: N, trades: [(row) => Array.isArray(row) && row.length === 4 && typeof row[0] === "number" && typeof row[1] === "number" && typeof row[2] === "number" && (row[3] === "B" || row[3] === "A")], coverage: COVERAGE, dropped: N, truncated: B });
  assert.equal(trades.trades.length, 50);
  assert.equal(trades.truncated, true, "the newest 50 of more");
  assert.ok(trades.trades.every((row, i, all) => i === 0 || row[0] >= all[i - 1][0]), "oldest first");
  const all = d.read("/api/record/trades?coin=HYPE");
  assert.equal(all.truncated, false);
  assert.equal(all.trades.length, status.markets.HYPE, "every trade of the market the status counts");
  // the flow is the same trades, summed
  const flow = d.read("/api/record/flow?coin=HYPE&interval=60000&bucket=0.01");
  shaped(flow, { coin: S, from_ms: N, to_ms: N, interval_ms: N, bucket: N, bars: [{ t_ms: N, buy: N, sell: N, buy_usd: N, sell_usd: N, trades: N, levels: [[N, N, N]] }], profile: [[N, N, N]], coverage: COVERAGE, dropped: N, truncated: B });
  const buy = all.trades.filter((row) => row[3] === "B").reduce((sum, row) => sum + row[2], 0);
  const flowBuy = flow.bars.reduce((sum, bar) => sum + bar.buy, 0);
  assert.ok(Math.abs(buy - flowBuy) < 1e-6 * Math.max(1, buy), `the buys of the trades (${buy}) are the buys of the bars (${flowBuy})`);
  assert.equal(flow.bars.reduce((sum, bar) => sum + bar.trades, 0), all.trades.length);
  const books = d.read("/api/record/books?coin=HYPE&step=5000&limit=10");
  shaped(books, { coin: S, from_ms: N, to_ms: N, step_ms: N, books: [{ t_ms: N, bids: [[N, N]], asks: [[N, N]] }], coverage: COVERAGE, truncated: B });
  assert.ok(books.books.length > 0 && books.books[0].bids.length === 20);
  assert.equal(d.answer("GET", "/api/record/trades?coin=NOPE").body.error, "unknown market NOPE");
  assert.equal(d.answer("GET", "/api/record/trades").body.ok, false, "a read names its market");
  assert.equal(d.answer("GET", "/api/record/trades?coin=HYPE&from=5&to=2").body.error, "from is after to");
  // the open interest profile: sampled every 5 s with the same tape, in the core's shape and with its refusals
  d.run(400);
  const oi = d.read("/api/record/oi-profile?coin=HYPE&bucket=0.05");
  keysOf(oi, ["coin", "from_ms", "to_ms", "bucket", "levels", "totals", "intervals", "unplaced_oi", "skipped", "coverage", "truncated"]);
  const OI_LEVEL = { level: N, new_longs: N, new_shorts: N, longs_closing: N, shorts_closing: N, volume: N };
  shaped(oi, { coin: S, from_ms: N, to_ms: N, bucket: N, levels: [OI_LEVEL], totals: OI_LEVEL, intervals: N, unplaced_oi: N, skipped: N, coverage: COVERAGE, truncated: B });
  assert.equal(oi.bucket, 0.05);
  assert.ok(oi.intervals > 0 && oi.levels.length > 0, "the recording holds intervals of open interest and trades");
  assert.equal(oi.totals.level, 0);
  assert.equal(d.answer("GET", "/api/record/oi-profile?coin=NOPE").body.error, "unknown market NOPE");
  assert.equal(d.answer("GET", "/api/record/oi-profile").body.ok, false, "a read names its market");
  assert.equal(d.answer("GET", "/api/record/oi-profile?coin=HYPE&from=5&to=2").body.error, "from is after to");
  assert.equal(d.read("/api/record/oi-profile?coin=@107").intervals, 0, "a spot pair has no open interest");
});

test("recording size: the core's plan, its refusals in its words, a smaller ring says what it drops, and the size is taken up at once", () => {
  const d = desk();
  d.run(100);
  const GIB = 1024 ** 3;
  const before = d.read("/api/record/status");
  assert.equal(before.ring_bytes, 64 * 1024 * 1024);
  assert.deepEqual(before.choices, [64 * 1024 * 1024, GIB, 2 * GIB, 5 * GIB, 10 * GIB, 20 * GIB]);
  assert.equal(before.margin_bytes, 2 * GIB);
  assert.ok(before.free_bytes > 0 && before.market_day_bytes > 0);
  // a check changes nothing, and says what the size takes
  const checked = d.ok("/api/record/size", { bytes: 2 * GIB, check: true });
  shaped(checked, { applied: B, plan: { bytes: N, grows_by: N, free_bytes: N, margin_bytes: N, shrink: null } });
  assert.deepEqual([checked.applied, checked.plan.bytes, checked.plan.shrink], [false, 2 * GIB, null]);
  assert.equal(d.read("/api/record/status").ring_bytes, 64 * 1024 * 1024);
  // the core's words
  assert.equal(d.refused("/api/record/size", { bytes: 10 * 1024 }), "The recording size is from 64 MiB to 20 GiB.");
  assert.equal(d.refused("/api/record/size", { bytes: 30 * GIB }), "The recording size is from 64 MiB to 20 GiB.");
  assert.match(d.refused("/api/record/size", {}), /^missing field `bytes`/);
  d.sim.recording.pretend({ freeBytes: 21 * GIB });
  assert.equal(d.refused("/api/record/size", { bytes: 20 * GIB }), "20 GiB needs up to 20 GiB more disk space and this drive has 21 GiB free; KERF keeps 2 GiB free. Pick a smaller size or free some space.");
  d.sim.recording.pretend({ freeBytes: 120 * GIB });
  // taken up at once
  const taken = d.ok("/api/record/size", { bytes: 2 * GIB });
  assert.equal(taken.applied, true);
  assert.equal(taken.status.ring_bytes, 2 * GIB);
  assert.equal(d.read("/api/record/status").ring_bytes, 2 * GIB);
  assert.equal(d.sim.state().recording.ring_bytes, 2 * GIB, "the state frames say it too");
  // a desk that has run for days: a smaller ring says what it drops, then drops it
  const day = 86_400_000;
  d.sim.recording.pretend({ usedBytes: 1.5 * GIB, sinceMs: d.sim.recording.host.now() - 10 * day });
  const shrink = d.ok("/api/record/size", { bytes: GIB, check: true }).plan.shrink;
  shaped(shrink, { bytes_now: N, drops_bytes: N, drops_segments: N, keeps_bytes: N, first_ms: N, keeps_from_ms: N });
  assert.ok(shrink.drops_bytes > 0.4 * GIB && shrink.drops_bytes < 0.6 * GIB, JSON.stringify(shrink));
  assert.ok(shrink.keeps_from_ms > shrink.first_ms, "the history that goes is the oldest");
  assert.equal(d.read("/api/record/status").ring_bytes, 2 * GIB, "the check deleted nothing");
  const used = d.read("/api/record/status").bytes;
  d.ok("/api/record/size", { bytes: GIB });
  assert.ok(d.read("/api/record/status").bytes <= GIB, "what was over the new size is gone");
  assert.ok(d.read("/api/record/status").bytes < used);
});

// ---------------------------------------------------------------------------------------------
// price alerts, analytics and CSV, layouts, accounts, extensions, windows

test("price alerts: added at a level on the side the price is not, listed in the state, removed once", () => {
  const d = desk();
  const mark = d.mark("ETH");
  const added = d.ok("/api/alerts", { coin: "ETH", px: mark * 1.05, note: "breakout" });
  keysOf(added, ["id", "way", "level"]);
  assert.equal(added.way, "up");
  assert.equal(added.level, mark * 1.05, "a horizontal alert's level is its price");
  assert.equal(d.ok("/api/alerts", { coin: "ETH", px: mark * 0.95 }).way, "down");
  const listed = d.sim.state().price_alerts;
  shaped(listed, [{ id: N, coin: S, px: N, way: oneOf("up", "down"), note: S, created_ms: N, fired_ms: nullable(N), fired_px: nullable(N) }]);
  assert.equal(listed.length, 2);
  d.ok("/api/alerts/remove", { id: added.id });
  assert.equal(d.sim.state().price_alerts.length, 1);
  assert.equal(d.refused("/api/alerts/remove", { id: added.id }), "no such alert");
  assert.ok(d.refused("/api/alerts", { coin: "ETH", px: -1 }).length > 5);
});

test("price alerts on a sloped line and on a zone: the answer carries the level, the state carries the line or the zone, they fire where the core fires them, and the refusals are the core's words", () => {
  const d = desk();
  const mark = d.mark("ETH");
  const now = d.sim.now;
  const HOUR = 3_600_000;
  // a rising line: 10 % under the price an hour ago, 30 % over it an hour from now, so 10 % over it now
  const rising = { t1: now - HOUR, p1: mark * 0.9, t2: now + HOUR, p2: mark * 1.3, extend: "right" };
  const line = d.ok("/api/alerts", { coin: "ETH", line: rising, note: "trend line" });
  shaped(line, { id: N, way: oneOf("up", "down"), level: N });
  assert.equal(line.way, "up", "the line is over the price now");
  assert.ok(Math.abs(line.level - mark * 1.1) < mark * 1e-9, `the level is the line's price now: ${line.level}`);
  // a zone above the price, to enter
  const zone = d.ok("/api/alerts", { coin: "ETH", zone: { lo: mark * 1.02, hi: mark * 1.04 }, note: "box" });
  shaped(zone, { id: N, way: oneOf("up", "down"), level: N });
  assert.equal(zone.level, mark * 1.02, "a zone's level is its low edge");
  const LINE = { t1: N, p1: N, t2: N, p2: N, extend: oneOf("none", "right", "both") };
  const ZONE = { lo: N, hi: N, on: oneOf("enter", "exit") };
  const listed = d.sim.state().price_alerts;
  shaped(listed, [{ id: N, coin: S, px: N, way: oneOf("up", "down"), note: S, created_ms: N, fired_ms: nullable(N), fired_px: nullable(N) }]);
  assert.deepEqual(listed.find((a) => a.id === line.id).line, rising);
  assert.deepEqual(listed.find((a) => a.id === zone.id).zone, { lo: mark * 1.02, hi: mark * 1.04, on: "enter" }, "a zone is entered unless it says otherwise");
  shaped(listed.find((a) => a.id === line.id).line, LINE);
  shaped(listed.find((a) => a.id === zone.id).zone, ZONE);
  // drawn right to left: the same line, kept left to right
  const flipped = d.ok("/api/alerts", { coin: "ETH", line: { t1: now + HOUR, p1: mark * 1.3, t2: now - HOUR, p2: mark * 0.9, extend: "both" } });
  assert.deepEqual(
    [d.sim.state().price_alerts.find((a) => a.id === flipped.id).line.t1, d.sim.state().price_alerts.find((a) => a.id === flipped.id).line.p1],
    [now - HOUR, mark * 0.9],
  );
  // what the core refuses
  assert.equal(d.refused("/api/alerts", { coin: "ETH", line: rising, zone: { lo: 1, hi: 2 } }), "an alert is a price, a line or a zone, not two of them");
  assert.equal(d.refused("/api/alerts", { coin: "ETH", line: { ...rising, extend: "none", t2: now - 1 } }), "the line ends before now: it could never fire");
  assert.equal(d.refused("/api/alerts", { coin: "ETH", line: { ...rising, p2: -1 } }), "a line needs two prices above zero");
  assert.equal(d.refused("/api/alerts", { coin: "ETH", line: { ...rising, t2: rising.t1 } }), "a line needs two points at different times");
  assert.equal(d.refused("/api/alerts", { coin: "ETH", zone: { lo: mark, hi: mark } }), "a zone needs two different prices above zero");
  assert.match(d.refused("/api/alerts", { coin: "ETH", zone: { lo: mark * 0.99, hi: mark * 1.01 } }), /^the price \([\d.]+\) is already inside [\d.]+-[\d.]+: the alert would fire at once$/);
  const leaving = d.ok("/api/alerts", { coin: "ETH", zone: { lo: mark * 0.99, hi: mark * 1.01, on: "exit" } });
  assert.equal(leaving.level, mark * 0.99, "leaving a zone the price is inside is not refused");
  assert.match(d.refused("/api/alerts", { coin: "ETH", zone: { lo: mark * 1.5, hi: mark * 1.6, on: "exit" } }), /is already outside .*: the alert would fire at once$/);
  // the price goes into the zone: entering fires, and the one that waits to leave the zone around the price fires too; the line, still far over the price, waits
  d.jump("ETH", 1.03);
  d.run(120);
  const after = d.sim.state().price_alerts;
  assert.ok(after.find((a) => a.id === zone.id).fired_ms !== null, "the zone was entered");
  assert.ok(after.find((a) => a.id === leaving.id).fired_ms !== null, "the zone around the old price was left");
  assert.equal(after.find((a) => a.id === line.id).fired_ms, null, "the line waits");
  assert.ok(after.find((a) => a.id === zone.id).fired_px >= mark * 1.02 && after.find((a) => a.id === zone.id).fired_px <= mark * 1.04, "it fired at a price inside the zone");
});

test("analytics and the journal: the days, the metrics and the CSV are one set of fills", () => {
  const d = desk(8);
  d.open("HYPE", true, 2000);
  d.ok("/api/positions/close", { coin: "HYPE", fraction: 1 });
  d.run(40);
  // the Leak Audit, the day counter and the queue model's fit (v1.3)
  const leaks = d.read("/api/analytics/leaks?range=today");
  shaped(leaks, { range: S, from_ms: N, to_ms: N });
  shaped(leaks.total, { fills: N, volume_usd: N, fees_usd: N, kerf_fee_usd: N, funding_usd: N, priority_usd: N, total_usd: N });
  assert.equal(leaks.by_hour.length, 24);
  // the spread: the book's half spread at the booking (the sandbox's send), a cost on a taker fill and a gain on a maker one
  assert.equal(typeof leaks.total.spread_usd, "number", "the sandbox measures the half spread at its booking");
  assert.equal(leaks.total.spread_fills, leaks.total.fills);
  assert.equal(leaks.by_market.reduce((sum, row) => sum + row.fills, 0), leaks.total.fills);
  assert.ok(Math.abs(leaks.by_hour.reduce((sum, row) => sum + row.total_usd, 0) - leaks.total.total_usd) < 1e-6);
  assert.equal(d.read("/api/analytics/leaks?range=30d").range, "30d");
  assert.equal(d.answer("GET", "/api/analytics/leaks?range=forever").body.ok, false);
  assert.equal(d.answer("GET", "/api/analytics/leaks?range=today&start_h=24").body.ok, false);
  const today = d.read("/api/cost/today?start_h=3");
  shaped(today, { start_ms: N, start_h: N, fees_usd: N, fills: N, complete: B });
  assert.equal(today.start_h, 3);
  assert.equal(d.answer("GET", "/api/cost/today?start_h=x").body.ok, false);
  const accuracy = d.read("/api/cost/accuracy?range=today");
  shaped(accuracy, { range: S, from_ms: N });
  assert.deepEqual(accuracy.total, { orders: 0, compared: 0, median_abs_diff_bps: null, median_diff_bps: null, median_abs_wait_bps: null, median_abs_diff_less_wait_bps: null, in_range_pct: null });
  assert.equal(d.answer("GET", "/api/cost/accuracy?range=forever").body.ok, false);
  const fit = d.read("/api/queue/fit");
  shaped(fit, { orders: N, own_share: N, complete: B });
  assert.deepEqual(fit.model, fit.tapes);
  assert.deepEqual(fit.calibration.map((c) => c.horizon_s), [10, 30, 60]);
  shaped(d.read("/api/priority"), { fast_cancels: B, working: N });
  shaped(d.ok("/api/priority/allow"), { until_ms: N, working: N });
  const analytics = d.read("/api/analytics?range=7d");
  shaped(analytics, { from_ms: N, to_ms: N, curve: [[N, N]], days: [{ date: S, start_ms: N, net_usd: N, realized_usd: N, fees_usd: N, funding_usd: N, fills: N, closing_fills: N, volume_usd: N }], metrics: { net_usd: N, realized_usd: N, fees_usd: N, funding_usd: N, volume_usd: N, maker_pct: nullable(N), fills: N, closing_fills: N, wins: N, losses: N, win_rate_pct: nullable(N), profit_factor: nullable(N), avg_win_usd: nullable(N), avg_loss_usd: nullable(N), expectancy_usd: nullable(N), largest_win_usd: nullable(N), largest_loss_usd: nullable(N), max_drawdown_usd: N, best_day: nullable(ANY), worst_day: nullable(ANY), active_days: N, winning_days: N, sharpe_active_days: nullable(N) } });
  const journal = d.read("/api/journal?range=session");
  shaped(journal, { range: S, from_ms: N, network: S, mode: S, rows: [{ coin: S, name: S, trades: N, volume_usd: N, maker_pct: nullable(N), saved_vs_taker_usd: N, saved_vs_twap_usd: N, fees_usd: N, builder_fees_usd: N, realized_pnl_usd: N, funding_usd: N, net_pnl_usd: N, markout_5s_bps: nullable(N), markout_30s_bps: nullable(N) }], total: { coin: oneOf("*") }, file: ANY });
  assert.ok(Math.abs(journal.total.net_pnl_usd - analytics.metrics.net_usd) < 1e-6, "one net in the journal and in the analytics");
  assert.match(d.sim.csv(), /^time_utc,trade_id,market,name,owner,side,price,size,notional_usd,liquidity,fee_usd,builder_fee_usd,realized_pnl_usd,/, "the session CSV has the core's header");
  assert.ok(d.sim.analyticsCsv("7d").startsWith("date_utc,net_usd,realized_usd,fees_usd,funding_usd,fills,closing_fills,volume_usd"), "the days CSV");
  assert.equal(d.answer("GET", "/api/analytics?range=forever").body.ok, false);
});

test("v1.1 routes: the leak audit, the fee tier, the referral code and the feeds switch answer in the core's shapes", () => {
  const d = desk(8);
  d.open("HYPE", true, 2000);
  d.ok("/api/positions/close", { coin: "HYPE", fraction: 1 });
  d.run(40);
  const tca = d.read("/api/analytics/tca?range=session");
  shaped(tca, {
    range: S,
    from_ms: N,
    to_ms: N,
    fills: N,
    volume_usd: N,
    fees: { paid_usd: nullable(N), paid_bps: nullable(N), maker_volume_usd: nullable(N), taker_volume_usd: nullable(N), maker_pct: nullable(N), maker_saved_usd: nullable(N), vip_saved_usd: nullable(N), builder_paid_usd: nullable(N), taker_only_usd: nullable(N) },
    adverse: { maker_fills: N, measured_5s: N, measured_30s: N, cost_5s_usd: nullable(N), cost_5s_bps: nullable(N), cost_30s_usd: nullable(N), cost_30s_bps: nullable(N) },
    funding: { net_usd: nullable(N), paid_usd: nullable(N), received_usd: nullable(N), cost_bps: nullable(N) },
    slippage: { taker_fills: N, slippage_usd: nullable(N), slippage_bps: nullable(N), stops: N, stop_overrun_usd: nullable(N), stop_overrun_bps: nullable(N) },
    main_leak: { key: oneOf("fees", "adverse", "funding", "slippage", "stop_overrun", "none"), usd: nullable(N), bps: nullable(N) },
  });
  assert.ok(tca.fills > 0, "the audit counts the sandbox's own fills");

  const tier = d.read("/api/fee-tier");
  shaped(tier, {
    tier: oneOf("standard", "pro", "desk"),
    vol_14d_usd: nullable(N),
    cum_vlm_usd: nullable(N),
    is_kerf_referral: B,
    referred_by: nullable(S),
    can_set_referrer: B,
    effective_f: nullable(N),
    effective_f_growth: nullable(N),
    effective_bps: N,
    effective_bps_growth: N,
    cap_reached: B,
    updated_ms: nullable(N),
    stale: B,
    source: oneOf("exchange", "paper"),
  });
  assert.match(d.refused("/api/referral/apply", { code: "KERF" }), /no account is set|switch to LIVE to bind the code/, "a desk with no account, or in PAPER, does not bind the code");
  assert.match(d.refused("/api/referral/apply", { code: "OTHER" }), /only the code KERF/, "no other code is bound from here");

  const feeds = d.read("/api/reference-feeds");
  shaped(feeds, { enabled: B, source: oneOf("cli", "config", "off"), hosts: [S], restart_required: B });
  assert.equal(feeds.enabled, false, "the feeds are off until the visitor agrees");
});

test("Top traders: off until the switch is turned on with consent, then the first ranking is read, a table and its marks follow, and the settings and the flag are the core's", () => {
  const d = desk();
  const view = (route = "/api/top-traders") => d.read(route);
  const status = { window: S, count: N, traders: N, read: N, period_ms: N, spacing_ms: N, budget_per_min: N, weight_per_read: N, used_last_min: N, in_flight: B, paused_until: nullable(N), stats: { reads: N, errors: N, rate_limited: N, events: N, last_error: nullable(S) } };
  const trader = { rank: N, address: S, name: nullable(S), label: S, pnl: N, roi: N, volume: N, account_value: N, perp_value: nullable(N), read_ms: nullable(N), stale: B, error: nullable(S), positions: [{ coin: S, side: oneOf("long", "short"), szi: N, size: N, entry_px: N, mark_px: nullable(N), liquidation_px: nullable(N), unrealized_pnl: N, leverage: N, cross: B, position_value: N }], positions_total: N, exposure_usd: N, live: B, live_ms: nullable(N) };
  const event = { id: N, t_ms: N, rank: N, address: S, name: nullable(S), coin: S, change: oneOf("opened", "increased", "reduced", "closed", "flipped"), side: oneOf("long", "short"), before_szi: N, after_szi: N, delta: N, px: N, usd: N, since_ms: nullable(N), text: S, alert: B, source: oneOf("poll", "fill"), fill_time_ms: nullable(N), dir: nullable(S), closed_pnl: nullable(N), fills: nullable(N) };
  // the live fills (docs/api-spec.md 3.31): the state of the streams, one sentence for the panel, and the numbers behind the warning of a high number of streams
  const live = { enabled: B, state: oneOf("off", "idle", "connecting", "on", "fallback", "unavailable"), reason: nullable(S), summary: S, streams: N, acked: N, max: N, max_setting: N, room: N, others_left: N, warning: nullable(S), allowance: N, reserve: N, desk_users: N, desk_connections: N, used: N, connection_open: B, connected: B, last_rx_ms: nullable(N), retry_at_ms: nullable(N), dropped: N, queue: { frames: N, fills: N, cap_fills: N, pushed_fills: N, dropped_fills: N, dropped_control: N }, traders: [{ rank: N, address: S, since_ms: nullable(N), acked: B, messages: N, fills: N, last_message_ms: nullable(N) }] };
  const mark = { rank: N, address: S, label: S, name: nullable(S), side: oneOf("long", "short"), size: N, entry_px: N, liquidation_px: nullable(N), unrealized_pnl: N, leverage: N, position_value: N, read_ms: N, stale: B };
  const source = { host: S, checks: N, downloads: N, not_modified: N, last_ok_ms: nullable(N), last_download_ms: nullable(N), next_check_ms: nullable(N), refresh_every_ms: N, bytes: N, rows: N, rows_skipped: N, took_ms: nullable(N), error: nullable({ reason: S, at_ms: N }) };
  const shape = { t: S, enabled: B, state: oneOf("off", "loading", "ok", "stale", "no_data", "unavailable"), reason: nullable(S), last_good_ms: nullable(N), at_ms: N, network: S, settings: { count: N, window: oneOf("day", "week", "month", "all_time"), alerts: B, live_fills: B, live_max: N }, note: nullable(S), source, coin: S, traders: [trader], events: [event], marks: [mark], live: nullable(live) };

  // off: the page may ask, and nothing is read or listed
  const off = view();
  shaped(off, shape);
  assert.deepEqual([off.state, off.enabled, off.traders.length, off.events.length, off.marks.length, "status" in off], ["off", false, 0, 0, 0, false]);
  assert.equal(off.live, null, "no live part while the feature is off");
  const sw = view("/api/top-traders/switch");
  shaped(sw, { enabled: B, source: oneOf("cli", "config", "off"), host: S, hosts: [S], url: S, restart_required: B });
  assert.deepEqual([sw.enabled, sw.source, sw.host, sw.hosts, sw.restart_required], [false, "off", "stats-data.hyperliquid.xyz", ["stats-data.hyperliquid.xyz"], false]);
  assert.match(d.refused("/api/top-traders/config", { refresh: true }), /Top traders is off: switch it on first/);

  // on needs the person's consent, in the core's words and code; the refusal changes nothing
  for (const body of [{ enabled: true }, { enabled: true, consent: false }]) {
    const given = d.answer("POST", "/api/top-traders/switch", body);
    assert.deepEqual([given.status, given.body.ok, given.body.code], [400, false, "consent_required"]);
    assert.match(given.body.error, /needs your consent.*stats-data\.hyperliquid\.xyz.*does not document/);
  }
  assert.equal(view("/api/top-traders/switch").enabled, false);
  const on = d.ok("/api/top-traders/switch", { enabled: true, consent: true });
  assert.deepEqual([on.enabled, on.source], [true, "config"]);
  assert.ok(d.sim.hello().zero_trust.top_traders, "the hello names the switch");
  assert.deepEqual(d.sim.hello().zero_trust.top_traders_hosts, ["stats-data.hyperliquid.xyz"]);

  // the first ranking is being read, then the table
  assert.equal(view().state, "loading");
  assert.equal(view().traders.length, 0);
  d.run(80);
  const ok = view();
  shaped(ok, { ...shape, status });
  assert.equal(ok.state, "ok");
  assert.equal(ok.traders.length, 20, "20 by default");
  assert.deepEqual(ok.traders.map((t) => t.rank), Array.from({ length: 20 }, (_, i) => i + 1));
  assert.ok(ok.traders.every((t, i) => i === 0 || t.pnl <= ok.traders[i - 1].pnl), "ranked by the profit of the window");
  assert.deepEqual([ok.status.budget_per_min, ok.status.weight_per_read, ok.status.spacing_ms, ok.status.period_ms], [40, 2, 3000, 60000]);
  d.run(3000);
  const later = view();
  assert.ok(later.status.read >= 15, "the traders are read in turn");
  assert.ok(later.traders.some((t) => t.positions.length > 0), "positions have been read");
  assert.ok(later.marks.every((m) => m.entry_px > 0 && later.traders.some((t) => t.rank === m.rank)), "a mark belongs to a followed trader");
  assert.ok(later.events.length > 0, "a position changed between two reads");
  assert.ok(later.events.every((e) => e.text.startsWith("#" + e.rank + " ")), "an event reads like the alert");
  assert.ok(d.messages.some((m) => m.t === "top_traders"), "the desk pushed the view");
  assert.ok(d.sim.state().alerts.some((a) => /^#\d+ /.test(a.message)), "and announced a change as an alert");

  // the live fills: four streams by default (the desk's own account uses one and three places stay free for other programs), the sentence of the desk, the fills
  // of a streamed trader as events of their own, and the setting that is refused out of range
  const streaming = view();
  shaped(streaming, shape);
  assert.deepEqual([streaming.settings.live_fills, streaming.settings.live_max], [true, 4]);
  const l = streaming.live;
  assert.deepEqual([l.enabled, l.state, l.streams, l.acked, l.max, l.max_setting, l.room, l.reserve, l.desk_users, l.allowance, l.others_left, l.warning], [true, "on", 4, 4, 8, 4, 4, 3, 1, 10, 5, null]);
  assert.match(l.summary, /^4 of 4 live \(the setting\); the rest are read every 60 s: the exchange allows 10 streamed accounts per IP and this desk uses 5\.$/);
  assert.equal(streaming.traders.filter((t) => t.live).length, 4, "four traders are followed live");
  assert.ok(streaming.traders.filter((t) => t.live).every((t) => t.live_ms > 0) && streaming.traders.filter((t) => !t.live).every((t) => t.live_ms === null), "a stream has a last message, a polled trader none");
  assert.deepEqual(l.traders.map((t) => t.rank), streaming.traders.filter((t) => t.live).map((t) => t.rank));
  const filled = streaming.events.filter((e) => e.source === "fill");
  assert.ok(filled.length > 0, "a fill of a streamed trader is an event");
  assert.ok(filled.every((e) => /^(Open|Close) (Long|Short)$|^(Long|Short) > (Long|Short)$/.test(e.dir) && e.fills >= 1 && e.fill_time_ms > 0 && e.since_ms >= 0 && e.fill_time_ms <= e.t_ms && Number.isFinite(e.closed_pnl)), "the exchange's own words, the fill's time, how many fills, how long after");
  assert.ok(streaming.events.filter((e) => e.source === "poll").every((e) => e.dir === null && e.fill_time_ms === null && e.fills === null), "a change seen between two reads has none of it");
  assert.equal(new Set(streaming.events.map((e) => e.id)).size, streaming.events.length);
  // 0 follows none, 5 to 8 carry the desk's warning (10 - its accounts - the streams), the rest of the setting is the core's bound and words
  assert.deepEqual(d.ok("/api/top-traders/config", { live_max: 0 }).settings.live_max, 0);
  assert.deepEqual([view().live.state, view().live.streams, view().live.warning, view().traders.filter((t) => t.live).length], ["off", 0, null, 0]);
  assert.match(view().live.summary, /^No trader is followed live \(the setting is 0\): every trader is read every \d+ s\.$/);
  d.ok("/api/top-traders/config", { live_max: 7 });
  assert.deepEqual([view().live.max_setting, view().live.warning, view().live.others_left, view().live.reserve], [7, "Other programs on this IP address will have 2 streamed accounts left.", 2, 1]);
  d.sim.top.setDeskUsers(3);
  assert.equal(view().live.warning, "Other programs on this IP address will have 1 streamed account left.");
  d.sim.top.setDeskUsers(1);
  for (const bad of [9, -1, 4.5, "4", null, "many"]) assert.match(d.refused("/api/top-traders/config", { live_max: bad }), /^Top traders can follow 0 to 8 traders live: live_max is a whole number from 0 to 8$/, JSON.stringify(bad));
  assert.equal(view().settings.live_max, 7, "a refusal changes nothing");
  d.ok("/api/top-traders/config", { live_max: 4, live_fills: false });
  assert.deepEqual([view().live.enabled, view().live.state, view().settings.live_fills, view().live.summary.startsWith("Live fills are off:")], [false, "off", false, true]);
  assert.match(d.refused("/api/top-traders/config", { live_fills: "yes" }), /live_fills/);
  d.ok("/api/top-traders/config", { live_fills: true });
  d.sim.top.setLiveFailure("Hyperliquid refused a subscription: treated as no room, the traders are polled");
  assert.deepEqual([view().live.state, view().live.streams], ["fallback", 0]);
  assert.match(view().live.summary, /^Live fills are paused, every trader is read every 60 s: Hyperliquid refused a subscription.* Next try in \d+ min\.$/);
  d.sim.top.setLiveFailure(null);

  // the settings: the core's bounds and words
  assert.deepEqual(d.ok("/api/top-traders/config", { count: 7, window: "day", alerts: false }), { settings: { count: 7, window: "day", alerts: false, live_fills: true, live_max: 4 } });
  assert.equal(view().traders.length, 7);
  assert.match(d.refused("/api/top-traders/config", { count: 0 }), /at least 1 and at most 50/);
  assert.match(d.refused("/api/top-traders/config", { count: 51 }), /at least 1 and at most 50/);
  assert.match(d.refused("/api/top-traders/config", { window: "year" }), /unknown variant "year"/);
  d.ok("/api/top-traders/config", { refresh: true });
  assert.match(d.refused("/api/top-traders/config", { refresh: true }), /less than 5 minutes ago/);

  // failures say why and when it was good; testnet says it is not there
  d.sim.top.setFailure("the leaderboard host answered HTTP 503");
  const stale = view();
  assert.deepEqual([stale.state, stale.reason, stale.source.error.reason], ["stale", "the leaderboard host answered HTTP 503", "the leaderboard host answered HTTP 503"]);
  assert.ok(stale.last_good_ms > 0 && stale.traders.length > 0, "the ranking last read stays");
  d.sim.top.setFailure(null);
  d.sim.top.setNetwork("testnet");
  assert.deepEqual([view().state, view().traders.length, "status" in view()], ["unavailable", 0, false]);
  d.sim.top.setNetwork("mainnet");

  // the flag wins over the switch
  d.sim.top.setSource("cli");
  assert.equal(view("/api/top-traders/switch").source, "cli");
  assert.match(d.refused("/api/top-traders/switch", { enabled: false }, 409), /--allow-top-traders, which wins over this switch/);
  d.sim.top.setSource("off");
  const closed = d.ok("/api/top-traders/switch", { enabled: false });
  assert.deepEqual([closed.enabled, closed.source], [false, "off"]);
  assert.deepEqual([view().state, view().traders.length], ["off", 0], "off again: nothing is listed");
});

test("layouts: saved by name, listed with their time, replaced by the same name, removed", () => {
  const d = desk();
  const saved = d.ok("/api/layouts/save", { name: "Scalping", layout: { tabs: [1, 2] } });
  shaped(saved, { layouts: [{ name: S, layout: ANY, saved_ms: N }] });
  d.ok("/api/layouts/save", { name: "scalping", layout: { tabs: [3] } });
  const listed = d.read("/api/layouts");
  shaped(listed, { layouts: [{ name: S, layout: ANY, saved_ms: N }], note: nullable(S) });
  assert.equal(listed.layouts.length, 1, "the same name, letter case aside, replaces");
  assert.deepEqual(listed.layouts[0].layout, { tabs: [3] });
  assert.deepEqual(d.ok("/api/layouts/remove", { name: "Scalping" }).layouts, []);
  assert.ok(d.refused("/api/layouts/save", { name: "", layout: {} }).length > 5);
});

test("layouts: renamed to a name no other layout has (its own name in another letter case is a rename), with the core's refusals; no count limit; a layout at most 128 KiB and the file at most 16 MiB", () => {
  const d = desk();
  d.ok("/api/layouts/save", { name: "Scalping", layout: { v: 2, workspace: { root: null, panels: {} } } });
  d.ok("/api/layouts/save", { name: "Pairs", layout: { v: 1, tab: "pairs" } });
  const before = d.read("/api/layouts").layouts;
  const renamed = d.ok("/api/layouts/rename", { name: "scalping", to: "  Fast hands  " });
  shaped(renamed, { layouts: [{ name: S, layout: ANY, saved_ms: N }] });
  assert.deepEqual(renamed.layouts.map((l) => l.name), ["Fast hands", "Pairs"], "renamed where it was, trimmed");
  assert.equal(renamed.layouts[0].saved_ms, before[0].saved_ms, "a rename is not a save");
  assert.deepEqual(renamed.layouts[0].layout, before[0].layout, "and keeps what it holds");
  assert.deepEqual(d.ok("/api/layouts/rename", { name: "pairs", to: "PAIRS" }).layouts.map((l) => l.name), ["Fast hands", "PAIRS"], "its own name in another case is a rename");
  assert.equal(d.refused("/api/layouts/rename", { name: "Fast hands", to: "pairs" }), 'a layout is already called "pairs"');
  assert.equal(d.refused("/api/layouts/rename", { name: "Gone", to: "x" }), 'no layout is called "Gone"');
  assert.equal(d.refused("/api/layouts/rename", { name: "PAIRS", to: " " }), "a layout's name is 1-40 characters");
  assert.equal(d.refused("/api/layouts/rename", { name: "PAIRS", to: "x".repeat(41) }), "a layout's name is 1-40 characters");
  assert.equal(d.refused("/api/layouts/rename", { name: "PAIRS", to: "a\nb" }), "a layout's name is 1-40 characters");
  assert.deepEqual(d.read("/api/layouts").layouts.map((l) => l.name), ["Fast hands", "PAIRS"], "a refused rename changed nothing");
  // no limit on how many are saved
  for (let i = 0; i < 60; i += 1) d.ok("/api/layouts/save", { name: `l${i}`, layout: { v: 2, n: i } });
  assert.equal(d.read("/api/layouts").layouts.length, 62);
  // a layout at most 128 KiB, the file at most 16 MiB, in the core's words
  assert.match(d.refused("/api/layouts/save", { name: "big", layout: { blob: "x".repeat(128 * 1024) } }), /^this layout is \d+ bytes; a layout holds at most 131072$/);
  const fat = { blob: "x".repeat(131064 - 11) };
  const e2 = desk();
  for (let i = 0; i < 128; i += 1) e2.ok("/api/layouts/save", { name: `f${String(i).padStart(3, "0")}`, layout: fat });
  assert.match(e2.refused("/api/layouts/save", { name: "f128", layout: fat }), /^the saved layouts would take \d+ bytes; together they hold at most 16777216: remove one before saving another$/);
  assert.equal(e2.ok("/api/layouts/save", { name: "F005", layout: { v: 2 } }).layouts.length, 128, "replacing one when the file is full goes through");
  assert.equal(e2.ok("/api/layouts/remove", { name: "f000" }).layouts.length, 127);
  assert.equal(e2.ok("/api/layouts/save", { name: "f128", layout: { blob: "x".repeat(10_000) } }).layouts.length, 128, "and room is made by removing one");
});

// KERF Script: the library, a run, bars, a backtest, the saved scripts and the strategies, in the
// shapes of crates/kerf/src/api_script.rs (the engine itself is the desk's, as WebAssembly)

const PLOT = { name: S, kind: oneOf("line", "histogram", "band", "marker"), color: S, values: [nullable(N)] };
const MARKET = { coin: S, name: S, interval: oneOf("1m", "5m", "15m", "30m", "1h", "4h", "1d"), spot: B, complete: B, taker_bps: N, maker_bps: N, builder_bps: N, fees_source: oneOf("account", "base"), recorded: nullable({ intervals: [[N, N]], flow_bars: N, context_bars: N, dropped: N }), funding_rows: N };
const OUTPUT = { ok: B, inputs: [{ name: S, default: N, value: N }], plots: [PLOT], alerts: [{ name: S, bars: [N] }], signals: { enter_long: [N], exit_long: [N], enter_short: [N], exit_short: [N] }, settings: ANY, pane: oneOf("price", "below"), ops: N, ops_limit: N, bars: N, time: [N], closed: N, market: MARKET };
const TRADE = { side: oneOf("long", "short"), entry_ms: N, entry_px: N, exit_ms: N, exit_px: N, size: N, pnl: N, fees: N, funding: N, bars_held: N, entry_bar: N, exit_bar: N, reason: oneOf("signal", "reverse", "stop", "take_profit", "end") };
const STRATEGY = { id: N, name: S, coin: S, interval: S, entry: oneOf("smart_maker", "scaled", "ioc"), exit: oneOf("chase_close", "flatten"), limits: { max_notional_usd: N, max_trades_per_hour: N, kill_on_drawdown_usd: N }, order_usd: nullable(N), status: oneOf("running", "stopped", "killed", "failed"), reason: nullable(S), started_ms: N, last_bar_ms: N, evaluations: N, pnl: N, peak_pnl: N, position: N, actions: [{ t_ms: N, bar_ms: N, action: S, detail: S, ok: B }] };

test("scripts: the library, a run, the bars and a backtest answer in the shapes of the desk's routes", () => {
  loadScriptEngineSync();
  const d = desk();
  const library = d.read("/api/script/library");
  shaped(library, { library: [{ id: S, name: S, kind: oneOf("indicator", "strategy"), about: S, source: S }], functions: [S], series: [S], statements: [S], schema_version: N, limits: { source_bytes: N, statements: N, ops_per_bar: N, ops_fixed: N, plots: N, bars: N } });
  assert.equal(library.library.length, 18);
  const run = d.ok("/api/script/run", { source: 'input n = 5\nplot_line("s", sma(close, n))\nenter_long(crossover(close, sma(close, n)))', coin: "HYPE", interval: "5m", bars: 200, inputs: { n: 8 } });
  shaped(run, OUTPUT);
  assert.deepEqual(run.inputs, [{ name: "n", default: 5, value: 8 }]);
  const bars = d.ok("/api/script/bars", { coin: "HYPE", interval: "5m", bars: 60 });
  shaped(bars, { time: [N], open: [N], high: [N], low: [N], close: [N], volume: [N], buy_vol: [nullable(N)], sell_vol: [nullable(N)], oi: [nullable(N)], funding: [nullable(N)], mark: [nullable(N)], oracle: [nullable(N)], market: MARKET, closed: N });
  // Hyperliquid's 30-minute candles, which the TPO profile reads: on the grid of thirty minutes, and the core's words for a width it does not serve
  const half = d.ok("/api/script/bars", { coin: "HYPE", interval: "30m", bars: 100 });
  shaped(half, { time: [N], open: [N], high: [N], low: [N], close: [N], volume: [N], buy_vol: [nullable(N)], sell_vol: [nullable(N)], oi: [nullable(N)], funding: [nullable(N)], mark: [nullable(N)], oracle: [nullable(N)], market: MARKET, closed: N });
  assert.equal(half.market.interval, "30m");
  assert.equal(half.time.length, 100);
  assert.ok(half.time.every((t, i) => t % 1_800_000 === 0 && (i === 0 || t - half.time[i - 1] === 1_800_000)), "one candle every thirty minutes, on the half hour");
  assert.equal(d.refused("/api/script/bars", { coin: "HYPE", interval: "2m" }), 'unknown variant "2m", expected one of "1m", "5m", "15m", "30m", "1h", "4h", "1d"');
  const test_ = d.ok("/api/script/backtest", { source: "enter_long(close > sma(close, 5))\nexit_long(close < sma(close, 5))", coin: "HYPE", interval: "5m", bars: 300 });
  shaped(test_, {
    output: OUTPUT,
    report: {
      trades: [TRADE],
      equity: [[N, N]],
      drawdown: [[N, N]],
      metrics: { net_pnl: N, gross_pnl: N, fees: N, funding: N, max_drawdown: N, max_drawdown_pct: N, sharpe: N, sortino: N, profit_factor: nullable(N), win_rate: N, trades: N, avg_bars_held: N, avg_hold_ms: N, exposure_pct: N, return_pct: N },
      config: { order_usd: nullable(N), initial_equity: N, taker_bps: N, builder_bps: N, slippage_bps: N, use_funding: B, stop_loss_pct: nullable(N), take_profit_pct: nullable(N) },
      order_usd: N,
      stop_loss_pct: nullable(N),
      take_profit_pct: nullable(N),
    },
    csv: S,
  });
  assert.ok(d.refused("/api/script/backtest", { source: "enter_long(close > open)", coin: "HYPE", interval: "5m", config: { slippage_bps: 9000 } }).length > 5);
  assert.equal(d.refused("/api/script/run", { source: "let a = 1", coin: "NOPE", interval: "1m" }), "unknown market NOPE");
});

test("scripts: the bars of a spread of two markets answer in the shapes of the core's synthetic market, with the basis of a perp against its spot pair, and refuse what it refuses", () => {
  const d = desk();
  d.run(400);
  const SPREAD = { leg_a: S, leg_b: S, mode: oneOf("ratio", "diff", "basis_bps"), beta: N, legs: [MARKET] };
  const basis = d.ok("/api/script/bars", { coin: "HYPE", interval: "1m", bars: 200, spread: { leg_b: "@107", mode: "basis_bps" } });
  shaped(basis, { time: [N], open: [N], high: [N], low: [N], close: [N], volume: [nullable(N)], buy_vol: [nullable(N)], sell_vol: [nullable(N)], oi: [nullable(N)], funding: [nullable(N)], mark: [nullable(N)], oracle: [nullable(N)], market: { ...MARKET, spread: SPREAD }, closed: N });
  assert.equal(basis.market.name, "HYPE basis bps vs HYPE/USDC");
  assert.equal(basis.market.recorded, null, "a spread has no recording of its own");
  assert.equal(basis.market.complete, false);
  assert.deepEqual([basis.market.spread.leg_a, basis.market.spread.leg_b, basis.market.spread.mode, basis.market.spread.beta], ["HYPE", "@107", "basis_bps", 1]);
  assert.deepEqual(basis.volume.filter((v) => v !== null), [], "no volume");
  assert.deepEqual(basis.oi, [], "none of the recorded series");
  // the value is (perp - spot) / spot in bps, bar by bar, over the bars both markets have
  const perp = d.ok("/api/script/bars", { coin: "HYPE", interval: "1m", bars: 200 });
  const spot = d.ok("/api/script/bars", { coin: "@107", interval: "1m", bars: 200 });
  const at = new Map(spot.time.map((t, i) => [t, i]));
  assert.ok(basis.time.length >= 190, `${basis.time.length} bars in common`);
  basis.time.forEach((t, i) => {
    const a = perp.time.indexOf(t);
    const b = at.get(t);
    assert.ok(a >= 0 && b !== undefined, "both markets have the bar");
    const expected = ((perp.close[a] - spot.close[b]) / spot.close[b]) * 10_000;
    assert.ok(Math.abs(basis.close[i] - expected) < 1e-9, `bar ${i}: ${basis.close[i]} vs ${expected}`);
    assert.ok(basis.high[i] >= basis.low[i] && basis.high[i] === Math.max(basis.open[i], basis.close[i]), "the high and the low are the higher and the lower of the two");
  });
  assert.ok(basis.close.every((v) => Math.abs(v) < 50), "a perp and its spot pair are a few bps apart, not two walks apart");
  assert.deepEqual(basis.funding, perp.funding.filter((_, i) => at.has(perp.time[i])), "the funding of the perp");
  // the other modes, and a beta
  const ratio = d.ok("/api/script/bars", { coin: "HYPE", interval: "5m", bars: 100, spread: { leg_b: "BTC", mode: "ratio" } });
  assert.equal(ratio.market.name, "HYPE / BTC");
  const diff = d.ok("/api/script/bars", { coin: "ETH", interval: "5m", bars: 100, spread: { leg_b: "BTC", mode: "diff", beta: 0.05 } });
  assert.equal(diff.market.name, "ETH - 0.05 x BTC");
  assert.equal(diff.market.spread.beta, 0.05);
  const btc = d.ok("/api/script/bars", { coin: "BTC", interval: "5m", bars: 100 });
  const eth = d.ok("/api/script/bars", { coin: "ETH", interval: "5m", bars: 100 });
  assert.equal(diff.market.taker_bps, eth.market.taker_bps + btc.market.taker_bps, "the fees of both legs");
  // what the core refuses, in its words
  assert.equal(d.refused("/api/script/bars", { coin: "HYPE", interval: "1m", spread: { leg_b: "HYPE", mode: "ratio" } }), "a spread needs two different markets");
  assert.equal(d.refused("/api/script/bars", { coin: "HYPE", interval: "1m", spread: { leg_b: "NOPE", mode: "ratio" } }), "unknown market NOPE");
  assert.match(d.refused("/api/script/bars", { coin: "HYPE", interval: "1m", spread: { leg_b: "BTC", mode: "x" } }), /^unknown variant "x", expected one of "ratio", "diff", "basis_bps"$/);
  assert.equal(d.refused("/api/script/bars", { coin: "HYPE", interval: "1m", spread: { leg_b: "BTC", mode: "diff", beta: 0 } }), "beta is a positive number");
  assert.equal(d.refused("/api/script/bars", { coin: "HYPE", interval: "1m", spread: { mode: "ratio" } }), "missing field `leg_b`");
});

test("scripts: a script runs and backtests on a spread, over the bars the spread has and with the fees of both legs", () => {
  loadScriptEngineSync();
  const d = desk();
  d.run(400);
  const spread = { leg_b: "BTC", mode: "ratio" };
  const source = 'plot_line("s", sma(close, 5))\nenter_long(close > sma(close, 5))\nexit_long(close < sma(close, 5))';
  const bars = d.ok("/api/script/bars", { coin: "ETH", interval: "5m", bars: 100, spread });
  const run = d.ok("/api/script/run", { source, coin: "ETH", interval: "5m", bars: 100, spread });
  shaped(run, OUTPUT);
  assert.deepEqual(run.time, bars.time, "the script reads the bars of the spread");
  assert.equal(run.market.name, "ETH / BTC");
  assert.deepEqual([run.market.spread.leg_a, run.market.spread.leg_b, run.market.spread.mode], ["ETH", "BTC", "ratio"]);
  const eth = d.ok("/api/script/bars", { coin: "ETH", interval: "5m", bars: 100 }).market;
  const btc = d.ok("/api/script/bars", { coin: "BTC", interval: "5m", bars: 100 }).market;
  const test_ = d.ok("/api/script/backtest", { source, coin: "ETH", interval: "5m", bars: 200, spread });
  assert.equal(test_.output.market.name, "ETH / BTC");
  assert.equal(test_.report.config.taker_bps, eth.taker_bps + btc.taker_bps, "a backtest of a spread pays both legs' fees");
  // without a spread the same request is the one market's, as it was
  assert.equal(d.ok("/api/script/run", { source, coin: "ETH", interval: "5m", bars: 100 }).market.name, "ETH");
  assert.equal(d.refused("/api/script/run", { source, coin: "ETH", interval: "5m", spread: { leg_b: "ETH", mode: "ratio" } }), "a spread needs two different markets");
  assert.equal(d.refused("/api/script/backtest", { source, coin: "ETH", interval: "5m", spread: { leg_b: "NOPE", mode: "ratio" } }), "unknown market NOPE");
});

test("scripts: the bars the derivative panes read: open interest and the mark and oracle sampled by the recording, funding settled hourly, the 15m bars of the TPO", () => {
  const d = desk();
  d.run(2400);
  const bars = d.ok("/api/script/bars", { coin: "HYPE", interval: "1m", bars: 400 });
  const recorded = bars.oi.filter((v) => v !== null);
  assert.ok(recorded.length >= 3 && recorded.length < 20, `the recording began with the sandbox: ${recorded.length} bars`);
  assert.equal(bars.oi.length, bars.time.length);
  assert.deepEqual(
    bars.oi.map((v) => v !== null),
    bars.mark.map((v) => v !== null),
    "open interest, mark and oracle are recorded together",
  );
  assert.deepEqual(
    bars.oi.map((v) => v !== null),
    bars.oracle.map((v) => v !== null),
  );
  // open interest moves with what trades: it is not one number copied
  assert.ok(new Set(recorded).size > 1);
  assert.ok(bars.funding.every((v) => v !== null && Math.abs(v) < 0.01), "an hourly rate for every bar");
  // spot has no funding, no open interest and no oracle
  const spot = d.ok("/api/script/bars", { coin: "@107", interval: "1m", bars: 100 });
  assert.deepEqual(spot.oi, []);
  assert.deepEqual(spot.oracle, []);
  assert.deepEqual(spot.funding, []);
  // the TPO reads 15m bars, 800 of them
  const quarter = d.ok("/api/script/bars", { coin: "HYPE", interval: "15m", bars: 800 });
  assert.equal(quarter.time.length, 800);
  assert.ok(quarter.high.every((high, i) => high >= quarter.low[i] && high >= Math.max(quarter.open[i], quarter.close[i])));
  assert.ok(quarter.time.every((t, i) => t % 900_000 === 0 && (i === 0 || t - quarter.time[i - 1] === 900_000)));
});

test("scripts: saved scripts and strategies answer in the shapes of the desk's routes", () => {
  loadScriptEngineSync();
  const d = desk();
  const SAVED = { scripts: [{ name: S, source: S, saved_ms: N }] };
  assert.deepEqual(d.read("/api/scripts"), { scripts: [] });
  shaped(d.ok("/api/scripts/save", { name: "My EMA", source: 'plot_line("e", ema(close, 9))' }), SAVED);
  shaped(d.read("/api/scripts"), SAVED);
  assert.deepEqual(d.ok("/api/scripts/remove", { name: "My EMA" }), { scripts: [] });
  assert.ok(d.refused("/api/scripts/save", { name: "a/b", source: "" }).length > 5);
  assert.deepEqual(d.read("/api/script/strategies"), { strategies: [] });
  const body = { name: "Parity", source: "enter_long(close > 0)", coin: "HYPE", interval: "1m", limits: { max_notional_usd: 500, max_trades_per_hour: 6, kill_on_drawdown_usd: 50 }, entry: "smart_maker", exit: "chase_close" };
  shaped(d.ok("/api/script/strategy/start", body), STRATEGY);
  shaped(d.read("/api/script/strategies"), { strategies: [STRATEGY] });
  assert.ok(d.refused("/api/script/strategy/start", { ...body, limits: undefined }).startsWith("a strategy runs only with all three limits"));
  const stopped = d.ok("/api/script/strategy/stop", { id: 1, flatten: true });
  shaped(stopped, STRATEGY);
  assert.equal(stopped.status, "stopped");
  assert.equal(d.refused("/api/script/strategy/stop", { id: 7 }), "there is no strategy 7");
});

test("accounts: the overview follows the positions, discovery lists the example sub-accounts; saving, switching and the wallet are refused with the reason", () => {
  const d = desk(21);
  const before = d.ok("/api/accounts/overview");
  shaped(before, { accounts: [{ address: S, name: S, selected: B, account_value: nullable(N), margin_used: nullable(N), withdrawable: nullable(N), positions: N, unrealized_pnl: nullable(N), spot_usdc: nullable(N), error: nullable(S) }], skipped: N, read_ms: N, scope: S });
  assert.equal(before.accounts[0].positions, 0);
  d.open("HYPE", true, 5000);
  d.jump("HYPE", 1.02);
  d.run(80);
  const after = d.ok("/api/accounts/overview").accounts[0];
  assert.equal(after.positions, 1);
  assert.ok(after.margin_used > 400 && after.unrealized_pnl > 0);
  assert.ok(Math.abs(after.account_value - (100_000 + after.unrealized_pnl + d.sim.state().positions[0].realized)) < 1, "the balance, the open profit and what was realized");
  const found = d.ok("/api/accounts/discover", { master: "0x00000000000000000000000000000000000000F1" });
  keysOf(found, ["master", "sub_accounts"]);
  assert.equal(found.master, "0x00000000000000000000000000000000000000f1");
  shaped(found, { sub_accounts: [{ name: S, address: S, account_value: nullable(N), spot_usdc: nullable(N), equity_usd: nullable(N), withdrawable_usd: nullable(N), saved: B, in_group: B }] });
  assert.equal(found.sub_accounts.length, 3, "two examples that are not saved and the sandbox's saved follower account");
  assert.match(d.refused("/api/accounts/discover", { master: "0x12" }), /is not an account address/);
  for (const route of ["/api/accounts/save", "/api/accounts/select", "/api/accounts/remove", "/api/onboarding/connect-link", "/api/onboarding/typed-data", "/api/onboarding/submit"]) {
    const reason = d.refused(route, { name: "x", address: "0x00000000000000000000000000000000000000a1", exec_mode: "live" });
    assert.match(reason, /: .*not available in the sandbox - download KERF to use it on testnet or mainnet$/, route);
  }
  assert.equal(d.sim.state().positions.length, 1, "refused: nothing of the session changed");
});

// the settings that survive a restart, the mode after an account is bound, and the chain of a moved grid

const MODE = { mode: oneOf("paper", "live"), mode_reason: nullable(S), live_ready: B, live_blockers: [S] };

test("settings: the sections of GET /api/prefs and POST /api/prefs, the pushes and the core's refusals", () => {
  const d = desk();
  const empty = d.read("/api/prefs");
  keysOf(empty, ["schema_version", "sections"]);
  assert.equal(empty.schema_version, 1);
  const saved = d.ok("/api/prefs", { section: "chart", value: { v: 1, hint_seen: true, lock: false, crosshair: true, magnet: false } });
  shaped(saved, { schema_version: N, sections: ANY });
  assert.deepEqual(saved.sections.chart, { v: 1, hint_seen: true, lock: false, crosshair: true, magnet: false });
  assert.deepEqual(d.read("/api/prefs"), saved, "the same object as the POST answered");
  assert.deepEqual(d.messages.filter((message) => message.t === "prefs").at(-1), { t: "prefs", ...saved }, "the push goes to every window");
  d.ok("/api/prefs", { section: "setup", value: { v: 1, tab: "mcp" } });
  assert.deepEqual(Object.keys(d.read("/api/prefs").sections).sort(), ["chart", "setup"]);
  assert.equal(d.refused("/api/prefs", { section: "Chart", value: { v: 1 } }), "a section's name is 1-32 characters of a-z, 0-9, _ and -");
  assert.equal(d.refused("/api/prefs", { section: "x".repeat(33), value: { v: 1 } }), "a section's name is 1-32 characters of a-z, 0-9, _ and -");
  assert.equal(d.refused("/api/prefs", { section: "chart", value: [1] }), "a section is a JSON object");
  assert.equal(d.refused("/api/prefs", { section: "chart", value: "x" }), "a section is a JSON object");
  assert.match(d.refused("/api/prefs", { section: "big", value: { v: 1, text: "y".repeat(70_000) } }), /^this section is \d+ bytes; a section holds at most 65536$/);
  for (let i = 0; i < 30; i += 1) d.ok("/api/prefs", { section: `s${i}`, value: { v: 1 } });
  assert.equal(d.refused("/api/prefs", { section: "one-too-many", value: { v: 1 } }), "at most 32 sections");
  // an old section may still be replaced when the list is full
  d.ok("/api/prefs", { section: "s3", value: { v: 1, again: true } });
});

test("mode: hello says PAPER and why, binding an account leaves the simulated mainnet lock as the one blocker, and the switch is refused in plain words until the lock is opened", () => {
  const d = desk();
  const hello = d.messages.find((message) => message.t === "hello");
  shaped(hello, MODE);
  assert.deepEqual([hello.mode, hello.exec_mode, hello.live_ready, hello.account], ["paper", "paper", false, null]);
  assert.match(hello.mode_reason, /no account is set up yet/);
  assert.equal(hello.live_blockers.length, 1);
  assert.equal(d.refused("/api/onboarding/account", { address: "nope" }).includes("is not an account address"), true);
  assert.match(d.refused("/api/onboarding/agent", {}), /save the account first/);
  const address = "0x00000000000000000000000000000000000000C9";
  const bound = d.ok("/api/onboarding/account", { address, go_live: true, expect_network: "mainnet" });
  shaped(bound, { account: S, ...MODE, go_live: S });
  assert.equal(bound.account, address.toLowerCase());
  assert.deepEqual([bound.mode, bound.live_ready, bound.live_blockers], ["paper", false, ["mainnet live trading is locked (allow_mainnet_live = false)"]]);
  assert.match(bound.mode_reason, /the simulated mainnet lock is closed \(Setup, step 3 opens it\)\. This is the sandbox: it simulates the account/);
  assert.match(bound.go_live, /^refused: the sandbox sends nothing to an exchange/);
  const fresh = d.messages.filter((message) => message.t === "hello").at(-1);
  assert.deepEqual([fresh.account, fresh.agent, fresh.agent_approved, fresh.live_ready, fresh.mode, fresh.allow_mainnet_live], [address.toLowerCase(), "0x000000000000000000000000000000000a9e17ed", true, false, "paper", false]);
  assert.equal(fresh.accounts[0].address, address.toLowerCase(), "the bound account is listed first");
  const agent = d.ok("/api/onboarding/agent", {});
  shaped(agent, { agent: S, ...MODE });
  // PAPER is where the sandbox starts; LIVE is refused in plain words while the simulated mainnet lock is closed, another network always
  const paper = d.ok("/api/session", { exec_mode: "paper" });
  shaped(paper, { network: S, exec_mode: S, ...MODE });
  assert.match(d.refused("/api/session", { exec_mode: "live", expect_network: "mainnet" }), /^LIVE: mainnet live trading is locked \(allow_mainnet_live = false\)\. Unlock it in Setup, step 3/);
  assert.match(d.refused("/api/session", { network: "testnet" }), /^Network: not available in the sandbox/);
});

// the lock of mainnet LIVE (docs/api-spec.md: POST /api/live/unlock and /api/live/lock) and the address preview, in the shapes and
// the words of the desk (crates/kerf/src/api.rs, api_live_lock_tests.rs)
const LOCK_ANSWER = { network: S, exec_mode: oneOf("paper", "live"), live_blockers: [S], mode: oneOf("paper", "live"), mode_reason: nullable(S), live_ready: B, allow_mainnet_live: B };
const LOCK_WORDS = "mainnet live trading is locked (allow_mainnet_live = false)";
const ACCOUNT_A = "0x00000000000000000000000000000000000000C9";

test("the mainnet lock: unlock and lock walk the same states on the simulated desk, with the core's answers and its refusal words", () => {
  const d = desk();
  const hellos = () => d.messages.filter((message) => message.t === "hello");
  // no account: the lock has nothing to unlock for
  const closed = hellos().at(-1);
  assert.equal(closed.allow_mainnet_live, false);
  assert.match(d.refused("/api/live/unlock", { confirm: "LIVE", expect_network: "mainnet", expect_account: ACCOUNT_A, go_live: true }), /^no account is set: bind an account before unlocking LIVE$/);
  d.ok("/api/onboarding/account", { address: ACCOUNT_A });
  const bound = hellos().at(-1);
  assert.equal(bound.allow_mainnet_live, false, "binding an account leaves the lock closed");
  assert.deepEqual(bound.live_blockers, [LOCK_WORDS], "the lock is the one blocker of a desk with an account and its simulated agent");
  assert.deepEqual([bound.mode, bound.live_ready], ["paper", false]);
  // the core's refusals, in its words
  assert.equal(d.refused("/api/live/unlock", { confirm: "live", expect_network: "mainnet", expect_account: ACCOUNT_A, go_live: true }), 'type LIVE to confirm: the word was "live"');
  assert.equal(d.refused("/api/live/unlock", { expect_network: "mainnet", expect_account: ACCOUNT_A }), 'type LIVE to confirm: the word was ""');
  assert.equal(d.refused("/api/live/unlock", { confirm: "LIVE".repeat(10), expect_network: "mainnet", expect_account: ACCOUNT_A }), `type LIVE to confirm: the word was "${"LIVE".repeat(10).slice(0, 16)}"`);
  assert.match(d.refused("/api/live/unlock", { confirm: "LIVE", expect_network: "testnet", expect_account: ACCOUNT_A, go_live: true }), /^network mismatch: this page shows TESTNET but the engine runs on MAINNET - reload the desk before unlocking LIVE$/);
  assert.match(d.refused("/api/live/unlock", { confirm: "LIVE", expect_account: ACCOUNT_A }), /^network mismatch: the page did not say which network it shows - reload the desk before unlocking LIVE$/);
  assert.match(d.refused("/api/live/unlock", { confirm: "LIVE", expect_network: "mainnet", expect_account: "0x00000000000000000000000000000000000000D1" }), /^account mismatch: this page shows 0x00000000000000000000000000000000000000d1 but the desk trades 0x00000000000000000000000000000000000000c9 - reload the desk before unlocking LIVE$/);
  assert.match(d.refused("/api/live/unlock", { confirm: "LIVE", expect_network: "mainnet" }), /^account mismatch: the page did not say which account it shows - reload the desk before unlocking LIVE$/);
  assert.equal(hellos().at(-1).allow_mainnet_live, false, "a refusal changes nothing");
  // the lock alone: the lock opens, the desk stays in PAPER and says LIVE is one switch away
  const opened = d.ok("/api/live/unlock", { confirm: "LIVE", expect_network: "mainnet", expect_account: ACCOUNT_A.toUpperCase().replace("0X", "0x"), go_live: false });
  shaped(opened, LOCK_ANSWER);
  assert.deepEqual([opened.exec_mode, opened.mode, opened.allow_mainnet_live, opened.live_ready, opened.live_blockers], ["paper", "paper", true, true, []]);
  assert.match(opened.mode_reason, /simulated/, "the sandbox says it is simulated");
  const freshOpen = hellos().at(-1);
  assert.deepEqual([freshOpen.allow_mainnet_live, freshOpen.exec_mode, freshOpen.live_ready, freshOpen.live_blockers], [true, "paper", true, []], "a fresh hello follows");
  // closing it again: PAPER, lock closed, one call
  const shut = d.ok("/api/live/lock", {});
  shaped(shut, LOCK_ANSWER);
  assert.deepEqual([shut.exec_mode, shut.allow_mainnet_live, shut.live_ready, shut.live_blockers], ["paper", false, false, [LOCK_WORDS]]);
  assert.equal(hellos().at(-1).allow_mainnet_live, false);
  // unlock with go_live: LIVE at once, with no new page session (the same desk answers, a hello follows)
  const sessionBefore = hellos().at(-1).session;
  const live = d.ok("/api/live/unlock", { confirm: "LIVE", expect_network: "mainnet", expect_account: ACCOUNT_A, go_live: true });
  shaped(live, LOCK_ANSWER);
  assert.deepEqual([live.exec_mode, live.mode, live.allow_mainnet_live, live.live_ready, live.mode_reason, live.live_blockers], ["live", "live", true, true, null, []]);
  const hello = hellos().at(-1);
  assert.deepEqual([hello.exec_mode, hello.mode, hello.allow_mainnet_live, hello.session], ["live", "live", true, sessionBefore], "the same session: no restart");
  // the PAPER switch of the top bar keeps working: PAPER, and the lock stays open
  const paper = d.ok("/api/session", { exec_mode: "paper" });
  assert.equal(paper.exec_mode, "paper");
  assert.equal(hellos().at(-1).allow_mainnet_live, true, "PAPER from the switch leaves the lock open");
  // LIVE again from the switch with the lock open
  assert.match(d.refused("/api/session", { exec_mode: "live", expect_network: "mainnet" }), /^account mismatch: the page did not say which account it shows - reload the desk before going LIVE$/);
  assert.equal(d.ok("/api/session", { exec_mode: "live", expect_network: "mainnet", expect_account: ACCOUNT_A }).exec_mode, "live");
  // engines at work: closing the lock of a LIVE desk, and going LIVE, wait for them
  d.ok("/api/session", { exec_mode: "paper" });
  d.ok("/api/chase/start", { coin: "BTC", is_buy: true, usd: 500, offset_ticks: 2, max_chase_bps: 500, zero_overfill: true });
  assert.match(d.refused("/api/live/unlock", { confirm: "LIVE", expect_network: "mainnet", expect_account: ACCOUNT_A, go_live: true }), /^Stop active engines before switching account/);
  // the lock alone changes nothing an engine could notice
  assert.equal(d.ok("/api/live/unlock", { confirm: "LIVE", expect_network: "mainnet", expect_account: ACCOUNT_A, go_live: false }).exec_mode, "paper");
  assert.equal(d.ok("/api/live/lock", {}).allow_mainnet_live, false);
});

test("the mainnet lock: LIVE cannot be reached from the session switch while the lock is closed, and a LIVE desk with a task running is not locked back", () => {
  const d = desk();
  d.ok("/api/onboarding/account", { address: ACCOUNT_A });
  assert.match(d.refused("/api/session", { exec_mode: "live", expect_network: "mainnet" }), new RegExp(`^LIVE: ${LOCK_WORDS.replace(/[()]/g, "\\$&")}`));
  d.ok("/api/live/unlock", { confirm: "LIVE", expect_network: "mainnet", expect_account: ACCOUNT_A, go_live: true });
  d.ok("/api/chase/start", { coin: "BTC", is_buy: true, usd: 500, offset_ticks: 2, max_chase_bps: 500, zero_overfill: true });
  assert.match(d.refused("/api/live/lock", {}), /^Stop active engines before switching account/);
  const hello = d.messages.filter((message) => message.t === "hello").at(-1);
  assert.deepEqual([hello.exec_mode, hello.allow_mainnet_live], ["live", true], "a refusal changes nothing");
});

test("the address preview: the core's answer (role, balance, saved, name, active) from the simulator's accounts, labelled simulated, and its refusal", () => {
  const d = desk();
  d.ok("/api/onboarding/account", { address: ACCOUNT_A });
  const bound = d.ok("/api/accounts/preview", { address: ACCOUNT_A });
  shaped(bound, { address: S, network: S, role: { kind: oneOf("master", "sub", "unsupported", "unknown") }, balance: nullable({ collateral_usd: N, available_usd: N }), mode_label: nullable(S), scope: S, saved: B, name: nullable(S), active: B, read_ms: N });
  assert.deepEqual([bound.address, bound.role, bound.saved, bound.active], [ACCOUNT_A.toLowerCase(), { kind: "master" }, true, true]);
  assert.match(bound.mode_label, /simulated/i, "a made-up balance says so");
  assert.match(bound.scope, /simulated/i);
  assert.ok(bound.balance.available_usd <= bound.balance.collateral_usd + 1e-6, "available is not more than the collateral");
  // an address nobody saved: not saved, not active; the example accounts of the sandbox are saved under their names
  const other = d.ok("/api/accounts/preview", { address: "0x00000000000000000000000000000000000000e5" });
  assert.deepEqual([other.saved, other.name, other.active], [false, null, false]);
  const example = d.ok("/api/accounts/preview", { address: "0x00000000000000000000000000000000000000B1" });
  assert.deepEqual([example.saved, example.name, example.address], [true, "Example follower", "0x00000000000000000000000000000000000000b1"]);
  // a preview is a question: it saves nothing and binds nothing
  assert.equal(d.messages.filter((message) => message.t === "hello").at(-1).account, ACCOUNT_A.toLowerCase());
  // the core's refusal for what is not an address
  for (const text of ["", "nope", "0x12", `0x${"g".repeat(40)}`, ACCOUNT_A + "0"]) assert.equal(d.refused("/api/accounts/preview", { address: text }), `${JSON.stringify(text.slice(0, 64))} is not an account address (0x followed by 40 hex digits)`);
  assert.match(d.refused("/api/accounts/preview", {}), /is not an account address \(0x followed by 40 hex digits\)$/);
  // the config folder is not in a browser
  assert.match(d.refused("/api/config/open-folder", {}), /^opening the config folder: the browser sandbox has no config folder: not available in the sandbox/);
});

test("scaled ladder: a grid moved keeps its chain, any id of it acts on the grid that is current, and a cancel while the move is pending drops the move", () => {
  const d = desk();
  const mid = d.mark("HYPE");
  const first = d.ok("/api/ladder/start", { coin: "HYPE", is_buy: true, total_usd: 2000, orders: 5, start_bps: 5, end_bps: 50 });
  d.run(8);
  const row = (id) => d.sim.state().ladders.find((l) => l.id === id);
  shaped(row(first.id), { origin: N, moved_from: nullable(N), moved_to: nullable(N), move_pending: B });
  assert.deepEqual([row(first.id).origin, row(first.id).moved_from, row(first.id).moved_to, row(first.id).move_pending], [first.id, null, null, false]);
  d.ok("/api/ladder/move", { id: first.id, start_px: mid * 0.995, end_px: mid * 0.985 });
  assert.equal(row(first.id).move_pending, true, "the new grid is not up yet");
  d.run(60);
  const second = d.sim.state().ladders.find((l) => l.moved_from === first.id);
  assert.ok(second, "the grid is laid out again under a new id");
  assert.deepEqual([row(first.id).moved_to, row(first.id).move_pending, second.origin], [second.id, false, first.id]);
  // the old id still names the grid: a second move by it acts on the current one
  const again = d.ok("/api/ladder/move", { id: first.id, start_px: mid * 0.99, end_px: mid * 0.98 });
  assert.deepEqual(again, { id: second.id, asked: first.id, moving: true });
  assert.equal(row(second.id).move_pending, true);
  // a cancel while a move is on its way drops the move: no new grid will start
  const canceled = d.ok("/api/ladder/cancel", { id: first.id });
  assert.deepEqual(canceled, { id: second.id, asked: first.id, move_dropped: true });
  d.run(80);
  assert.equal(d.sim.state().ladders.some((l) => l.moved_from === second.id), false, "nothing was laid out again");
  assert.equal(row(second.id).move_pending, false);
});

const SANDBOX_ACCOUNT = "0x0000000000000000000000000000000000000000";
const FOLLOWER = "0x00000000000000000000000000000000000000b1";
const DESK_ROW = { address: S, name: S, shown: B, account: nullable(S), network: oneOf("mainnet", "testnet"), exec_mode: oneOf("paper", "live"), active: N, account_value: nullable(N), upnl: N, positions: [{ coin: S, szi: S, upnl: nullable(N) }], copy_lead: B, ws_connected: B, agent: nullable(S), agent_approved: nullable(B), role: { kind: S }, fee_tier: S, fee_bps: N, flattening: B };
const DAY_FIGURE = { realized_usd: N, unrealized_usd: N, total_usd: N, fills: N, complete: B, day_start_ms: N };
const GROUP_REPORT = { t_ms: N, reason: S, flattened: B, accounts: [{ address: S, name: S, ok: B, settled: B, text: S, engines_stopped: N, orders_cancelled: N, positions_before: N, positions_left: nullable(N) }] };
const COPY_STATUS = { running: B, leader: S, started_ms: N, fills: N, missed: N, followers: [{ address: S, copied: N, skipped: N, failed: N, last: nullable(S), equity_start: nullable(N), equity_now: nullable(N), stopped: nullable(S), day_pnl_usd: nullable(N) }], events: [{ t_ms: N, follower: S, kind: oneOf("copied", "skipped", "failed", "stopped", "missed"), text: S }], group: { limit_usd: nullable(N), flatten_on_breach: B, total_usd: nullable(N), accounts: [ANY], breach: nullable(ANY) }, ended: nullable(S), report: nullable(GROUP_REPORT) };

test("desks and Copy / Lead: the list, a desk started and stopped in the background, the settings checked and kept, a copy that mirrors the desk's fills", () => {
  const d = desk(21);
  // the list: the desk on screen, in the core's shape; the same list is pushed once a second
  const list = d.read("/api/desks");
  keysOf(list, ["desks", "copy", "max_desks", "max_desks_why"]);
  shaped(list, { desks: [DESK_ROW], copy: nullable(COPY_STATUS), max_desks: N, max_desks_why: S });
  assert.deepEqual(list.desks.map((row) => [row.address, row.shown, row.exec_mode]), [[SANDBOX_ACCOUNT, true, "paper"]]);
  assert.equal(list.copy, null);
  assert.equal(list.max_desks, 3, "three desks hold 9 of the 10 WebSocket connections Hyperliquid allows one IP address");
  assert.equal(list.max_desks_why, "each desk holds 3 of the 10 WebSocket connections Hyperliquid allows one IP address");
  d.run(16);
  const pushed = d.messages.filter((message) => message.t === "desks");
  assert.ok(pushed.length >= 2, "the list is pushed");
  shaped(pushed.at(-1), { t: S, desks: [DESK_ROW], copy: nullable(COPY_STATUS), max_desks: N, max_desks_why: S });
  assert.deepEqual(d.messages.find((message) => message.t === "hello").accounts.map((account) => account.address), [FOLLOWER, "0x00000000000000000000000000000000000000b2"], "the accounts that can run a desk");

  // a desk in the background: started in PAPER, listed after the one on screen, stopped
  assert.deepEqual(d.ok("/api/desks/start", { address: FOLLOWER }), { address: FOLLOWER, network: "mainnet", exec_mode: "paper" });
  const two = d.read("/api/desks");
  assert.deepEqual(two.desks.map((row) => [row.address, row.shown]), [[SANDBOX_ACCOUNT, true], [FOLLOWER, false]]);
  assert.equal(d.refused("/api/desks/start", { address: SANDBOX_ACCOUNT }), "that account is the one on screen");
  assert.equal(d.refused("/api/desks/start", { address: FOLLOWER.toUpperCase().replace("0X", "0x") }), "a desk of 0x0000..00b1 runs already");
  assert.equal(d.refused("/api/desks/start", { address: "0x00000000000000000000000000000000000000c9" }), "0x00000000000000000000000000000000000000c9 is not a saved account");
  assert.match(d.refused("/api/desks/start", { address: "0x12" }), /is not an account address$/);
  assert.deepEqual(d.ok("/api/desks/stop", { address: FOLLOWER }), { stopped: FOLLOWER });
  assert.equal(d.refused("/api/desks/stop", { address: FOLLOWER }), "no desk of that account runs in the background");
  assert.equal(d.read("/api/desks").desks.length, 1);
  d.ok("/api/desks/start", { address: FOLLOWER });

  // the settings: checked in the core's words, kept with their addresses in one form
  const none = d.read("/api/copy");
  assert.deepEqual(none, { config: null, status: null, note: null });
  const config = { leader: SANDBOX_ACCOUNT, followers: [{ address: FOLLOWER, sizing: { mode: "fixed", value: 0.5 }, enabled: true }], slippage_bps: 30 };
  assert.equal(d.refused("/api/copy/start", {}), "no copy settings saved for this network");
  assert.equal(d.refused("/api/copy/config", { ...config, followers: [] }), "a leader has 1 to 7 followers, these settings 0");
  assert.equal(d.refused("/api/copy/config", { ...config, followers: [{ ...config.followers[0], address: SANDBOX_ACCOUNT }] }), "the leader cannot follow itself");
  assert.equal(d.refused("/api/copy/config", { ...config, followers: [config.followers[0], config.followers[0]] }), "0x0000..00b1 follows twice");
  assert.equal(d.refused("/api/copy/config", { ...config, followers: [{ ...config.followers[0], sizing: { mode: "fixed", value: 0 } }] }), "0x0000..00b1: a fixed multiplier is from 0.01 to 10");
  assert.equal(d.refused("/api/copy/config", { ...config, group: { daily_loss_usd: 0, flatten_on_breach: true } }), "the group's daily loss limit is a positive amount in USD, or empty");
  assert.equal(d.refused("/api/copy/config", { ...config, followers: [{ ...config.followers[0], max_order_usd: -1 }] }), "0x0000..00b1: the largest order is a positive amount in USD, or empty");
  assert.equal(d.refused("/api/copy/config", { ...config, slippage_bps: 0 }), "the slippage cap is 1 to 500 bps");
  assert.match(d.refused("/api/copy/config", { ...config, followers: [{ ...config.followers[0], address: "0x00000000000000000000000000000000000000c9" }] }), /^the follower 0x0000..00c9 is not a saved account of this network$/);
  const kept = d.ok("/api/copy/config", { ...config, followers: [{ ...config.followers[0], address: FOLLOWER.replace("b1", "B1") }] });
  assert.deepEqual(kept.followers[0].address, FOLLOWER, "addresses are lower case");
  assert.deepEqual(d.read("/api/copy").config.leader, SANDBOX_ACCOUNT);

  // the copy: off until started, needs a desk for the leader and every follower that is on, mirrors the fills of the desk on screen
  d.ok("/api/desks/stop", { address: FOLLOWER });
  assert.equal(d.refused("/api/copy/start", {}), "no desk of the follower 0x0000..00b1 runs: start it in the background first");
  d.ok("/api/desks/start", { address: FOLLOWER });
  const started = d.ok("/api/copy/start", {});
  shaped(started, COPY_STATUS);
  assert.equal(started.running, true);
  assert.equal(d.refused("/api/copy/start", {}), "the copy runs already: stop it first to change it");
  assert.equal(d.refused("/api/desks/stop", { address: FOLLOWER }), "that desk takes part in the copy: stop the copy first");
  const position = d.open("HYPE", true, 4000);
  d.run(8);
  const status = d.read("/api/copy").status;
  shaped(status, COPY_STATUS);
  assert.ok(status.fills >= 1 && status.followers[0].copied >= 1, JSON.stringify(status));
  assert.equal(status.events.at(0).kind, "copied", "newest first");
  const rows = d.read("/api/desks").desks;
  assert.equal(rows[0].copy_lead, true);
  const mirrored = rows[1].positions.find((p) => p.coin === "HYPE");
  assert.ok(mirrored && Math.abs(Number(mirrored.szi) - Number(position.szi) * 0.5) <= Number(position.szi) * 0.02, `half of ${position.szi}: ${mirrored?.szi}`);
  assert.deepEqual(d.ok("/api/copy/stop", {}), { stopped: true });
  assert.deepEqual(d.ok("/api/copy/stop", {}), { stopped: false });
  assert.deepEqual(d.ok("/api/desks/stop", { address: FOLLOWER }), { stopped: FOLLOWER });
});

test("bots: PAUSE BOTS, RESUME BOTS and Cancel on the simulated bots answer in the core's envelope, and the bots push has the core's shape", () => {
  const d = desk();
  assert.equal(d.messages.some((m) => m.t === "bots"), false, "no bots, no message: the chip is not in the bar");
  assert.equal(d.refused("/api/bots/cancel", { id: 1 }), "no such intent");
  d.sim.bots.demo();
  d.run(12);
  const task = { task_id: N, intent_id: nullable(S), client_id: nullable(S), intent: S, kind: S, coin: S, side: oneOf("buy", "sell"), state: oneOf("working", "paused", "done", "canceled", "failed"), phase: nullable(S), progress: N, size: nullable(S), size_usd: nullable(N), filled_sz: nullable(S), filled_usd: N, avg_px: nullable(N), fees: { total_usd: N, exchange_usd: N, builder_usd: N, fills: N, maker_fills: N }, reduce_only: B, reason: S, label: S, source: nullable(S), started_ms: N, finished_ms: nullable(N) };
  const pushed = d.messages.filter((m) => m.t === "bots").at(-1);
  assert.ok(pushed, "the core pushes the bots once there are some");
  shaped(pushed, { t: S, api_on: B, paused: B, headless: B, working: N, tasks: [task] });
  assert.equal(pushed.tasks.length, 3);
  shaped(d.ok("/api/bots/pause"), { paused: B, held: N, pulled_ladders: N });
  d.run(4);
  assert.equal(d.messages.filter((m) => m.t === "bots").at(-1).paused, true);
  assert.ok(d.messages.filter((m) => m.t === "bots").at(-1).tasks.every((t) => t.state === "paused"));
  assert.equal(d.ok("/api/bots/resume").paused, false);
  const id = pushed.tasks[0].task_id;
  const canceled = d.ok("/api/bots/cancel", { id });
  assert.equal(canceled.cancel_requested, true);
  assert.equal(canceled.state, "canceled");
  assert.equal(d.refused("/api/bots/cancel", { id: 9999 }), "no such intent");
});

test("the Multi-Account Desk: the preview of each follower, the group's day beside each desk and FLATTEN ALL ACCOUNTS with its report", () => {
  const d = desk(23);
  d.ok("/api/desks/start", { address: FOLLOWER });
  const config = { leader: SANDBOX_ACCOUNT, slippage_bps: 30, group: { daily_loss_usd: 2500, flatten_on_breach: true }, followers: [{ address: FOLLOWER, sizing: { mode: "fixed", value: 0.5 }, max_order_usd: 60, enabled: true }] };
  assert.equal(d.ok("/api/copy/config", config).group.daily_loss_usd, 2500);
  // no fill yet: the preview asks for an example, as the core does
  assert.equal(d.refused("/api/copy/preview", {}), "this desk has made no fill yet in this session");
  const example = d.ok("/api/copy/preview", { example: { coin: "HYPE", is_buy: true, sz: 4 } });
  shaped(example, { source: S, leader: S, leader_equity: nullable(N), fill: { coin: S, is_buy: B, sz: N, reduce: N, open: N, px: N, spot: B, start_position: N }, rows: [{ address: S, name: S, enabled: B, verdict: oneOf("sends", "cut", "nothing", "held", "off", "no_desk", "error"), orders: [{ size: S, reduce_only: B, notional_usd: N }], skipped: [S], held_back: nullable(S) }] });
  assert.equal(example.source, "example");
  assert.equal(example.rows[0].verdict, "cut", "a cap of $60 cuts half of 4 HYPE");
  assert.match(example.rows[0].skipped[0], /^clipped by the largest order of \$60\.00: /);
  assert.equal(example.rows[0].ratio_words, "0.5x of every fill");
  // the settings of the form, not the saved ones, can be asked about
  const off = d.ok("/api/copy/preview", { config: { ...config, followers: [{ ...config.followers[0], enabled: false }] }, example: { coin: "HYPE", is_buy: true, sz: 4 } });
  assert.deepEqual([off.rows[0].verdict, off.rows[0].note], ["off", "switched off in the settings"]);
  assert.match(d.refused("/api/copy/preview", { config: { ...config, followers: [] }, example: { coin: "HYPE", is_buy: true, sz: 4 } }), /^a leader has 1 to 7 followers/);
  // every desk of the list carries today's figure once there are two
  const rows = d.read("/api/desks").desks;
  for (const row of rows) shaped(row.day, DAY_FIGURE);
  // the copy, a fill of the leader, then the preview of its last fill and the emergency button
  const started = d.ok("/api/copy/start", {});
  assert.equal(started.group.limit_usd, 2500);
  d.open("HYPE", true, 4000);
  d.run(8);
  const last = d.ok("/api/copy/preview", {});
  assert.equal(last.source, "last fill");
  assert.equal(last.fill.coin, "HYPE");
  const report = d.ok("/api/copy/flatten-all", {});
  shaped(report, GROUP_REPORT);
  assert.equal(report.reason, "FLATTEN ALL ACCOUNTS");
  assert.deepEqual(report.accounts.map((a) => [a.address, a.ok, a.settled]), [[SANDBOX_ACCOUNT, true, true], [FOLLOWER, true, true]]);
  const after = d.read("/api/copy");
  assert.equal(after.status.running, false);
  assert.match(after.status.ended, /FLATTEN ALL ACCOUNTS was pressed/);
  shaped(after.status.report, GROUP_REPORT);
  for (const row of d.read("/api/desks").desks) assert.deepEqual(row.positions, [], `${row.name} is flat`);
  assert.deepEqual(d.ok("/api/copy/stop", {}), { stopped: true });
  assert.equal(d.ok("/api/copy/flatten-all", {}).accounts.length, 2, "with no copy running it flattens every desk that runs");
});

test("Stage C: the fill history of a market, the BE preview, the sub-accounts' balances and the one-click add answer in the core's shapes", () => {
  const d = desk(41);
  // the fills of a market over the last days: the core's rows, oldest first, once each
  const row = { id: S, t_ms: N, px: N, sz: N, side: oneOf("buy", "sell"), dir: S, fee_usd: N, closed_pnl: N, oid: nullable(N), maker: B, session: B };
  const history = d.read("/api/fills/history?coin=HYPE");
  shaped(history, { coin: S, source: oneOf("exchange", "session"), account: nullable(S), from_ms: N, fills: [row], truncated: B, note: nullable(S) });
  assert.equal(history.coin, "HYPE");
  assert.equal(history.source, "exchange");
  assert.ok(history.fills.length >= 30 && history.fills.length <= 50, `${history.fills.length} fills`);
  assert.deepEqual(history.fills.map((f) => f.t_ms), history.fills.map((f) => f.t_ms).sort((a, b) => a - b), "oldest first");
  assert.equal(new Set(history.fills.map((f) => f.id)).size, history.fills.length, "no id twice");
  assert.ok(history.fills.every((f) => f.t_ms >= history.from_ms && f.t_ms < NOW + 3_600_000), "inside the window");
  assert.ok(history.fills.every((f) => f.session === false), "nothing was traded in this session yet");
  const mid = d.mark("HYPE");
  assert.ok(history.fills.every((f) => f.px > mid * 0.6 && f.px < mid * 1.6), "prices near the simulated candles");
  assert.deepEqual(d.read("/api/fills/history?coin=HYPE").fills, history.fills, "the same list every time");
  const dirs = new Set(history.fills.map((f) => f.dir));
  assert.ok(dirs.has("Open Long") || dirs.has("Open Short"), [...dirs].join());
  assert.ok(history.fills.some((f) => f.closed_pnl !== 0), "closes carry a closed P&L");
  // a spot market works the same, with its own names
  const spot = d.read("/api/fills/history?coin=" + encodeURIComponent(d.sim.markets.find((m) => m.spot)?.coin ?? "HYPE"));
  assert.ok(spot.fills.every((f) => f.dir === "Buy" || f.dir === "Sell" || f.dir === "Open Long" || f.dir === "Open Short"));
  // this session's fill is in the list once, marked
  const position = d.open("HYPE", true, 2000);
  const after = d.read("/api/fills/history?coin=HYPE");
  const mine = after.fills.filter((f) => f.session);
  assert.ok(mine.length >= 1 && mine.every((f) => f.side === "buy"), JSON.stringify(mine));
  assert.equal(new Set(after.fills.map((f) => f.id)).size, after.fills.length);
  assert.equal(after.fills.length, history.fills.length + mine.length);
  assert.ok(Math.abs(mine.reduce((sum, f) => sum + f.sz, 0) - Number(position.szi)) < 1e-6 * Math.max(1, Number(position.szi)));
  // the refusals are the core's
  const unknown = d.answer("GET", "/api/fills/history?coin=NOPE");
  assert.deepEqual([unknown.status, unknown.body.ok, unknown.body.error], [400, false, "unknown market NOPE"]);
  assert.equal(d.answer("GET", "/api/fills/history").status, 400);

  // BE before it is pressed: not far enough in profit at first, the stop the button places once it is
  const preview = d.read("/api/positions/breakeven?coin=HYPE");
  shaped(preview, { coin: S, entry_px: N, stop_px: N, buffer_bps: N, round_trip_bps: N, fee_tier: oneOf("standard", "pro", "desk"), ok: B, problem: nullable(S), entry_fee_bps: N, exit_fee_bps: N, builder_bps: N, entry_fee_known: B });
  assert.equal(preview.ok, false);
  assert.match(preview.problem, /^the long is not far enough in profit for a breakeven stop: breakeven after fees is /);
  assert.ok(preview.stop_px > preview.entry_px);
  assert.equal(preview.entry_fee_known, true, "the opening fills are in this session");
  d.jump("HYPE", 1.01);
  d.run(80);
  const ready = d.read("/api/positions/breakeven?coin=HYPE");
  assert.deepEqual([ready.ok, ready.problem], [true, null]);
  const placed = d.ok("/api/positions/breakeven", { coin: "HYPE" });
  assert.equal(placed.stop_px, ready.stop_px, "the button places the very stop the preview showed");
  assert.equal(placed.round_trip_bps, ready.round_trip_bps);
  assert.equal(placed.fee_tier, ready.fee_tier);
  const none = d.read("/api/positions/breakeven?coin=" + encodeURIComponent(d.sim.markets.find((m) => !m.spot && m.coin !== "HYPE").coin));
  assert.deepEqual([none.ok, none.problem, none.entry_px, none.stop_px], [false, "no position on this market", 0, 0]);
  assert.ok(none.round_trip_bps > 0);
  assert.equal(d.answer("GET", "/api/positions/breakeven?coin=NOPE").body.error, "unknown market NOPE");

  // the sub-accounts of a master, with their balances and where they stand in the desk
  const found = d.ok("/api/accounts/discover", { master: SANDBOX_ACCOUNT });
  shaped(found, { master: S, sub_accounts: [{ name: S, address: S, account_value: nullable(N), spot_usdc: nullable(N), equity_usd: nullable(N), withdrawable_usd: nullable(N), saved: B, in_group: B }] });
  assert.ok(found.sub_accounts.length >= 2 && found.sub_accounts.length <= 3);
  assert.ok(found.sub_accounts.every((s) => !s.in_group), "no settings yet: nobody is in the desk");
  assert.match(d.refused("/api/accounts/discover", { master: "0x12" }), /^"0x12" is not an account address/);
  const open = found.sub_accounts.find((s) => !s.saved);
  assert.ok(open && found.sub_accounts.some((s) => s.saved), "one of them is a saved account already");

  // one click: saved if it was not, in the settings as a follower that is switched off, a fixed 1x with no cap
  const added = d.ok("/api/copy/followers/add", { address: open.address, name: "Scalps sub" });
  shaped(added, { config: { leader: S, followers: [ANY], slippage_bps: N, group: ANY }, status: null, note: nullable(S) });
  assert.equal(added.config.leader, SANDBOX_ACCOUNT, "the desk on screen leads");
  const follower = added.config.followers.find((f) => f.address === open.address);
  assert.deepEqual([follower.enabled, follower.sizing, follower.max_order_usd ?? null], [false, { mode: "fixed", value: 1 }, null]);
  assert.deepEqual(d.read("/api/copy"), added, "the answer is what GET /api/copy gives");
  const hello = d.messages.filter((m) => m.t === "hello").at(-1);
  assert.ok(hello.accounts.some((a) => a.address === open.address && a.name === "Scalps sub"), "the account list follows");
  const listed = d.ok("/api/accounts/discover", { master: SANDBOX_ACCOUNT });
  const row2 = listed.sub_accounts.find((s) => s.address === open.address);
  assert.deepEqual([row2.saved, row2.in_group], [true, true]);
  // the refusals are the core's words
  assert.equal(d.refused("/api/copy/followers/add", { address: open.address }), `${open.address.slice(0, 6)}..${open.address.slice(-4)} follows already: it is in the Multi-Account Desk`);
  assert.equal(d.refused("/api/copy/followers/add", { address: SANDBOX_ACCOUNT }), "the leader cannot follow itself");
  assert.match(d.refused("/api/copy/followers/add", { address: "0x12" }), /is not an account address$/);
  const second = found.sub_accounts.find((s) => s.address !== open.address && !s.in_group);
  d.ok("/api/copy/start", {});
  assert.equal(d.refused("/api/copy/followers/add", { address: second.address }), "copying runs: stop copying first");
  d.ok("/api/copy/stop", {});
  assert.equal(d.ok("/api/copy/followers/add", { address: second.address }).config.followers.length, 2);
});

test("the L2 Replay Lab: the folder, a recording on the simulated clock and a replay with its progress answer in the core's envelope and shapes", () => {
  const d = desk(31);
  const status = { on: B, coin: nullable(S), file: nullable(S), started_ms: nullable(N), elapsed_ms: N, max_ms: N, bytes: N, max_bytes: N, books: N, trades: N, reference: N, dropped: N, frames: N, finishing: B, error: nullable(S), last: nullable(S) };
  const info = { name: S, market: S, network: S, source: S, start_ms: N, end_ms: N, duration_ms: N, bytes: N, books: N, trades: N, reference: N, gaps: N, dropped: N, complete: B, problem: nullable(S), streams: [S], format_version: N, active: B };
  const folder = { dir: S, recordings: [info], folder_bytes: N, folder_cap_bytes: N, max_recording_bytes: N, default_minutes: N, max_minutes: N, reference_feeds: B, status };
  shaped(d.read("/api/l2/status"), status);
  const listed = d.read("/api/l2/recordings");
  shaped(listed, folder);
  assert.equal(listed.recordings.length, 1, "one whole recording to start with");
  assert.match(d.ok("/api/l2/open-folder").path, /recordings$/);
  // a recording: started, counted while it runs, refused a second time, stopped, deleted
  const started = d.ok("/api/l2/record/start", { coin: "ETH", minutes: 2 });
  shaped(started, status);
  assert.equal(started.on, true);
  d.run(40);
  assert.ok(d.read("/api/l2/status").books > 0, "the simulated clock writes it");
  assert.equal(d.refused("/api/l2/record/start", { minutes: 2 }), "a recording of ETH is running: stop it first");
  const stopped = d.ok("/api/l2/record/stop");
  shaped(stopped, status);
  assert.equal(stopped.on, false);
  const kept = d.read("/api/l2/recordings").recordings.find((r) => r.name === started.file);
  assert.ok(kept && kept.complete, "the stopped recording is kept whole");
  shaped(d.ok("/api/l2/recordings/delete", { name: started.file }), folder);
  assert.equal(d.refused("/api/l2/recordings/delete", { name: "../x.kl2" }), "that is not the name of a recording");
  // a replay: an id at once, a job with a progress, a result when it is done, cancelled on request
  const name = d.read("/api/l2/recordings").recordings[0].name;
  const { id } = d.ok("/api/l2/replay/start", { name, params: { size_usd: 100 }, compare_latency: true });
  assert.equal(typeof id, "number");
  const job = { id: N, name: S, state: oneOf("running", "done", "cancelled", "failed"), progress: N, latencies: [N], results: [ANY], error: nullable(S), started_ms: N, finished_ms: nullable(N) };
  let view = d.read(`/api/l2/replay?id=${id}`);
  shaped(view, job);
  for (let i = 0; i < 10 && view.state === "running"; i += 1) view = d.read(`/api/l2/replay?id=${id}`);
  assert.equal(view.state, "done");
  assert.deepEqual(view.latencies, [0, 50, 200]);
  shaped(view.results[0], { source: { name: S, market: S, network: S, start_ms: N, complete: B, problem: nullable(S) }, report: { schema_version: N, coin: S, fills_total: N, pnl: { net_usd: N, volume_usd: N }, fees: { total_usd: N, tier: S }, fills: [ANY], curve: [ANY] } });
  const second = d.ok("/api/l2/replay/start", { name }).id;
  const cancelled = d.ok("/api/l2/replay/cancel", { id: second });
  shaped(cancelled, job);
  assert.equal(cancelled.state, "cancelled");
  assert.equal(d.refused("/api/l2/replay/cancel", { id: 4040 }), "there is no replay 4040");
  const unknown = d.answer("GET", "/api/l2/replay?id=4040");
  assert.deepEqual([unknown.status, unknown.body.ok, unknown.body.error], [400, false, "there is no replay 4040"]);
});

test("extensions: the status carries the webhook, a reload and a self-test report the sandbox as it is, and what needs a local server is refused", () => {
  const d = desk();
  const status = d.ok("/api/extensions/status");
  shaped(status, { enabled: B, listening: S, max_order_usd: N, allowed_coins: [S], trade_token: nullable(S), read_token: nullable(S), trade_token_file: S, read_token_file: S, base_url: S, clients: N, requests: N, refused: N, signals_remembered: N, schema: S, events: [S], limits: { read_per_s: N, read_burst: N, trade_per_s: N, trade_burst: N, max_streams: N, signal_ttl_s: N, heartbeat_ms: N }, activity: [ANY], extensions: { dirs: [S], modules: [ANY] }, webhook: { enabled: B, url: S, secret: nullable(S), secret_file: S, window_s: N, window_range_s: [N], per_s: N, burst: N, body_limit: N, accepted: N, refused: N } });
  assert.equal(status.enabled, false, "the sandbox runs no automation API");
  assert.equal(status.webhook.enabled, false);
  assert.deepEqual(d.ok("/api/extensions/reload"), status, "a reload finds what was there: no module");
  const test_ = d.ok("/api/extensions/self-test");
  shaped(test_, { ok: B, status: oneOf("OFF", "LISTENING"), listening: S, clients: N, modules: { loaded: N, enabled: N, errors: N }, checks: [{ name: S, ok: B, detail: S }] });
  assert.equal(test_.ok, false);
  assert.equal(test_.status, "OFF");
  assert.equal(test_.checks[0].detail, "the API is off - switch it on above", "the core's own words for an API that is off");
  for (const [route, body] of [
    ["/api/extensions/config", { enabled: true }],
    ["/api/extensions/config", { max_order_usd: 100 }],
    ["/api/extensions/rotate-token", { scope: "trade" }],
    ["/api/extensions/module", { id: "x", on: true }],
  ]) assert.match(d.refused(route, body), /not available in the sandbox - download KERF to use it on testnet or mainnet$/, route);
  for (const [route, body] of [
    ["/api/extensions/config", { webhook: true }],
    ["/api/extensions/config", { webhook_window_s: 60 }],
    ["/api/extensions/rotate-hook-secret", {}],
  ]) assert.match(d.refused(route, body), /^the sandbox has no webhook: download KERF to run the signed webhook on your machine$/, route);
  assert.deepEqual(d.ok("/api/extensions/status"), status, "nothing changed");
});

test("the desk's window: opening the system browser is refused, a window of its own does not exist", () => {
  const d = desk();
  assert.match(d.refused("/api/window/browser", { page: "setup" }), /^the sandbox has no desk window to leave: it is this page\. Download KERF/);
  assert.equal(d.refused("/api/window/show", {}, 409), "this desk has no window of its own");
  assert.deepEqual(d.messages.find((message) => message.t === "hello").window, { shown: "browser", native_built: false, note: null, notify_mode: "critical", notifications: false });
});

test("v1.2.1: desktop notifications keep the choice and say it in the hello; a test one is the window's alone", () => {
  const d = desk();
  const hellos = () => d.messages.filter((message) => message.t === "hello").length;
  for (const mode of ["off", "all", "critical"]) {
    const before = hellos();
    const answer = d.ok("/api/window/notifications", { mode });
    keysOf(answer, ["mode", "window"]);
    assert.equal(answer.mode, mode);
    assert.deepEqual(answer.window, { shown: "browser", native_built: false, note: null, notify_mode: mode, notifications: false }, "a browser tab never sends one itself");
    assert.equal(hellos(), before + 1, "every page hears the choice with a hello");
    assert.equal(d.messages.filter((message) => message.t === "hello").at(-1).window.notify_mode, mode);
  }
  assert.equal(d.refused("/api/window/notifications", { mode: "loud" }), "unknown notification mode: off, critical or all");
  assert.equal(d.refused("/api/window/notifications", {}), "unknown notification mode: off, critical or all");
  assert.equal(d.refused("/api/window/notifications/test"), "System notifications come from the KERF window. This desk runs without one (a browser tab or headless).", "the core's own words for a desk shown in a browser tab");
});

test("v1.2.1: Refresh markets reads the same list again; the wizard's status check follows the simulated account", () => {
  const d = desk();
  const listed = d.messages.filter((message) => message.t === "markets").length;
  const answer = d.ok("/api/markets/refresh");
  keysOf(answer, ["markets", "added", "added_coins", "removed", "read_ms"]);
  shaped(answer, { markets: N, added: [S], added_coins: [S], removed: [S], read_ms: N });
  assert.ok(answer.read_ms >= 0 && answer.read_ms < 600_000, "read_ms is how long the read took (1.2.2), not a time of day");
  assert.ok(answer.markets > 0, "the sandbox's markets");
  assert.deepEqual([answer.added, answer.added_coins, answer.removed], [[], [], []], "a fixed list: nothing new, nothing gone");
  assert.equal(d.messages.filter((message) => message.t === "markets").length, listed + 1, "the markets push follows, as on the real desk");

  const none = d.ok("/api/onboarding/check");
  keysOf(none, ["account", "agent", "agent_approved", "fee_approved"]);
  assert.deepEqual(none, { account: null, agent: null, agent_approved: null, fee_approved: null }, "no account bound: nothing to read");
  d.ok("/api/onboarding/account", { address: "0x00000000000000000000000000000000000000a1" });
  const bound = d.ok("/api/onboarding/check");
  keysOf(bound, ["account", "agent", "agent_approved", "fee_approved"]);
  assert.equal(typeof bound.account, "string");
  assert.equal(typeof bound.agent, "string");
  assert.deepEqual([bound.agent_approved, bound.fee_approved], [true, true], "the simulated account is approved");
});

// ---------------------------------------------------------------------------------------------
// the HIP-3 Guard and the rest of the header

test("HIP-3 Guard: watching, thresholds, profiles, the weekend mode, a drill and a stop against the oracle", () => {
  const d = desk(21);
  assert.deepEqual(d.ok("/api/guard/watch", { coin: "xyz:NVDA", on: true }), { watched: ["xyz:NVDA"] });
  assert.deepEqual(d.ok("/api/guard/watch", { coin: "io:NVDA", on: true }), { watched: ["xyz:NVDA", "io:NVDA"] });
  assert.deepEqual(d.ok("/api/guard/watch", { coin: "io:NVDA", on: false }), { watched: ["xyz:NVDA"] });
  assert.equal(d.refused("/api/guard/watch", { coin: "NOPE", on: true }), "unknown market NOPE");
  assert.deepEqual(d.ok("/api/guard/drill", { coin: "xyz:NVDA" }), { ok: true });
  assert.ok(d.sim.state().guard.events.some((event) => /test alert/.test(event.text)), "the drill is in the guard's event log");
  // thresholds, profiles and the weekend mode answer with the settings in force
  const answerShape = { ok: B, config: ANY, settings: ANY, weekend: { mode: oneOf("off", "on", "auto"), start: S, end: S, strict: B, next_change_ms: nullable(N), weekday: ANY, weekday_profile: nullable(S) } };
  for (const [route, body] of [
    ["/api/guard/config", { oracle_trip_pct: 2, auto_cancel: false }],
    ["/api/guard/profile", { profile: "scalp" }],
    ["/api/guard/profile", { profile: "weekend_strict" }],
    ["/api/guard/weekend", { mode: "auto", start: "Fri 20:45", end: "Sun 22:15" }],
    ["/api/guard/weekend", { mode: "off" }],
  ]) {
    const answered = d.ok(route, body);
    keysOf(answered, Object.keys(answerShape));
    shaped(answered, answerShape);
  }
  assert.equal(d.ok("/api/guard/profile", { profile: "weekend_strict" }).weekend.mode, "on", "WEEKEND STRICT is the weekend mode on");
  assert.equal(d.refused("/api/guard/profile", { profile: "nonsense" }), "unknown protection profile");
  assert.match(d.refused("/api/guard/weekend", { mode: "on", start: "Fri 25:00" }), /is not a weekday and a UTC time/);
  // a stop against the oracle needs a position and the right side of the oracle
  assert.equal(d.refused("/api/guard/oracle-stop", { coin: "xyz:NVDA", stop_px: 100 }), "no position on this market");
  const position = d.open("xyz:NVDA", true, 2000);
  assert.ok(position.szi > 0);
  const oracle = d.sim.byCoin.get("xyz:NVDA").oracle;
  assert.match(d.refused("/api/guard/oracle-stop", { coin: "xyz:NVDA", stop_px: oracle * 1.01 }), /^a stop for a long must be below the oracle price \(/);
  assert.deepEqual(d.ok("/api/guard/oracle-stop", { coin: "xyz:NVDA", stop_px: oracle * 0.985 }), { ok: true });
  assert.deepEqual(d.sim.state().guard.coins.find((watch) => watch.coin === "xyz:NVDA").oracle_stop.manual, true, "the stop is in the guard's state");
  assert.deepEqual(d.ok("/api/guard/oracle-stop", { coin: "xyz:NVDA", stop_px: null }), { ok: true });
});

test("a split order: a Smart Maker or a Passive TWAP on every valid deployer of one contract, one size, one set of answers", () => {
  const d = desk(21);
  const body = { coin: "xyz:NVDA", is_buy: true, usd: 3000, offset_ticks: 0, split: true };
  // the venue advisor says the order can be split; one that cannot is refused in the core's words
  assert.equal(d.ok("/api/venues", { coin: "xyz:NVDA", is_buy: true, usd: 3000 }).split, true);
  const none = "no other deployer of this contract can take a share right now (no live book yet, thin, held by the guard or a different unit) - retry in a few seconds or start it on this market alone";
  assert.equal(d.refused("/api/chase/start", { ...body, coin: "ETH" }), none);
  assert.equal(d.refused("/api/chase/start", { ...body, usd: 100 }), none, "too small to give a second venue its minimum");
  assert.equal(d.refused("/api/chase/start", { ...body, reduce_only: true }), "a split order opens a position on several deployers; a reduce-only order works one market");
  assert.equal(d.refused("/api/chase/start", { ...body, slice_usd: 50 }), "iceberg slices and split routing cannot be combined");
  // a split Smart Maker answers its id and the venues, and lists as a router
  const started = d.ok("/api/chase/start", body);
  keysOf(started, ["id", "venues"]);
  assert.deepEqual(started.venues, ["xyz:NVDA", "io:NVDA"]);
  d.run(300);
  const router = d.sim.state().routers.find((r) => r.id === started.id);
  shaped(router, { id: N, is_buy: B, coins: [S], split: B, total_sz: S, filled_sz: S, filled_usd: N, avg_px: nullable(N), progress: N, phase: S, outcome: nullable(S), reason: S, price_limit: nullable(S), legs: [{ id: N, coin: S, share_sz: S, filled_sz: S, taker_sz: S, state: S, message: S, chase: { id: N, coin: S, phase: S } }], stats: { reallocations: N, catch_ups: N, iocs_sent: N, fills: N }, started_ms: N, finished_ms: nullable(N), events: [{ t_ms: N, kind: S, text: S }] });
  assert.equal(router.split, true);
  assert.deepEqual(router.coins, ["xyz:NVDA", "io:NVDA"]);
  assert.equal(router.legs.length, 2);
  assert.equal(router.outcome, "done");
  const shares = router.legs.reduce((sum, leg) => sum + Number(leg.share_sz), 0);
  assert.ok(Math.abs(shares - Number(router.total_sz)) < 1e-9, "the shares add up to the size");
  assert.ok(router.legs.every((leg) => leg.filled_sz === leg.share_sz), "every venue filled its share and nothing more");
  const positions = Object.fromEntries(d.sim.state().positions.map((p) => [p.coin, Number(p.szi)]));
  assert.deepEqual(Object.keys(positions).sort(), ["io:NVDA", "xyz:NVDA"], "a position on each venue");
  assert.equal(d.sim.state().chases.length, 0, "the venues' Smart Makers are not listed on their own");
  assert.deepEqual(d.ok("/api/dismiss", { id: started.id }), { ok: true });
  assert.equal(d.sim.state().routers.length, 0);
  // CANCEL pulls every venue's order
  const resting = d.ok("/api/chase/start", { ...body, offset_ticks: 8 });
  d.run(10);
  assert.ok(d.sim.inspect().orders >= 2, "a resting order on each venue");
  assert.deepEqual(d.ok("/api/chase/cancel", { id: resting.id }), { id: resting.id });
  d.run(4);
  assert.equal(d.sim.inspect().orders, 0);
  assert.equal(d.sim.state().routers[0].outcome, "canceled");
  // a split Passive TWAP: the slices go to the venues by their shares
  const twap = d.ok("/api/twap/start", { coin: "xyz:NVDA", is_buy: true, usd: 3000, duration_min: 2, split: true });
  keysOf(twap, ["id", "venues", "slices", "slice_interval_ms"]);
  assert.deepEqual(twap.venues, ["xyz:NVDA", "io:NVDA"]);
  d.run(900);
  const done = d.sim.state().twaps.find((t) => t.id === twap.id);
  assert.equal(done.outcome, "done");
  assert.equal(done.router.split, true);
  assert.equal(done.router.legs.length, 2);
  assert.ok(Math.abs(done.router.legs.reduce((sum, leg) => sum + Number(leg.filled_sz), 0) - Number(done.filled_sz)) < 1e-9, "the venues add up to what the TWAP filled");
  assert.ok(done.savings.filled_usd > 2_800, "the whole size was bought");
  // FLATTEN ALL closes the position of every venue and ends a router that is still working
  const working = d.ok("/api/chase/start", { ...body, offset_ticks: 8 });
  d.run(10);
  d.ok("/api/flatten-all");
  d.run(60);
  assert.equal(d.sim.state().routers.find((r) => r.id === working.id).outcome, "canceled");
  assert.deepEqual(d.sim.state().positions, [], "a position on each venue was closed");
  assert.equal(d.sim.inspect().orders, 0);
  // an exchange stop per venue: each venue's engine id carries its own
  const stopped = d.ok("/api/chase/start", { ...body, exchange_stop: { stop_pct: 3 } });
  d.run(300);
  const stops = d.sim.state().stops.filter((stop) => stop.coin === "xyz:NVDA" || stop.coin === "io:NVDA");
  assert.deepEqual(stops.map((stop) => stop.coin).sort(), ["io:NVDA", "xyz:NVDA"], "a stop on each deployer");
  assert.deepEqual(stops.map((stop) => stop.engine_id).sort(), d.sim.state().routers.find((r) => r.id === stopped.id).legs.map((leg) => leg.id).sort(), "the venue's engine id is its stop's");
});

test("the radar's filter, the chart's candles and FLATTEN ALL answer as the core does", () => {
  const d = desk(21);
  // Edge Radar: the class and the volume floor reshape the lists the radar message carries
  const rows = () => d.messages.findLast((message) => message.t === "radar").radar.funding;
  const all = rows().length;
  assert.deepEqual(d.ok("/api/radar/view", { class: "crypto", min_volume_usd: 0 }), { ok: true });
  assert.ok(rows().length > 0 && rows().every((row) => row.hip3 === false), "crypto only");
  d.ok("/api/radar/view", { class: "hip3", min_volume_usd: 0 });
  assert.ok(rows().length > 0 && rows().every((row) => row.hip3 === true), "HIP-3 only");
  d.ok("/api/radar/view", { class: "all", min_volume_usd: 250_000_000 });
  assert.ok(rows().length < all, "a volume floor leaves the liquid markets");
  d.ok("/api/radar/view", { class: "all", min_volume_usd: 0 });
  assert.equal(rows().length, all);
  // the chart follows one market and interval: the history comes as candles_init, a stop says nothing, an unknown market is refused
  assert.deepEqual(d.ok("/api/candles/watch", { coin: "ETH", interval: "5m", connection: 1 }), { ok: true });
  const init = d.messages.findLast((message) => message.t === "candles_init");
  assert.deepEqual([init.coin, init.interval], ["ETH", "5m"]);
  assert.equal(init.candles.length, 360, "the last 360 candles");
  shaped(init.candles, [{ t: N, o: N, h: N, l: N, c: N, v: N, n: N }]);
  assert.ok(init.candles.every((candle, i, list) => i === 0 || candle.t - list[i - 1].t === 300_000), "five-minute bars");
  assert.ok(init.candles.every((candle) => candle.h >= Math.max(candle.o, candle.c) && candle.l <= Math.min(candle.o, candle.c)), "each candle holds its open and close");
  d.run(8);
  assert.ok(d.messages.some((message) => message.t === "candle" && message.coin === "ETH" && message.interval === "5m"), "the live candle follows");
  assert.deepEqual(d.ok("/api/candles/watch", { coin: null }), { ok: true });
  assert.equal(d.refused("/api/candles/watch", { coin: "NOPE", interval: "1m" }), "unknown market NOPE");
  // FLATTEN ALL: every task is stopped and every position closed with reduce-only orders; what it did is counted
  d.open("HYPE", true, 3000);
  d.open("SOL", false, 2000);
  d.ok("/api/twap/start", { coin: "ETH", is_buy: true, usd: 2000, duration_min: 10 });
  d.ok("/api/ladder/start", { coin: "BTC", is_buy: true, total_usd: 1000, orders: 3, start_bps: 5, end_bps: 40 });
  d.ok("/api/pairs/start", { leg_a: "@107", leg_b: "HYPE", usd_per_leg: 1000, kind: "carry" });
  d.run(300);
  const flat = d.ok("/api/flatten-all", { sell_spot: false });
  keysOf(flat, ["engines", "epoch", "orders", "pairs_closing", "spot_kept", "spot_unwinding", "spot_unhedged", "spot_left"]);
  shaped(flat, { engines: N, epoch: N, orders: N, pairs_closing: N, spot_kept: N, spot_unwinding: N, spot_unhedged: N, spot_left: [{ token: S, market: S, name: S, total: N, value_usd: N }] });
  assert.ok(flat.engines >= 2 && flat.pairs_closing === 1 && flat.spot_kept === 1, JSON.stringify(flat));
  d.run(200);
  assert.deepEqual(d.sim.state().positions, [], "no position is left");
  assert.equal(d.sim.inspect().orders, 0, "no order is left");
  assert.ok(flat.spot_left.length === 0 || flat.spot_left.every((held) => held.value_usd >= 1), "a kept spot leg is reported");
  {
    const { epoch, ...rest } = d.ok("/api/flatten-all");
    assert.deepEqual(rest, { engines: 0, orders: 0, pairs_closing: 0, spot_kept: 0, spot_unwinding: 0, spot_unhedged: 0, spot_left: d.ok("/api/flatten-all").spot_left });
    assert.ok(Number.isInteger(epoch) && epoch >= 1);
  }
});

test("the header: the dead man's switch, the reconnect drill, the diagnostics and QUIT ENGINE", () => {
  const d = desk();
  assert.deepEqual(d.ok("/api/dms", { on: true }), { enabled: true, unavailable: null });
  assert.equal(d.sim.state().dms.enabled, true);
  assert.deepEqual(d.ok("/api/dms", { on: false }), { enabled: false, unavailable: null });
  assert.deepEqual(d.ok("/api/drill/reconnect", {}), { hold_ms: 3000 });
  const diagnostics = d.ok("/api/diagnostics");
  assert.deepEqual(Object.keys(diagnostics), ["text"]);
  assert.ok(!/0x[0-9a-fA-F]{40}/.test(diagnostics.text), "no address in a report for a bug ticket");
  // the route a page asks when its socket is refused: the core's own answer, outside the envelope; an engine that has quit answers nothing
  const health = d.answer("GET", "/api/health");
  assert.equal(health.status, 200);
  assert.deepEqual(Object.keys(health.body), ["app", "version", "stopping"]);
  assert.deepEqual([health.body.app, typeof health.body.version, health.body.stopping], ["kerf", "string", false]);
  assert.deepEqual(d.ok("/api/quit"), { stopping: true });
  assert.equal(d.sim.stopped, true);
  assert.equal(d.answer("GET", "/api/health").status, 503);
  assert.equal(d.answer("POST", "/api/select", { coin: "ETH" }).status, 503);
});

// ---------------------------------------------------------------------------------------------
// the page: each feature's main action in a real browser, on the simulated core

const browser = findBrowser();
const skip = browser ? false : "no Chrome, Chromium or Edge on this machine (set CHROME_PATH to run the browser tests)";

let out;
let server;
let page;

before(async () => {
  if (skip) return;
  out = mkdtempSync(path.join(os.tmpdir(), "kerf-sandbox-parity-"));
  const built = spawnSync(process.execPath, [path.join(UI, "node_modules/vite/bin/vite.js"), "build", "--config", "vite.sandbox.config.ts", "--outDir", out, "--emptyOutDir", "--logLevel", "error"], { cwd: UI, encoding: "utf8" });
  assert.equal(built.status, 0, `the sandbox build failed:\n${built.stdout}\n${built.stderr}`);
  server = await serve(out, { routes: { "/": "sandbox.html" } });
  page = await launch(browser, { width: 1920, height: 1080 });
});

after(async () => {
  await page?.close();
  await server?.close();
  if (out) rmSync(out, { recursive: true, force: true });
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const frame = () => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))));
const run = async (ticks) => {
  await page.evaluate((n) => window.__KERF_SANDBOX__.run(n), ticks);
  await frame();
};
const post = (route, body = {}) => page.evaluate((r, b) => window.__KERF_SANDBOX__.post(r, b), route, body);
const state = () => page.evaluate(() => window.__KERF_SANDBOX__.desk().state());
const log = () => page.evaluate(() => window.__KERF_SANDBOX__.requests.splice(0));

const findButton = (pattern, scope) => {
  const re = new RegExp(pattern, "i");
  const root = scope ? document.querySelector(scope) : document;
  // a switch has no text of its own: it is found by the words it is labelled with
  return [...(root?.querySelectorAll('button, [role="tab"], [role="switch"], a') ?? [])].filter((b) => b.offsetParent !== null && !b.disabled && (re.test(b.textContent.trim()) || (b.getAttribute("role") === "switch" && re.test(b.getAttribute("aria-label") ?? "")))).sort((a, b) => a.textContent.length - b.textContent.length)[0];
};
const press = async (pattern, scope = "") => {
  await page.click(findButton, pattern, scope);
  await run(2);
};
/** types into the visible input with this placeholder (or aria-label) the way a keyboard does for React */
async function type(placeholder, value, scope = "") {
  const found = await page.evaluate(
    (ph, v, sc) => {
      const root = sc ? document.querySelector(sc) : document;
      const input = [...root.querySelectorAll("input")].find((i) => i.offsetParent !== null && (i.placeholder === ph || i.getAttribute("aria-label") === ph || (ph.endsWith("*") && i.placeholder.startsWith(ph.slice(0, -1)))));
      if (!input) return false;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, String(v));
      input.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    },
    placeholder,
    value,
    scope,
  );
  assert.ok(found, `no input "${placeholder}" on the page`);
  await run(1);
}
/** types into the nth visible number field of the main panel */
async function typeNth(n, value) {
  const found = await page.evaluate(
    (i, v) => {
      const input = [...document.querySelectorAll("main input[type=number]")].filter((e) => e.offsetParent !== null)[i];
      if (!input) return false;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, String(v));
      input.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    },
    n,
    value,
  );
  assert.ok(found, `no number field ${n} in the main panel`);
  await run(1);
}
const pageText = () => page.evaluate(() => document.body.innerText);
const key = async (name, code, windowsVirtualKeyCode, modifiers = 0) => {
  for (const type_ of ["rawKeyDown", "keyUp"]) await page.cdp("Input.dispatchKeyEvent", { type: type_, key: name, code, windowsVirtualKeyCode, modifiers });
  await sleep(120);
  await run(1);
};

async function openDesk() {
  page.errors.length = 0;
  await page.goto(`${server.url}/?seed=42&frozen=1`);
  await page.evaluate(() => localStorage.clear());
  await page.goto(`${server.url}/?seed=42&frozen=1`);
  await page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]').length === 4, { what: "the desk on its simulated core" });
  await run(40);
  await log();
}

/** what a step asked of the simulated core: the routes, and the refusals with their words */
async function asked() {
  const requests = (await log()).filter((request) => !request.path.includes("candles/watch") && request.path !== "/api/impact");
  return { paths: requests.map((request) => request.path.replace("/api/", "")), refused: requests.filter((request) => !request.ok).map((request) => request.error), requests };
}

test("the page walked: the order forms, the sizing buttons, a split order, the tabs and the HIP-3 Guard, each main action answered", { skip }, async () => {
  await openDesk();
  const mid = (await state()).selected.ctx.mark;
  await asked();

  // Smart Maker: start, then cancel its card
  await press("^Smart Maker");
  await press("^25%");
  assert.ok((await asked()).paths.includes("size-pct"), "a share button asks the core for the size");
  await press("^(Buy|Sell) .* · Smart Maker$");
  assert.deepEqual((await asked()).paths.filter((route) => route === "chase/start"), ["chase/start"]);
  await press("^Cancel$");
  assert.ok((await asked()).paths.includes("chase/cancel"));

  // Scaled ladder: the range, the preview, the grid, the pull
  await press("^Scaled");
  await type("start price", (mid * 0.998).toFixed(3));
  await type("end price", (mid * 0.99).toFixed(3));
  await sleep(900);
  await press("^Place ladder");
  await press("^Pull ladder");
  const ladder = await asked();
  for (const route of ["ladder/preview", "ladder/start", "ladder/pull"]) assert.ok(ladder.paths.includes(route), route);
  assert.deepEqual(ladder.refused, []);

  // the start buttons of the forms stand in one place: a click there within 0.5 s of the last order is no second one (src/pressGuard.ts)
  const nextOrder = () => sleep(550);

  // Passive TWAP: start, cancel
  await press("^Passive");
  await nextOrder();
  await press("^Start Passive TWAP");
  await press("^Cancel$");
  const twap = await asked();
  assert.ok(twap.paths.includes("twap/start") && twap.paths.includes("twap/cancel"));

  // Breakout entry in the exchange's trigger mode
  await press("^Breakout");
  await press("^On Hyperliquid$");
  await type("above*", (mid * 1.01).toFixed(3));
  await nextOrder();
  await press("^Arm breakout");
  const entry = await asked();
  assert.ok(entry.paths.includes("entry/start"));
  assert.equal(entry.requests.find((request) => request.path === "/api/entry/start").body.trigger, "exchange");
  assert.equal((await state()).entries[0].trigger_mode, "exchange");

  // Iceberg
  await press("^Iceberg");
  await typeNth(0, (mid * 0.99).toFixed(3));
  await typeNth(1, 20);
  await typeNth(2, 2);
  await nextOrder();
  await press("^Start iceberg");
  assert.ok((await asked()).paths.includes("iceberg/start"));

  // a split order on a contract that several deployers list: the toggle takes the size, the card lists the venues
  await post("/api/select", { coin: "xyz:NVDA" });
  await run(2);
  await press("^Smart Maker");
  await sleep(1200);
  await typeNth(0, 5000);
  await sleep(1500);
  await press("Advanced execution");
  await press("^Split across valid deployers");
  await press("^(Buy|Sell) .* · Smart Maker$");
  const split = await asked();
  assert.deepEqual(split.refused, [], "the split order is not refused");
  assert.equal(split.requests.find((request) => request.path === "/api/chase/start").body.split, true);
  await run(200);
  const routers = (await state()).routers;
  assert.equal(routers.length, 1);
  assert.deepEqual(routers[0].coins, ["xyz:NVDA", "io:NVDA"]);
  // finished tasks stand behind one line beside the chart (the newest is a card while nothing works): Show lists them all
  await page.evaluate(() => document.querySelector('[data-task-fold="closed"] [data-task-fold-toggle]')?.click());
  await page.waitFor(() => /SMART MAKER\s*·\s*SPLIT/i.test(document.body.innerText), { what: "the router's card" });
  assert.match(await pageText(), /SMART MAKER\s*·\s*SPLIT/i, "the router's card is on the page");

  // the bottom tabs and the other workspaces
  await post("/api/select", { coin: "HYPE" });
  await post("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 3000, offset_ticks: -1, max_chase_bps: 500 });
  await run(500);
  assert.ok((await state()).positions.some((p) => p.coin === "HYPE"), "a position to work on");
  await press("^Positions");
  await press("^Set SL");
  await press("^Stress test");
  await sleep(500);
  await press("^Basket");
  await press("^Analytics");
  await sleep(500);
  await press("^Alerts");
  await press("^Pairs / Spread");
  await sleep(500);
  await press("^Edge Radar");
  await press("^Open carry");
  await sleep(400);
  await press("^HIP-3 Guard");
  await sleep(300);
  const tabs = await asked();
  for (const route of ["positions/stress", "pairs/watch", "carry/preview"]) assert.ok(tabs.paths.includes(route), route);
  assert.ok(tabs.paths.some((route) => route.startsWith("analytics")));
  assert.deepEqual(tabs.refused, []);

  // the order book: 1-click is locked until it is unlocked
  assert.match(await pageText(), /1-click off/i);
  assert.deepEqual(page.errors, [], "no console error in the walk");
});

test("the page walked: Setup, the accounts, the extensions and the webhook, the window, the pop-out and the command palette", { skip }, async () => {
  await openDesk();
  await asked();
  await press("^Setup$");
  await press("^All settings$", "[data-overlay]");
  // the saved accounts are a folded section of Advanced: unfolded, Setup reads the accounts overview
  await page.click(() => document.querySelector('[data-setup-control="saved-accounts"][data-fold-open="0"] > button'));
  await page.waitFor(() => /Sandbox paper account/i.test(document.body.innerText), { what: "the accounts overview" });
  assert.ok((await asked()).paths.includes("accounts/overview"), "Setup reads the accounts overview");
  // step 1: the sandbox has no wallet, the public address is the way in; it looks the address up, then binds a simulated account
  await page.click(() => document.querySelector("[data-manual-toggle]"));
  await type("Account address", "0x00000000000000000000000000000000000000a1", "[data-overlay]");
  await page.waitFor(() => document.querySelector("[data-address-line]")?.dataset.addressLine === "preview", { what: "the preview of the address" });
  assert.match(await pageText(), /Master account · \$[\d,]+\.\d\d available \(simulated\)/);
  await press("^Use this account$", "[data-overlay]");
  await page.waitFor(() => document.querySelector("[data-wizard-current]")?.dataset.wizardCurrent === "live", { what: "step 3 once the account is bound" });
  const bound = await asked();
  assert.ok(bound.paths.includes("accounts/preview") && bound.paths.includes("onboarding/account"), "the address was looked up and bound");
  // saving a second account is refused and says why on the page (step 1 is done: its tile in the rail shows its card)
  await page.click(() => document.querySelector('[data-rail-step="wallet"]'));
  await press("^Add account$", "[data-overlay]");
  await type("Account name", "Walk", "[data-overlay]");
  await type("Account address", "0x00000000000000000000000000000000000000a2", "[data-overlay]");
  await page.waitFor(() => document.querySelector('[data-address-form="add"] [data-address-line]')?.dataset.addressLine === "preview", { what: "the preview of the second address" });
  await press("^Save Account$", "[data-overlay]");
  await page.waitFor(() => /saving an account: the sandbox has no config file to keep it in/.test(document.body.innerText), { what: "the refusal of a save" });
  assert.deepEqual((await asked()).refused, ["saving an account: the sandbox has no config file to keep it in: not available in the sandbox - download KERF to use it on testnet or mainnet"]);
  // the browser wallet's page: with the agent not approved the step offers Setup in a browser that has a wallet, and there is no desk window to leave
  await page.evaluate(() => {
    window.__KERF_SANDBOX__.mangle = (message) => (message.t === "hello" ? { ...message, agent_approved: false } : message);
    const desk = window.__KERF_SANDBOX__.desk();
    desk.send(desk.hello());
  });
  await page.waitFor(() => document.querySelector("[data-no-wallet]") !== null, { what: "the agent step" });
  // the lockdown: the sandbox has no wallet and no window to leave, and says so in one modal (src/demoLock.ts) without asking the core anything
  await press("^Open Setup in your browser", "[data-overlay]");
  await page.waitFor(() => /isolated browser simulation with no way out to the network/.test(document.body.innerText), { what: "the lockdown modal" });
  assert.deepEqual((await asked()).paths.filter((route) => /window\/browser|onboarding\/connect-link/.test(route)), [], "nothing was asked of the core");
  await key("Escape", "Escape", 27);
  await page.evaluate(() => {
    window.__KERF_SANDBOX__.mangle = null;
  });
  await asked();
  // Extensions & API: the status, a self-test of an API that is off, a reload, the webhook refused
  await press("^Feeds & MCP", "[data-overlay]");
  await press("^All settings$", "[data-overlay]");
  await page.waitFor(() => /Local automation API/i.test(document.body.innerText), { what: "the extensions tab" });
  await press("^Test API Connection|^Test API", "[data-overlay]");
  await page.waitFor(() => /The API is off/i.test(document.body.innerText), { what: "the self-test's answer" });
  await press("^Reload$", "[data-overlay]");
  await page.waitFor(() => /Modules reloaded: 0/i.test(document.body.innerText), { what: "the reload's answer" });
  await press("^Enable Signed Webhook", "[data-overlay]");
  await page.waitFor(() => /the sandbox has no webhook: download KERF/i.test(document.body.innerText), { what: "the webhook's refusal" });
  const extensions = await asked();
  for (const route of ["extensions/status", "extensions/self-test", "extensions/reload", "extensions/config"]) assert.ok(extensions.paths.includes(route), route);
  assert.deepEqual(extensions.refused, ["the sandbox has no webhook: download KERF to run the signed webhook on your machine"]);
  await key("Escape", "Escape", 27);

  // a pop-out needs the desk: its button is off, and its tooltip says why
  const pop = await page.evaluate(() => [...document.querySelectorAll("button")].filter((b) => b.offsetParent && /^pop out$/i.test(b.textContent.trim())).map((b) => ({ disabled: b.disabled || b.getAttribute("aria-disabled") === "true", title: b.title })));
  assert.ok(pop.length > 0, "the page has a Pop out button");
  assert.ok(pop.every((button) => button.disabled && button.title === "Pop-out windows need the desk (kerf.exe)"), JSON.stringify(pop));
  // the command palette: Ctrl+K, a search, Escape
  await key("k", "KeyK", 75, 2);
  await page.waitFor(() => Boolean(document.querySelector("[data-overlay] input")), { what: "the command palette" });
  await type("*", "alerts", "[data-overlay]");
  assert.match(await pageText(), /alerts/i);
  await key("Escape", "Escape", 27);
  assert.deepEqual(page.errors, [], "no console error in the walk");
});

test("the page walked: the chart's timeframes and its order flow read the simulated recording, price alerts and layouts, the day's CSV", { skip }, async () => {
  await openDesk();
  await asked();
  await post("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 2000, offset_ticks: -1, max_chase_bps: 500 });
  await run(500);
  await press("^Smart Maker");
  await press("^Candles$");
  await press("^5m$");
  await sleep(300);
  assert.ok((await page.evaluate(() => window.__KERF_SANDBOX__.requests.filter((r) => r.path === "/api/candles/watch").map((r) => r.body.interval))).includes("5m"));
  // the order-flow studies of the chart read /api/record/flow and /api/record/books
  const studies = await page.evaluate(() => [...document.querySelectorAll("main button, section button")].filter((b) => b.offsetParent && /^(cvd|footprint|vpvr|heatmap|flow)/i.test(b.textContent.trim())).map((b) => b.textContent.trim()));
  for (const study of studies) {
    await press(`^${study.replace(/[^\w ]/g, ".")}`);
    await sleep(300);
  }
  const reads = await page.evaluate(() => window.__KERF_SANDBOX__.requests.filter((r) => r.path.startsWith("/api/record")).map((r) => ({ path: r.path, ok: r.ok })));
  assert.ok(reads.every((read) => read.ok), "every read of the recording is answered");
  // a price alert from the Alerts tab and the day's CSV from the Analytics tab
  await post("/api/alerts", { coin: "HYPE", px: (await state()).selected.ctx.mark * 1.05, note: "walk" });
  await press("^Alerts");
  await sleep(300);
  assert.match(await pageText(), /walk/);
  await press("^Analytics");
  await sleep(500);
  const csv = await page.evaluate(() => window.__KERF_SANDBOX__.csv("/api/analytics.csv?range=session"));
  assert.ok(csv.startsWith("date_utc,"), "the page builds the days CSV itself");
  // layouts: the menu lists what was saved
  await post("/api/layouts/save", { name: "Walk", layout: { v: 1 } });
  await press("^Layouts");
  await sleep(300);
  assert.match(await pageText(), /Walk/);
  assert.deepEqual(page.errors, [], "no console error in the walk");
});

test("Bar Replay: what the page replays is what /api/script/bars answers, for every number of bars it offers, with the market's own fees", () => {
  loadScriptEngineSync();
  const d = desk();
  for (const bars of [500, 1000, 2000, 5000]) {
    const answer = d.ok("/api/script/bars", { coin: "HYPE", interval: "1m", bars });
    assert.equal(answer.time.length, bars, `${bars} bars asked, ${bars} answered`);
    const data = parseReplay(answer, "1m");
    assert.equal(typeof data, "object", `the page reads ${bars} bars: ${data}`);
    // only the bars that have closed are replayed, in time order, each one a whole candle
    assert.equal(data.bars.length, answer.closed);
    assert.ok(data.bars.length >= bars - 1);
    assert.ok(data.bars.every((b, i) => (i === 0 || b.t > data.bars[i - 1].t) && b.h >= Math.max(b.o, b.c) && b.l <= Math.min(b.o, b.c) && b.t + data.barMs <= answer.time[answer.time.length - 1] + data.barMs));
    // what the paper account pays: the market's taker and maker fee, and no builder fee (a replay's orders are manual)
    assert.equal(data.fees.taker, answer.market.taker_bps / 10_000);
    assert.equal(data.fees.maker, answer.market.maker_bps / 10_000);
  }
  // another timeframe and another market are answered the same way
  assert.equal(typeof parseReplay(d.ok("/api/script/bars", { coin: "ETH", interval: "1h", bars: 500 }), "1h"), "object");
  // a market the desk does not list is refused in words
  assert.equal(d.refused("/api/script/bars", { coin: "NOPE", interval: "1m", bars: 500 }), "unknown market NOPE");
});

test("the page walked: Bar Replay reads /api/script/bars, plays it up to a cursor and trades its own paper account, and the desk's order routes stay quiet", { skip }, async () => {
  await openDesk();
  await press("^Smart Maker");
  await press("^Candles$");
  await asked();
  await press("^Replay$", "[data-chart-tools]");
  await page.waitFor(() => /bar \d+ of \d+/.test(document.querySelector("[data-replay-cursor]")?.innerText ?? ""), { what: "the bars of the replay" });
  const reads = (await asked()).requests.filter((request) => request.path === "/api/script/bars");
  assert.equal(reads.length, 1, "the replay reads the desk's history once");
  assert.deepEqual(reads[0].body, { coin: "HYPE", interval: "1m", bars: 500 });
  assert.equal(reads[0].ok, true);
  // a market order and a bar on: the paper account fills it, and no order of the desk was asked for
  await type("Order size", "500", "[data-replay-paper]");
  await press("^Market buy$", "[data-replay-paper]");
  await press("^\\+1 bar$", "[data-replay-bar]");
  assert.match(await pageText(), /Long [\d.]+ HYPE at/);
  const walked = await asked();
  assert.deepEqual(walked.paths.filter((route) => /^(oneclick|chase|ladder|twap|entry|iceberg|orders|positions|cancel|flatten)/.test(route)), []);
  assert.equal((await state()).positions.length, 0, "the desk holds no position");
  assert.equal((await state()).exec_log.length, 0, "and has logged no order");
  assert.deepEqual(page.errors, [], "no console error in the walk");
});

test("X-Ray: the view, the settings and the watch list answer as the desk does (docs/api-spec.md 3.14), and the push is the same body", () => {
  const d = desk(7, 2400);
  const INTENTS = [null, "open_long", "add_long", "close_long", "open_short", "add_short", "close_short", "flip", "liquidation"];
  const rowShape = { id: N, source: oneOf("print", "read"), coin: S, display: S, t_ms: N, seen_ms: N, buy: B, px: N, sz: N, usd: N, prints: N, taker: S, taker_short: S, tag: nullable(S), maker: nullable(S), maker_usd: N, intent: (value) => INTENTS.includes(value), intent_label: nullable(S), confirmed: B, before_szi: nullable(N), after_szi: nullable(N) };
  const view = d.read("/api/xray");
  keysOf(view, ["t", "coin", "mid", "network", "note", "rows", "magnets", "whales", "status", "config", "scan_markets"]);
  shaped(view, {
    t: oneOf("xray"),
    coin: S,
    mid: nullable(N),
    network: oneOf("mainnet", "testnet"),
    note: nullable(S),
    rows: [rowShape],
    magnets: [{ side: oneOf("long", "short"), lo: N, hi: N, px: N, notional_usd: N, wallets: N, distance_bps: N }],
    whales: [{ address: S, label: nullable(S), kind: (value) => value === null || value === "whale" || value === "vault", vault: nullable(S), account_value: nullable(N), read_ms: nullable(N), positions: N, largest_usd: N, position: nullable({ coin: S, szi: N, entry_px: N, position_value: N, liquidation_px: nullable(N), leverage: N, cross: B, unrealized_pnl: N }) }],
    status: { enabled: B, budget_per_min: N, used_last_min: N, weight_per_read: N, queue: N, profiles: N, in_flight: B, paused_until: nullable(N), stats: { reads: N, vault_reads: N, rate_limited: N, errors: N, dropped_queue: N, last_error: nullable(S) } },
    config: { enabled: B, min_print_usd: N, min_position_usd: N, budget_per_min: N, watch: [{ address: S, label: S, kind: oneOf("whale", "vault"), added_ms: N, alert_next: B }], scan_markets: [S] },
    scan_markets: [S],
  });
  assert.equal(view.coin, "HYPE");
  assert.equal(view.status.weight_per_read, 20);
  assert.ok(view.rows.length > 0 && view.rows.length <= 120, "newest first, at most 120");
  assert.ok(view.rows.every((row, i, all) => i === 0 || row.t_ms <= all[i - 1].t_ms), "newest first");
  assert.ok(view.magnets.length <= 16 && view.magnets.every((zone, i, all) => zone.lo <= zone.hi && (i === 0 || zone.px >= all[i - 1].px)), "in price order");
  assert.ok(view.whales.length <= 40);
  // what the desk pushes is the same body, and it comes again after a select, at once
  const before = d.messages.filter((message) => message.t === "xray").length;
  d.ok("/api/select", { coin: "ETH" });
  const pushed = d.messages.filter((message) => message.t === "xray");
  assert.equal(pushed.length, before + 1, "a select is followed by an X-Ray push");
  keysOf(pushed[pushed.length - 1], Object.keys(view));
  assert.equal(pushed[pushed.length - 1].coin, "ETH");
  assert.equal(d.read("/api/xray").coin, "ETH");
  // the settings: the whole object in, the object out, refusals in the desk's words
  const config = d.read("/api/xray").config;
  assert.deepEqual(d.ok("/api/xray/config", { ...config, min_print_usd: 50_000, budget_per_min: 120, scan_markets: ["BTC", "SOL"] }).config, { ...config, min_print_usd: 50_000, budget_per_min: 120, scan_markets: ["BTC", "SOL"] });
  assert.equal(d.read("/api/xray").status.budget_per_min, 120);
  assert.deepEqual(d.read("/api/xray").scan_markets, ["BTC", "SOL"]);
  assert.equal(d.messages.findLast((message) => message.t === "xray").config.min_print_usd, 50_000, "the change is pushed at once");
  assert.equal(d.refused("/api/xray/config", { ...config, min_print_usd: 999 }), "the print size to look into is at least $1,000");
  assert.equal(d.refused("/api/xray/config", { ...config, min_position_usd: 9_999 }), "the whale position size is at least $10,000");
  assert.equal(d.refused("/api/xray/config", { ...config, budget_per_min: 500 }), "the X-Ray budget is 40..=240 weight a minute (Hyperliquid allows 1,200 per IP, shared with trading)");
  assert.equal(d.refused("/api/xray/config", { ...config, budget_per_min: 39 }), "the X-Ray budget is 40..=240 weight a minute (Hyperliquid allows 1,200 per IP, shared with trading)");
  assert.equal(d.refused("/api/xray/config", { ...config, scan_markets: ["BTC", "ETH", "HYPE", "SOL", "XRP", "DOGE", "SUI"] }), "at most 6 scan markets");
  assert.match(d.refused("/api/xray/config", { ...config, watch: [{ address: "0x12", label: "", kind: "whale", added_ms: 0 }] }), /address/);
  assert.equal(d.read("/api/xray").config.min_print_usd, 50_000, "a refused change changes nothing");
  // the watch list: add, change, remove; the answer is the settings
  const hlp = "0xdfc24b077bc1425ad1dea75bcb6f8158e10df303";
  const added = d.ok("/api/xray/watch", { address: "0x00000000000000000000000000000000000000C1", label: "desk whale" });
  assert.deepEqual(added.config.watch.map((entry) => [entry.address, entry.label, entry.kind]), [["0x00000000000000000000000000000000000000c1", "desk whale", "whale"]]);
  assert.equal(d.ok("/api/xray/watch", { address: "0x00000000000000000000000000000000000000c1", label: "renamed", kind: "vault" }).config.watch[0].kind, "vault", "an address on the list is changed, not added twice");
  assert.equal(d.read("/api/xray").config.watch.length, 1);
  assert.match(d.refused("/api/xray/watch", { address: "0x1234" }), /address/);
  assert.equal(d.refused("/api/xray/watch", { address: hlp, remove: true }), `${hlp} is not on the watch list`);
  assert.deepEqual(d.ok("/api/xray/watch", { address: "0x00000000000000000000000000000000000000c1", remove: true }).config.watch, []);
  assert.deepEqual(d.ok("/api/xray/watch", { address: hlp, label: "HLP", kind: "vault" }).config.watch.map((entry) => entry.label), ["HLP"]);
});

test("X-Ray's dossier and alert-next, and Tilt Guard: the routes answer in the shapes of the desk (core_dossier.rs, core_tilt.rs), the push is the same body, the refusals are its words", () => {
  const d = desk(7, 2400);
  const address = d.sim.xray.rows.at(-1).taker;
  const DOSSIER = {
    address: S,
    state: oneOf("ready", "loading", "waiting", "failed", "none"),
    retry_ms: nullable(N),
    errors: [S],
    budget: { per_min: N, ttl_ms: N },
    dossier: nullable({
      address: S,
      short: S,
      label: nullable(S),
      kind: oneOf("wallet", "vault", "vault_member"),
      vault: nullable(S),
      watched: B,
      alert_next: B,
      fetched_ms: N,
      age_ms: N,
      account_value: N,
      positions: [{ coin: S, name: S, dex: S, side: oneOf("long", "short"), szi: N, entry_px: N, mark_px: nullable(N), value_usd: N, unrealized_pnl: N, leverage: N, cross: B, liquidation_px: nullable(N), liq_distance_pct: nullable(N) }],
      totals: { long_usd: N, short_usd: N, net_usd: N, unrealized_pnl: N, positions: N },
      nearest_liq: nullable({ coin: S, name: S, distance_pct: N }),
      dexs: [S],
      fills: { state: oneOf("ready", "loading", "waiting", "failed"), error: nullable(S), rows: [{ t_ms: N, coin: S, name: S, side: oneOf("buy", "sell"), dir: S, px: N, sz: N, usd: N, closed_pnl: nullable(N), fee: nullable(N), taker: (value) => value === null || typeof value === "boolean" }], more: B, window_h: N },
      seen: [{ t_ms: N, coin: S, name: S, side: oneOf("buy", "sell"), as: oneOf("taker", "maker"), px: N, usd: N, intent_label: nullable(S), confirmed: B }],
      errors: [S],
      weight: N,
    }),
  };
  const first = d.ok("/api/xray/dossier", { address });
  shaped(first, DOSSIER);
  assert.equal(first.state, "loading");
  d.run(16);
  const done = d.ok("/api/xray/dossier", { address });
  shaped(done, DOSSIER);
  assert.equal(done.state, "ready");
  assert.ok(done.dossier.fills.rows.length <= 60);
  // the push is the same body with its tag
  const push = d.messages.filter((message) => message.t === "dossier").at(-1);
  shaped(push, { t: oneOf("dossier"), ...DOSSIER });
  assert.equal(push.address, done.address);
  assert.equal(d.refused("/api/xray/dossier", { address: "0x12" }), "0x12 is not an address: an address is 0x and 40 hex digits");
  // an alert on the account's next print: arming an unwatched account puts it on the watch list
  const other = "0x00000000000000000000000000000000000000d9";
  const armed = d.ok("/api/xray/alert-next", { address: other, on: true, label: "second" });
  shaped(armed, { address: S, alert_next: B, config: { enabled: B, min_print_usd: N, min_position_usd: N, budget_per_min: N, watch: [{ address: S, label: S, kind: oneOf("whale", "vault"), added_ms: N, alert_next: B }], scan_markets: [S] } });
  keysOf(armed, ["address", "alert_next", "config"]);
  assert.deepEqual([armed.address, armed.alert_next, armed.config.watch.find((w) => w.address === other).alert_next], [other, true, true]);
  assert.equal(d.ok("/api/xray/alert-next", { address: other, on: false }).alert_next, false);
  assert.equal(d.refused("/api/xray/alert-next", { address: "0x00000000000000000000000000000000000000d8", on: false }), "0x00000000000000000000000000000000000000d8 is not on the watch list");
  assert.match(d.refused("/api/xray/alert-next", { address: "nope", on: true }), /not an address/);
  // Tilt Guard: the settings and the day's figures, the same object from the route, the state push and the answer of a save
  const TILT = {
    schema_version: N,
    mode: oneOf("off", "soft", "hard"),
    paper: B,
    note: nullable(S),
    config: { mode: oneOf("off", "soft", "hard"), daily_max_loss_usd: nullable(N), daily_max_loss_pct: nullable(N), max_consecutive_losses: nullable(N), revenge_multiplier: nullable(N), revenge_window_min: N, cooldown_min: N, day_start_utc_hour: N },
    day: { start_ms: N, ends_ms: N, net_usd: N, limit_usd: nullable(N), start_equity: nullable(N), trades: N, wins: N, losses: N },
    streak: { losses: N, max: nullable(N) },
    revenge: { active: B, until_ms: nullable(N), base_usd: nullable(N), max_entry_usd: nullable(N), coin: nullable(S) },
    lock: nullable({ kind: oneOf("daily_loss", "loss_streak"), reason: S, since_ms: N, until_ms: N, left_ms: N, enforced: B }),
    blocked: N,
    last_block: nullable(S),
  };
  const off = d.read("/api/tilt");
  shaped(off, TILT);
  keysOf(off, ["schema_version", "mode", "paper", "note", "config", "day", "streak", "revenge", "lock", "blocked", "last_block"]);
  assert.deepEqual([off.schema_version, off.mode, off.paper, off.lock], [1, "off", true, null]);
  shaped(d.sim.state().tilt, TILT);
  const saved = d.ok("/api/tilt/config", { ...off.config, mode: "hard", max_consecutive_losses: 1, cooldown_min: 15, revenge_multiplier: 2 });
  shaped(saved, TILT);
  assert.equal(saved.mode, "hard");
  assert.equal(d.sim.state().tilt.config.cooldown_min, 15, "the state push has what the answer has");
  d.sim.simulateLosingTrade();
  d.run(2);
  const locked = d.read("/api/tilt");
  shaped(locked, TILT);
  assert.deepEqual([locked.lock.kind, locked.lock.enforced, locked.streak, locked.revenge.active], ["loss_streak", true, { losses: 1, max: 1 }, true]);
  assert.match(d.refused("/api/chase/start", { coin: "ETH", is_buy: true, usd: 100 }), /^Tilt Guard: new entries are locked for \d+:\d\d more \(1 losing trade in a row\)\. Closing positions, reduce-only orders and FLATTEN ALL stay available$/);
  assert.match(d.refused("/api/tilt/config", { ...locked.config, cooldown_min: 5 }), /^Tilt Guard is locked for \d+:\d\d more: the cooldown can be tightened, not loosened, until the lock ends$/);
  assert.equal(d.refused("/api/tilt/config", { ...locked.config, revenge_window_min: 0 }), "the size limit after a loss holds for 1 to 1440 minutes");
  assert.equal(d.read("/api/tilt").config.cooldown_min, 15, "a refused change changes nothing");
});

// The rule matrix, MCP, Keep Awake, News-to-Trade, the Perp Pulse and the data import, in the shapes of
// crates/kerf/src/{core_rules,mcp,keep_awake,core_news,core_pulse,import}.rs

const RULE_STATE = { status: oneOf("armed", "dry", "cooling", "capped", "off", "paused", "no_data"), detail: S, now: nullable(B), truth: [nullable(B)], readings: [S], last_fired_ms: nullable(N), fires_hour: N, notional_hour: N };
const RULE_BODY = { name: S, enabled: B, coin: S, match: oneOf("all", "any"), triggers: [{ kind: S }], actions: [{ kind: S }], cooldown_s: N, max_fires_per_hour: N, max_notional_usd: nullable(N), live: B };
const FIRE = { t_ms: N, rule_id: S, name: S, coin: S, why: S, paper: B, actions: [{ kind: S, ok: B, detail: S }] };
const RULES = { schema_version: N, paused: B, paused_reason: nullable(S), live: B, news_allowed: B, limits: { rules: N, triggers: N, actions: N, coins: N }, rules: [{ ...RULE_BODY, id: S, state: RULE_STATE }], log: [FIRE] };
const alertRule = (patch = {}) => ({ name: "Watch", coin: "BTC", triggers: [{ kind: "position", state: "flat" }], actions: [{ kind: "alert" }], cooldown_s: 60, max_fires_per_hour: 4, ...patch });

test("rules: save, enable, pause and remove answer the whole rules object, a refusal has the core's words, and the push is the same object", () => {
  const d = desk();
  const empty = d.read("/api/rules");
  shaped(empty, RULES);
  assert.deepEqual(empty.limits, { rules: 32, triggers: 6, actions: 4, coins: 8 });
  assert.deepEqual([empty.paused, empty.paused_reason, empty.live, empty.news_allowed, empty.rules, empty.log], [false, null, false, true, [], []]);
  const saved = d.ok("/api/rules/save", { rule: alertRule({ name: "  Flat watch  " }) });
  shaped(saved, RULES);
  assert.equal(saved.rules[0].id, "r1", "the core numbers the rules");
  assert.equal(saved.rules[0].name, "Flat watch", "the name is trimmed");
  assert.equal(saved.rules[0].live, false);
  assert.equal(saved.rules[0].max_notional_usd, null);
  assert.equal(d.ok("/api/rules/save", { rule: alertRule({ name: "Second" }) }).rules[1].id, "r2");
  // the push carries the same object, with its tag
  d.run(8);
  const push = d.messages.filter((m) => m.t === "rules").at(-1);
  shaped(push, { t: S, ...RULES });
  // enable and pause
  assert.equal(d.ok("/api/rules/enable", { id: "r1", enabled: false }).rules[0].state.status, "off");
  assert.equal(d.ok("/api/rules/enable", { id: "r1", enabled: true }).rules[0].enabled, true);
  const paused = d.ok("/api/rules/pause", { paused: true });
  assert.deepEqual([paused.paused, paused.paused_reason, paused.rules[1].state.status], [true, null, "paused"]);
  assert.equal(d.ok("/api/rules/pause", { paused: false }).paused, false);
  // an edited rule keeps its id; a removed one is gone
  assert.equal(d.ok("/api/rules/save", { rule: { ...alertRule({ name: "Renamed" }), id: "r2" } }).rules[1].name, "Renamed");
  assert.deepEqual(d.ok("/api/rules/remove", { id: "r2" }).rules.map((r) => r.id), ["r1"]);
  // the core's words
  assert.equal(d.refused("/api/rules/save", { rule: alertRule({ name: "" }) }), "a rule needs a name of 1 to 48 characters");
  assert.equal(d.refused("/api/rules/save", { rule: alertRule({ coin: "NOPE" }) }), "there is no market NOPE");
  assert.equal(d.refused("/api/rules/save", { rule: alertRule({ triggers: [] }) }), "a rule has 1 to 6 triggers");
  assert.equal(d.refused("/api/rules/save", { rule: alertRule({ actions: [] }) }), "a rule has 1 to 4 actions");
  assert.equal(d.refused("/api/rules/save", { rule: alertRule({ cooldown_s: 90_000 }) }), "the cooldown is at most 86,400 s (a day)");
  assert.equal(d.refused("/api/rules/save", { rule: alertRule({ max_fires_per_hour: 0 }) }), "a rule fires 1 to 60 times an hour");
  assert.equal(d.refused("/api/rules/save", { rule: alertRule({ triggers: [{ kind: "whale_print", min_usd: 9000, side: "any", intents: [] }] }) }), "a large print is $10,000 or more");
  assert.equal(d.refused("/api/rules/save", { rule: alertRule({ triggers: [{ kind: "vpin_above", value: 1.5 }] }) }), "VPIN is 0 to 1");
  assert.equal(d.refused("/api/rules/save", { rule: alertRule({ triggers: [{ kind: "time_between", from: "10:00", to: "10:00" }] }) }), "the window needs two different times");
  const order = { kind: "smart_maker", side: "buy", usd: 100, offset_ticks: 0, reduce_only: false };
  assert.equal(d.refused("/api/rules/save", { rule: alertRule({ actions: [order] }) }), "a rule that places orders needs Max notional: the most it may send in an hour");
  assert.equal(d.refused("/api/rules/save", { rule: alertRule({ actions: [order], max_notional_usd: 5 }) }), "Max notional is $10 to $1,000,000 an hour");
  assert.equal(d.refused("/api/rules/save", { rule: alertRule({ actions: [order], max_notional_usd: 50 }) }), "one fire sends $100, more than Max notional $50");
  assert.equal(d.refused("/api/rules/enable", { id: "r9", enabled: true }), "there is no rule r9");
  assert.equal(d.refused("/api/rules/remove", { id: "r9" }), "there is no rule r9");
});

test("rules: a condition that turns true fires once, the log keeps what each action did, an order action goes to the paper desk within its hourly cap, and CANCEL ALL pauses every rule", () => {
  const d = desk();
  const order = { kind: "smart_maker", side: "buy", usd: 100, offset_ticks: 0, reduce_only: false };
  // a first look at a condition that is true is an edge, as the core has it
  d.ok("/api/rules/save", { rule: alertRule({ name: "Alert", actions: [{ kind: "alert", text: "flat" }] }) });
  d.ok("/api/rules/save", { rule: alertRule({ name: "Maker", coin: "HYPE", actions: [order], max_notional_usd: 100, cooldown_s: 0, max_fires_per_hour: 10, triggers: [{ kind: "price_above", px: d.mark("HYPE") * 1.02 }] }) });
  d.run(4);
  let rules = d.read("/api/rules");
  shaped(rules, RULES);
  const alerted = rules.log.find((fire) => fire.name === "Alert");
  assert.ok(alerted, "the alert rule fired");
  assert.deepEqual(alerted.actions, [{ kind: "alert", ok: true, detail: "alerted" }]);
  assert.equal(alerted.paper, true);
  assert.match(alerted.why, /flat/);
  assert.equal(rules.rules[0].state.status, "cooling", "the cooldown holds it");
  assert.match(rules.rules[0].state.detail, /^cooling \d+ s$/);
  assert.equal(rules.rules[0].state.fires_hour, 1);
  assert.ok(d.sim.state().alerts.some((a) => /rule Alert/.test(a.message)), "the alert reached the desk's alerts");
  // the price crosses: the Smart Maker goes out on the paper desk; the second crossing would pass the cap
  d.jump("HYPE", 1.06);
  d.run(120);
  rules = d.read("/api/rules");
  const fires = rules.log.filter((fire) => fire.name === "Maker");
  assert.equal(fires.length, 1, "the first crossing fired");
  assert.equal(fires[0].actions[0].ok, true);
  assert.match(fires[0].actions[0].detail, /^Smart Maker #\d+ started$/);
  assert.equal(rules.rules[1].state.notional_hour, 100);
  assert.equal(d.sim.state().chases.some((c) => c.coin === "HYPE"), true, "a Smart Maker runs on HYPE");
  d.jump("HYPE", 1 / 1.06);
  d.run(200);
  d.jump("HYPE", 1.06);
  d.run(200);
  rules = d.read("/api/rules");
  const second = rules.log.find((fire) => fire.name === "Maker" && fire.actions[0].ok === false);
  assert.ok(second, "the second crossing fired and was held to the cap");
  assert.match(second.actions[0].detail, /^\$100 sent in the last hour, \$100 more would pass Max notional \$100$/);
  assert.ok(rules.log.length <= 100);
  assert.ok(rules.log.every((fire, i) => i === 0 || fire.t_ms <= rules.log[i - 1].t_ms), "the log is newest first");
  // CANCEL ALL pauses every rule and says which
  d.ok("/api/cancel-all");
  rules = d.read("/api/rules");
  assert.deepEqual([rules.paused, rules.paused_reason], [true, "CANCEL ALL paused the rules"]);
  assert.ok(rules.rules.every((rule) => rule.state.status === "paused" || rule.state.status === "off"));
  assert.equal(d.ok("/api/rules/pause", { paused: false }).paused, false);
});

test("read endpoints: the list is empty in the sandbox, and saving or testing one is refused with its reason", () => {
  const d = desk();
  const view = d.read("/api/read-endpoints");
  shaped(view, { endpoints: [], default_budget: N, max: N });
  assert.deepEqual([view.endpoints, view.default_budget, view.max], [[], 600, 8]);
  assert.match(d.refused("/api/read-endpoints", { endpoints: [{ url: "https://node.example/info" }] }), /^read endpoints: the sandbox reads its simulated market itself/);
  assert.match(d.refused("/api/read-endpoints/test", { url: "https://node.example/info" }), /^read endpoints: the sandbox reads its simulated market itself/);
});

test("MCP: the panel's view with the server off, the read-only switch, and the plain refusals of what a web page cannot run", () => {
  const d = desk();
  const view = d.read("/api/mcp");
  shaped(view, { enabled: B, read_only: B, backtest_flag: B, tools: [{ name: S, title: S, description: S, enabled: B, why_off: nullable(S) }], http: { url: S }, stdio: { command: S, args: [S] }, client_config: { mcpServers: ANY }, token_hint: nullable(S), clients: [{ name: S, version: S, transport: oneOf("stdio", "http"), last_ms: N }], audit: [{ t_ms: N, client: S, transport: oneOf("stdio", "http", "core", "desk", "auto_paper"), method: S, tool: nullable(S), args: S, ok: B, error: nullable(S), ms: N, bytes: N }] });
  // the simulated desk was started with --mcp-allow-backtest, so read-only is the one switch left for the backtest tool
  assert.deepEqual([view.enabled, view.read_only, view.backtest_flag], [false, true, true]);
  // the thirteen tools of the real core, in its order: eight that read (one runs a backtest), the three of the agents' proposals and the two that propose a theme or a layout
  assert.deepEqual(view.tools.map((tool) => tool.name), ["get_market_microstructure", "get_orderflow_profile", "get_whale_activity", "analyze_trade_journal", "get_portfolio_risk", "estimate_cost", "explain_fill", "run_script_backtest", "propose_order", "get_proposals", "get_agent_scorecard", "propose_theme", "propose_layout"]);
  assert.ok(view.tools.every((tool) => tool.enabled === false && tool.why_off === "MCP is off"));
  assert.deepEqual(view.clients.concat(view.audit), [], "nothing is simulated as if it ran");
  assert.equal(d.ok("/api/mcp/config", { read_only: false }).read_only, false);
  assert.equal(d.read("/api/mcp").read_only, false, "the switch is kept");
  assert.match(d.refused("/api/mcp/config", { enabled: true }), /^The MCP server is a part of the desk \(kerf\.exe\)/);
  assert.match(d.refused("/api/mcp/token"), /There is no token to copy\.$/);
  assert.match(d.refused("/api/mcp/rotate-token"), /does not run in this browser sandbox/);
});

test("Keep Awake: the state says it is not available in a browser, and the switch refuses in plain words", () => {
  const d = desk();
  const awake = d.sim.state().keep_awake;
  shaped(awake, { on: B, display: B, active: B, method: nullable(S), error: nullable(S) });
  assert.deepEqual([awake.on, awake.active, awake.method, awake.error], [false, false, null, "not available in the browser"]);
  assert.match(d.refused("/api/keep-awake", { on: true }), /^Keep Awake is not available in the browser sandbox/);
  const off = d.ok("/api/keep-awake", { on: false });
  shaped(off, { on: B, display: B, active: B, method: nullable(S), error: nullable(S) });
  assert.equal(off.on, false);
});

test("Perp Pulse: the venues of the selected market are simulated and say so; a HIP-3 market has none; the aggregate is made of the live rows", () => {
  const d = desk();
  const VENUE = { venue: oneOf("Hyperliquid", "Binance", "Bybit", "OKX", "Coinbase"), symbol: S, kind: oneOf("perp", "spot"), mid: nullable(N), mark: nullable(N), basis_bps: nullable(N), funding_1h_bps: nullable(N), funding_interval_h: nullable(N), next_funding_ms: nullable(N), oi_usd: nullable(N), volume_24h_usd: nullable(N), state: oneOf("live", "connecting", "absent", "blocked", "down", "stale"), reason: nullable(S), host: nullable(S), age_ms: nullable(N) };
  const PULSE = { allowed: B, coin: S, venues: [VENUE], aggregate: { mid_median: nullable(N), hl_premium_bps: nullable(N), funding_1h_bps_weighted: nullable(N), hl_funding_minus_others_bps: nullable(N), oi_total_usd: nullable(N), hl_oi_share: nullable(N), venues_live: N }, none_reason: nullable(S), note: S };
  d.ok("/api/select", { coin: "BTC" });
  const pulse = d.sim.state().pulse;
  shaped(pulse, PULSE);
  assert.equal(pulse.allowed, true);
  assert.equal(pulse.simulated, true, "the sandbox's venues are labelled simulated");
  assert.deepEqual(pulse.venues.map((v) => v.venue), ["Hyperliquid", "Binance", "Bybit", "OKX", "Coinbase"]);
  assert.equal(pulse.venues[0].basis_bps, null, "Hyperliquid is the one the others are measured against");
  assert.ok(pulse.venues.slice(1, 4).every((v) => v.state === "live" && v.kind === "perp" && v.funding_interval_h === 8 && Math.abs(v.basis_bps) < 10));
  assert.equal(pulse.aggregate.venues_live, 5);
  const mids = pulse.venues.map((v) => v.mid).sort((a, b) => a - b);
  assert.equal(pulse.aggregate.mid_median, mids[2], "the median of five prices");
  assert.ok(Math.abs(pulse.aggregate.hl_oi_share - pulse.venues[0].oi_usd / pulse.aggregate.oi_total_usd) < 1e-3, "Hyperliquid's share of the open interest");
  // a market Coinbase does not list, and a HIP-3 market
  d.ok("/api/select", { coin: "HYPE" });
  const hype = d.sim.state().pulse;
  assert.equal(hype.venues.find((v) => v.venue === "Coinbase").state, "absent");
  assert.match(hype.venues.find((v) => v.venue === "Coinbase").reason, /HYPE-USD/);
  const hip3 = [...d.sim.byCoin.values()].find((m) => m.hip3 && !m.spot).coin;
  d.ok("/api/select", { coin: hip3 });
  const none = d.sim.state().pulse;
  shaped(none, PULSE);
  assert.match(none.none_reason, /^HIP-3 market/);
  assert.deepEqual(none.venues.slice(1).map((v) => v.state), ["absent", "absent", "absent", "absent"]);
});

test("News-to-Trade: the state's news, a test headline with the markets it names and the rules it matches, and the refusals of the core", () => {
  const d = desk();
  const NEWS = { allowed: B, webhook: { path: S, enabled: B }, items: [{ id: S, t_ms: N, source: S, headline: S, url: nullable(S), coins: [S], matched: [{ rule_id: S, name: S }] }] };
  const before = d.sim.state().news;
  shaped(before, NEWS);
  assert.deepEqual([before.allowed, before.webhook, before.items], [true, { path: "/api/hook/v1/news", enabled: false }, []], "the sandbox has no webhook: only the test button puts a headline in");
  d.ok("/api/rules/save", { rule: alertRule({ name: "ETF watch", triggers: [{ kind: "news", keywords: ["etf"], window_s: 60 }] }) });
  assert.equal(d.read("/api/rules").rules[0].state.status, "armed", "no news is a false, not a missing value");
  const answer = d.ok("/api/news/test", { headline: "Spot Bitcoin ETF sees record inflow, BTC jumps" });
  assert.deepEqual(answer, { id: "n1", duplicate: false });
  const item = d.sim.state().news.items[0];
  shaped(d.sim.state().news, NEWS);
  assert.deepEqual([item.id, item.source, item.url, item.coins, item.matched], ["n1", "test", null, ["BTC"], [{ rule_id: "r1", name: "ETF watch" }]]);
  d.run(4);
  assert.ok(d.read("/api/rules").log.some((fire) => fire.name === "ETF watch" && /news: Spot Bitcoin ETF/.test(fire.why)), "the headline fired the rule that listens for it");
  // coins given by the sender win; the list is newest first
  d.ok("/api/news/test", { headline: "Listing news", coins: ["ETH", "HYPE"] });
  assert.deepEqual(d.sim.state().news.items.map((i) => [i.id, i.coins]), [["n2", ["ETH", "HYPE"]], ["n1", ["BTC"]]]);
  assert.equal(d.refused("/api/news/test", { headline: "   " }), "a headline is 1 to 300 characters");
  assert.equal(d.refused("/api/news/test", { headline: "x".repeat(301) }), "a headline is 1 to 300 characters");
  assert.equal(d.refused("/api/news/test", { headline: "x", coins: ["NOPE"] }), "there is no market NOPE");
  assert.equal(d.refused("/api/news/test", { headline: "x", coins: Array.from({ length: 9 }, (_, i) => `C${i}`) }), "at most 8 markets per headline");
});

/** a CSV of one-minute bars, `count` of them, with the columns a file may have */
const csvOf = (count, { header = "time,open,high,low,close,volume", row = (i, t) => `${new Date(t).toISOString()},${100 + i},${101 + i},${99 + i},${100.5 + i},${10 + i}`, start = Date.UTC(2026, 10, 1) } = {}) => [header, ...Array.from({ length: count }, (_, i) => row(i, start + i * 60_000))].join("\n");
const bytes = (text) => new TextEncoder().encode(text);
const DATASET = { id: S, name: S, format: oneOf("csv", "parquet"), bars: N, first_ms: N, last_ms: N, interval_ms: N, columns: { time: S, open: S, high: S, low: S, close: S }, skipped_rows: N, imported_ms: N, has_volume: B, has_flow: B };

test("import: a CSV becomes a dataset (columns, gap, skipped rows), the script routes read it as a market, and the desk's words refuse what it refuses", () => {
  loadScriptEngineSync();
  const d = desk();
  assert.deepEqual(d.read("/api/import"), { datasets: [], limits: { max_bytes: 67_108_864, max_bars: 200_000, max_datasets: 32 } });
  const text = `${csvOf(120)}\nnot a time,1,2,3,4,5\n${new Date(Date.UTC(2026, 10, 1, 0, 5)).toISOString()},100,101,99,100,7`;
  const given = d.answer("POST", "/api/import?name=C%3A%5Cdata%5Cbtc-1m.csv&format=csv", {}, bytes(text));
  assert.equal(given.body.ok, true, given.body.error);
  const dataset = given.body.data.dataset;
  shaped(dataset, DATASET);
  assert.deepEqual([dataset.name, dataset.format, dataset.bars, dataset.interval_ms, dataset.skipped_rows, dataset.has_volume, dataset.has_flow], ["btc-1m.csv", "csv", 120, 60_000, 2, true, false], "a bad row and a time given twice are skipped and counted");
  assert.deepEqual(dataset.columns, { time: "time", open: "open", high: "high", low: "low", close: "close", volume: "volume" });
  assert.equal(dataset.first_ms, Date.UTC(2026, 10, 1));
  assert.equal(dataset.last_ms, Date.UTC(2026, 10, 1) + 119 * 60_000);
  assert.deepEqual(d.read("/api/import").datasets.map((x) => x.id), [dataset.id]);
  // the script routes: the market is the file, the fees the default rates, every bar closed
  const bars = d.ok("/api/script/bars", { coin: "HYPE", interval: "5m", bars: 50, dataset: dataset.id });
  shaped(bars, { time: [N], open: [N], high: [N], low: [N], close: [N], volume: [nullable(N)], market: { coin: S, name: S, interval: null, interval_ms: N, spot: B, complete: B, taker_bps: N, maker_bps: N, builder_bps: N, fees_source: S, recorded: null, funding_rows: N, imported: DATASET }, closed: N });
  assert.equal(bars.time.length, 50, "the newest bars of the file");
  assert.equal(bars.time[49], dataset.last_ms);
  assert.deepEqual([bars.market.coin, bars.market.name, bars.market.interval, bars.market.complete, bars.market.taker_bps, bars.market.builder_bps], [dataset.id, "btc-1m.csv (imported)", null, false, 4.5, 0]);
  assert.match(bars.market.fees_source, /^default rates/);
  assert.equal(bars.closed, 50);
  const run = d.ok("/api/script/run", { source: 'plot_line("s", sma(close, 5))', coin: "HYPE", interval: "1m", dataset: dataset.id });
  assert.equal(run.market.imported.id, dataset.id);
  assert.equal(run.bars, 120);
  const report = d.ok("/api/script/backtest", { source: "enter_long(close > sma(close, 5))\nexit_long(close < sma(close, 5))", coin: "HYPE", interval: "1m", bars: 100, dataset: dataset.id });
  assert.equal(report.output.market.name, "btc-1m.csv (imported)");
  assert.ok(report.report.metrics.trades >= 0);
  assert.equal(d.refused("/api/script/bars", { coin: "HYPE", interval: "1m", dataset: "nope" }), "there is no such imported file");
  // a header-only price, a semicolon file and a time in seconds
  const price = d.answer("POST", "/api/import?name=p.csv", {}, bytes("ts;price\n1793491200;100\n1793491260;101\n1793491320;102")).body.data.dataset;
  assert.deepEqual([price.interval_ms, price.columns.open, price.columns.close, price.has_volume], [60_000, "(price)", "price", false]);
  // the desk's words
  const refuse = (name, format, text) => {
    const answer = d.answer("POST", `/api/import?name=${name}${format ? `&format=${format}` : ""}`, {}, typeof text === "string" ? bytes(text) : text);
    assert.equal(answer.body.ok, false);
    assert.equal(answer.status, 400);
    return answer.body.error;
  };
  assert.equal(refuse("x.csv", "csv", ""), "the file is empty");
  assert.equal(refuse("x.csv", "csv", "a,b\n1,2"), "no time column: name one time, timestamp, date, datetime, open_time, t or ts (the columns are: a, b)");
  assert.equal(refuse("x.csv", "csv", "time,volume\n1,2"), "no close column: name one close, c or price (the columns are: time, volume)");
  assert.equal(refuse("x.csv", "csv", "time,open,close\n1,2,3"), "open, high and low come together (or none of them, with close alone)");
  assert.equal(refuse("x.csv", "csv", "time,close\n1793491200,100"), "fewer than two bars could be read from the file");
  assert.equal(refuse("x.csv", "csv", new Uint8Array([0xff, 0xfe, 0x00])), "the file is not UTF-8 text");
  assert.equal(refuse("x.bin", "", "time,close"), "say format=csv or format=parquet (the file name has neither ending)");
  assert.equal(refuse("x.csv", "xlsx", "time,close"), 'a file is csv or parquet, not "xlsx"');
  assert.equal(refuse("x.parquet", "parquet", "PAR1"), "Parquet files are read by the desk, not in the browser sandbox");
  // remove
  assert.deepEqual(d.ok("/api/import/remove", { id: dataset.id }).datasets.map((x) => x.id), [price.id]);
  assert.equal(d.refused("/api/import/remove", { id: dataset.id }), "there is no such imported file");
});

test("Crash Mode: the mode as the core says it, the choice kept and refused in the core's words, a storm of simulated market data starts it and the choice ends it", () => {
  const d = desk();
  const view = d.read("/api/crash-mode");
  shaped(view, { on: B, since_ms: nullable(N), rate: N, baseline: N, enter_at: N, override: oneOf("auto", "off"), slowdown: N, starts: N, events: N });
  assert.deepEqual([view.on, view.override], [false, "auto"], "off and automatic until a storm");
  // the state carries it too, and so does the push when it changes
  shaped(d.sim.state().crash_mode, { on: B, override: S, rate: N });
  assert.equal(d.ok("/api/crash-mode", { mode: "off" }).override, "off");
  assert.equal(d.read("/api/crash-mode").override, "off");
  assert.match(d.refused("/api/crash-mode", { mode: "always" }), /expected `auto` or `off`/);
  assert.match(d.refused("/api/crash-mode", {}), /expected `auto` or `off`/);
  assert.equal(d.ok("/api/crash-mode", { mode: "auto" }).override, "auto");
  // a storm: 50 times the simulated market data
  d.sim.crash.storm(50);
  d.run(8);
  const storm = d.read("/api/crash-mode");
  assert.equal(storm.on, true, JSON.stringify(storm));
  assert.ok(storm.rate >= storm.enter_at, `${storm.rate} events a second against ${storm.enter_at}`);
  assert.equal(d.messages.filter((message) => message.t === "crash" && message.on === true).length, 1, "the page is told once, at once");
  assert.equal(d.sim.state().crash_mode.on, true);
  // the person turns it off in the middle of a storm: it ends at once and stays off
  assert.equal(d.ok("/api/crash-mode", { mode: "off" }).on, false);
  d.run(40);
  assert.equal(d.read("/api/crash-mode").on, false);
  // the storm over, back to automatic: it ends after the quiet time (8 s), not before
  d.ok("/api/crash-mode", { mode: "auto" });
  d.run(8);
  assert.equal(d.read("/api/crash-mode").on, true);
  d.sim.crash.storm(1);
  d.run(40);
  assert.equal(d.read("/api/crash-mode").on, true, "5 s of calm: still on");
  d.run(60);
  assert.equal(d.read("/api/crash-mode").on, false, "the storm stayed away: over");
});

test("FLATTEN ALL in two steps: the Flatten Slippage Cap's routes, state.flatten, a thin book's residual and FORCE FLATTEN answer in the core's shapes and words", () => {
  const d = desk(23);
  const FLATTEN = { mode: S, slippage_cap_pct: N, caps_pct: [N], escalation_pct: [N], force_cap_pct: N, min_cap_pct: N, default_cap_pct: N, running: nullable(ANY), last: nullable(ANY), residual: [{ coin: S, szi: S, usd: nullable(N), confirmed: B }], residual_ms: nullable(N), residual_cap_pct: N };
  // the policy: the defaults, read and carried by the state push
  const start = d.read("/api/flatten/config");
  shaped(start, FLATTEN);
  assert.deepEqual([start.mode, start.slippage_cap_pct, start.caps_pct, start.escalation_pct, start.force_cap_pct, start.min_cap_pct, start.default_cap_pct, start.running, start.last, start.residual, start.residual_ms], ["capped", 3, [3, 3], [2, 5, 10], 10, 0.1, 3, null, null, [], null]);
  assert.deepEqual(d.sim.state().flatten, start, "state.flatten is the same view");
  // a change is kept and applies to the next FLATTEN ALL; either field may be left out; the cap is rounded to hundredths
  assert.equal(d.ok("/api/flatten/config", { slippage_cap_pct: 2.345 }).slippage_cap_pct, 2.35);
  const escalating = d.ok("/api/flatten/config", { mode: "escalating" });
  assert.deepEqual([escalating.mode, escalating.slippage_cap_pct, escalating.caps_pct], ["escalating", 2.35, [2, 5, 10]]);
  assert.deepEqual(d.ok("/api/flatten/config", {}).mode, "escalating", "an empty change changes nothing");
  assert.equal(d.sim.state().flatten.mode, "escalating");
  assert.ok(d.sim.state().exec_log.some((row) => row.kind === "flatten" && /escalating 2 % -> 5 % -> 10 %/.test(row.detail)), "the change is in the log");
  d.ok("/api/flatten/config", { mode: "capped", slippage_cap_pct: 0.1 });
  d.ok("/api/flatten/config", { slippage_cap_pct: 10 });
  // refused in the core's words: out of range, not a number, another mode, a field it does not know
  for (const slippage_cap_pct of [0.09, 10.01, 0, -1, "3", NaN, Infinity]) assert.equal(d.refused("/api/flatten/config", { slippage_cap_pct }), "the Flatten Slippage Cap is 0.1-10 % of the touch", String(slippage_cap_pct));
  assert.match(d.refused("/api/flatten/config", { mode: "wild" }), /^unknown variant wild/);
  assert.match(d.refused("/api/flatten/config", { size: 1 }), /^unknown field size/);
  assert.equal(d.read("/api/flatten/config").slippage_cap_pct, 10, "a refusal changed nothing");
  d.ok("/api/flatten/config", { slippage_cap_pct: 3 });
  // nothing is open: FORCE FLATTEN says so
  assert.equal(d.refused("/api/flatten/force"), "no position is open: nothing to force");
  // a deep book: FLATTEN ALL closes everything in one round and no residual is left
  d.open("HYPE", true, 3000);
  d.ok("/api/flatten-all", { sell_spot: false });
  assert.equal(d.sim.state().positions.length, 0);
  const flat = d.sim.state().flatten;
  assert.deepEqual([flat.residual, flat.residual_ms, flat.last.state, flat.last.reason, flat.last.residual, flat.last.rounds_sent], [[], null, "flat", "FLATTEN ALL", 0, 1]);
  // a thin book: part of every position is left, with its size, its worth and the cap it survived; the alert and the log say so
  const position = d.open("HYPE", true, 3000);
  d.sim.setThinBook(true, 0.4);
  d.ok("/api/flatten-all", { sell_spot: false });
  const thin = d.sim.state().flatten;
  assert.equal(thin.residual.length, 1);
  const row = thin.residual[0];
  const left = d.sim.state().positions.find((p) => p.coin === "HYPE");
  assert.ok(left && Number(left.szi) > 0 && Number(left.szi) < Number(position.szi), "a part of the position is left");
  assert.deepEqual([row.coin, row.szi, row.confirmed], ["HYPE", left.szi, true]);
  assert.ok(row.usd > 0 && Math.abs(row.usd - Number(left.szi) * d.mark("HYPE")) / row.usd < 0.01, `about what it is worth: ${row.usd}`);
  assert.deepEqual([thin.last.state, thin.last.residual, thin.last.rounds_sent, thin.last.caps_pct, thin.residual_cap_pct], ["residual", 1, 2, [3, 3], 3]);
  assert.ok(thin.residual_ms > 0);
  assert.ok(d.sim.state().alerts.some((a) => a.level === "critical" && /^RESIDUAL POSITION REMAINS after FLATTEN ALL: HYPE /.test(a.message) && /FORCE FLATTEN \(10% CAP\) closes it now/.test(a.message)));
  assert.ok(d.sim.state().exec_log.some((r) => r.kind === "flatten" && r.result === "residual" && r.ok === false));
  // closed by hand: the residual goes with the position
  d.ok("/api/positions/close", { coin: "HYPE", fraction: 1, maker: false });
  assert.deepEqual(d.sim.state().flatten.residual, [], "no longer shown once the position is closed");
  // FORCE FLATTEN: closes what is left at the widest cap and answers {positions, cap_pct}
  d.open("HYPE", true, 3000);
  d.ok("/api/flatten-all", { sell_spot: false });
  assert.equal(d.sim.state().flatten.residual.length, 1);
  assert.deepEqual(d.ok("/api/flatten/force"), { positions: 1, cap_pct: 10 });
  assert.equal(d.sim.state().positions.length, 0);
  const forced = d.sim.state().flatten;
  assert.deepEqual([forced.residual, forced.residual_ms, forced.last.reason, forced.last.state], [[], null, "FORCE FLATTEN", "flat"]);
  // one cap per round that went out (v1.1.4): never the cap twice for one round
  assert.deepEqual([forced.last.rounds_sent, forced.last.caps_pct], [1, [10]]);
  assert.deepEqual([flat.last.rounds_sent, flat.last.caps_pct], [1, [3]]);
  assert.equal(d.refused("/api/flatten/force"), "no position is open: nothing to force");
  // the deep book again
  d.sim.setThinBook(false);
  d.open("HYPE", false, 2000);
  d.ok("/api/flatten-all", { sell_spot: false });
  assert.deepEqual(d.sim.state().flatten.residual, []);
});

test("the execution log: GET /api/exec-log answers { rows, total } newest first, every row with its own number (v1.2.0)", () => {
  const d = desk();
  const empty = d.read("/api/exec-log?limit=1000");
  keysOf(empty, ["rows", "total"]);
  assert.deepEqual([empty.rows, empty.total], [[], 0]);
  d.open("HYPE", true, 1000);
  const answer = d.read("/api/exec-log?limit=1000");
  shaped(answer, { rows: [{ seq: N, t_ms: N, owner: S, kind: S, coin: S, detail: S, result: S, ok: B, paper: B }], total: N });
  assert.equal(answer.total, answer.rows.length);
  assert.ok(answer.rows.length >= 2, "the order and its fill");
  assert.ok(answer.rows.every((row, i) => i === 0 || row.seq === answer.rows[i - 1].seq - 1), "newest first, growing by one");
  assert.equal(d.read("/api/exec-log?limit=1").rows[0].seq, answer.rows[0].seq);
  const state = d.sim.state();
  assert.deepEqual([state.exec_log_total, state.exec_log.map((row) => row.seq)], [answer.total, answer.rows.map((row) => row.seq)], "the state carries the newest rows of the same log");
});

test("agent proposals: the queue, the limits, a confirm and a reject, the scorecard, and the refusals answer in the core's shapes and words", () => {
  const d = desk();
  const PROPOSAL = { id: S, source: oneOf("mcp", "script", "plugin"), client: S, label: S, coin: S, name: S, side: oneOf("buy", "sell"), size_usd: N, method: oneOf("smart_maker", "limit", "chase_exit"), limit_px: nullable(N), stop_px: nullable(N), reason: S, ttl_s: N, created_ms: N, expires_ms: N, needs_double_confirm: B, status: oneOf("pending", "executed", "failed", "rejected", "expired", "cancelled"), status_reason: nullable(S), decided_ms: nullable(N), decided_by: nullable(oneOf("desk", "auto_paper")), mid_at_proposal: nullable(N), mid_at_decision: nullable(N), time_to_decision_ms: nullable(N), estimate: ANY, mode: oneOf("paper", "live"), network: S, warnings: [S], execution: ANY, fills: { count: N, usd: N, fee_usd: N } };
  const FEED = { pending: [PROPOSAL], finished: [PROPOSAL], finished_total: N, seq: N, mode: oneOf("paper", "live"), auto_confirm_active: B, bots_paused: B, settings: { max_usd_per_proposal: N, max_usd_per_hour: N, max_pending: N, double_confirm_usd: N, double_confirm_is_default: B, auto_confirm_paper: B, ttl_default_s: N }, used: { hour_usd: N, pending: N }, ttl: { default_s: N, min_s: N, max_s: N }, note: nullable(S) };
  // an agent proposes (the sandbox has no agent in a tab: a test is the agent), the page reads the queue
  const first = d.sim.proposals.propose({ coin: "BTC", side: "buy", size_usd: 20, client: "cursor", reason: "the book leans bid" });
  const feed = d.read("/api/proposals?finished=5");
  shaped(feed, FEED);
  assert.deepEqual([feed.pending.length, feed.pending[0].id, feed.pending[0].label, feed.used], [1, first.id, "mcp:cursor", { hour_usd: 20, pending: 1, look_pending: 0 }]);
  // the limits: whole or not at all, in the core's words; a close is not held to the dollar limits
  const settings = d.ok("/api/proposals/settings", { max_usd_per_proposal: 200, ttl_default_s: 90 });
  shaped(settings, FEED.settings);
  assert.deepEqual([settings.max_usd_per_proposal, settings.ttl_default_s], [200, 90]);
  assert.match(d.refused("/api/proposals/settings", { bogus: 1 }), /^unknown setting 'bogus'/);
  assert.match(d.refused("/api/proposals/settings", { max_usd_per_hour: 100 }), /^the limit per hour cannot be smaller than the limit per proposal$/);
  assert.equal(d.read("/api/proposals").settings.max_usd_per_proposal, 200, "a refused change changes nothing");
  // a confirm starts the order form's own request; a second one, and an unknown id, are refused with the core's codes
  const done = d.ok(`/api/proposals/${first.id}/confirm`, { double: true });
  shaped(done, PROPOSAL);
  assert.deepEqual([done.status, done.decided_by], ["executed", "desk"]);
  assert.match(d.refused(`/api/proposals/${first.id}/confirm`, {}, 409), /^not_pending: /);
  assert.match(d.refused("/api/proposals/pr-00000000/confirm", {}, 404), /^not_found: /);
  assert.match(d.refused("/api/proposals/pr-00000000/reject", {}, 404), /^not_found: /);
  // a reject
  const second = d.sim.proposals.propose({ coin: "ETH", side: "buy", size_usd: 30, client: "cursor" });
  const no = d.ok(`/api/proposals/${second.id}/reject`, {});
  assert.deepEqual([no.status, no.decided_by, no.status_reason], ["rejected", "desk", "rejected at the desk"]);
  assert.deepEqual(d.read("/api/proposals?finished=5").finished.map((p) => p.status), ["rejected", "executed"], "newest first");
  // the Agent Scorecard of every agent
  const card = d.read("/api/proposals/scorecard?range=7d");
  shaped(card, { mode: oneOf("paper", "live"), network: S, range: S, since_ms: N, now_ms: N, truncated: B, store: { kept: N, limit: N, full: B, oldest_ms: nullable(N) }, marks_available: B, rows: [{ key: S, label: S, source: S, client: S, counts: { proposed: N, executed: N, rejected: N, expired: N, cancelled: N, failed: N, refused_limits: N }, executed: ANY, shadow: ANY }] });
  assert.equal(d.answer("GET", "/api/proposals/scorecard?range=never").status, 400);
});

test("themes and layouts an agent proposes: a queue of their own, read, applied and taken back by the page's routes, in the core's shapes and words", () => {
  const d = desk();
  const LOOK = { id: S, kind: oneOf("theme", "layout"), source: S, client: S, label: S, title: S, reason: S, ttl_s: N, created_ms: N, expires_ms: N, expires_in_ms: nullable(N), status: oneOf("pending", "applied", "rejected", "expired", "cancelled", "refused"), status_reason: nullable(S), decided_ms: nullable(N), decided_by: nullable(S), mode: S, summary: ANY, applied: ANY, can_undo: B };
  const theme = d.sim.proposals.mcpProposeLook("theme", { theme: { name: "Dusk", colors: { canvas: "#101018", accent: "#c49bff" } }, reason: "calmer" }, "cursor");
  assert.match(theme.proposal_id, /^th-/);
  const feed = d.read("/api/proposals?finished=5");
  shaped(feed.looks, { pending: [LOOK], finished: [LOOK], finished_total: N });
  assert.deepEqual([feed.pending.length, feed.looks.pending.length, feed.used.look_pending, feed.looks.pending[0].payload], [0, 1, 1, undefined], "not an order, and the push is a description");
  const read = d.read(`/api/look-proposals/${theme.proposal_id}`);
  shaped(read, { id: S, kind: S, title: S, reason: S, client: S, payload: ANY, expires_in_ms: N });
  assert.equal(read.payload.colors.accent, "#c49bff");
  assert.match(d.refused("/api/look-proposals/th-00000000", {}, 404), /^not_found: /);
  const done = d.ok(`/api/look-proposals/${theme.proposal_id}/apply`, {});
  shaped(done, { proposal: LOOK, changed: B, backed_up: B, can_undo: B });
  assert.deepEqual([done.proposal.status, done.proposal.decided_by, done.changed], ["applied", "desk", true]);
  assert.equal(d.read("/api/theme").theme.colors.accent, "#c49bff");
  assert.match(d.refused(`/api/look-proposals/${theme.proposal_id}/apply`, {}, 409), /^not_pending: /);
  assert.equal(d.ok(`/api/look-proposals/${theme.proposal_id}/undo`, {}).proposal.applied.undone_ms > 0, true);
  assert.equal(d.read("/api/theme").source, "default");
  assert.match(d.refused(`/api/look-proposals/${theme.proposal_id}/undo`, {}, 409), /^not_undoable: /);
  // a layout: applied with the name and the layout the page read, as a new one; a name that is taken waits
  const layout = d.sim.proposals.mcpProposeLook("layout", { layout: { v: 1, tab: "smart" }, name: "Beside" }, "cursor");
  d.ok("/api/layouts/save", { name: "Mine", layout: { v: 1, tab: "radar" } });
  assert.match(d.refused(`/api/look-proposals/${layout.proposal_id}/apply`, { name: "mine", layout: { v: 1 } }, 409), /^name_taken: /);
  const saved = d.ok(`/api/look-proposals/${layout.proposal_id}/apply`, { name: "cursor: Beside", layout: { v: 1, tab: "smart" } });
  shaped(saved, { proposal: LOOK, saved_as: S, layouts: ANY });
  assert.deepEqual(d.read("/api/layouts").layouts.map((l) => l.name), ["Mine", "cursor: Beside"]);
  // a reject is the orders' route
  const third = d.sim.proposals.mcpProposeLook("theme", { theme: { name: "Third" } }, "cursor");
  assert.equal(d.ok(`/api/proposals/${third.proposal_id}/reject`, {}).status, "rejected");
});

test("the theme: the file in memory answers its route and, naming no picture, the picture's route answers as the core does then", () => {
  const d = desk();
  const view = d.read("/api/theme");
  shaped(view, { theme: ANY, problems: [ANY], file: S, source: oneOf("file", "default"), rev: N });
  assert.equal(view.source, "default");
  const saved = d.ok("/api/theme", { theme: { name: "night", colors: { accent: "#7ab" } } });
  assert.deepEqual([saved.saved, saved.source, saved.theme.name], [true, "file", "night"]);
  const refusedColour = d.answer("POST", "/api/theme", { theme: { colors: { accent: "blue" } } });
  assert.deepEqual([refusedColour.status, refusedColour.body.ok, refusedColour.body.code], [400, false, "theme_invalid"]);
  // the picture a theme names comes from its own route; this theme names none, so the core's words for that case
  const picture = d.answer("GET", "/api/theme/background");
  assert.deepEqual([picture.status, picture.body.ok, picture.body.code, picture.body.error], [404, false, "not_found", "not_found: the theme names no background image"]);
  assert.equal(d.answer("DELETE", "/api/theme").body.data.source, "default");
});

test("every route the table calls simulated was driven above, and answered", () => {
  const missing = Object.entries(MATRIX)
    .filter(([, row]) => row.kind === "simulated" || (row.kind === "unused" && row.simulated))
    .map(([route]) => route)
    .filter((route) => !driven.has(route));
  // the routes only the page's own links or its other core drive: the CSV links are built in the page
  assert.deepEqual(missing, [], `routes the table calls simulated that no test above sent to the simulated core: ${missing.join(", ")}`);
});

test("a stop or a take-profit the core refuses is refused by the sandbox in the core's words, in every order that carries one", () => {
  const d = desk(21);
  const mark = d.mark("HYPE");
  const orders = {
    maker: ["/api/chase/start", { coin: "HYPE", usd: 1000 }],
    ladder: ["/api/ladder/start", { coin: "HYPE", total_usd: 3000, orders: 5, start_bps: 10, end_bps: 80, profile: "flat" }],
    twap: ["/api/twap/start", { coin: "HYPE", usd: 3000, duration_min: 5 }],
  };
  for (const [name, [path, body]] of Object.entries(orders)) {
    const said = (is_buy, exchange_stop) => d.refused(path, { ...body, is_buy, exchange_stop });
    assert.equal(said(true, { stop_pct: 120 }), "the stop distance must be below 50%", name);
    assert.equal(said(true, { stop_pct: 60000 }), "the stop distance must be below 50%", name);
    assert.equal(said(true, {}), "set a stop distance (%) or a stop price", name);
    assert.match(said(true, { stop_px: mark * 2 }), /^a long's stop must be below the price \(stop /, name);
    assert.match(said(false, { stop_px: mark / 2 }), /^a short's stop must be above the price \(stop /, name);
    assert.equal(said(true, { stop_pct: 2, tp_pct: 500 }), "the take-profit distance must be between 0 and 500%", name);
    assert.equal(said(false, { stop_pct: 2, tp_pct: 120 }), "a short's take-profit distance must be below 100%", name);
    assert.equal(said(false, { stop_pct: 2, tp_ladder: [{ pct: 120, share_pct: 50 }] }), "rung 1: a short's take-profit distance must be below 100%", name);
  }
  const entry = { coin: "HYPE", is_buy: true, level: mark * 1.02, cross: "up", usd: 1000 };
  assert.equal(d.refused("/api/entry/start", { ...entry, exchange_stop: { stop_pct: 120 } }), "the stop distance must be below 50%");
  // what the core takes goes
  d.ok("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 1000, exchange_stop: { stop_pct: 49, tp_pct: 120 } });
});
