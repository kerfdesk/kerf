// The fee check (/check): its arithmetic, its reads, and the built page in a browser with Hyperliquid's answers made up here.
// Run `npm run build` first for the browser part; without a build or a Chrome it is skipped, with the reason.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { findBrowser, launch } from "../../ui/tests/browser.mjs";
import { DIST, SITE, serveDist } from "./dist-host.mjs";
import { DAY_MS, WAIT_BPS, check, groupOf, isAddress, unique } from "../src/check/calc.ts";
import { cardLines } from "../src/check/card.ts";
import { GROUPS } from "../src/check/groups.ts";
import { INFO_URL, ReadError, readAccount } from "../src/check/read.ts";

const near = (a, b, within = 1e-9) => assert.ok(Math.abs(a - b) <= within, `${a} is not ${b}`);
let tid = 0;
const fill = (over) => ({ coin: "BTC", px: "100000", sz: "0.1", side: "B", time: 1_000, crossed: true, fee: "4.5", feeToken: "USDC", oid: ++tid, tid, ...over });
const MAKER = 0.00015;

test("the sums: volume, taker share, fees with the builders' part inside", () => {
  const r = check([fill(), fill({ crossed: false, fee: "1.5", side: "A" }), fill({ fee: "5.5", builderFee: "1" }), fill({ crossed: false, fee: "-0.3" })], MAKER);
  assert.equal(r.fills, 4);
  near(r.volumeUsd, 40_000, 1e-6);
  near(r.takerShare, 0.5);
  near(r.feesUsd, 11.2);
  near(r.builderUsd, 1);
  near(r.feeBps, 2.8);
});

test("the saving: the exchange fee over the maker fee, less what waiting costs; a builder's fee is no part of it", () => {
  for (const one of [fill(), fill({ fee: "5.5", builderFee: "1" })]) {
    const r = check([one], MAKER);
    for (const [name, wait] of Object.entries(WAIT_BPS)) near(r.saving[name].bps, 3 - wait, 1e-9);
    near(r.saving.realistic.usd, 1.49, 1e-9);
  }
  assert.ok(WAIT_BPS.pessimistic > WAIT_BPS.realistic && WAIT_BPS.realistic > WAIT_BPS.optimistic);
  // an account at a low taker rate gains nothing, and the result says so instead of a floor of zero
  assert.ok(check([fill({ fee: "2.4" })], MAKER).saving.pessimistic.usd < 0);
});

test("only what was measured is estimated: other markets, spot and orders over $50,000 stay out; the parts of one order are added up", () => {
  const out = check([fill({ coin: "HYPE" }), fill({ coin: "xyz:SP500" }), fill({ coin: "@107" }), fill({ oid: 7, sz: "0.3" }), fill({ oid: 7, sz: "0.3" })], MAKER);
  assert.equal(out.coveredUsd, 0);
  near(out.uncoveredUsd, out.takerUsd);
  assert.equal(out.saving.optimistic.usd, 0);
});

test("a fee paid in the token bought is priced at the fill", () => {
  near(check([fill({ coin: "@107", px: "25", sz: "10", fee: "0.007", feeToken: "HYPE" })], MAKER).feesUsd, 0.175);
});

test("no fill, no result; an address is 0x and 40 hex digits; a fill of two pages counts once", () => {
  assert.equal(check([], MAKER), null);
  assert.equal(isAddress(` 0x${"aB".repeat(20)} `), true);
  for (const bad of ["", "0x12", `0x${"ab".repeat(32)}`, `0x${"zz".repeat(20)}`]) assert.equal(isAddress(bad), false, bad);
  const one = fill();
  assert.equal(unique([one, { ...one }, fill()]).length, 2);
  assert.equal(groupOf(GROUPS, 999_999), null);
  assert.equal(groupOf(GROUPS, 5e6).id, "1-10M");
  assert.equal(groupOf(GROUPS, 5e9).id, "100M+");
});

test("the card: percentages and bps, never a dollar or an address; no saving, no line", () => {
  const text = (figures) => JSON.stringify(cardLines(figures));
  const full = text({ takerShare: 0.62, feeBps: 3.31, savingBps: 1.49, group: { label: "$1M to $10M", takerShare: 0.5 } });
  assert.match(full, /62%/);
  assert.match(full, /1\.49 bps/);
  assert.doesNotMatch(full, /0x/);
  for (const savingBps of [null, -0.2]) assert.doesNotMatch(text({ takerShare: 0.1, feeBps: 1, savingBps, group: null }), /Resting/);
});

test("the reads: a busy account is read back to the start of the window; a gap leaves the newest fills only; 429 in plain words", async () => {
  const now = 100 * DAY_MS;
  const start = now - 30 * DAY_MS;
  const real = globalThis.fetch;
  const run = async (history, perPage = 2000) => {
    globalThis.fetch = async (url, init) => {
      assert.equal(url, INFO_URL);
      const body = JSON.parse(init.body);
      const answer =
        body.type === "userFills" ? history.slice(-2000).reverse()
        : body.type === "userFillsByTime" ? history.filter((f) => f.time >= body.startTime).slice(0, perPage)
        : body.type === "userFees" ? { userAddRate: "0.0001" }
        : [["month", { vlm: "5000000" }]];
      return new Response(JSON.stringify(answer));
    };
    return readAccount(`0x${"1".repeat(40)}`, now, new AbortController().signal);
  };
  try {
    const history = (count, from = start - DAY_MS) => Array.from({ length: count }, (_, i) => fill({ time: Math.floor(from + ((now - from) * i) / count) }));
    const small = await run(history(50));
    assert.ok(small.whole && small.fills.length < 50 && small.fills.every((f) => f.time >= start));
    assert.equal(small.makerRate, 0.0001);
    assert.equal(small.monthUsd, 5e6);
    const busy = await run(history(7000, start));
    assert.deepEqual([busy.whole, busy.fills.length], [true, 7000]);
    const huge = await run(history(30_000, start));
    assert.deepEqual([huge.whole, huge.fills.length], [false, 2000]);
    globalThis.fetch = async () => new Response("", { status: 429 });
    await assert.rejects(readAccount(`0x${"1".repeat(40)}`, now, new AbortController().signal), (e) => e instanceof ReadError && /per minute/.test(e.message));
  } finally {
    globalThis.fetch = real;
  }
});

test("the policy: Hyperliquid is in connect-src of /check alone, and is all it adds", () => {
  const lines = readFileSync(path.join(SITE, "public/_headers"), "utf8").split(/\r?\n/).filter((line) => /^\s+Content-Security-Policy:/.test(line));
  // the pages, /check, /demo. A frame of this site is for the first page alone to hold and for the demo alone to stand in (tests/demo-embed.test.mjs)
  assert.equal(lines.length, 3);
  const plain = lines[0].replace(" frame-src 'self';", "");
  assert.ok(!lines[0].includes("hyperliquid") && !lines[2].includes("hyperliquid"));
  assert.equal(lines[1].replace(" https://api.hyperliquid.xyz", ""), plain);
  assert.equal(lines[2].replace("frame-ancestors 'self'", "frame-ancestors 'none'"), plain);
});

// ---- the built page ----
const browser = findBrowser();
const skip = !existsSync(path.join(DIST, "check.html")) ? "no dist/ with the check page yet: run `npm run build` first" : browser ? false : "no Chrome, Chromium or Edge on this machine";
let host = null;
let page = null;
const asked = [];
let status = 200;
before(async () => {
  if (skip) return;
  host = await serveDist();
  page = await launch(browser, { width: 1280, height: 900, labs: false });
  await page.cdp("Fetch.enable", { patterns: [{ urlPattern: "https://*" }] });
  page.on((message) => {
    if (message.method !== "Fetch.requestPaused") return;
    const { requestId, request } = message.params;
    const headers = [["access-control-allow-origin", "*"], ["access-control-allow-headers", "*"], ["content-type", "application/json"]].map(([name, value]) => ({ name, value }));
    const body = request.postData ? JSON.parse(request.postData) : null;
    if (body) asked.push({ url: request.url, body, headers: request.headers });
    const time = Date.now() - 3 * DAY_MS;
    const answers = {
      userFills: [fill({ time }), fill({ time, crossed: false, fee: "1.5" }), fill({ time, coin: "HYPE" })],
      userFees: { userAddRate: "0.00015" },
      portfolio: [["month", { vlm: "5000000" }]],
    };
    void page.cdp("Fetch.fulfillRequest", { requestId, responseCode: body ? status : 204, responseHeaders: headers, body: Buffer.from(JSON.stringify(body ? answers[body.type] : "")).toString("base64") }).catch(() => {});
  });
});
after(async () => {
  await page?.close();
  await host?.close();
});

const USER = `0x${"ab".repeat(20)}`;
const submit = (text) =>
  page.evaluate((value) => {
    const input = document.querySelector("#check-address");
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    document.querySelector("form button").click();
  }, text);

test("the page: an address gives the three figures and the estimate; only Hyperliquid is told it; nothing is kept", { skip, timeout: 90_000 }, async () => {
  await page.goto(`${host.origin}/check`);
  await page.waitFor(() => Boolean(document.querySelector("#check-address")), { what: "the form" });
  await submit("0x12");
  await page.waitFor(() => Boolean(document.querySelector("[data-check-problem]")), { what: "the refusal" });
  assert.equal(asked.length, 0, "a wrong address is not sent");
  await submit(USER);
  await page.waitFor(() => Boolean(document.querySelector("[data-check-report]")), { what: "the report" });
  const seen = await page.evaluate(() => ({
    taker: document.querySelector('[data-check-figure="taker"]').textContent,
    fees: document.querySelector('[data-check-figure="fees"]').textContent,
    real: document.querySelector('[data-check-case="realistic"]').textContent,
    saving: document.querySelector("[data-check-saving]").textContent,
    href: location.href,
    kept: Object.keys(localStorage).length + Object.keys(sessionStorage).length + document.cookie.length,
    wide: document.documentElement.scrollWidth - innerWidth,
  }));
  assert.match(seen.taker, /67%/);
  assert.match(seen.fees, /\$10\.50/);
  assert.match(seen.real, /\$1\.49/);
  assert.match(seen.saving, /other \$10,000 of taker volume is left out/);
  assert.equal(seen.href, `${host.origin}/check`);
  assert.equal(seen.kept, 0);
  assert.ok(seen.wide <= 0);
  assert.deepEqual([...new Set(asked.map((a) => a.url))], [INFO_URL]);
  assert.deepEqual(asked.map((a) => a.body.type).sort(), ["portfolio", "userFees", "userFills"]);
  assert.ok(asked.every((a) => !Object.keys(a.headers).some((name) => name.toLowerCase() === "referer")), "no referrer");
  assert.ok(page.requests.filter((r) => r.url.startsWith(host.origin)).every((r) => !r.url.toLowerCase().includes(USER)), "the site is not told the address");
  assert.deepEqual(page.errors, []);
});

test("the page: a limit of requests is said in words, and the other pages may not ask Hyperliquid", { skip, timeout: 90_000 }, async () => {
  status = 429;
  await submit(USER);
  await page.waitFor(() => /over the limit/.test(document.querySelector("[data-check-problem]")?.textContent ?? ""), { what: "the words" });
  await page.goto(`${host.origin}/docs`);
  const before = asked.length;
  const outcome = await page.evaluate((url) => fetch(url, { method: "POST", body: "{}" }).then(() => "sent", () => "refused"), INFO_URL);
  assert.equal(outcome, "refused");
  assert.equal(asked.length, before);
});
