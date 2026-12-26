// The Execution Leak Audit (TCA) section of the ANALYTICS tab in a real browser, on the desk's simulated
// core: the one sentence on top (kept when the section is folded), the four cards with their rows and
// the bars on one scale, dashes and "not recorded" for numbers the core could not give, the empty
// range, the fold that is remembered, the panel that grows for it, the details that say how each number
// is computed, and that none of it overflows or overlaps at 1920x1080, 1440x900 and 1280x720 - in the
// compact tab and in the larger window, folded and open, with data, with holes and with no fills.
//
// KERF_SHOTS=<folder> saves a screenshot of each case. Needs Chrome, Chromium or Edge (CHROME_PATH names
// another one); skipped without one.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";
import { metricRows } from "../src/analytics.ts";
import { leakSentence, readTca, tcaCards, TCA_NOTES } from "../src/tca.ts";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("tca");
});

after(async () => {
  await desk?.stop();
});

const SIZES = [
  [1920, 1080],
  [1440, 900],
  [1280, 720],
];
const SHOTS = process.env.KERF_SHOTS ? path.resolve(process.env.KERF_SHOTS) : null;
const shot = async (name) => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await desk.page.screenshot(path.join(SHOTS, `${name}.png`));
};

const DOCK_FOLD = "kerf.analytics.tca.dock";
const FULL_FOLD = "kerf.analytics.tca.full";
const AUDIT = "/api/analytics/tca";

/** What a session leaves behind: maker fills (some measured at 30 s), taker closes, a spot buy. */
async function trade() {
  await desk.post("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 1500, offset_ticks: 0, zero_overfill: true });
  await desk.run(300);
  await desk.post("/api/positions/close", { coin: "HYPE", fraction: 0.5, maker: false });
  await desk.run(60);
  await desk.post("/api/chase/start", { coin: "ETH", is_buy: false, usd: 2500, offset_ticks: 0 });
  await desk.run(300);
  await desk.post("/api/positions/close", { coin: "ETH", fraction: 1, maker: false });
  await desk.run(60);
  await desk.post("/api/positions/close", { coin: "HYPE", fraction: 1, maker: false });
  await desk.run(60);
}

/** The page's core answers the audit's route with this data (the range echoed) from now on; `null` makes it refuse like an older core. */
const feedAudit = (data) =>
  desk.page.evaluate(
    (route, d) => {
      const sandbox = window.__KERF_SANDBOX__.desk();
      const original = sandbox.request.bind(sandbox);
      sandbox.request = (method, url, body) => {
        if (method === "GET" && url.startsWith(`${route}?`)) {
          if (d === null) return { status: 404, body: { ok: false, error: "not found" } };
          return { status: 200, body: { ok: true, data: { ...d, range: new URLSearchParams(url.split("?")[1]).get("range") } } };
        }
        return original(method, url, body);
      };
    },
    AUDIT,
    data,
  );

/** The contract's own example. */
function example(patch = {}) {
  return {
    range: "session",
    from_ms: 0,
    to_ms: 0,
    fills: 42,
    volume_usd: 125000.0,
    fees: { paid_usd: 31.2, paid_bps: 2.5, maker_volume_usd: 90000.0, taker_volume_usd: 35000.0, maker_pct: 72.0, maker_saved_usd: 27.0, vip_saved_usd: 3.1, builder_paid_usd: 4.4, taker_only_usd: 58.2 },
    adverse: { maker_fills: 30, measured_5s: 28, measured_30s: 26, cost_5s_usd: 6.1, cost_5s_bps: 0.68, cost_30s_usd: 9.4, cost_30s_bps: 1.04 },
    funding: { net_usd: -2.3, paid_usd: 3.0, received_usd: 0.7, cost_bps: 0.18 },
    slippage: { taker_fills: 12, slippage_usd: 5.5, slippage_bps: 1.57, stops: 3, stop_overrun_usd: 4.0, stop_overrun_bps: 3.2 },
    main_leak: { key: "adverse", usd: 9.4, bps: 1.04 },
    ...patch,
  };
}

/** Every number the core could not give. */
function holes() {
  return example({
    adverse: { maker_fills: 30, measured_5s: 0, measured_30s: 0, cost_5s_usd: null, cost_5s_bps: null, cost_30s_usd: null, cost_30s_bps: null },
    slippage: { taker_fills: 0, slippage_usd: null, slippage_bps: null, stops: 0, stop_overrun_usd: null, stop_overrun_bps: null },
    fees: { ...example().fees, vip_saved_usd: null, maker_pct: null },
    funding: { net_usd: null, paid_usd: null, received_usd: null, cost_bps: null },
    main_leak: { key: "fees", usd: 31.2, bps: 2.5 },
  });
}

/** Everything went our way: gains. */
function gains() {
  return example({
    adverse: { maker_fills: 30, measured_5s: 30, measured_30s: 30, cost_5s_usd: -1.1, cost_5s_bps: -0.12, cost_30s_usd: -3.4, cost_30s_bps: -0.4 },
    slippage: { taker_fills: 12, slippage_usd: -0.9, slippage_bps: -0.25, stops: 0, stop_overrun_usd: null, stop_overrun_bps: null },
    funding: { net_usd: 6.5, paid_usd: 0, received_usd: 6.5, cost_bps: -0.52 },
    fees: { ...example().fees, paid_usd: 12, paid_bps: 0.96 },
    main_leak: { key: "fees", usd: 12, bps: 0.96 },
  });
}

/** Opens the desk at a size with the audit folded or open (the two layouts remember their own), data or none, and the ANALYTICS tab. */
async function openAnalytics({ width = 1920, height = 1080, dock = "closed", full = "closed", data = "busy", feed = null } = {}) {
  // a fold that is null is left to the page's own default, as on a first visit
  const prefs = {};
  if (dock !== null) prefs[DOCK_FOLD] = dock;
  if (full !== null) prefs[FULL_FOLD] = full;
  await desk.open({ width, height, prefs });
  if (data === "busy") await trade();
  if (feed !== null) await feedAudit(feed);
  await desk.bottomTab("^Analytics");
  await desk.page.waitFor(() => document.querySelector("[data-analytics-view] [data-metric='net']") !== null, { what: "the analytics answer" });
  await desk.page.waitFor(() => {
    const verdict = document.querySelector("[data-analytics-view] [data-tca-verdict]");
    return verdict !== null && verdict.dataset.tcaVerdict !== "loading";
  }, { what: "the audit's answer" });
  await desk.frame();
}

/** What the section shows, read from the page. */
const read = () =>
  desk.page.evaluate(() => {
    const section = document.querySelector("[data-analytics-view] [data-tca]");
    if (!section) return null;
    const verdict = section.querySelector("[data-tca-verdict]");
    const txt = (el) => (el ? el.textContent.replace(/\s+/g, " ").trim() : null);
    return {
      open: section.dataset.tcaOpen === "1",
      layout: section.dataset.tcaLayout,
      verdict: txt(verdict),
      verdictKind: verdict?.dataset.tcaVerdict ?? null,
      verdictTitle: verdict?.parentElement?.title ?? null,
      empty: txt(section.querySelector("[data-tca-empty]")),
      bodyHidden: section.querySelector("[data-tca-body]").hidden,
      cards: [...section.querySelectorAll("[data-tca-card]")].map((card) => ({
        key: card.dataset.tcaCard,
        main: card.dataset.tcaMain === "1",
        title: txt(card.querySelector("span.truncate")),
        gist: txt(card.querySelector("[data-tca-gist]")),
        gistTitle: card.querySelector("[data-tca-gist]")?.title ?? null,
        chip: txt(card.querySelector(".chip")),
        advice: txt(card.querySelector("[data-tca-advice]")),
        caption: txt(card.querySelector("[data-tca-caption]")),
        rows: [...card.querySelectorAll("[data-tca-row]")].map((row) => {
          const track = row.querySelector("[data-tca-bar-row] > div");
          const bar = row.querySelector("[data-tca-bar]");
          return {
            id: row.dataset.tcaRow,
            label: txt(row.querySelector("span")),
            value: txt(row.querySelector("[data-tca-value]")),
            valueColor: getComputedStyle(row.querySelector("[data-tca-value]")).color,
            missing: row.dataset.missing === "1",
            title: row.title,
            barRow: txt(row.querySelector("[data-tca-bar-row]")),
            bar: bar ? Number(bar.dataset.tcaBar) : null,
            barPx: bar ? bar.getBoundingClientRect().width : null,
            trackPx: track ? track.getBoundingClientRect().width : null,
            barColor: bar ? getComputedStyle(bar).backgroundColor : null,
            notRecorded: Boolean(row.querySelector("[data-tca-missing]")),
          };
        }),
      })),
    };
  });

const answerOf = (range = "session") => desk.page.evaluate((r, route) => window.__KERF_SANDBOX__.desk().request("GET", `${route}?range=${r}`).body.data, range, AUDIT);

const bounds = (selector) =>
  desk.page.evaluate((s) => {
    const el = document.querySelector(s);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
  }, selector);

const BID = "rgb(33, 195, 146)";
const ASK = "rgb(236, 97, 107)";

/** The larger window of the analytics, probed alone (it covers the desk). */
async function openLarge() {
  await desk.press("^Expand$", "[data-analytics-view]");
  await desk.page.waitFor(() => document.querySelector('[role="dialog"][aria-label="Analytics"] [data-metric="net"]') !== null, { what: "the larger analytics window" });
  await desk.page.waitFor(() => document.querySelector('[role="dialog"][aria-label="Analytics"] [data-tca-verdict]:not([data-tca-verdict="loading"])') !== null, { what: "the audit in the larger window" });
  await desk.frame();
}

const DIALOG = '[role="dialog"][aria-label="Analytics"]';

// the layout

test("layout: the audit holds at 1920x1080, 1440x900 and 1280x720, folded and open, in the tab and in the larger window, with data, holes and no fills", { skip }, async () => {
  for (const [width, height] of SIZES) {
    for (const data of ["busy", "holes", "none"]) {
      for (const fold of ["closed", "open"]) {
        const label = `${width}x${height} ${data} ${fold}`;
        await openAnalytics({ width, height, dock: fold, full: fold, data: data === "none" ? "none" : "busy", feed: data === "holes" ? holes() : null });
        const section = await read();
        assert.equal(section.open, fold === "open", label);
        await desk.probe(`${label} · tab`);
        await shot(`${data}-${fold}-${width}x${height}-tab`);
        await openLarge();
        const large = await desk.page.evaluate((scope) => {
          const root = document.querySelector(scope);
          const el = root.querySelector("[data-tca]");
          return { open: el.dataset.tcaOpen === "1", layout: el.dataset.tcaLayout };
        }, DIALOG);
        assert.deepEqual(large, { open: fold === "open", layout: "full" }, label);
        await desk.probe(`${label} · larger window`, DIALOG);
        await shot(`${data}-${fold}-${width}x${height}-window`);
      }
    }
  }
});

// the sentence

test("folded, the sentence of the audit stays on screen, in the strip under the tab's toolbar", { skip }, async () => {
  for (const [width, height] of SIZES) {
    await openAnalytics({ width, height });
    const answer = await answerOf("session");
    const sentence = leakSentence(readTca(answer));
    const section = await read();
    assert.equal(section.open, false);
    assert.equal(section.verdict, sentence);
    assert.equal(section.verdictKind, "leak");
    assert.match(section.verdict, /^Main leak this session: .+, \$\d/);
    assert.equal(section.verdictTitle, sentence, "the whole sentence is in its tooltip");
    assert.equal(section.cards.length, 0, "the cards are not drawn while it is folded");
    assert.equal(section.bodyHidden, true);
    const strip = await bounds("[data-analytics-view] [data-tca]");
    const view = await bounds("[data-analytics-view]");
    assert.ok(strip.height <= 26, `${strip.height}px: one line`);
    assert.ok(strip.top >= view.top && strip.bottom <= view.bottom && strip.right <= view.right + 1, `${width}x${height}: the strip is inside the tab`);
    // the figures of the tab are still there, under it
    const net = await bounds("[data-analytics-view] [data-metric='net']");
    assert.ok(net && net.top >= strip.bottom - 1, "the figures sit under the strip");
    // the amount in the sentence is a cost: red
    const color = await desk.page.evaluate(() => getComputedStyle(document.querySelector("[data-analytics-view] [data-tca-verdict] .num")).color);
    assert.equal(color, ASK);
    assert.deepEqual(desk.page.errors, []);
  }
});

test("the sentence follows the core: a calm one for no leak, 'Not enough fills yet' for none", { skip }, async () => {
  await openAnalytics({ feed: example({ main_leak: { key: "none", usd: null, bps: null } }) });
  let section = await read();
  assert.equal(section.verdict, "No measurable leak this session");
  assert.equal(section.verdictKind, "clean");
  await openAnalytics({ data: "none" });
  section = await read();
  assert.equal(section.verdict, "Not enough fills yet");
  assert.equal(section.verdictKind, "none-yet");
  // each key reads as its plain phrase
  for (const [key, phrase] of [["fees", "trading fees"], ["funding", "funding payments"], ["slippage", "slippage on taker fills"], ["stop_overrun", "stops filling beyond their trigger"], ["adverse", "adverse selection after maker fills"]]) {
    await openAnalytics({ feed: example({ main_leak: { key, usd: 4.5, bps: 0.9 } }) });
    section = await read();
    assert.equal(section.verdict, `Main leak this session: ${phrase}, $4.50 (0.90 bps)`);
  }
});

// the cards

test("open, four cards show the core's answer in dollars and bps, with the main leak marked and its advice", { skip }, async () => {
  for (const [width, height] of SIZES) {
    await openAnalytics({ width, height, dock: "open" });
    const raw = await answerOf("session");
    // the fee card's caption names the account's VIP tier, which the page reads from the core's own route
    const tier = await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().request("GET", "/api/fee-tier").body.data?.tier ?? null);
    const model = tcaCards(readTca(raw), tier);
    const section = await read();
    assert.equal(section.open, true);
    assert.deepEqual(section.cards.map((c) => c.key), ["fees", "adverse", "funding", "slippage"]);
    for (const [i, card] of section.cards.entries()) {
      const expected = model[i];
      assert.equal(card.title.toLowerCase(), expected.title.toLowerCase());
      assert.equal(card.gist, expected.gist, `${card.key}: the plain words under the title`);
      assert.equal(card.gistTitle, expected.question);
      assert.equal(card.main, expected.main, `${card.key}: the main leak`);
      assert.equal(card.chip, expected.main ? "Main leak" : null);
      assert.equal(card.advice, expected.advice, `${card.key}: advice`);
      assert.equal(card.caption, expected.caption, `${card.key}: caption`);
      assert.deepEqual(card.rows.map((r) => r.id), expected.rows.map((r) => r.id));
      for (const [j, row] of card.rows.entries()) {
        const want = expected.rows[j];
        assert.equal(row.value, want.value, `${card.key}/${row.id}`);
        assert.equal(row.label.toLowerCase(), want.label.toLowerCase());
        assert.equal(row.missing, want.missing, row.id);
        assert.equal(row.title, want.hint, `${row.id}: its tooltip says what the number is`);
        if (want.bar) {
          assert.ok(row.barRow.includes(want.bps), `${row.id}: ${row.barRow} has ${want.bps}`);
          assert.equal(row.bar, Number(want.bar.fraction.toFixed(3)), `${row.id}: the bar`);
        } else {
          assert.equal(row.bar, null, `${row.id} has no bar`);
        }
      }
    }
    // exactly one card holds the advice, and it is the card of the main leak
    assert.equal(section.cards.filter((c) => c.advice).length, 1);
    assert.equal(section.cards.filter((c) => c.main).length, 1);
    assert.deepEqual(desk.page.errors, []);
  }
});

test("the contract's example reads as the brief says: $9.40 (1.04 bps), adverse selection, the advice", { skip }, async () => {
  await openAnalytics({ dock: "open", feed: example() });
  const section = await read();
  assert.equal(section.verdict, "Main leak this session: adverse selection after maker fills, $9.40 (1.04 bps)");
  const byKey = Object.fromEntries(section.cards.map((c) => [c.key, c]));
  assert.equal(byKey.adverse.main, true);
  assert.match(byKey.adverse.advice, /Anti-Snipe/);
  assert.match(byKey.adverse.advice, /wider offset/);
  const row = (card, id) => byKey[card].rows.find((r) => r.id === id);
  assert.equal(row("fees", "fees_paid").value, "-$31.20");
  assert.equal(row("fees", "maker_share").value, "72.0%");
  assert.equal(row("fees", "maker_saved").value, "+$27.00");
  assert.equal(row("fees", "vip_saved").value, "+$3.10");
  assert.equal(row("adverse", "adverse_30s").value, "-$9.40");
  assert.equal(row("adverse", "adverse_measured").value, "26 of 30 fills");
  assert.equal(row("funding", "funding_net").value, "-$2.30");
  assert.equal(row("funding", "funding_paid").value, "-$3.00");
  assert.equal(row("funding", "funding_received").value, "+$0.70");
  assert.equal(row("slippage", "slippage").value, "-$5.50");
  assert.equal(row("slippage", "stop_overrun").value, "-$4.00");
  assert.equal(byKey.slippage.caption, "12 taker fills · 3 stops");
  // a loss is red, a saving green
  assert.equal(row("fees", "fees_paid").valueColor, ASK);
  assert.equal(row("fees", "maker_saved").valueColor, BID);
  assert.equal(row("funding", "funding_received").valueColor, BID);
});

test("the bars compare the costs on one scale: the biggest cost is a full bar, the others a share of it", { skip }, async () => {
  for (const [width, height] of SIZES) {
    await openAnalytics({ width, height, dock: "open", feed: example() });
    const section = await read();
    const bars = section.cards.flatMap((c) => c.rows.filter((r) => r.bar !== null).map((r) => ({ id: r.id, fraction: r.bar, px: r.barPx, track: r.trackPx })));
    assert.deepEqual(bars.map((b) => b.id), ["fees_paid", "adverse_30s", "funding_net", "slippage", "stop_overrun"]);
    const byId = Object.fromEntries(bars.map((b) => [b.id, b]));
    assert.equal(byId.fees_paid.fraction, 1);
    for (const bar of bars) {
      assert.ok(bar.track > 40, `${width}x${height}: ${bar.id} has a track`);
      // the drawn width is the share of its own track (the tracks of the four cards are as wide as the cards' grid makes them)
      assert.ok(Math.abs(bar.px / bar.track - bar.fraction) < 0.02, `${bar.id}: ${bar.px} of ${bar.track} is ${bar.fraction}`);
    }
    const order = [...bars].sort((a, b) => b.fraction - a.fraction).map((b) => b.id);
    assert.deepEqual(order, ["fees_paid", "adverse_30s", "slippage", "stop_overrun", "funding_net"]);
  }
});

test("a gain is green with a plus, a loss red with a minus, and a gain's bar is green", { skip }, async () => {
  await openAnalytics({ dock: "open", feed: gains() });
  const section = await read();
  const rows = Object.fromEntries(section.cards.flatMap((c) => c.rows.map((r) => [r.id, r])));
  assert.equal(rows.adverse_30s.value, "+$3.40");
  assert.equal(rows.adverse_30s.valueColor, BID);
  assert.equal(rows.adverse_30s.barColor, BID);
  assert.equal(rows.adverse_5s.valueColor, BID);
  assert.equal(rows.slippage.value, "+$0.90");
  assert.equal(rows.slippage.barColor, BID);
  assert.equal(rows.funding_net.value, "+$6.50");
  assert.equal(rows.funding_net.valueColor, BID);
  assert.equal(rows.fees_paid.value, "-$12.00");
  assert.equal(rows.fees_paid.valueColor, ASK);
  assert.equal(rows.fees_paid.barColor, ASK);
  assert.equal(rows.fees_paid.bar, 1);
});

test("numbers the core could not give are dashes with a 'not recorded' hint, never zeros", { skip }, async () => {
  await openAnalytics({ dock: "open", feed: holes() });
  const section = await read();
  const rows = Object.fromEntries(section.cards.flatMap((c) => c.rows.map((r) => [r.id, r])));
  for (const id of ["adverse_30s", "adverse_5s", "slippage", "stop_overrun", "funding_net", "funding_paid", "funding_received", "vip_saved", "maker_share"]) {
    assert.equal(rows[id].value, "—", id);
    assert.equal(rows[id].missing, true, id);
    assert.match(rows[id].title, /Not recorded/, id);
    assert.equal(rows[id].bar, null, id);
  }
  // the cost rows say it on screen, in place of the bar
  for (const id of ["adverse_30s", "slippage", "stop_overrun", "funding_net"]) assert.equal(rows[id].notRecorded, true, id);
  assert.match(rows.adverse_30s.barRow, /not recorded/);
  // what is known is still drawn
  assert.equal(rows.fees_paid.value, "-$31.20");
  assert.equal(rows.fees_paid.bar, 1);
  assert.equal(rows.adverse_measured.value, "0 of 30 fills");
  const shown = await desk.page.evaluate(() => document.querySelector("[data-analytics-view] [data-tca]").innerText);
  assert.ok(!/\bNaN\b|Infinity|\bundefined\b|\bnull\b|\[object Object\]/.test(shown), "a broken number on screen");
  assert.deepEqual(desk.page.errors, []);
});

test("with no fills the audit says so calmly: the sentence, one note, no cards", { skip }, async () => {
  for (const fold of ["closed", "open"]) {
    await openAnalytics({ data: "none", dock: fold });
    const section = await read();
    assert.equal(section.verdict, "Not enough fills yet");
    assert.equal(section.cards.length, 0);
    if (fold === "open") assert.match(section.empty, /No fills in this range yet/);
    else assert.equal(section.empty, null);
    await desk.probe(`no fills ${fold}`);
  }
});

test("an older core that has no audit route leaves the rest of the analytics as it was", { skip }, async () => {
  await openAnalytics({ dock: "open", feed: null });
  // the page was opened with the sandbox's own answer: now the core refuses
  await desk.page.evaluate(async (route) => {
    const sandbox = window.__KERF_SANDBOX__.desk();
    const original = sandbox.request.bind(sandbox);
    sandbox.request = (method, url, body) => (method === "GET" && url.startsWith(`${route}?`) ? { status: 404, body: { ok: false, error: "not found" } } : original(method, url, body));
  }, AUDIT);
  await desk.press("^30D$", "[data-analytics-view]");
  await desk.page.waitFor(() => /not loaded|not available/i.test(document.querySelector("[data-analytics-view] [data-tca]")?.innerText ?? "") || document.querySelector("[data-analytics-view] [data-tca] [data-tca-verdict]")?.dataset.tcaVerdict === "loading", { what: "the refusal" });
  // the figures are there, the audit says it is not
  assert.ok(await desk.exists("[data-analytics-view] [data-metric='net']"));
  await desk.probe("a core without the audit");
});

// the fold

test("the fold is remembered: one answer for the tab, one for the larger window", { skip }, async () => {
  await openAnalytics({ width: 1920, height: 1080, dock: null, full: null });
  assert.equal((await read()).open, false, "the tab starts folded");
  await desk.press("Execution Leak Audit", "[data-analytics-view]");
  assert.equal((await read()).open, true);
  assert.equal(await desk.stored(DOCK_FOLD), "open");
  assert.equal(await desk.stored(FULL_FOLD), null, "the window's own answer is not touched");
  // a fresh visit of the desk finds it open
  await desk.open({ width: 1920, height: 1080, prefs: { [DOCK_FOLD]: "open" } });
  await desk.bottomTab("^Analytics");
  await desk.page.waitFor(() => document.querySelector("[data-analytics-view] [data-tca]") !== null);
  assert.equal((await read()).open, true, "remembered across a visit");
  // fold it again
  await desk.press("Execution Leak Audit", "[data-analytics-view]");
  assert.equal((await read()).open, false);
  assert.equal(await desk.stored(DOCK_FOLD), "closed");
  // the larger window has its own
  await openLarge();
  const before = await desk.page.evaluate((scope) => document.querySelector(`${scope} [data-tca]`).dataset.tcaOpen, DIALOG);
  await desk.press("Execution Leak Audit", DIALOG);
  const after = await desk.page.evaluate((scope) => document.querySelector(`${scope} [data-tca]`).dataset.tcaOpen, DIALOG);
  assert.notEqual(before, after);
  assert.equal(await desk.stored(FULL_FOLD), after === "1" ? "open" : "closed");
  assert.equal(await desk.stored(DOCK_FOLD), "closed");
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-analytics-view=dock] [data-tca]").dataset.tcaOpen), "0", "the tab behind it is as it was");
});

test("a toggle is a real button: expanded state, keyboard, and a name", { skip }, async () => {
  await openAnalytics();
  const info = await desk.page.evaluate(() => {
    const button = document.querySelector("[data-analytics-view] [data-tca-toggle]");
    return { tag: button.tagName, expanded: button.getAttribute("aria-expanded"), controls: button.getAttribute("aria-controls"), title: button.title, name: button.textContent.replace(/\s+/g, " ").trim(), exists: Boolean(document.getElementById(button.getAttribute("aria-controls"))) };
  });
  assert.equal(info.tag, "BUTTON");
  assert.equal(info.expanded, "false");
  assert.equal(info.exists, true);
  assert.match(info.title, /Unfold the Execution Leak Audit/);
  assert.match(info.name, /Execution Leak Audit \(TCA\)/);
  await desk.page.evaluate(() => document.querySelector("[data-analytics-view] [data-tca-toggle]").focus());
  await desk.key("Enter");
  assert.equal((await read()).open, true);
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-analytics-view] [data-tca-toggle]").getAttribute("aria-expanded")), "true");
});

test("in the bottom panel at its standard height, opening the audit takes the tall height and folding gives it back", { skip }, async () => {
  await openAnalytics({ width: 1440, height: 900 });
  const panel = () => desk.page.evaluate(() => document.querySelector("[data-bottom-panel]").dataset.bottomPanel);
  assert.equal(await panel(), "standard");
  const small = await bounds("[data-bottom-panel]");
  await desk.press("Execution Leak Audit", "[data-analytics-view]");
  assert.equal(await panel(), "tall");
  const tall = await bounds("[data-bottom-panel]");
  assert.ok(tall.height > small.height + 60, `${small.height} to ${tall.height}`);
  // the cards are inside the panel, whole
  const cards = await bounds("[data-analytics-view] [data-tca-cards]");
  assert.ok(cards.bottom <= tall.bottom + 1 && cards.top >= tall.top, "the cards fit the taller panel");
  await desk.press("Execution Leak Audit", "[data-analytics-view]");
  assert.equal(await panel(), "standard");
  // a panel the user made tall stays tall
  await desk.press("^Taller$", "[data-bottom-panel]");
  assert.equal(await panel(), "tall");
  await desk.press("Execution Leak Audit", "[data-analytics-view]");
  await desk.press("Execution Leak Audit", "[data-analytics-view]");
  assert.equal(await panel(), "tall", "folding gives back only what opening took");
});

test("in the tab the audit opens above the figures, which keep a height of their own and are reached by scrolling the tab", { skip }, async () => {
  await openAnalytics({ width: 1280, height: 720, dock: "open" });
  const body = await desk.page.evaluate(() => {
    const el = document.querySelector("[data-analytics-dock-body]");
    const net = document.querySelector("[data-analytics-view] [data-metric='net']");
    const calendar = document.querySelector("[data-analytics-view] [data-analytics-calendar]");
    return { overflow: getComputedStyle(el).overflowY, scrolls: el.scrollHeight > el.clientHeight, client: el.clientHeight, scroll: el.scrollHeight, netTop: net.getBoundingClientRect().top, curve: document.querySelector("[data-analytics-curve]").getBoundingClientRect().height, calendar: Boolean(calendar) };
  });
  assert.equal(body.overflow, "auto");
  assert.ok(body.curve >= 100, `the curve keeps ${body.curve}px`);
  assert.ok(body.calendar);
  // scrolled to the end, the figures and the calendar are on screen, whole
  await desk.page.evaluate(() => {
    const el = document.querySelector("[data-analytics-dock-body]");
    el.scrollTop = el.scrollHeight;
  });
  await desk.frame();
  const lower = await desk.page.evaluate(() => {
    const el = document.querySelector("[data-analytics-dock-body]").getBoundingClientRect();
    const rect = (s) => document.querySelector(s).getBoundingClientRect();
    return { box: [el.top, el.bottom], curve: [rect("[data-analytics-curve]").top, rect("[data-analytics-curve]").bottom] };
  });
  // (v1.2.1: the tab has one scroller, this one; the figures are as tall as their metrics, so in a panel this short the curve is reached by its
  // bottom edge and shows at least the 100px it keeps, no longer all of its height)
  const shown = Math.min(lower.curve[1], lower.box[1]) - Math.max(lower.curve[0], lower.box[0]);
  assert.ok(lower.curve[1] <= lower.box[1] + 1 && shown >= 100, `the curve is reached: ${shown}px of it are in view`);
  await desk.probe("1280x720 scrolled");
  await shot("open-1280x720-tab-scrolled");
});

// the details

test("the details say how each number is computed, and are folded until asked for", { skip }, async () => {
  await openAnalytics({ dock: "open", feed: example() });
  const closed = await desk.page.evaluate(() => ({ toggle: document.querySelector("[data-tca-notes-toggle]")?.getAttribute("aria-expanded"), body: document.querySelector("[data-tca-notes-body]") !== null }));
  assert.deepEqual(closed, { toggle: "false", body: false });
  await desk.press("How these numbers are computed", "[data-analytics-view]");
  const notes = await desk.page.evaluate(() => ({ expanded: document.querySelector("[data-tca-notes-toggle]").getAttribute("aria-expanded"), text: document.querySelector("[data-tca-notes-body]").innerText }));
  assert.equal(notes.expanded, "true");
  for (const note of TCA_NOTES) {
    assert.ok(notes.text.includes(note.title), note.title);
    assert.ok(notes.text.replace(/\s+/g, " ").includes(note.text), `${note.title}: its text`);
  }
  await desk.probe("details open");
  await shot("details-open-1920x1080");
  await desk.press("How these numbers are computed", "[data-analytics-view]");
  assert.equal(await desk.exists("[data-tca-notes-body]"), false);
});

// the range

test("the audit follows the tab's range switch, and says which range the sentence is about", { skip }, async () => {
  await openAnalytics({ dock: "open" });
  await desk.clearRequests();
  for (const [button, range, phrase] of [["^7D$", "7d", "in the last 7 days"], ["^30D$", "30d", "in the last 30 days"], ["^All$", "all", "over all recorded fills"], ["^Session$", "session", "this session"]]) {
    await desk.press(button, "[data-analytics-view]");
    await desk.page.waitFor((r) => document.querySelector("[data-analytics-view] [data-tca]")?.dataset.tcaRange === r || [...document.querySelectorAll("[data-analytics-view] [data-tca-verdict]")].some((el) => el.textContent.includes(r)), { args: [phrase], what: `the ${range} audit` });
    const section = await read();
    assert.match(section.verdict, new RegExp(`^Main leak ${phrase}: `), range);
    const asked = (await desk.requests(AUDIT)).map((r) => r.path);
    assert.ok(asked.includes(`${AUDIT}?range=${range}`), `${range} was asked for: ${asked.join(", ")}`);
    // the same range as the figures above
    const answer = await answerOf(range);
    assert.equal(answer.range, range);
  }
  assert.deepEqual(desk.page.errors, []);
});

test("the audit reads again when the session's fills change", { skip }, async () => {
  await openAnalytics({ data: "none", dock: "open" });
  assert.equal((await read()).verdict, "Not enough fills yet");
  await desk.post("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 1200, offset_ticks: 0, zero_overfill: true });
  await desk.run(300);
  await desk.post("/api/positions/close", { coin: "HYPE", fraction: 1, maker: false });
  await desk.run(20);
  await desk.page.waitFor(() => document.querySelector("[data-analytics-view] [data-tca-verdict]")?.dataset.tcaVerdict === "leak", { what: "the audit after the fills", timeout: 8000 });
  const section = await read();
  assert.match(section.verdict, /^Main leak this session: /);
  assert.ok(section.cards.length === 4);
  const answer = await answerOf("session");
  assert.equal(section.verdict, leakSentence(readTca(answer)));
});

// the rest of the tab

test("the audit leaves the tab's figures, curve, calendar and links as they were", { skip }, async () => {
  await openAnalytics({ dock: "closed" });
  const parts = await desk.page.evaluate(() => ({
    metrics: document.querySelectorAll("[data-analytics-view] [data-metric]").length,
    curve: document.querySelector("[data-analytics-view] [data-analytics-curve] svg") !== null,
    calendar: document.querySelector("[data-analytics-view] [data-analytics-calendar]") !== null,
    links: [...document.querySelectorAll("[data-analytics-view] a[href]")].map((a) => a.textContent.trim()),
    toolbar: document.querySelector("[data-analytics-view] [data-analytics-toolbar]") !== null,
  }));
  const analytics = await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().request("GET", "/api/analytics?range=session").body.data);
  assert.equal(parts.metrics, metricRows(analytics.metrics).length);
  assert.equal(parts.curve, true);
  assert.equal(parts.calendar, true);
  assert.deepEqual(parts.links, ["Days CSV", "Fills CSV"]);
  assert.equal(parts.toolbar, true);
  // nothing left the page: no request to another host
  const foreign = desk.page.requests.filter((r) => !r.url.startsWith(desk.server.url) && !r.url.startsWith("data:") && !r.url.startsWith("blob:"));
  assert.deepEqual(foreign, []);
});

test("in a tab too narrow for the sentence beside the title, it goes under the title whole", { skip }, async () => {
  await openAnalytics({ width: 1440, height: 900, feed: example({ range: "session", main_leak: { key: "stop_overrun", usd: 12345.6, bps: 12.34 } }) });
  const sentence = leakSentence(readTca(example({ main_leak: { key: "stop_overrun", usd: 12345.6, bps: 12.34 } })));
  const wide = await bounds("[data-analytics-view] [data-tca]");
  // the tab as a pop-out window or a small workspace panel gives it
  await desk.page.evaluate(() => {
    const view = document.querySelector("[data-analytics-view]");
    view.style.width = "340px";
    view.style.overflow = "hidden";
  });
  await desk.frame();
  const narrow = await desk.page.evaluate(() => {
    const section = document.querySelector("[data-analytics-view] [data-tca]");
    const verdict = section.querySelector("[data-tca-verdict]");
    const label = section.querySelector(".label");
    const box = section.getBoundingClientRect();
    const v = verdict.getBoundingClientRect();
    const l = label.getBoundingClientRect();
    return { text: verdict.textContent, inside: v.left >= box.left - 1 && v.right <= box.right + 1, underTitle: v.top >= l.bottom - 1, sectionHeight: box.height, clipped: verdict.parentElement.scrollWidth > verdict.parentElement.clientWidth + 1 };
  });
  assert.equal(narrow.text, sentence, "the whole sentence is there");
  assert.ok(narrow.inside, "inside the section");
  assert.ok(narrow.underTitle, "under the title, not squeezed beside it");
  assert.equal(narrow.clipped, false);
  assert.ok(narrow.sectionHeight > wide.height, "the strip is taller, not cut");
  assert.ok(narrow.sectionHeight < 80, `${narrow.sectionHeight}px`);
  await shot("narrow-340-tab");
});
