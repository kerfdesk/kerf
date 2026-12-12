// The browser driver of the tests (browser.mjs) does not hang a run. A call the browser never answers, a page that never finishes loading, a browser
// that dies under a call in flight: each ends the test that made it, with its name, at the driver's limit - not never. A wait that spans a navigation
// is not an error of the page ("Inspected target navigated or closed" under a call in flight when a click on a link tears the document down).
//
// Found when the website's `npm test` was seen to stand still for good on the Linux test machine at its default parallelism, next to other work: the
// driver had no limit on any call, no word of a page that crashed, and waited for ever for a browser that did not leave when it was asked to.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import http from "node:http";
import { test } from "node:test";
import { findBrowser, launch } from "./browser.mjs";

const browser = findBrowser();
const skip = browser ? false : "no Chrome, Chromium or Edge on this machine (set CHROME_PATH to run the browser tests)";
const started = (from) => Date.now() - from;

test("a call the browser never answers fails with its name at the limit", { skip }, async () => {
  const page = await launch(browser);
  page.setCallLimit(1_500);
  try {
    const from = Date.now();
    // an expression that never settles: Runtime.evaluate is never answered
    await assert.rejects(page.evaluate("new Promise(() => {})"), /Runtime\.evaluate was not answered within 1\.5 s/);
    assert.ok(started(from) < 10_000, `the call ended at its limit, not later: ${started(from)} ms`);
    // the driver is still usable: the next call is answered
    assert.equal(await page.evaluate("1 + 1"), 2);
  } finally {
    await page.close();
  }
});

test("a page that never finishes loading fails the goto at the limit", { skip }, async () => {
  // a server that answers the page and never finishes the body: the load event never comes
  const server = http.createServer((request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.write("<!doctype html><title>slow</title><p>begin");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const page = await launch(browser);
  page.setCallLimit(2_000);
  try {
    const from = Date.now();
    await assert.rejects(page.goto(`http://127.0.0.1:${server.address().port}/`), /did not finish loading within 2 s/);
    assert.ok(started(from) < 15_000, `the goto ended at its limit: ${started(from)} ms`);
  } finally {
    await page.close();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("a browser that dies under a call in flight ends the call and every call after it, at once", { skip }, async () => {
  const page = await launch(browser);
  page.setCallLimit(60_000);
  try {
    const from = Date.now();
    const pending = page.evaluate("new Promise(() => {})");
    // let the evaluation reach the page, then take the browser down under it
    await new Promise((resolve) => setTimeout(resolve, 300));
    page.cdp("Browser.crash").catch(() => {});
    await assert.rejects(pending, /the browser( exited|'s DevTools connection closed)|the page crashed/);
    assert.ok(started(from) < 20_000, `the call ended with the browser, not at its limit of 60 s: ${started(from)} ms`);
    await assert.rejects(page.evaluate("1 + 1"), /the browser|the page crashed/);
  } finally {
    await page.close();
  }
});

test("a wait that spans a navigation is not an error: the call in flight when the document goes away is asked again", { skip }, async () => {
  const server = http.createServer((request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(request.url === "/two" ? "<!doctype html><title>two</title><h1>two</h1>" : '<!doctype html><title>one</title><a id="go" href="/two">go</a>');
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const page = await launch(browser);
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    await page.goto(`${base}/`);
    // the first poll of the wait is still running in the page (it takes 1.5 s to answer) when the page is taken to another document: it is
    // refused with "Inspected target navigated or closed", as a poll is when a click on a link tears the document down under it
    const waiting = page.waitFor(
      async () => {
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        return location.pathname === "/two";
      },
      { what: "the second page" },
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    await page.cdp("Page.navigate", { url: `${base}/two` });
    assert.ok(await waiting);
    // ... and an error that is the wait's own is still told
    await assert.rejects(page.waitFor(() => { throw new Error("the wait's own"); }, { what: "nothing" }), /the wait's own/);
  } finally {
    await page.close();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});
