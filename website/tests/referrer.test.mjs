// What this website tells the site a visitor goes on to: its origin, https://kerfdesk.app/, and nothing more. The releases page on
// GitHub can then count the website as a source of its visits; the page the visitor was on and its parameters never leave.
//
// Three things decide it, and each can undo the other two: the `Referrer-Policy` header of public/_headers, the `<meta name="referrer">`
// of the three pages (a browser takes the meta over the header), and `rel="noreferrer"` on a link (which sends nothing whatever the
// policy says). The first tests read the sources; the last ones click the links of the built pages in a real browser and read the
// `Referer` header that arrives at another origin. Nothing leaves this machine: the link is pointed at a local server first.
// Run after `npm run build`; without a build or without Chrome, Chromium or Edge the browser tests are skipped, with the reason.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { after, before, test } from "node:test";
import { findBrowser, launch } from "../../ui/tests/browser.mjs";
import { DIST, SITE, serveDist } from "./dist-host.mjs";

const POLICY = "strict-origin-when-cross-origin";
const read = (file) => readFileSync(path.join(SITE, file), "utf8");

test("every page is served with Referrer-Policy: strict-origin-when-cross-origin, and the comment of _headers says why", () => {
  const headers = read("public/_headers");
  const everyPage = headers.split(/\r?\n(?=\/)/).find((block) => block.startsWith("/*"));
  assert.ok(everyPage, "public/_headers has a /* block");
  const policies = everyPage
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^referrer-policy\s*:/i.test(line));
  assert.deepEqual(policies, [`Referrer-Policy: ${POLICY}`], "one Referrer-Policy for every page, and it is this one");
  assert.match(headers, /# Referrer-Policy: [^\n]*told the origin,\r?\n# https:\/\/kerfdesk\.app\/, so it can count this website as a source; the path and the query/, "the comment says what is sent and what for");
  assert.match(headers, /the path and the query of the\r?\n# page are never sent/, "and what is not sent");
});

test("the pages carry the same policy in <meta name=\"referrer\">: a stricter one there would take the header's place", () => {
  for (const page of ["index.html", "features/index.html", "docs/index.html", "demo/index.html", "check/index.html", "bots/index.html", "404.html"]) {
    const metas = [...read(page).matchAll(/<meta\s+name="referrer"\s+content="([^"]*)"\s*\/?>/g)].map((match) => match[1]);
    assert.deepEqual(metas, [POLICY], page);
  }
});

/** Every `.tsx` under `src/`, as [path from the site's folder, text]. */
function sources(dir = "src") {
  return readdirSync(path.join(SITE, dir), { withFileTypes: true }).flatMap((entry) => {
    const inside = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return sources(inside);
    return entry.name.endsWith(".tsx") ? [[inside, read(inside)]] : [];
  });
}

test("no outbound link of the website withholds the source with rel=noreferrer, except Report bug; every one keeps noopener", () => {
  const rels = sources().flatMap(([file, text]) => text.split(/\r?\n/).filter((line) => /\brel="/.test(line)).map((line) => ({ file, rel: line.match(/\brel="([^"]*)"/)[1], reportBug: line.includes("data-report-bug") })));
  assert.ok(rels.length >= 4, `the two Ext components, the demo's Download link and its Report bug link: ${JSON.stringify(rels)}`);
  for (const link of rels) assert.ok(/\bnoopener\b/.test(link.rel), `${link.file}: rel="${link.rel}" has no noopener`);
  const withheld = rels.filter((link) => /\bnoreferrer\b/.test(link.rel));
  assert.deepEqual(
    withheld.map((link) => [link.file, link.reportBug]),
    [["src/demo/SandboxStrip.tsx", true]],
    "rel=noreferrer is on the demo's Report bug link and on no other link",
  );
});

const browser = findBrowser();
const built = existsSync(path.join(DIST, "index.html")) && existsSync(path.join(DIST, "_headers"));
const skip = !built ? "no dist/ yet: run `npm run build` first" : browser ? false : "no Chrome, Chromium or Edge on this machine (set CHROME_PATH to run the browser tests)";

let host = null;
let elsewhere = null;
let page = null;
/** what arrived at the other origin: the path asked for and the `Referer` header it came with (`null`: none) */
const arrived = [];

/** Another site: a local origin of its own that writes down the `Referer` of every request and answers with a small page. */
async function serveElsewhere() {
  const server = http.createServer((request, response) => {
    arrived.push({ path: new URL(request.url, "http://x").pathname, referer: request.headers.referer ?? null });
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end("<!doctype html><title>elsewhere</title><p>elsewhere</p>");
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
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
  elsewhere = await serveElsewhere();
  page = await launch(browser, { width: 1366, height: 768, labs: false });
});

after(async () => {
  await page?.close();
  await elsewhere?.close();
  await host?.close();
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Waits for the request to `pathname` at the other origin and returns its `Referer`. */
async function refererOf(pathname) {
  for (let i = 0; i < 100; i += 1) {
    const hit = arrived.find((request) => request.path === pathname);
    if (hit) return hit.referer;
    await sleep(100);
  }
  throw new Error(`no request for ${pathname} arrived at the other origin: ${JSON.stringify(arrived)}`);
}

for (const address of ["/", "/docs", "/demo"]) {
  test(`${address}: a click on an outbound link tells the other site this website's origin, without the path and the query`, { skip, timeout: 90_000 }, async () => {
    arrived.length = 0;
    const landing = `/landing${address === "/" ? "" : address.replace("/", "-")}`;
    await page.goto(`${host.origin}${address}?from=newsletter&id=7`, { labs: false });
    // a link to GitHub as the page renders it, its rel untouched, pointed at the other local origin
    const link = await page.waitFor(
      (target) => {
        const anchor = [...document.querySelectorAll('a[href^="https://github.com/"]')].find((a) => !a.hasAttribute("data-report-bug") && a.target !== "_blank" && a.getClientRects().length > 0);
        if (!anchor) return null;
        const found = { href: anchor.getAttribute("href"), rel: anchor.rel, at: location.pathname + location.search };
        anchor.setAttribute("href", target);
        anchor.setAttribute("data-referrer-test", "1");
        anchor.scrollIntoView({ block: "center" });
        return found;
      },
      { args: [`${elsewhere.origin}${landing}`], what: `${address}: an outbound link on the page`, timeout: 40_000 },
    );
    assert.ok(link.at.includes("from=newsletter"), `the page was opened with a path and a query: ${link.at}`);
    assert.ok(!/\bnoreferrer\b/.test(link.rel) && /\bnoopener\b/.test(link.rel), `${link.href}: rel="${link.rel}"`);
    await sleep(150);
    await page.click(() => document.querySelector("[data-referrer-test]"));
    assert.equal(await refererOf(landing), `${host.origin}/`, "the origin with a slash: no path, no query");
  });
}

test("/demo: Report bug tells the other site nothing (rel=noreferrer), as in the application", { skip, timeout: 90_000 }, async () => {
  arrived.length = 0;
  await page.goto(`${host.origin}/demo?from=newsletter`, { labs: false });
  await page.waitFor(
    (target) => {
      const anchor = document.querySelector("a[data-report-bug]");
      if (!anchor || anchor.getClientRects().length === 0) return null;
      anchor.setAttribute("href", target);
      anchor.scrollIntoView({ block: "center" });
      return true;
    },
    { args: [`${elsewhere.origin}/report`], what: "the demo's Report bug link", timeout: 40_000 },
  );
  await sleep(150);
  await page.click(() => document.querySelector("a[data-report-bug]"));
  assert.equal(await refererOf("/report"), null, "no Referer header at all");
});
