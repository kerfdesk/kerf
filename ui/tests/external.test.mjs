import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { isExternalUrl, openExternal, tradingViewUrl } from "../src/external.ts";

test("a link goes to the window's IPC channel in the desk's window and to a new tab in a browser", () => {
  const sent = [];
  const opened = [];
  const ipc = { postMessage: (message) => sent.push(message) };
  assert.equal(openExternal("https://github.com/kerfdesk/kerf/releases", { ipc, open: (url) => opened.push(url) }), true);
  assert.deepEqual(sent, ['{"open":"https://github.com/kerfdesk/kerf/releases"}']);
  assert.deepEqual(opened, []);
  assert.equal(openExternal("https://github.com/kerfdesk/kerf", { ipc: null, open: (url) => opened.push(url) }), true);
  assert.deepEqual(opened, ["https://github.com/kerfdesk/kerf"]);
});

test("only a plain https address leaves the desk", () => {
  for (const url of ["http://example.com", "file:///C:/Windows", "javascript:alert(1)", "https://", "https://a b", `https://x/${"a".repeat(2100)}`]) {
    assert.equal(isExternalUrl(url), false, url);
    assert.equal(openExternal(url, { ipc: { postMessage: () => assert.fail("sent") }, open: () => assert.fail("opened") }), false, url);
  }
  assert.equal(isExternalUrl("https://www.tradingview.com/chart/?symbol=CRYPTO%3ABTCUSD"), true);
});

test("TradingView: the CRYPTO index of a validator perp, none for HIP-3 markets and spot pairs", () => {
  assert.equal(tradingViewUrl("BTC"), "https://www.tradingview.com/chart/?symbol=CRYPTO%3ABTCUSD");
  assert.equal(tradingViewUrl("kPEPE"), "https://www.tradingview.com/chart/?symbol=CRYPTO%3APEPEUSD");
  assert.equal(tradingViewUrl("HYPE"), "https://www.tradingview.com/chart/?symbol=CRYPTO%3AHYPEUSD");
  for (const none of ["xyz:NVDA", "@107", "PURR/USDC", "", "Btc"]) assert.equal(tradingViewUrl(none), null, none);
});

/** Every .ts/.tsx file under `dir`. */
function sources(dir) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.tsx?$/.test(name) ? [path] : [];
  });
}

test("the page has no anchor or window.open to an outside address", () => {
  const offenders = [];
  for (const file of sources(new URL("../src", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"))) {
    const text = readFileSync(file, "utf8");
    // an href that is a literal or template URL of another host, or target=_blank
    if (/href=\{?["'`]https?:/.test(text) || /target=["']_blank/.test(text)) offenders.push(`${file}: outside href`);
    // window.open only in external.ts (the browser path) and deskActions.ts (the desk's own pop-outs)
    if (/window\.open\(/.test(text) && !/[\\/](external|deskActions)\.ts$/.test(file)) offenders.push(`${file}: window.open`);
  }
  assert.deepEqual(offenders, []);
});
