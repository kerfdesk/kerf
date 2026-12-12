// A real exception of the production build (ui/dist: what the engine embeds, minified, no source map) keeps its place through the
// report's sanitizer. Until the amounts of an error's text learned what a place in a file is, the column of a minified bundle
// (`index-B5Lm3Yrd.js:41:12873`) was masked as an amount (`:41:#`), and so was the port of the local desk: a trace nobody could use.
//
// The build is served as it is and loaded in a real browser; `document.getElementById("root")` is made to answer nothing, so React's own
// `createRoot` throws inside the bundle. The `error` event the window gets (its message, file, line and column) and the error's stack
// are then given to the page's own code (src/diagnostics.ts): the ring that records the event, and `sanitizeError`.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { clearClientIssues, clientIssues, installClientErrorRing, sanitizeError } from "../src/diagnostics.ts";
import { findBrowser, launch, serve } from "./browser.mjs";

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST = path.join(UI, "dist");
const browser = findBrowser();
const skip = !browser
  ? "no Chrome, Chromium or Edge on this machine (set CHROME_PATH to run the browser tests)"
  : !existsSync(path.join(DIST, "index.html")) || !existsSync(path.join(DIST, "assets"))
    ? "ui/dist is not built (npm run build; the stub page a binary build leaves has no assets)"
    : false;

/** a place as a stack writes it: the file's name, its line and its column */
const PLACE = /[\w.-]+\.js:\d+:\d+/g;

let site;
let page;
let thrown;

before(async () => {
  if (skip) return;
  site = await serve(DIST, { routes: { "/": "index.html" } });
  page = await launch(browser, { width: 1280, height: 720, labs: false });
  await page.cdp("Page.addScriptToEvaluateOnNewDocument", {
    source: `
      window.__thrown = [];
      window.addEventListener("error", (event) => {
        window.__thrown.push({ message: event.message, filename: event.filename, lineno: event.lineno, colno: event.colno, stack: String((event.error && event.error.stack) || "") });
      });
      const find = Document.prototype.getElementById;
      Document.prototype.getElementById = function (id) { return id === "root" ? null : find.call(this, id); };
    `,
  });
  await page.goto(`${site.url}/`, { labs: false });
  await page.waitFor(() => window.__thrown.length > 0, { what: "the build's own exception" });
  thrown = (await page.evaluate(() => window.__thrown))[0];
});

after(async () => {
  await page?.close();
  await site?.close();
});

test("the exception is the production build's own: thrown in a script of ui/dist/assets, at a line and a column of a minified file", { skip }, () => {
  const address = new URL(thrown.filename);
  assert.equal(address.origin, new URL(site.url).origin, "a script of the served build");
  assert.match(address.pathname, /^\/assets\/[\w.-]+\.js$/);
  assert.ok(existsSync(path.join(DIST, address.pathname)), `${address.pathname} is a file of ui/dist`);
  assert.ok(thrown.lineno >= 1 && thrown.colno >= 1, "a line and a column");
  // what the old mask took for an amount: a whole number of four digits or more
  assert.ok(Math.max(thrown.lineno, thrown.colno) >= 1000, `a minified file: line ${thrown.lineno}, column ${thrown.colno}`);
  assert.ok(thrown.stack.includes(`${path.posix.basename(address.pathname)}:${thrown.lineno}:${thrown.colno}`), "the stack names the same place");
});

test("the ring records it with its file:line:col as the browser gave them", { skip }, () => {
  clearClientIssues();
  const listeners = new Map();
  const env = { addEventListener: (type, listener) => listeners.set(type, listener), console: { error() {}, warn() {} } };
  installClientErrorRing(env);
  listeners.get("error")({ message: thrown.message, filename: thrown.filename, lineno: thrown.lineno, colno: thrown.colno });
  const [issue] = clientIssues();
  const place = `${path.posix.basename(new URL(thrown.filename).pathname)}:${thrown.lineno}:${thrown.colno}`;
  assert.equal(issue.kind, "error");
  assert.ok(issue.message.endsWith(` (${place})`), `${issue.message} ends with (${place})`);
  // React's own words ("Minified React error #299; ...") have nothing to mask, so the whole line is the event's, place included
  assert.equal(issue.message, `${thrown.message} (${place})`, "nothing of it was taken for an amount");
  clearClientIssues();
});

test("the stack keeps every file:line:col and the local port through sanitizeError, and an amount next to it is still masked", { skip }, () => {
  const places = thrown.stack.match(PLACE) ?? [];
  assert.ok(places.length >= 1, `the stack has places: ${thrown.stack}`);
  const clean = sanitizeError(thrown.stack);
  assert.deepEqual(clean.match(PLACE) ?? [], places, "every place of the stack, unchanged and in order");
  const { host } = new URL(site.url);
  assert.equal(clean.split(host).length, thrown.stack.split(host).length, `the desk's own ${host} stays wherever the stack says it`);
  assert.ok(thrown.stack.includes(host), "the stack names the local address");
  const line = `${thrown.stack}\nneed $512.40, have 498.17 (oid 629200953415)`;
  assert.ok(sanitizeError(line).endsWith("\nneed $#, have # (oid #)"), "an amount of the same text is masked");
});
