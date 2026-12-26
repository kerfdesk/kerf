// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// What a newcomer read and did not believe (the fourth pass, 24.12), on the screens: "Smart Maker, buy ... saved $0.00 vs market" under an order sent at
// market; "42,094" in the row of a stop at 46,772, beside "RO" and "Exch"; "0 orders canceled" from FLATTEN ALL while two stops went; a saving of -$0.08.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;
before(async () => {
  if (skip) return;
  desk = await startDesk("said-as-pressed");
});
after(async () => {
  await desk?.stop();
});

const flat = (selector) => desk.page.evaluate((s) => document.querySelector(s)?.innerText.replace(/\s+/g, " ").trim() ?? null, selector);

for (const [width, height] of [[1440, 900], [1280, 720]])
  test(`a market order with a stop at ${width}x${height}: Market on its card, in Execution and in the Journal; the stop's row has the stop's price; FLATTEN ALL counts the stop`, { skip, timeout: 120_000 }, async () => {
    await desk.open({ width, height, desk: "modes", labs: false, coin: "HYPE" });
    await desk.run(4);
    const mid = await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().byCoin.get("HYPE").mid);
    await desk.post("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 500, offset_ticks: 0, max_chase_bps: 50, urgency: "now", exchange_stop: { stop_pct: 2 } });
    await desk.run(16);
    await desk.page.waitFor(() => /\bdone\b/.test(document.querySelector("[data-chase-card]")?.innerText ?? ""), { what: "the finished card" });
    const card = await flat("[data-chase-card]");
    assert.match(card, /^Market, buy [\d.]+ HYPE done filled at [\d.,]+ · fee \$[\d.]+ Dismiss/, card);
    assert.doesNotMatch(card, /Smart Maker|saved|vs market/, card);

    await desk.bottomTab("^Orders");
    const row = await desk.page.evaluate(() => {
      const tr = [...document.querySelectorAll("[data-order-row]")].find((r) => /Stop @/.test(r.innerText));
      const px = tr.querySelector("[data-order-px]");
      return { px: Number(px.innerText.replace(/,/g, "")), title: px.title, at: Number(/Stop @ ([\d.,]+)/.exec(tr.innerText.replace(/\s+/g, " "))[1].replace(/,/g, "")), reduce: tr.querySelector("[data-order-reduce]").innerText, badge: tr.querySelector("[data-placement]").dataset.word, fit: document.querySelector("[data-orders-fit]").dataset.ordersFit, wide: document.querySelector("[data-orders-table]").scrollWidth - document.querySelector("[data-orders-fit]").clientWidth };
    });
    assert.equal(row.px, row.at, "the price of the row is the stop's");
    assert.ok(Math.abs(row.px / mid - 0.98) < 0.01, `about 2 % under the market: ${row.px} of ${mid}`);
    assert.match(row.title, /^At [\d.,]+ it sells at market, at [\d.,]+ at the worst\.$/);
    assert.deepEqual([row.reduce, row.badge], row.fit === "few" ? ["RO", "Exch"] : ["reduce only", "On-exchange"], row.fit);
    assert.ok(row.wide <= 1, `the table is not wider than its panel (${row.wide} px)`);

    // a line of a stop in plain words, on no exchange in PAPER
    await desk.bottomTab("^Execution");
    await desk.page.waitFor(() => document.querySelector("[data-log-source]") !== null, { what: "the lines of Execution" });
    const said = await desk.page.evaluate(() => [...document.querySelectorAll("[data-log-source]")].map((e) => e.innerText.replace(/^[\s·]+/, "").trim()));
    assert.ok(said.some((s) => /^Market #\d+$/.test(s)), JSON.stringify(said));
    assert.ok(!said.some((s) => /Smart Maker/.test(s)), JSON.stringify(said));

    const lines = await flat("[data-exec-log]");
    assert.match(lines, /Sent at market: buy [\d.,]+, no worse than [\d.,]+/, lines);
    assert.match(lines, /Stop set: sell [\d.,]+ at [\d.,]+/, lines);
    assert.doesNotMatch(lines, /Trigger:|trigger|rests on Hyperliquid|cloid/, lines);

    // the hold of FLATTEN ALL, as a person holds it
    const at = await desk.page.evaluate(() => {
      const b = [...document.querySelectorAll("[data-desk-bar] button")].find((e) => /^flatten all$/i.test(e.innerText.trim()));
      const r = b.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    });
    await desk.page.mouse("mouseMoved", at.x, at.y);
    await desk.page.mouse("mousePressed", at.x, at.y);
    await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/flatten-all"), { what: "FLATTEN ALL sent" });
    await desk.page.mouse("mouseReleased", at.x, at.y);
    await desk.page.waitFor(() => [...document.querySelectorAll("[data-toast-card]")].some((e) => /Flatten all: \d+ engines? stopped/.test(e.innerText)), { what: "its notice" });
    const notice = await desk.page.evaluate(() => [...document.querySelectorAll("[data-toast-card]")].map((e) => e.innerText.replace(/\s+/g, " ")).find((t) => /Flatten all: \d+ engines? stopped/.test(t)));
    assert.match(notice, /1 stop goes with its position, closing /, notice);
    assert.doesNotMatch(notice, /0 orders canceled/, notice);
    assert.deepEqual(desk.page.errors, []);
  });

test("TWAP: an estimate that comes out dearer says costs more, with no minus; one that saves says saves", { skip, timeout: 120_000 }, async () => {
  await desk.open({ width: 1440, height: 900, desk: "modes", labs: false, coin: "HYPE" });
  await desk.run(4);
  const answers = (usd, bps) =>
    desk.page.evaluate(
      (u, b) => {
        const d = window.__KERF_SANDBOX__.desk();
        d.__preview ??= d.twapPreview;
        d.twapPreview = (body) => ({ ...d.__preview.call(d, body), est_saved_usd: u, est_saved_bps: b });
      },
      usd,
      bps,
    );
  await desk.typeInto("[data-ticket-size] input", "500");
  await answers(-0.08, -1.6);
  await desk.page.click(() => document.querySelector('[data-ticket-method-option="twap"]'));
  const estimate = async (form) => {
    await desk.page.waitFor((f) => document.querySelector(`[data-twap-estimate="${f}"]`) !== null, { args: [form], what: `the estimate that ${form}` });
    return desk.page.evaluate(() => document.querySelector("[data-twap-estimate]").parentElement.innerText.replace(/\s+/g, " ").trim());
  };
  const dearer = await estimate("costs");
  assert.match(dearer, /^Costs more than Hyperliquid's TWAP, about \$0\.08 \(1\.6 bps\)/, dearer);
  await answers(0.21, 4.2);
  const saves = await estimate("saves");
  assert.match(saves, /^Saves about, vs Hyperliquid's TWAP \$0\.21 \(4\.2 bps\)/, saves);
  assert.deepEqual(desk.page.errors, []);
});
