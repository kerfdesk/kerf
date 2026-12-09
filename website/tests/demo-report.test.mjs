// The sandbox strip's two controls on the built /demo page: "Report bug" (a plain link to the repository's bug form with the version and
// the mode `Browser demo` filled in) and "Copy diagnostics" (the desk's own copy of its sanitized report), as a visitor's browser gets
// them: dist/ served with dist/_headers (the Content-Security-Policy and the Permissions-Policy that switches the asynchronous clipboard
// off included). Run it after `npm run build`. Without a build, or without Chrome, Chromium or Edge, it is skipped, with the reason.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { findBrowser, launch } from "../../ui/tests/browser.mjs";

const SITE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST = process.env.KERF_SITE_DIST ? path.resolve(process.env.KERF_SITE_DIST) : path.join(SITE, "dist");
const { VERSION, GITHUB_REPO_URL } = await import(pathToFileURL(path.join(SITE, "src/config.ts")).href);

const browser = findBrowser();
const built = existsSync(path.join(DIST, "demo", "index.html"));
const skip = !built ? "no dist/ yet: run `npm run build` first" : browser ? false : "no Chrome, Chromium or Edge on this machine (set CHROME_PATH to run the browser tests)";

const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".webp": "image/webp", ".png": "image/png", ".txt": "text/plain; charset=utf-8" };

/** `_headers`: a path pattern on a line of its own, the headers of that pattern indented below it. */
function parseHeaders(text) {
  const rules = [];
  let rule = null;
  for (const raw of text.split(/\r?\n/)) {
    if (raw.trim() === "" || raw.trim().startsWith("#")) continue;
    if (/^\S/.test(raw)) {
      rule = { pattern: raw.trim(), headers: [] };
      rules.push(rule);
    } else if (rule) {
      const colon = raw.indexOf(":");
      rule.headers.push([raw.slice(0, colon).trim(), raw.slice(colon + 1).trim()]);
    }
  }
  return rules;
}
const matchesPattern = (pattern, pathname) => new RegExp(`^${pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`).test(pathname);
function headersFor(rules, pathname) {
  const out = new Map();
  for (const rule of rules) {
    if (!matchesPattern(rule.pattern, pathname)) continue;
    for (const [name, value] of rule.headers) out.set(name.toLowerCase(), out.has(name.toLowerCase()) ? `${out.get(name.toLowerCase())}, ${value}` : value);
  }
  return out;
}
/** The file the host serves at a path: the file itself, `<path>.html`, `<path>/index.html` at a path that ends in a slash. */
function resolveLikeTheHost(root, pathname) {
  const inside = (relative) => {
    const file = path.resolve(root, `.${relative}`);
    return file.startsWith(root) && existsSync(file) && !file.endsWith(path.sep) ? file : null;
  };
  if (pathname.endsWith("/")) return inside(`${pathname}index.html`);
  if (pathname.endsWith(".html")) return null;
  const exact = inside(pathname);
  if (exact && path.extname(exact) !== "") return exact;
  return inside(`${pathname}.html`);
}

let host;
let page;

before(async () => {
  if (skip) return;
  const rules = parseHeaders(readFileSync(path.join(DIST, "_headers"), "utf8"));
  const server = http.createServer((request, response) => {
    const pathname = decodeURIComponent(new URL(request.url, "http://x").pathname);
    const file = resolveLikeTheHost(DIST, pathname);
    const fields = Object.fromEntries(headersFor(rules, pathname));
    if (!file) {
      response.writeHead(404, { ...fields, "content-type": "text/plain; charset=utf-8" });
      return void response.end("not found");
    }
    response.writeHead(200, { ...fields, "content-type": TYPES[path.extname(file)] ?? "application/octet-stream" });
    response.end(readFileSync(file));
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  host = { origin: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); }) };
  page = await launch(browser, { width: 1600, height: 900 });
  await page.cdp("Page.addScriptToEvaluateOnNewDocument", {
    source: `window.__violations = [];
      document.addEventListener("securitypolicyviolation", (event) => window.__violations.push({ directive: event.violatedDirective, blocked: event.blockedURI }), true);`,
  });
});

after(async () => {
  await page?.close();
  await host?.close();
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function openDemo(width, height, mobile = false) {
  await page.viewport(width, height, { mobile });
  await page.goto("about:blank");
  page.requests.length = 0;
  page.errors.length = 0;
  await page.goto(`${host.origin}/demo?seed=42&frozen=1`);
  await page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]').length === 4, { what: "the desk on its simulated core" });
  await sleep(300);
}

/** The address "Report bug" must have in this browser: written out here, not computed by the code under test. */
async function expectedHref() {
  const ua = await page.evaluate(() => navigator.userAgent);
  const os = /Windows/.test(ua) ? "Windows" : /Mac OS X|Macintosh/.test(ua) ? "macOS" : "Linux";
  const browserName = /Edg\/(\d+)/.test(ua) ? `Edge ${ua.match(/Edg\/(\d+)/)[1]}` : `Chrome ${ua.match(/Chrome\/(\d+)/)[1]}`;
  return `${GITHUB_REPO_URL}/issues/new?template=bug_report.yml&mode=${encodeURIComponent("Browser demo")}&version=${encodeURIComponent(`KERF ${VERSION.replace(/^v/, "")} · Browser demo · ${os} · ${browserName}`)}`;
}

test("the strip has a plain Report bug link to the bug form (Browser demo, this version, this system) and a Copy diagnostics button", { skip }, async () => {
  await openDemo(1600, 900);
  const strip = await page.evaluate(() => {
    const root = document.querySelector('[aria-label="About this page"]');
    const link = root.querySelector("a[data-report-bug]");
    const copy = root.querySelector("button[data-copy-diagnostics]");
    return { href: link?.getAttribute("href"), target: link?.target, rel: link?.rel, text: link?.textContent.trim(), copy: copy?.textContent.trim() };
  });
  assert.equal(strip.text, "Report bug");
  assert.equal(strip.copy, "Copy diagnostics");
  assert.equal(strip.href, await expectedHref());
  assert.equal(strip.target, "_blank");
  assert.ok(/\bnoopener\b/.test(strip.rel) && /\bnoreferrer\b/.test(strip.rel), strip.rel);
  const params = new URL(strip.href).searchParams;
  assert.deepEqual([...params.keys()], ["template", "mode", "version"], "the link carries these and nothing else");
  assert.equal(params.get("mode"), "Browser demo");
  assert.ok(params.get("version").startsWith(`KERF ${VERSION.replace(/^v/, "")} · Browser demo · `));
  // nothing is fetched from GitHub: the page made no request to another host and was not asked to prefetch the link
  assert.deepEqual(page.requests.filter((request) => !request.url.startsWith(`${host.origin}/`) && !/^(data|blob|about):/.test(request.url)).map((request) => request.url), []);
  assert.deepEqual(page.errors, []);
});

test("Copy diagnostics under the site's own policy (no asynchronous clipboard): the selection copy puts the demo's report with its client section on the clipboard, with no console error, no policy violation and no request", { skip }, async () => {
  await openDemo(1600, 900);
  assert.equal(await page.evaluate(() => (document.permissionsPolicy ?? document.featurePolicy)?.allowsFeature("clipboard-write")), false, "the site's Permissions-Policy turns the asynchronous clipboard off");
  await page.evaluate(() => {
    window.__selected = [];
    document.execCommand = (command) => {
      const field = document.querySelector("textarea[readonly]");
      window.__selected.push({ command, value: field ? field.value : String(getSelection()) });
      return true;
    };
  });
  page.requests.length = 0;
  await page.click(() => document.querySelector("[aria-label='About this page'] button[data-copy-diagnostics]"));
  await page.waitFor(() => window.__selected.length === 1, { what: "the selection copy" });
  const [copied] = await page.evaluate(() => window.__selected);
  assert.equal(copied.command, "copy");
  assert.ok(copied.value.startsWith(`KERF ${VERSION.replace(/^v/, "")} (website sandbox)\n`), copied.value.slice(0, 80));
  assert.match(copied.value, /\nnetwork: none · mode: demo \(simulated market, simulated execution\)\n/);
  assert.match(copied.value, new RegExp(`\\n\\nclient:\\n  KERF ${VERSION.replace(/^v/, "").replace(/\./g, "\\.")} · mode: demo\\n  window: \\d+x\\d+ @ [\\d.]+x\\n  user agent: Mozilla/5\\.0 .*\\n  desk connection \\(websocket\\): open\\n  recent errors and warnings`));
  assert.ok(!/0x[0-9a-fA-F]{8,}/.test(copied.value), "no address or key");
  await page.waitFor(() => /Diagnostics copied to the clipboard/.test(document.body.textContent), { what: "the toast" });
  assert.equal(await page.evaluate(() => document.querySelectorAll("textarea[readonly]").length), 0, "the field the copy used is gone");
  assert.deepEqual(page.errors, [], "no console error (the browser logs a call that the policy refuses)");
  assert.deepEqual(await page.evaluate(() => window.__violations), [], "no Content-Security-Policy violation");
  assert.deepEqual(page.requests.filter((request) => !request.url.startsWith(`${host.origin}/`) && !/^(data|blob|about):/.test(request.url)).map((request) => request.url), [], "no request to another host");
  assert.ok((await page.evaluate(() => window.__KERF_SANDBOX__.requests.map((request) => request.path))).includes("/api/diagnostics"));
});

test("the strip wraps cleanly: no sideways scroll, nothing cut off, no two controls over each other, from a phone to a wide screen", { skip }, async () => {
  for (const [width, height, mobile] of [[390, 844, true], [768, 900, false], [1024, 768, false], [1280, 720, false], [1600, 900, false], [1920, 1080, false]]) {
    await openDemo(width, height, mobile);
    const found = await page.evaluate(() => {
      const strip = document.querySelector('[aria-label="About this page"]');
      const rect = (el) => {
        const r = el.getBoundingClientRect();
        return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
      };
      const parts = [...strip.children].map((el) => ({ what: (el.getAttribute("data-report-controls") !== null ? "report controls" : el.textContent.trim().slice(0, 24)), ...rect(el) }));
      const own = rect(strip);
      return { parts, own, scrolls: strip.scrollWidth - strip.clientWidth, width: document.documentElement.clientWidth, doc: document.documentElement.scrollWidth, report: [...strip.querySelectorAll("[data-report-bug], [data-copy-diagnostics]")].map((el) => ({ what: el.textContent.trim(), ...rect(el) })) };
    });
    const at = `${width}x${height}`;
    assert.ok(found.scrolls <= 1, `${at}: the strip does not scroll sideways (${found.scrolls})`);
    assert.ok(found.doc <= found.width + 1, `${at}: the page does not scroll sideways (${found.doc} > ${found.width})`);
    for (const part of [...found.parts, ...found.report]) {
      assert.ok(part.left >= found.own.left - 1 && part.right <= found.own.right + 1, `${at}: ${part.what} is inside the strip (${Math.round(part.left)}..${Math.round(part.right)} of ${Math.round(found.own.left)}..${Math.round(found.own.right)})`);
      assert.ok(part.top >= found.own.top - 1 && part.bottom <= found.own.bottom + 1, `${at}: ${part.what} is not cut off vertically`);
    }
    for (let i = 0; i < found.report.length; i += 1) {
      for (const other of [...found.parts.filter((part) => part.what !== "report controls"), ...found.report.slice(i + 1)]) {
        const apart = found.report[i].right <= other.left + 0.5 || other.right <= found.report[i].left + 0.5 || found.report[i].bottom <= other.top + 0.5 || other.bottom <= found.report[i].top + 0.5;
        assert.ok(apart, `${at}: ${found.report[i].what} and ${other.what} overlap`);
      }
    }
    // the facts keep a readable line: the text is not squeezed into a column narrower than a word of it
    const facts = found.parts.find((part) => /interactive/i.test(part.what));
    assert.ok(facts && facts.right - facts.left >= 150, `${at}: the facts keep ${Math.round((facts?.right ?? 0) - (facts?.left ?? 0))} px`);
  }
});
