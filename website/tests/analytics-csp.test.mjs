// The built pages as a visitor gets them from Cloudflare: with the Web Analytics tag Cloudflare adds to the HTML at its edge.
// The tag is not in this repository and not in dist/; this test plays the edge: it serves dist/ with dist/_headers, puts the tag before
// </body> the way the published pages carry it, and answers /cdn-cgi/rum. In a real browser the policy has to let that one script run
// and report, with no violation, and still refuse a script or a connection of any other host.
//
// Nothing leaves this machine: the browser's requests to the two Cloudflare hosts are answered here (a stand-in for the script, 204 for
// its report), so the test is the policy's and not Cloudflare's. Run it after `npm run build`. Without a build or without Chrome,
// Chromium or Edge it is skipped, with the reason.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { after, before, test } from "node:test";
import { findBrowser, launch } from "../../ui/tests/browser.mjs";
import { DIST, serveDist } from "./dist-host.mjs";

const browser = findBrowser();
const built = existsSync(path.join(DIST, "index.html")) && existsSync(path.join(DIST, "demo", "index.html")) && existsSync(path.join(DIST, "docs", "index.html"));
const skip = !built ? "no dist/ yet: run `npm run build` first" : browser ? false : "no Chrome, Chromium or Edge on this machine (set CHROME_PATH to run the browser tests)";

const SCRIPT_HOST = "https://static.cloudflareinsights.com";
const REPORT_HOST = "https://cloudflareinsights.com";
/** The tag as the published pages carry it (the token and the version are made up; the real one also has an `integrity` hash). */
const TAG = `<script type="module" src="${SCRIPT_HOST}/beacon.min.js/v0test" data-cf-beacon='{"version":"2024.11.0","token":"test","r":1,"spa":2}' crossorigin="anonymous"></script>`;
/** What stands in for Cloudflare's script: it reports the two ways the real one can, to this origin and to Cloudflare's own host. */
const STAND_IN = `window.__beacon = { ran: true, rum: null, direct: null };
fetch("/cdn-cgi/rum", { method: "POST", body: "{}" }).then((r) => { window.__beacon.rum = r.status; }, (e) => { window.__beacon.rum = String(e); });
fetch("${REPORT_HOST}/cdn-cgi/rum", { method: "POST", body: "{}" }).then((r) => { window.__beacon.direct = r.status; }, (e) => { window.__beacon.direct = String(e); });`;
const PAGES = ["/", "/demo", "/docs"];

let host = null;
let edge = null;
let page = null;
/** the requests the browser really tried to send to another host (the policy let them through), by URL */
const reached = [];

/** Cloudflare's edge in front of the host: the same answers and headers, the tag added to each HTML page, /cdn-cgi/rum answered. */
async function serveEdge(upstream) {
  const reports = [];
  const server = http.createServer(async (request, response) => {
    try {
      const { pathname } = new URL(request.url, "http://x");
      if (pathname === "/cdn-cgi/rum") {
        let bytes = 0;
        for await (const chunk of request) bytes += chunk.length;
        reports.push({ method: request.method, bytes });
        response.writeHead(request.method === "POST" ? 204 : 405, { allow: "POST, OPTIONS" });
        return void response.end();
      }
      const given = await fetch(`${upstream}${request.url}`, { redirect: "manual" });
      const headers = {};
      for (const [name, value] of given.headers) if (!["content-length", "content-encoding", "transfer-encoding", "connection", "keep-alive", "date"].includes(name)) headers[name] = value;
      let body = Buffer.from(await given.arrayBuffer());
      if (given.status === 200 && (given.headers.get("content-type") ?? "").startsWith("text/html")) body = Buffer.from(body.toString("utf8").replace("</body>", `${TAG}</body>`));
      response.writeHead(given.status, headers);
      response.end(body);
    } catch (error) {
      response.writeHead(502, { "content-type": "text/plain; charset=utf-8" });
      response.end(String(error));
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    reports,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

before(async () => {
  if (skip) return;
  host = await serveDist();
  edge = await serveEdge(host.origin);
  page = await launch(browser, { width: 1366, height: 768, labs: false });
  await page.cdp("Page.addScriptToEvaluateOnNewDocument", {
    source: `window.__violations = [];
      document.addEventListener("securitypolicyviolation", (event) => window.__violations.push({ directive: event.effectiveDirective, blocked: event.blockedURI }), true);`,
  });
  // every request of the page to another host stops here and is answered here: what the policy refuses never gets this far
  await page.cdp("Fetch.enable", { patterns: [{ urlPattern: "https://*" }, { urlPattern: "wss://*" }] });
  page.on((message) => {
    if (message.method !== "Fetch.requestPaused") return;
    const { requestId, request } = message.params;
    reached.push(`${request.method} ${request.url}`);
    const cors = [
      { name: "access-control-allow-origin", value: "*" },
      { name: "access-control-allow-methods", value: "POST, OPTIONS" },
      { name: "access-control-allow-headers", value: "content-type" },
    ];
    const answer = request.url.startsWith(`${SCRIPT_HOST}/`)
      ? page.cdp("Fetch.fulfillRequest", { requestId, responseCode: 200, responseHeaders: [{ name: "content-type", value: "text/javascript; charset=utf-8" }, ...cors], body: Buffer.from(STAND_IN).toString("base64") })
      : request.url.startsWith(`${REPORT_HOST}/`)
        ? page.cdp("Fetch.fulfillRequest", { requestId, responseCode: 204, responseHeaders: cors })
        : page.cdp("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" });
    answer.catch(() => {});
  });
});

after(async () => {
  await page?.close();
  await edge?.close();
  await host?.close();
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function open(address) {
  await page.goto("about:blank", { labs: false });
  page.requests.length = 0;
  page.errors.length = 0;
  reached.length = 0;
  edge.reports.length = 0;
  await page.goto(`${edge.origin}${address}`, { labs: false });
}

test("the edge of this test serves the pages as the published ones are: the same policy, the analytics tag before </body>", { skip }, async () => {
  for (const address of PAGES) {
    const direct = await fetch(`${host.origin}${address}`);
    const given = await fetch(`${edge.origin}${address}`);
    assert.equal(given.status, 200, address);
    assert.equal(given.headers.get("content-security-policy"), direct.headers.get("content-security-policy"), `${address}: the policy of dist/_headers, unchanged`);
    const html = await given.text();
    assert.equal(html.split(TAG).length - 1, 1, `${address}: the tag is in the page once`);
    assert.ok(!(await direct.text()).includes("cloudflareinsights"), `${address}: the build itself holds no analytics code`);
  }
  assert.equal((await fetch(`${edge.origin}/cdn-cgi/rum`)).status, 405, "the report address takes a POST only, as Cloudflare's does");
});

for (const address of PAGES) {
  test(`${address}: the analytics script runs and reports under the policy - no violation, no console error, a POST to /cdn-cgi/rum`, { skip, timeout: 60_000 }, async () => {
    await open(address);
    const beacon = await page.waitFor(() => (window.__beacon && window.__beacon.rum !== null && window.__beacon.direct !== null ? window.__beacon : null), { what: `${address}: the analytics script to run and report`, timeout: 20_000 });
    assert.deepEqual(beacon, { ran: true, rum: 204, direct: 204 }, "it ran; its report to this origin and its report to Cloudflare's host were both let through");
    await sleep(300);
    assert.deepEqual(await page.evaluate(() => window.__violations), [], "no Content-Security-Policy violation");
    assert.deepEqual(page.errors, [], "no console error");
    assert.deepEqual(edge.reports.map((report) => report.method), ["POST"], "one POST reached /cdn-cgi/rum of this origin");
    const posted = page.requests.filter((request) => request.method === "POST").map((request) => [request.url, request.status]);
    assert.deepEqual(posted, [[`${edge.origin}/cdn-cgi/rum`, 204], [`${REPORT_HOST}/cdn-cgi/rum`, 204]], "the network log has both reports, answered");
    // beside this origin the page asked two addresses for something, both Cloudflare Web Analytics, and no other host
    assert.deepEqual([...new Set(reached)].sort(), [`GET ${SCRIPT_HOST}/beacon.min.js/v0test`, `POST ${REPORT_HOST}/cdn-cgi/rum`], "what left the page for another host");
  });
}

test("the policy is still strict: a script, a request and a socket of any other host are refused before they are sent", { skip, timeout: 60_000 }, async () => {
  await open("/demo");
  await page.waitFor(() => Boolean(window.__beacon && window.__beacon.rum !== null && window.__beacon.direct !== null), { what: "the page and its analytics script", timeout: 20_000 });
  await sleep(200);
  reached.length = 0;
  const tried = await page.evaluate(async () => {
    window.__violations.length = 0;
    const script = document.createElement("script");
    script.src = "https://other.example/x.js";
    document.head.appendChild(script);
    // a path of Cloudflare's script host is allowed for scripts only: a connection to it is not
    const outcomes = {};
    for (const [name, url] of [["another host", "https://other.example/collect"], ["the script host", "https://static.cloudflareinsights.com/cdn-cgi/rum"]]) {
      outcomes[name] = await fetch(url, { method: "POST", body: "{}" }).then(
        () => "sent",
        () => "refused",
      );
    }
    try {
      const socket = new WebSocket("wss://other.example/ws");
      socket.onerror = () => {};
      outcomes.socket = "created";
    } catch {
      outcomes.socket = "refused";
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
    return { outcomes, violations: window.__violations.map((v) => `${v.directive} ${v.blocked}`).sort() };
  });
  assert.equal(tried.outcomes["another host"], "refused");
  assert.equal(tried.outcomes["the script host"], "refused");
  assert.deepEqual(
    tried.violations,
    ["connect-src https://other.example/collect", "connect-src https://static.cloudflareinsights.com/cdn-cgi/rum", "connect-src wss://other.example/ws", "script-src-elem https://other.example/x.js"],
    "each of the four is a violation of the policy",
  );
  assert.deepEqual(reached, [], "and none of them was sent: the browser stopped them itself");
});
