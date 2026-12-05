// The signed webhook's examples (src/webhook.ts): each one is run for real against a stand-in for
// the network, and the signature it puts in the request is compared with a reference HMAC computed
// here with node:crypto, over "<timestamp>.<raw body>" exactly as the desk checks it. The Python and
// the shell example run only where an interpreter, `sh` and `openssl` exist. Run: npm test.
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { HOOK_EXAMPLE_LABELS, HOOK_REFUSALS, HOOK_SIGNAL, hookExample, hookState, limitsText, maskedSecret, windowProblem } from "../src/webhook.ts";

const require = createRequire(import.meta.url);
const URL = "http://127.0.0.1:8787/api/hook/v1/signals";
const SECRET = "d3adb33f-0123456789abcdefABCDEF_-+/=";
const reference = (secret, timestamp, body) => `v1=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`;

let dir;
let secretFile;

before(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "kerf-hook-"));
  secretFile = path.join(dir, "kerf-hook.secret");
  // the desk's file ends with a newline
  writeFileSync(secretFile, `${SECRET}\n`);
});

after(() => rmSync(dir, { recursive: true, force: true }));

/** what a request must carry: the headers the desk reads, a timestamp in ms from now, the signature of this body */
function assertSigned({ headers, body, source }) {
  const lower = Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), String(value)]));
  const timestamp = lower["x-kerf-timestamp"];
  assert.match(timestamp, /^\d{13}$/, "the timestamp is the unix time in milliseconds");
  assert.ok(Math.abs(Number(timestamp) - Date.now()) < 10_000, "and it is now");
  assert.equal(lower["x-kerf-signature"], reference(SECRET, timestamp, body), "the signature is v1= and the hex HMAC-SHA256 of timestamp, a dot and the raw body");
  assert.match(lower["x-kerf-signature"], /^v1=[0-9a-f]{64}$/);
  assert.equal(lower["content-type"], "application/json");
  assert.equal(lower["x-kerf-source"], source);
  assert.equal(lower.origin, undefined, "no Origin: the desk refuses a web page's request");
  assert.ok(!Object.keys(lower).some((key) => key.startsWith("sec-fetch-")), "no Sec-Fetch-*");
  assert.deepEqual(JSON.parse(body), HOOK_SIGNAL, "the body is the signal the example promises");
}

test("the Node example signs exactly as the desk checks it", () => {
  const code = hookExample("node", { url: URL, secretFile });
  const sent = [];
  const http = {
    request(url, options, callback) {
      const request = {
        on: () => request,
        end: (body) => sent.push({ url, options, body, callback }),
      };
      return request;
    },
  };
  const logs = [];
  new Function("require", "console", code)((name) => (name === "node:http" ? http : require(name)), { log: (...args) => logs.push(args), error: (...args) => logs.push(args) });
  assert.equal(sent.length, 1);
  const [request] = sent;
  assert.equal(request.url, URL);
  assert.equal(request.options.method, "POST");
  assertSigned({ headers: request.options.headers, body: request.body, source: "node" });
  assert.equal(request.options.headers["Content-Length"], Buffer.byteLength(request.body), "the length of the bytes that are signed");
  assert.ok(!/\bfetch\(/.test(code), "fetch adds Sec-Fetch-Mode, which the desk refuses");
  assert.ok(!code.includes(SECRET), "the secret is read from its file, never pasted into the example");
  // the answer is printed with its status
  const answer = { statusCode: 200, setEncoding: () => {}, on: (event, handler) => (event === "data" ? handler('{"ok":true}') : handler()) };
  request.callback(answer);
  assert.deepEqual(logs.at(-1), [200, '{"ok":true}']);
});

test("the Node example reads a file whose path has spaces, apostrophes and (on Windows) backslashes", () => {
  const odd = path.join(dir, "it's here.secret");
  writeFileSync(odd, `${SECRET}\n`);
  const code = hookExample("node", { url: URL, secretFile: odd });
  const sent = [];
  const http = { request: (url, options) => ({ on: () => ({}), end: (body) => sent.push({ options, body }) }) };
  new Function("require", "console", code)((name) => (name === "node:http" ? http : require(name)), console);
  assertSigned({ headers: sent[0].options.headers, body: sent[0].body, source: "node" });
});

function python() {
  for (const name of process.platform === "win32" ? ["python", "py", "python3"] : ["python3", "python"]) {
    const found = spawnSync(name, ["-I", "-c", "import sys; print(sys.version_info[0])"], { encoding: "utf8" });
    if (found.status === 0 && found.stdout.trim() === "3") return name;
  }
  return null;
}

const PYTHON = python();

test("the Python example signs exactly as the desk checks it", { skip: PYTHON ? false : "no Python 3 on this machine" }, () => {
  const code = hookExample("python", { url: URL, secretFile });
  // the network is replaced by a function that reports the request it was given
  const stand = [
    "import json as _json, sys as _sys, urllib.request as _ur",
    "class _Answer:",
    "    status = 200",
    "    def read(self): return b'{}'",
    "    def __enter__(self): return self",
    "    def __exit__(self, *rest): return False",
    "def _fake(request, timeout=None):",
    "    _sys.stderr.write(_json.dumps({'url': request.full_url, 'method': request.get_method(), 'headers': dict(request.header_items()), 'body': request.data.decode()}))",
    "    return _Answer()",
    "_ur.urlopen = _fake",
  ].join("\n");
  const run = spawnSync(PYTHON, ["-I", "-"], { input: `${stand}\n${code}\n`, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  const sent = JSON.parse(run.stderr);
  assert.equal(sent.url, URL);
  assert.equal(sent.method, "POST");
  assertSigned({ headers: sent.headers, body: sent.body, source: "python" });
  assert.equal(run.stdout.trim(), "200 {}");
  assert.ok(!code.includes(SECRET));
});

function shell() {
  const found = spawnSync("sh", ["-c", "command -v openssl && command -v sed && command -v printf"], { encoding: "utf8" });
  return found.status === 0;
}

const SHELL = shell();

test("the cURL example signs exactly as the desk checks it", { skip: SHELL ? false : "no sh with openssl on this machine" }, () => {
  // a path without backslashes: sh on Windows is a POSIX shell
  const posixFile = secretFile.replaceAll("\\", "/");
  const code = hookExample("curl", { url: URL, secretFile: posixFile });
  // curl is replaced by a function that prints one argument per line
  const run = spawnSync("sh", ["-c", `curl() { printf '%s\\n' "$@"; }\n${code}\n`], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  const args = run.stdout.split("\n");
  const headers = {};
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "-H") {
      const [name, ...value] = args[i + 1].split(": ");
      headers[name] = value.join(": ");
    }
  }
  const body = args[args.indexOf("--data-binary") + 1];
  assert.equal(args[args.indexOf("-X") + 1], "POST");
  assert.ok(args.includes(URL));
  assertSigned({ headers, body, source: "curl" });
  assert.ok(!code.includes(SECRET));
});

test("every example names the url and the secret's file, and quotes them", () => {
  const options = { url: URL, secretFile: String.raw`C:\Users\Name With Space\kerf's dir\kerf-hook.secret` };
  assert.ok(hookExample("curl", options).includes(String.raw`SECRET=$(cat 'C:\Users\Name With Space\kerf'\''s dir\kerf-hook.secret')`), "a quote inside the path is closed, escaped and opened again");
  assert.ok(hookExample("python", options).includes(String.raw`SECRET_FILE = "C:\\Users\\Name With Space\\kerf's dir\\kerf-hook.secret"`));
  assert.ok(hookExample("node", options).includes(String.raw`const secretFile = "C:\\Users\\Name With Space\\kerf's dir\\kerf-hook.secret";`));
  for (const kind of Object.keys(HOOK_EXAMPLE_LABELS)) {
    const text = hookExample(kind, options);
    assert.ok(text.includes(URL), kind);
    assert.ok(text.includes("X-Kerf-Timestamp") && text.includes("X-Kerf-Signature") && text.includes("v1="), kind);
  }
});

test("the replay window: whole seconds inside the desk's range", () => {
  const range = [5, 300];
  for (const ok of ["5", "30", "300", " 45 "]) assert.equal(windowProblem(ok, range), null, ok);
  for (const bad of ["", "  ", "4", "301", "0", "-30", "7.5", "1e2x", "abc"]) assert.equal(windowProblem(bad, range), "a whole number of seconds from 5 to 300", JSON.stringify(bad));
  assert.equal(windowProblem("1e2", range), null, "100 written as a number");
});

test("the secret is masked down to its last six characters; none yet says how to get one", () => {
  assert.equal(maskedSecret("0123456789abcdef"), "••••••••••abcdef");
  assert.match(maskedSecret(null), /^none yet - switching the webhook on creates it$/);
  assert.match(maskedSecret(""), /^none yet/);
});

test("the limits line states what the desk enforces; the state chip waits for the automation API", () => {
  const line = limitsText({ per_s: 2, burst: 5, body_limit: 65536, window_s: 30 });
  assert.equal(line, "2/s with bursts of 5 (429 beyond) · body up to 64 KiB · timestamp within 30 s of this machine's clock · 409 for a request already accepted");
  assert.deepEqual(hookState({ enabled: false }, true), { label: "off", on: false });
  assert.deepEqual(hookState({ enabled: true }, true), { label: "accepting", on: true });
  assert.deepEqual(hookState({ enabled: true }, false), { label: "on, waiting for the API", on: false });
});

test("the refusals listed are the ones the desk answers", () => {
  assert.deepEqual(
    HOOK_REFUSALS.map(([status, code]) => `${status} ${code}`),
    ["401 signature_missing", "401 signature_malformed", "401 bad_signature", "401 outside_window", "401 before_start", "409 replayed", "429 rate_limited", "404 disabled", "403 browser_refused", "413 payload_too_large"],
  );
});
