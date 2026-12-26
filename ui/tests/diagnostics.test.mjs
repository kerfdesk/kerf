// The page's side of a bug report (src/diagnostics.ts), in plain Node: the sanitizer against the vectors it shares with the core
// (crates/kerf/src/testdata/sanitize_vectors.json), the ring of client errors, the client section, and the link of "Report bug".
// Nothing here opens a page; tests/diagnostics-visual.test.mjs presses the controls in a browser.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { DemoDesk } from "../src/demo/sim.ts";
import { SANDBOX_VERSION } from "../src/demo/version.ts";
import {
  DESK_PART_MISSING,
  ISSUE_MESSAGE_MAX,
  ISSUE_RING_SIZE,
  REPORT_MODES,
  bugReportUrl,
  clearClientIssues,
  clientIssues,
  clientModeOf,
  clientSnapshot,
  diagnosticsText,
  installClientErrorRing,
  maskAmounts,
  platformOf,
  recordClientIssue,
  reportInputOf,
  reportModeOf,
  sanitizeDiagnostics,
  sanitizeError,
  withoutRecording,
} from "../src/diagnostics.ts";
import { isExternalUrl } from "../src/external.ts";
import { controlById, searchSetup } from "../src/setupSearch.ts";

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = path.resolve(UI, "..");
const read = (file) => readFileSync(path.join(ROOT, file), "utf8");

// ---------------------------------------------------------------------------------------------
// the sanitizer

const VECTORS = JSON.parse(read("crates/kerf/src/testdata/sanitize_vectors.json"));

test("the vectors file (the core's tests read the same one) is a list of named inputs and outputs", () => {
  assert.ok(Array.isArray(VECTORS) && VECTORS.length >= 10, `${VECTORS.length} vectors`);
  const names = new Set();
  for (const vector of VECTORS) {
    assert.deepEqual(Object.keys(vector).sort(), ["input", "name", "output"]);
    assert.ok(typeof vector.name === "string" && !names.has(vector.name), `a name of its own: ${vector.name}`);
    names.add(vector.name);
  }
});

for (const vector of VECTORS) {
  test(`sanitizeDiagnostics, vector: ${vector.name}`, () => {
    assert.equal(sanitizeDiagnostics(vector.input), vector.output);
  });
}

test("sanitizeDiagnostics is idempotent: on every vector, on its output, and on a few thousand random mixes of every kind of secret", () => {
  for (const vector of VECTORS) {
    const once = sanitizeDiagnostics(vector.input);
    assert.equal(sanitizeDiagnostics(once), once, vector.name);
    assert.equal(sanitizeDiagnostics(vector.output), vector.output, `${vector.name}: the expected output is a fixed point`);
  }
  let seed = 20261208;
  const next = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const hex = (n) => Array.from({ length: n }, () => "0123456789abcdefABCDEF"[Math.floor(next() * 22)]).join("");
  const token = (n) => Array.from({ length: n }, () => "ABCxyz0189._~+/=-_"[Math.floor(next() * 18)]).join("");
  const pieces = [
    () => "bearer ", () => "Bearer\t", () => "BEARER\n", () => " ", () => "\n", () => "\t", () => "?k=", () => "&k=", () => "k=", () => "#", () => ")", () => "\"", () => "'", () => "`", () => ":", () => "=",
    () => ".token", () => ".secret", () => ".tokens", () => ".token2", () => "0x", () => "0X", () => "0x...", () => "[redacted]", () => "é", () => "—",
    () => hex(3), () => hex(8), () => hex(40), () => hex(63), () => hex(64), () => hex(70), () => token(4), () => token(15), () => token(16), () => token(24), () => "abc", () => "key=1&ok=2",
  ];
  for (let round = 0; round < 4000; round += 1) {
    let text = "";
    for (let i = 0, n = 1 + Math.floor(next() * 12); i < n; i += 1) text += pieces[Math.floor(next() * pieces.length)]();
    const once = sanitizeDiagnostics(text);
    assert.equal(sanitizeDiagnostics(once), once, `not idempotent on ${JSON.stringify(text)}`);
  }
});

const ADDRESS = "0xb8af63b8c34653a353b30c02b90a3c711bfbe12a";
const KEY64 = "4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318";

test("sanitizeDiagnostics: an address (0x + 40 hex) is gone", () => {
  const out = sanitizeDiagnostics(`account ${ADDRESS} was refused`);
  assert.equal(out, "account 0x... was refused");
  assert.ok(!out.includes(ADDRESS.slice(2)));
});

test("sanitizeDiagnostics: 64 hex with 0x (a private key) is gone", () => {
  const out = sanitizeDiagnostics(`key 0x${KEY64}`);
  assert.equal(out, "key 0x...");
  assert.ok(!out.includes(KEY64));
});

test("sanitizeDiagnostics: 64 hex without 0x is gone, and so is a longer run", () => {
  assert.equal(sanitizeDiagnostics(`secret ${KEY64} loaded`), "secret [redacted] loaded");
  assert.equal(sanitizeDiagnostics(`sig ${KEY64}${KEY64}81b`), "sig [redacted]");
  assert.equal(sanitizeDiagnostics(`build ${KEY64.slice(0, 40)}`), `build ${KEY64.slice(0, 40)}`, "a 40 hex commit id without 0x stays");
});

test("sanitizeDiagnostics: the k= of the sign-in link is gone, what only looks like it stays", () => {
  assert.equal(sanitizeDiagnostics(`open http://127.0.0.1:8787/?k=${KEY64} now`), "open http://127.0.0.1:8787/?k=[redacted] now");
  assert.equal(sanitizeDiagnostics("GET /ws?v=2&k=abc123&x=1"), "GET /ws?v=2&k=[redacted]&x=1");
  assert.equal(sanitizeDiagnostics("/api?key=1&ok=2&risk=3"), "/api?key=1&ok=2&risk=3");
});

test("sanitizeDiagnostics: a Bearer token is gone, in any case", () => {
  assert.equal(sanitizeDiagnostics("Authorization: Bearer abc.DEF-123_xyz~+/="), "Authorization: Bearer [redacted]");
  assert.equal(sanitizeDiagnostics("bearer   tok_1"), "bearer [redacted]");
  assert.equal(sanitizeDiagnostics("BEARER\ttok"), "BEARER [redacted]");
  assert.equal(sanitizeDiagnostics("a bearer of news"), "a bearer [redacted] news", "the word and a token after it are all the rule knows");
  assert.equal(sanitizeDiagnostics("forebearer xyz"), "forebearer xyz", "not a word of its own");
});

test("sanitizeDiagnostics: the contents after *.token are gone, the name of the file stays", () => {
  assert.equal(sanitizeDiagnostics("kerf-ext.token: Zm9vYmFyYmF6cXV4MTIzNDU2"), "kerf-ext.token: [redacted]");
  assert.equal(sanitizeDiagnostics("read kerf-mcp.token=Zm9vYmFyYmF6cXV4MTIzNDU2 failed"), "read kerf-mcp.token=[redacted] failed");
  assert.equal(sanitizeDiagnostics("cannot open kerf-mcp.token (access denied)"), "cannot open kerf-mcp.token (access denied)");
  assert.equal(sanitizeDiagnostics("kerf.token: short"), "kerf.token: short");
  assert.equal(sanitizeDiagnostics("kerf.tokens: Zm9vYmFyYmF6cXV4MTIzNDU2"), "kerf.tokens: Zm9vYmFyYmF6cXV4MTIzNDU2", "a longer word is another word");
});

test("sanitizeDiagnostics: the contents after *.secret are gone, quoted or not", () => {
  assert.equal(sanitizeDiagnostics('kerf-ui-8787.secret = "c2VjcmV0LXZhbHVlLTEyMzQ1Ng"'), 'kerf-ui-8787.secret = "[redacted]"');
  assert.equal(sanitizeDiagnostics("kerf.secret 'c2VjcmV0LXZhbHVlLTEyMzQ1Ng' x"), "kerf.secret '[redacted]' x");
  assert.equal(sanitizeDiagnostics("kerf.secret:\nc2VjcmV0LXZhbHVlLTEyMzQ1Ng"), "kerf.secret:\n[redacted]");
});

test("sanitizeDiagnostics keeps what is not a secret as it is, and every line break", () => {
  const text = "KERF 1.2.2 (website sandbox)\r\nnetwork: none · mode: demo\n\tseed: 7 · ok — \u043e\u0448\u0438\u0431\u043a\u0430";
  assert.equal(sanitizeDiagnostics(text), text);
});

// ---------------------------------------------------------------------------------------------
// the ring

/** a window and a console that record what they are given */
function fakeEnv() {
  const listeners = {};
  const printed = [];
  const env = {
    addEventListener: (type, listener) => (listeners[type] ??= []).push(listener),
    console: { error: (...args) => printed.push(["error", args]), warn: (...args) => printed.push(["warn", args]) },
  };
  return { env, printed, fire: (type, event) => (listeners[type] ?? []).forEach((listener) => listener(event)) };
}

// ---------------------------------------------------------------------------------------------
// the amounts of an error's text

const AMOUNT_VECTORS = JSON.parse(read("crates/kerf/src/testdata/amount_vectors.json"));

for (const vector of AMOUNT_VECTORS) {
  test(`maskAmounts, vector: ${vector.name}`, () => {
    assert.equal(maskAmounts(vector.input), vector.output);
    assert.equal(maskAmounts(vector.output), vector.output, "twice changes nothing");
  });
}

test("the amount vectors (the core's tests read the same file) are named inputs and outputs, a dozen and more", () => {
  assert.ok(AMOUNT_VECTORS.length >= 12, `${AMOUNT_VECTORS.length} vectors`);
  for (const vector of AMOUNT_VECTORS) assert.deepEqual(Object.keys(vector).sort(), ["input", "name", "output"]);
});

test("the text of an error loses its secrets first and its amounts after: a key that starts with digits is not cut in two", () => {
  const key = `12345678${"ab".repeat(28)}`;
  assert.equal(key.length, 64);
  assert.equal(sanitizeError(`key ${key} refused: need $512.40, 0xb8af63b8c34653a353b30c02b90a3c711bfbe12a has 498.17 USDC`), "key [redacted] refused: need $#, 0x... has # USDC");
  // the other order would mask the leading digits and leave 56 hex digits of the key standing
  assert.notEqual(sanitizeDiagnostics(maskAmounts(`key ${key}`)), "key [redacted]");
});

test("an issue is sanitized before it is cut to a line: a secret the 300-character cut goes through never stays in the ring, whole or in part", () => {
  const key = "4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318";
  for (const lead of [240, 250, 270, 290, 299]) {
    clearClientIssues();
    recordClientIssue("error", `${"x".repeat(lead)} ${key} tail, balance 4817.53`);
    const [issue] = clientIssues();
    assert.ok(issue.message.length <= ISSUE_MESSAGE_MAX, `${issue.message.length} characters`);
    for (let size = 8; size <= key.length; size += 8) assert.ok(!issue.message.includes(key.slice(0, size)), `${size} hex digits of the key at lead ${lead}: ${issue.message.slice(-70)}`);
    assert.ok(!issue.message.includes("4817"), "and no amount");
  }
  // the client section says such an issue the same way when it is handed one that never went through the ring
  const lines = clientSnapshot({ version: "1.2.2", mode: "paper", width: 1280, height: 720, pixelRatio: 1, userAgent: "test", link: "open", issues: [{ at: "2026-12-08T10:00:00.000Z", kind: "error", message: `Bearer abc.def.ghi refused 12.25 USDC for ${key}` }] });
  assert.equal(lines.at(-1), "    2026-12-08T10:00:00.000Z error: Bearer [redacted] refused # USDC for [redacted]");
  clearClientIssues();
});

test("the ring keeps the last ten, oldest first", () => {
  clearClientIssues();
  for (let i = 0; i < 25; i += 1) recordClientIssue(i % 2 ? "warning" : "error", `issue ${i}`, new Date(Date.UTC(2026, 11, 8, 10, 0, i)));
  const issues = clientIssues();
  assert.equal(ISSUE_RING_SIZE, 10);
  assert.equal(issues.length, 10);
  assert.deepEqual(issues.map((issue) => issue.message), Array.from({ length: 10 }, (_, i) => `issue ${i + 15}`));
  assert.equal(issues[0].at, "2026-12-08T10:00:15.000Z", "an ISO time");
  assert.deepEqual([...new Set(issues.map((issue) => issue.kind))].sort(), ["error", "warning"]);
  clearClientIssues();
  assert.deepEqual(clientIssues(), []);
});

test("an issue is one line of at most 300 characters", () => {
  clearClientIssues();
  recordClientIssue("error", `first line\n    at somewhere (file.js:1:2)\r\n\t${"x".repeat(1000)}`);
  recordClientIssue("warning", "short  \n message ");
  const [long, short] = clientIssues();
  assert.ok(long.message.length <= ISSUE_MESSAGE_MAX && ISSUE_MESSAGE_MAX === 300, `${long.message.length} characters`);
  assert.ok(long.message.endsWith("\u2026") && !/[\r\n\t]/.test(long.message));
  assert.ok(long.message.startsWith("first line at somewhere (file.js:1:2) xxx"));
  assert.equal(short.message, "short message");
  clearClientIssues();
});

test("console.error and console.warn print exactly what they printed, and are recorded; the window's error and unhandledrejection are recorded", () => {
  clearClientIssues();
  const { env, printed, fire } = fakeEnv();
  installClientErrorRing(env);
  const mistake = new TypeError("x is not a function");
  const account = { address: ADDRESS, balance: 4817.53 };
  env.console.error("KERF: the chart panel failed", mistake, account);
  env.console.warn("slow frame", 61);
  // what the console was given is what it got, argument for argument
  assert.equal(printed.length, 2);
  assert.deepEqual(printed[0][1], ["KERF: the chart panel failed", mistake, account]);
  assert.equal(printed[0][1][1], mistake);
  assert.equal(printed[0][1][2], account);
  assert.deepEqual(printed[1], ["warn", ["slow frame", 61]]);
  fire("error", { message: "Uncaught ReferenceError: boom", filename: "http://127.0.0.1:8787/assets/index-4f2a.js?k=SECRET#x", lineno: 12, colno: 3 });
  fire("error", { message: "", error: new RangeError("too deep") });
  fire("unhandledrejection", { reason: new Error("HTTP 502") });
  fire("unhandledrejection", { reason: "plain words" });
  const lines = clientIssues().map((issue) => `${issue.kind}: ${issue.message}`);
  assert.deepEqual(lines, [
    "error: KERF: the chart panel failed TypeError: x is not a function [object Object]",
    "warning: slow frame 61",
    "error: Uncaught ReferenceError: boom (index-4f2a.js:12:3)",
    "error: RangeError: too deep",
    "error: unhandled rejection: Error: HTTP 502",
    "error: unhandled rejection: plain words",
  ]);
  assert.ok(!lines.join("\n").includes("SECRET") && !lines.join("\n").includes("4817") && !lines.join("\n").includes(ADDRESS), "an object is never dumped, an address's query is dropped");
  clearClientIssues();
});

test("installing twice wraps the console once; a report that is made on purpose is recorded by its caller, not twice", () => {
  clearClientIssues();
  const { env, printed } = fakeEnv();
  installClientErrorRing(env);
  installClientErrorRing(env);
  env.console.error("once");
  assert.equal(clientIssues().length, 1);
  assert.equal(printed.length, 1);
  withoutRecording(() => env.console.error("the boundary's own console line"));
  assert.equal(clientIssues().length, 1, "muted");
  assert.equal(printed.length, 2, "and still printed");
  env.console.warn("after");
  assert.equal(clientIssues().length, 2);
  clearClientIssues();
});

test("what feeds the ring: the entry points install it, the panel boundary reports into it, and a toast never does", () => {
  assert.match(read("ui/src/main.tsx"), /installClientErrorRing\(\)/);
  assert.match(read("ui/src/demo/mount.tsx"), /installClientErrorRing\(\)/);
  const boundary = read("ui/src/components/PanelBoundary.tsx");
  assert.match(boundary, /recordClientIssue\("error", `the \$\{this\.props\.name\} panel failed/);
  assert.ok(!/diagnostics/.test(read("ui/src/toast.ts")), "a toast's text can hold an order's size: toast.ts never reaches the ring");
});

// ---------------------------------------------------------------------------------------------
// the client section

const CHROME_WINDOWS = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";

test("the client section has the version, the mode, the window, the user agent, the connection and the ring (none when empty)", () => {
  const facts = { version: "1.2.2", mode: "paper", width: 1536, height: 864, pixelRatio: 1.25, userAgent: CHROME_WINDOWS, link: "open", issues: [] };
  assert.deepEqual(clientSnapshot(facts), [
    "client:",
    "  KERF 1.2.2 \u00b7 mode: paper",
    "  window: 1536x864 @ 1.25x",
    `  user agent: ${CHROME_WINDOWS}`,
    "  desk connection (websocket): open",
    "  recent errors and warnings: none",
  ]);
  const issues = [{ at: "2026-12-08T10:00:00.000Z", kind: "error", message: "boom" }];
  const lines = clientSnapshot({ ...facts, mode: "live", link: "closed", issues });
  assert.ok(lines.includes("  KERF 1.2.2 \u00b7 mode: live") && lines.includes("  desk connection (websocket): closed"));
  assert.equal(lines.at(-1), "    2026-12-08T10:00:00.000Z error: boom");
  // at most ten, whatever the caller hands over
  const many = Array.from({ length: 30 }, (_, i) => ({ at: "t", kind: "warning", message: `m${i}` }));
  assert.equal(clientSnapshot({ ...facts, issues: many }).filter((line) => line.startsWith("    ")).length, 10);
});

test("the client section reads exactly its own facts: whatever else an object carries never gets in", () => {
  const rich = {
    version: "1.2.2", mode: "live", width: 1280, height: 720, pixelRatio: 1, userAgent: CHROME_WINDOWS, link: "open", issues: [],
    account: ADDRESS, agent: "0x000000000000000000000000000000000a9e17ed", balance: 4817.53, positions: [{ coin: "HYPE", szi: "41.27" }], orders: [{ px: "63.883" }], config: { max_notional: 98765 },
  };
  const text = clientSnapshot(rich).join("\n");
  for (const needle of [ADDRESS, "4817", "41.27", "63.883", "98765", "HYPE", "a9e17ed"]) assert.ok(!text.includes(needle), needle);
  assert.equal(text, clientSnapshot({ ...rich, account: null, balance: 1, positions: [], orders: [], config: {} }).join("\n"));
});

test("the whole report is sanitized, and a desk that did not answer is said in one line while the client part stays", () => {
  const facts = { version: "1.2.2", mode: "demo", width: 1280, height: 720, pixelRatio: 1, userAgent: CHROME_WINDOWS, link: "open", issues: [{ at: "t", kind: "error", message: `bad ${ADDRESS} and Bearer abc.def ?k=${KEY64}` }] };
  const full = diagnosticsText(`KERF 1.2.2\naccount ${ADDRESS}`, facts);
  assert.ok(full.startsWith("KERF 1.2.2\naccount 0x...\n\nclient:\n"));
  for (const secret of [ADDRESS, ADDRESS.slice(2), KEY64, "abc.def"]) assert.ok(!full.includes(secret), secret);
  assert.equal(sanitizeDiagnostics(full), full, "idempotent on the whole report");
  const lonely = diagnosticsText(null, facts);
  assert.ok(lonely.startsWith(`${DESK_PART_MISSING}\n\nclient:\n`));
  assert.equal(lonely.split("\n").filter((line) => line.includes("could not be read")).length, 1);
});

test("the mode of the page: the demo, a paper desk or a LIVE one", () => {
  assert.equal(clientModeOf({ sandbox: true, exec_mode: "live" }), "demo");
  assert.equal(clientModeOf({ sandbox: false, exec_mode: "paper" }), "paper");
  assert.equal(clientModeOf({ exec_mode: "live" }), "live");
  assert.equal(clientModeOf(null), "unknown");
});

// ---------------------------------------------------------------------------------------------
// the link of "Report bug"

const OPTIONS = (() => {
  const yml = read(".github/ISSUE_TEMPLATE/bug_report.yml");
  const block = yml.match(/id: mode\b[\s\S]*?options:\n((?:\s+- .+\n)+)/);
  assert.ok(block, "the mode dropdown is in the issue form");
  return block[1].split("\n").map((line) => line.replace(/^\s+- /, "").trim()).filter(Boolean);
})();

const ALL_DESKS = [
  [{ sandbox: true, exec_mode: "paper", network: "mainnet" }, "Browser demo"],
  [{ sandbox: true, exec_mode: "live", network: "mainnet" }, "Browser demo"],
  [{ sandbox: false, exec_mode: "paper", network: "mainnet" }, "Paper"],
  [{ sandbox: false, exec_mode: "paper", network: "testnet" }, "Paper"],
  [{ exec_mode: "live", network: "testnet" }, "Testnet"],
  [{ exec_mode: "live", network: "mainnet" }, "Mainnet"],
];

test("the mode is exactly an option of the issue form's dropdown: the demo, Paper on any network, Testnet and Mainnet for a LIVE desk", () => {
  assert.deepEqual(OPTIONS, ["Browser demo", "Paper", "Testnet", "Mainnet"]);
  assert.deepEqual([...REPORT_MODES], OPTIONS);
  for (const [desk, mode] of ALL_DESKS) {
    assert.equal(reportModeOf(desk), mode, JSON.stringify(desk));
    const url = new URL(bugReportUrl({ version: "1.2.2", mode: reportModeOf(desk), platform: platformOf(CHROME_WINDOWS) }));
    assert.ok(OPTIONS.includes(url.searchParams.get("mode")), `${url.searchParams.get("mode")} is an option`);
    assert.equal(url.searchParams.get("mode"), mode);
  }
  assert.equal(reportModeOf(null), null);
  assert.equal(reportModeOf({ exec_mode: "live" }), null, "a LIVE desk that has not said its network");
});

test("bugReportUrl: the repository's issue form with the template, the mode and the version, and nothing else", () => {
  const url = bugReportUrl({ version: "1.2.2", mode: "Paper", platform: platformOf(CHROME_WINDOWS) });
  assert.equal(url, "https://github.com/kerfdesk/kerf/issues/new?template=bug_report.yml&mode=Paper&version=KERF%201.2.2%20%C2%B7%20Paper%20%C2%B7%20Windows%20%C2%B7%20Chrome%20143");
  const parsed = new URL(url);
  assert.deepEqual([...parsed.searchParams.keys()], ["template", "mode", "version"]);
  assert.equal(parsed.searchParams.get("template"), "bug_report.yml");
  assert.equal(parsed.searchParams.get("version"), "KERF 1.2.2 \u00b7 Paper \u00b7 Windows \u00b7 Chrome 143", "the mode is inside the version too: GitHub does not fill a dropdown");
  assert.equal(parsed.hash, "");
  assert.ok(isExternalUrl(url), "the desk may open it");
  assert.ok(read(".github/ISSUE_TEMPLATE/bug_report.yml").length > 0 && parsed.searchParams.get("template") === "bug_report.yml");
  // the form's own fields are the ones the link names
  const yml = read(".github/ISSUE_TEMPLATE/bug_report.yml");
  assert.match(yml, /id: mode\b/);
  assert.match(yml, /id: version\b/);
});

test("bugReportUrl in every mode passes isExternalUrl, and the native window says WebView2 or WebKit instead of a browser", () => {
  for (const [desk] of ALL_DESKS) {
    const url = bugReportUrl(reportInputOf({ ...desk, version: "1.2.2" }, CHROME_WINDOWS));
    assert.ok(isExternalUrl(url), url);
  }
  const win = bugReportUrl(reportInputOf({ version: "1.2.2", exec_mode: "paper", network: "testnet", window: { shown: "native" } }, CHROME_WINDOWS));
  assert.equal(new URL(win).searchParams.get("version"), "KERF 1.2.2 \u00b7 Paper \u00b7 Windows \u00b7 KERF window (WebView2)");
  const mac = bugReportUrl(reportInputOf({ version: "1.2.2", exec_mode: "live", network: "mainnet", window: { shown: "native" } }, "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)"));
  assert.equal(new URL(mac).searchParams.get("version"), "KERF 1.2.2 \u00b7 Mainnet \u00b7 macOS \u00b7 KERF window (WebKit)");
  assert.equal(new URL(mac).searchParams.get("mode"), "Mainnet");
});

test("the browser and the system a user agent names", () => {
  const cases = [
    [CHROME_WINDOWS, { os: "Windows", browser: "Chrome 143" }],
    ["Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0", { os: "Windows", browser: "Edge 143" }],
    ["Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0", { os: "Windows", browser: "Firefox 133" }],
    ["Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Safari/605.1.15", { os: "macOS", browser: "Safari 17" }],
    ["Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36", { os: "Linux", browser: "Chrome 142" }],
    ["Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36 OPR/117.0.0.0", { os: "Linux", browser: "Opera 117" }],
    ["Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/143.0.0.0 Safari/537.36", { os: "Windows", browser: "Chrome 143" }],
    ["", { os: "unknown OS", browser: "browser" }],
  ];
  for (const [ua, expected] of cases) assert.deepEqual(platformOf(ua), expected, ua);
});

test("nothing of the account, the errors or the report can get into the link", () => {
  clearClientIssues();
  recordClientIssue("error", "Insufficient margin to place order. size 41.27 HYPE for $2637.42");
  const hello = {
    version: "1.2.2", sandbox: false, exec_mode: "live", network: "mainnet", window: { shown: "browser" },
    account: ADDRESS, agent: "0x000000000000000000000000000000000a9e17ed", accounts: [{ name: "Main", address: ADDRESS }], config_path: "C:\\Users\\someone\\kerf.toml",
    zero_trust: { repo_url: "https://github.com/kerfdesk/kerf/" },
  };
  const url = bugReportUrl(reportInputOf(hello, CHROME_WINDOWS));
  const decoded = decodeURIComponent(url);
  for (const needle of [ADDRESS, ADDRESS.slice(2, 12), "a9e17ed", "someone", "Insufficient", "41.27", "2637", "kerf.toml"]) assert.ok(!decoded.includes(needle), needle);
  assert.ok(url.startsWith("https://github.com/kerfdesk/kerf/issues/new?"));
  // even a value that is handed to the function by mistake is neutralised
  const odd = bugReportUrl({ version: `${ADDRESS} ${KEY64}`, mode: ADDRESS, platform: { os: "Windows\nx", browser: "<script>" }, repo: "javascript:alert(1)" });
  const oddText = decodeURIComponent(odd);
  assert.ok(!oddText.includes(ADDRESS.slice(2)) && !oddText.includes(KEY64) && !oddText.includes("<") && !oddText.includes("\n"), oddText);
  assert.ok(odd.startsWith("https://github.com/kerfdesk/kerf/issues/new?template=bug_report.yml&version="), "an unknown mode leaves the parameter out");
  assert.ok(isExternalUrl(odd));
  // a desk that has not said hello still gets a link, with no mode
  const none = new URL(bugReportUrl(reportInputOf(null, CHROME_WINDOWS)));
  assert.deepEqual([...none.searchParams.keys()], ["template", "version"]);
  assert.equal(none.searchParams.get("version"), "KERF unknown \u00b7 mode unknown \u00b7 Windows \u00b7 Chrome 143");
  // the desk's own repository address is used when it is a plain https one
  assert.ok(bugReportUrl({ version: "1", mode: "Paper", platform: platformOf(""), repo: "https://github.com/someone/fork" }).startsWith("https://github.com/someone/fork/issues/new?"));
  clearClientIssues();
});

test("Setup's search finds Report bug at the diagnostics (Feeds & MCP) and at the config file fold (Account & Mode)", () => {
  for (const query of ["Report bug", "report bug github", "bug form"]) {
    const ids = searchSetup(query).map((hit) => hit.control.id);
    assert.ok(ids.includes("diagnostics"), `${query}: ${ids.join(", ")}`);
    assert.ok(ids.slice(0, 3).includes("diagnostics") || ids.slice(0, 3).includes("config-folder"), `${query}: among the first`);
  }
  assert.match(controlById("diagnostics").help, /Report bug/);
  assert.match(controlById("config-folder").help, /Report bug/);
});

// ---------------------------------------------------------------------------------------------
// what the sandbox's report says, and what it must not

test("the sandbox says the version of the package and that it is the demo", () => {
  assert.equal(SANDBOX_VERSION, JSON.parse(readFileSync(path.join(UI, "package.json"), "utf8")).version, "demo/version.ts is the version of ui/package.json");
  const sim = new DemoDesk({ seed: 7, now: 1_795_800_000_000, warmupTicks: 50 });
  sim.attach(() => {});
  const text = sim.request("POST", "/api/diagnostics", {}).body.data.text;
  assert.ok(text.startsWith(`KERF ${SANDBOX_VERSION} (website sandbox)\n`), text);
  assert.match(text, /mode: demo \(simulated market, simulated execution\)/);
});

test("the diagnostics hold no balance or position number, no order size or price and no address of the state they were made in", () => {
  const sim = new DemoDesk({ seed: 11, now: 1_795_800_000_000, warmupTicks: 400 });
  const messages = [];
  sim.attach((message) => messages.push(message));
  // a unified account with a balance of its own, a position and a resting order
  sim.useUnifiedProfile(true, 4817.53);
  const call = (route, body = {}) => {
    const answer = sim.request("POST", route, body);
    assert.equal(answer.body.ok, true, `${route}: ${answer.body.error}`);
    return answer.body.data;
  };
  call("/api/order/market", { coin: "HYPE", is_buy: true, size: 41.27 });
  for (let i = 0; i < 30; i += 1) sim.tick();
  call("/api/oneclick/arm", { on: true });
  const market = sim.byCoin.get("HYPE");
  const restingPx = Number((market.bid - 20 * market.tick).toFixed(market.d));
  call("/api/oneclick/order", { coin: "HYPE", is_buy: true, px: restingPx, usd: 123.45 });
  const state = sim.state();
  const position = state.positions[0];
  const order = state.orders.find((o) => o.owner === "manual");
  const hello = messages.filter((message) => message.t === "hello").at(-1);
  assert.ok(position && order && hello.account && hello.agent, "the state has an account, a position and a resting order");

  // every number and every address of that state, as the desk itself would print it
  const numbers = [4817.53, state.session.account_value, state.session.withdrawable, state.account.balance.collateral_usd, state.account.balance.available_usd, position.szi, position.entry_px, position.mark_px, position.notional, position.margin_used, order.px, order.sz, 123.45, 2637.83];
  const forms = new Set();
  for (const n of numbers) {
    const x = Number(n);
    for (const form of [String(n), x.toFixed(2), x.toFixed(1), x.toFixed(0), x.toLocaleString("en-US", { maximumFractionDigits: 2 }), x.toLocaleString("en-US", { maximumFractionDigits: 0 })]) forms.add(form);
  }
  // a short figure ("64", "2") is in any text (Win64, a clock): the longer spellings are what a number of the state looks like
  for (const form of [...forms]) if (form.length < 4) forms.delete(form);
  const addresses = [hello.account, hello.agent, ...hello.accounts.map((account) => account.address), "0x00000000000000000000000000000000000000a0"];

  const facts = { version: hello.version, mode: clientModeOf(hello), width: 1280, height: 720, pixelRatio: 1, userAgent: CHROME_WINDOWS, link: "open", issues: [] };
  const desk = sim.request("POST", "/api/diagnostics", {}).body.data.text;
  const clientPart = clientSnapshot({ ...facts, account: hello.account, balance: 4817.53, positions: state.positions, orders: state.orders }).join("\n");
  const copied = diagnosticsText(desk, facts);
  assert.ok(forms.size > 20, `${forms.size} spellings to look for`);
  // a number is not found inside a longer one: 63.92 is not in 163.925
  const holds = (text, form) => new RegExp(`(?<![0-9.,])${form.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![0-9])`).test(text);
  // the search can find: the same figures, written into a report, are seen
  for (const form of ["4817.53", "41.27", String(order.px), "4,818"]) {
    assert.ok(forms.has(form), `${form} is one of the spellings`);
    assert.ok(holds(`${desk}\nbalance ${form} units`, form), `${form} would be found`);
  }
  for (const [what, text] of [["the desk's report", desk], ["the client section", clientPart], ["the copied text", copied]]) {
    for (const form of forms) assert.equal(holds(text, form), false, `${what} holds ${form}`);
    for (const address of addresses) {
      assert.ok(!text.toLowerCase().includes(address.toLowerCase()), `${what} holds ${address}`);
      assert.ok(!text.toLowerCase().includes(address.slice(2).toLowerCase()), `${what} holds the hex of ${address}`);
    }
    assert.ok(!/0x[0-9a-fA-F]{8,}/.test(text), `${what} holds a 0x number`);
  }
  assert.ok(copied.includes("mode: demo") && copied.includes("\nclient:\n"), "and it is the demo's report with the client section after it");
});
