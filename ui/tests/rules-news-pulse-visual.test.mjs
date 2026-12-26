// The RULES tab, the NEWS tab and the Perp Pulse card in a real browser, on the desk's simulated core: the
// matrix with its chips coloured by what each trigger is now, PAUSE ALL RULES, the editor with the page's
// own check and the core's refusal, the fire log; the headlines tape with its Buy and Sell, its three
// states and how a sender signs; the venues of the pulse and what its aggregate says. Each at 1920x1080,
// 1536x864 and 1280x720 with no overflow, no Error Boundary and no console error.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { VIEWPORTS, skip, startDesk } from "./desk-page.mjs";
import { chooseIn } from "./select-drive.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("rules-news-pulse");
});

after(async () => {
  await desk?.stop();
});

const whale = { kind: "whale_print", min_usd: 250_000, side: "buy", intents: [] };
const rule = (patch = {}) => ({ name: "Whale and VPIN", coin: "HYPE", match: "all", triggers: [whale, { kind: "vpin_above", value: 0.6 }, { kind: "obi_above", value: 0.3 }], actions: [{ kind: "alert", text: "go" }, { kind: "smart_maker", side: "buy", usd: 500, offset_ticks: 0, reduce_only: false }], cooldown_s: 60, max_fires_per_hour: 4, max_notional_usd: 1000, live: true, ...patch });

/** the mangled state of the page: every state push is rewritten by `source` (a function of `message`, written in the page) */
const mangle = (source) => desk.page.evaluate((code) => (window.__KERF_SANDBOX__.mangle = new Function("message", code)), source);
const unmangle = () => desk.page.evaluate(() => (window.__KERF_SANDBOX__.mangle = null));

// RULES

test("the RULES tab at three sizes: an empty tab says what a rule is, the matrix paints each trigger by its truth, a LIVE rule is marked, and the editor holds", { skip }, async () => {
  for (const [width, height] of VIEWPORTS) {
    const at = `${width}x${height}`;
    await desk.open({ width, height });
    await desk.bottomTab("^Rules");
    assert.ok(await desk.exists("[data-rules-tab]"), `${at}: the tab`);
    assert.match(await desk.text("[data-rules-empty]"), /^No rules yet A rule watches one market/, `${at}: an empty tab says what a rule is`);
    assert.equal(await desk.text("[data-rules-pause]"), "Pause all rules");
    await desk.probe(`${at} · empty`);

    await desk.post("/api/rules/save", { rule: rule() });
    await desk.post("/api/rules/save", { rule: rule({ name: "Flat alert", coin: "BTC", triggers: [{ kind: "position", state: "flat" }], actions: [{ kind: "alert" }], max_notional_usd: null, live: false }) });
    await desk.run(12);
    assert.equal(await desk.count("[data-rule-row]"), 2, `${at}: a row a rule`);
    // a column a trigger slot of the widest rule, and the chips say what each is now
    assert.equal(await desk.count('[data-rules-matrix] thead th[title^="The "]'), 3, `${at}: three trigger columns`);
    const chips = await desk.page.evaluate(() => [...document.querySelectorAll('[data-rule-row="r1"] [data-trigger-chip]')].map((el) => ({ truth: el.dataset.triggerChip, text: el.textContent.trim(), title: el.title })));
    assert.deepEqual(chips.map((c) => c.text), ["Whale buy >= $250k", "VPIN >= 0.6", "OBI > 0.3"], `${at}: the chips read the triggers`);
    assert.ok(chips.every((c) => ["true", "false", "nodata"].includes(c.truth)), `${at}: every chip has a truth`);
    assert.match(chips[0].title, /Whale trade: Whale buy >= \$250k/, `${at}: the tooltip says what it is`);
    assert.match(chips[1].title, /VPIN/, `${at}: and the reading it looked at`);
    const flat = await desk.page.evaluate(() => document.querySelector('[data-rule-row="r2"] [data-trigger-chip]').dataset.triggerChip);
    assert.equal(flat, "true", `${at}: a flat position is flat`);
    assert.ok(await desk.exists('[data-rule-row="r1"] [data-rule-live]'), `${at}: the LIVE rule is marked`);
    assert.ok(!(await desk.exists('[data-rule-row="r2"] [data-rule-live]')), `${at}: and the other is not`);
    assert.deepEqual(await desk.page.evaluate(() => [...document.querySelectorAll('[data-rule-row="r1"] [data-action-chip]')].map((el) => el.textContent.trim())), ["Alert: go", "Maker buy $500"]);
    assert.match(await desk.text('[data-rule-row="r1"]'), /All/);
    assert.match(await desk.text('[data-rule-row="r1"]'), /60 s/, `${at}: the cooldown`);
    assert.match(await desk.text('[data-rule-row="r1"]'), /\$0 \/ \$1k/, `${at}: sent this hour against its cap`);
    assert.match(await desk.text('[data-rule-row="r2"]'), /no orders/, `${at}: a rule with no order action has no cap`);
    // the fire log: the flat rule fired at once (the first look at a true condition is an edge)
    assert.match(await desk.text("[data-fire-row]"), /Flat alert\s*paper BTC flat Alert ok: alerted/, `${at}: the log`);
    await desk.probe(`${at} · matrix`);

    await desk.press("^Edit$", "[data-rules-tab]");
    assert.ok(await desk.exists("[data-rule-editor]"), `${at}: the editor opens`);
    await desk.probe(`${at} · editor`, "[data-rule-editor] .modal-body");
    // v1.2.1: the editor is the shared dialog, and Esc closes it
    await desk.key("Escape");
    await desk.page.waitFor(() => document.querySelector("[data-rule-editor]") === null, { what: "the editor to close on Esc" });
    assert.ok(!(await desk.exists("[data-rule-editor]")), `${at}: closed`);
  }
});

test("PAUSE ALL RULES pauses every row at once and RESUME lets them go; CANCEL ALL says it was the one that paused them", { skip }, async () => {
  await desk.open({});
  await desk.bottomTab("^Rules");
  await desk.post("/api/rules/save", { rule: rule({ name: "Flat alert", coin: "BTC", triggers: [{ kind: "position", state: "flat" }], actions: [{ kind: "alert" }], max_notional_usd: null, live: false }) });
  await desk.run(8);
  await desk.press("^Pause all rules$", "[data-rules-tab]");
  await desk.page.waitFor(() => document.querySelector("[data-rules-pause]")?.dataset.rulesPause === "resume", { what: "the pause" });
  assert.equal(await desk.page.evaluate(() => document.querySelector('[data-rule-row="r1"]').dataset.ruleStatus), "paused");
  assert.equal(await desk.text("[data-rules-paused-note]"), "All rules are paused");
  assert.deepEqual((await desk.requests("/api/rules/pause")).map((r) => r.body), [{ paused: true }]);
  await new Promise((done) => setTimeout(done, 500)); // Resume takes no press for 0.4 s after the pause (a double click pauses)
  await desk.press("^Resume rules$", "[data-rules-tab]");
  await desk.page.waitFor(() => document.querySelector("[data-rules-pause]")?.dataset.rulesPause === "pause", { what: "the resume" });
  assert.ok(!(await desk.exists("[data-rules-paused-note]")));
  await desk.post("/api/cancel-all");
  await desk.run(4);
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-rules-paused-note]")), { what: "the note" });
  assert.equal(await desk.text("[data-rules-paused-note]"), "All rules are paused: CANCEL ALL paused the rules");
  await desk.probe("paused by CANCEL ALL");
});

test("a rule made in the editor: the page's own check says what is wrong before anything is sent, the core's refusal is shown as it comes, and a saved rule is a row", { skip }, async () => {
  await desk.open({});
  await desk.bottomTab("^Rules");
  await desk.press("^New rule$", "[data-rules-tab]");
  // nothing typed yet: nothing is called a mistake (v1.3.1); the first press sends nothing and lists what is missing
  assert.ok(!(await desk.exists("[data-editor-problems]")), "no mistake before the first press");
  await desk.press("^Add rule$", "[data-rule-editor]");
  assert.match(await desk.text("[data-editor-problems]"), /Name: give the rule a name/);
  assert.match(await desk.text("[data-editor-problems]"), /Trigger 1 \(Price above\): Price: enter a number/);
  assert.equal((await desk.requests("/api/rules/save")).length, 0, "nothing was sent");
  await desk.typeInto('[data-rule-editor] input[aria-label="Rule name"]', "Above one");
  await desk.typeInto('[data-rule-editor] [data-editor-triggers] input[type="number"]', "1");
  assert.ok(!(await desk.exists("[data-editor-problems]")), "a price above 1 and a name: nothing left to say");
  // an order action wants a cap: the editor says so, and the cap makes it go through
  await desk.press("^Add action$", "[data-rule-editor]");
  await chooseIn(desk.page, '[data-rule-editor] [data-select][aria-label="Action 2 kind"]', "smart_maker");
  await desk.frame();
  assert.match(await desk.text("[data-editor-problems]"), /Most it may send in an hour: \$10 to \$1,000,000 \(an order action needs a cap\)/);
  assert.ok(await desk.exists("[data-rule-live-switch]"), "the LIVE switch is there, with its warning");
  assert.match(await desk.text("[data-rule-live-switch]"), /Live lets the rule send real orders on a live desk/);
  await desk.typeInto('[data-rule-editor] [data-rule-cap] input', "500");
  assert.ok(!(await desk.exists("[data-editor-problems]")), "the cap was the one thing missing");
  await desk.press("^Add rule$", "[data-rule-editor]");
  await desk.page.waitFor(() => !document.querySelector("[data-rule-editor]"), { what: "the editor to close" });
  const sent = (await desk.requests("/api/rules/save")).at(-1);
  assert.equal(sent.ok, true, sent.error);
  assert.deepEqual(sent.body.rule.triggers, [{ kind: "price_above", px: 1 }]);
  assert.equal(sent.body.rule.max_notional_usd, 500);
  assert.equal(sent.body.rule.live, false, "live is off unless it is switched on");
  assert.equal("id" in sent.body.rule, false, "a new rule has no id: the core makes it");
  await desk.run(6);
  assert.equal(await desk.count("[data-rule-row]"), 1);
  assert.match(await desk.text("[data-fire-row]"), /Above one\s*paper HYPE mid [\d.]+ Alert ok: alerted Smart Maker ok: Smart Maker #\d+ started/, "it fired once, as its price was already above one, and its order went to the paper desk");
  // the core's refusal: eight markets are the most the enabled rules may watch
  for (const coin of ["BTC", "ETH", "SOL", "XRP", "DOGE", "SUI", "LINK"]) await desk.post("/api/rules/save", { rule: rule({ name: `On ${coin}`, coin, triggers: [{ kind: "price_above", px: 1e9 }], actions: [{ kind: "alert" }], max_notional_usd: null }) });
  await desk.press("^New rule$", "[data-rules-tab]");
  await desk.typeInto('[data-rule-editor] input[aria-label="Rule name"]', "Ninth market");
  await desk.typeInto('[data-rule-editor] input[aria-label="Market the rule watches"]', "PURR");
  await desk.typeInto('[data-rule-editor] [data-editor-triggers] input[type="number"]', "5");
  await desk.press("^Add rule$", "[data-rule-editor]");
  await desk.page.waitFor(() => document.querySelector("[data-rule-editor] [data-error-line]"), { what: "the core's refusal" });
  assert.match(await desk.text("[data-rule-editor] [data-error-line]"), /enabled rules watch at most 8 markets at once/, "under the editor, in the core's words");
  assert.ok(await desk.exists("[data-rule-editor]"), "the editor stays open");
  await desk.probe("the refusal", "[data-rule-editor] .modal-body");
});

test("a rule is switched off and on from its row, edited with its own values, and removed after a question", { skip }, async () => {
  await desk.open({});
  await desk.bottomTab("^Rules");
  await desk.post("/api/rules/save", { rule: rule({ name: "Keep me", coin: "BTC", triggers: [{ kind: "price_above", px: 1e9 }], actions: [{ kind: "alert" }], max_notional_usd: null, live: false }) });
  await desk.run(4);
  assert.equal(await desk.page.evaluate(() => document.querySelector('[data-rule-row="r1"]').dataset.ruleStatus), "armed");
  await desk.press("^On$", '[data-rule-row="r1"]');
  await desk.page.waitFor(() => document.querySelector('[data-rule-row="r1"]')?.dataset.ruleStatus === "off", { what: "the rule off" });
  assert.deepEqual((await desk.requests("/api/rules/enable")).at(-1).body, { id: "r1", enabled: false });
  await desk.press("^Off$", '[data-rule-row="r1"]');
  await desk.run(2);
  await desk.page.waitFor(() => document.querySelector('[data-rule-row="r1"]')?.dataset.ruleStatus === "armed", { what: "the rule on again" });
  // the editor opens with what the rule holds
  await desk.press("^Edit$", '[data-rule-row="r1"]');
  assert.equal(await desk.page.evaluate(() => document.querySelector('[data-rule-editor] input[aria-label="Rule name"]').value), "Keep me");
  assert.equal(await desk.page.evaluate(() => document.querySelector('[data-rule-editor] input[aria-label="Market the rule watches"]').value), "BTC");
  await desk.press("^Cancel$", "[data-rule-editor]");
  await desk.press("^Remove$", '[data-rule-row="r1"]');
  assert.match(await desk.text('[role="dialog"]'), /Remove the rule Keep me\?/);
  await desk.press("^Remove$", '[role="dialog"]');
  await desk.page.waitFor(() => document.querySelectorAll("[data-rule-row]").length === 0, { what: "the rule gone" });
  assert.deepEqual((await desk.requests("/api/rules/remove")).at(-1).body, { id: "r1" });
});

// NEWS

test("the NEWS tab says how to turn it on, then that the webhook is off and how a sender signs, then lists headlines when the webhook is on", { skip }, async () => {
  await desk.open({});
  await desk.bottomTab("^News");
  // the desk while the read-only market feeds are off
  await mangle('return message.t === "state" ? { ...message, news: { allowed: false, webhook: { path: "/api/hook/v1/news", enabled: false }, items: [] } } : message;');
  await desk.run(4);
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-news-tab]").dataset.newsMode), "off");
  assert.match(await desk.text("[data-news-tab]"), /News is off.*Turn on Enable Read-Only Market Feeds in Setup, Feeds & MCP/);
  assert.ok(!(await desk.exists("[data-news-test]")), "no test button while it is off");
  await desk.probe("news off");
  // the flag, the webhook off: where to switch it on, and how a sender signs
  await unmangle();
  await desk.run(4);
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-news-tab]").dataset.newsMode), "no-webhook");
  assert.match(await desk.text("[data-news-webhook-off]"), /Webhook off\. The webhook is off\. Switch it on in Setup, Feeds & MCP \(Advanced\)/);
  const signing = await desk.text("[data-news-signing]");
  assert.match(signing, /X-Kerf-Timestamp/);
  assert.match(signing, /X-Kerf-Signature: v1=<hex HMAC-SHA256\(secret, "<timestamp>\.<raw body>"\)>/);
  assert.match(signing, /"headline"/);
  assert.match(await desk.text("[data-news-empty]"), /No headline yet Put in a test headline above\./);
  // the webhook on: headlines come from senders, no signing block
  await mangle('return message.t === "state" ? { ...message, news: { ...message.news, webhook: { path: "/api/hook/v1/news", enabled: true } } } : message;');
  await desk.run(4);
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-news-tab]").dataset.newsMode), "on");
  assert.ok(!(await desk.exists("[data-news-signing]")));
  assert.match(await desk.text("[data-news-empty]"), /Senders post to \/api\/hook\/v1\/news\./);
  await unmangle();
});

test("a test headline is a row with the markets it names and the rules it fired; a coin chip selects the market; Buy and Sell open the Smart Maker form on it and send nothing", { skip }, async () => {
  for (const [width, height] of VIEWPORTS) {
    const at = `${width}x${height}`;
    await desk.open({ width, height });
    await desk.post("/api/rules/save", { rule: rule({ name: "ETF watch", coin: "BTC", triggers: [{ kind: "news", keywords: ["etf"], window_s: 60 }], actions: [{ kind: "alert" }], max_notional_usd: null, live: false }) });
    await desk.bottomTab("^News");
    // a headline with nothing in it is not sent
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-news-send]").closest("button").getAttribute("aria-disabled")), "true", `${at}: no headline, no send`);
    await desk.typeInto('[data-news-test] input[aria-label="A headline to put in as a test"]', "Spot Bitcoin ETF sees record inflow, ETH follows");
    await desk.press("^Send test$", "[data-news-test]");
    await desk.page.waitFor(() => document.querySelectorAll("[data-news-item]").length === 1, { what: "the row" });
    await desk.run(4);
    assert.deepEqual(await desk.page.evaluate(() => [...document.querySelectorAll("[data-news-item] [data-news-coin]")].map((el) => el.dataset.newsCoin)), ["BTC", "ETH"], `${at}: the markets it names`);
    assert.deepEqual(await desk.page.evaluate(() => [...document.querySelectorAll("[data-news-item] [data-news-matched]")].map((el) => el.dataset.newsMatched)), ["r1"], `${at}: the rule it matched`);
    assert.match(await desk.text("[data-news-item]"), /^(now|\d+ s ago) test Spot Bitcoin ETF sees record inflow, ETH follows BTC ETH ETF watch Buy Sell$/i, `${at}: the row`);
    assert.match(await desk.text("[data-rules-tab]") || "", /^$/, `${at}: the rules tab is not on screen`);
    await desk.probe(`${at} · news`);
    // the headline fired the rule that listens for it
    await desk.bottomTab("^Rules");
    assert.match(await desk.text("[data-fire-row]"), /ETF watch\s*paper BTC news: Spot Bitcoin ETF/, `${at}: it fired`);
    await desk.bottomTab("^News");
    // a coin chip selects its market
    await desk.clearRequests();
    await desk.dismissToasts();
    await desk.press("^ETH$", "[data-news-item]");
    await desk.run(2);
    assert.deepEqual((await desk.requests("/api/select")).map((r) => r.body), [{ coin: "ETH" }], `${at}: the chip selects`);
    assert.equal((await desk.state()).selected.coin, "ETH");
    // Buy opens the form on the selected market, which the headline names; nothing is sent
    await desk.clearRequests();
    await desk.dismissToasts();
    await desk.press("^Buy$", "[data-news-item]");
    await desk.page.waitFor(() => document.querySelector('nav[aria-label="Main tabs"] [aria-selected="true"]')?.textContent.includes("Smart Maker"), { what: `the Smart Maker tab at ${at}` });
    assert.equal(await desk.page.evaluate(() => document.querySelector('[data-bottom-panel] [aria-selected="true"]').textContent.includes("News")), true, `${at}: the news stay where they are`);
    assert.match(await desk.text("main"), /ORDER ENTRY\s*ETH/i, `${at}: the form is on ETH`);
    assert.equal(await desk.page.evaluate(() => [...document.querySelectorAll("main button[aria-pressed]")].find((b) => /Buy \/ Long/i.test(b.textContent))?.getAttribute("aria-pressed")), "true", `${at}: on the buy side`);
    for (const route of ["/api/chase/start", "/api/oneclick/order", "/api/ladder/start"]) assert.equal((await desk.requests(route)).length, 0, `${at}: Buy sends no order (${route})`);
    assert.equal((await desk.state()).chases.length, 0);
    await desk.probe(`${at} · the form opened from a headline`);
  }
});

// PERP PULSE

test("the PERP PULSE card: a row a venue with its basis, funding, open interest and state, the aggregate under them, simulated (the bar's chip says so), at three sizes", { skip }, async () => {
  for (const [width, height] of VIEWPORTS) {
    const at = `${width}x${height}`;
    // the card is folded to one line by default (v1.2.0): this test is about the open card, which is what the person opened
    await desk.open({ width, height, coin: "BTC", prefs: { "kerf.perpPulse": "open" } });
    await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
    if (height < 760) {
      // v1.2.1: a window this short (1280x720) gives the card's room to the chart on the classic page, opened or not;
      // the card is whole again from 1366x768 up, and as a panel of a workspace at any size
      await desk.page.waitFor(() => Boolean(document.querySelector("[data-center-column]")), { what: "the classic page's centre column" });
      await desk.run(4);
      assert.equal(await desk.exists("[data-perp-pulse]"), false, `${at}: no Perp Pulse card in a short window`);
      const pane = await desk.page.evaluate(() => Number(document.querySelector("[data-classic-chart]")?.getBoundingClientRect().height ?? 0));
      assert.ok(pane >= 300, `${at}: the chart card has the room instead: ${pane}px`);
      await desk.probe(`${at} · no pulse card`);
      continue;
    }
    await desk.page.waitFor(() => Boolean(document.querySelector('[data-perp-pulse][data-pulse-mode="on"]')), { what: "the card" });
    assert.deepEqual(await desk.page.evaluate(() => [...document.querySelectorAll("[data-pulse-venue]")].map((el) => [el.dataset.pulseVenue, el.dataset.state])), [["Hyperliquid", "live"], ["Binance", "live"], ["Bybit", "live"], ["OKX", "live"], ["Coinbase", "live"]], `${at}: the five venues`);
    // v1.2.3: the sandbox says it is one in the bar's chip only; the card's own label marks simulated venues on a desk that is not the sandbox (tests/v123-fix-visual.test.mjs)
    assert.equal(await desk.exists("[data-pulse-simulated]"), false, `${at}: no label of its own in the sandbox`);
    assert.match(await desk.text("[data-perp-pulse] .panel-hd"), /^Perp pulse · BTC Read-only, no key/, `${at}: the title and the note`);
    const binance = await desk.text('[data-pulse-venue="Binance"]');
    assert.match(binance, /^Binance [\d,]+\.\d [+-]\d\.\d [+-]\d\.\d{3} \$[\d.]+[BM] \$[\d.]+[BM] live$/, `${at}: price, basis, funding, OI, volume, state (${binance})`);
    assert.match(await desk.text('[data-pulse-venue="Hyperliquid"]'), /^Hyperliquid [\d,]+\.\d ref /, `${at}: Hyperliquid is the reference`);
    assert.match(await desk.text('[data-pulse-venue="Coinbase"]'), /^Coinbase\s*spot [\d,]+\.\d [+-]\d\.\d - - \$[\d.]+[BM] live$/, `${at}: a spot venue has no funding and no open interest`);
    assert.match(await desk.page.evaluate(() => document.querySelector('[data-pulse-venue="Binance"] td:nth-child(4)').title), /^\+?-?[\d.]+% a year · settled every 8 h; shown as bps per hour; next in /, `${at}: the yearly rate on hover`);
    assert.deepEqual(await desk.page.evaluate(() => [...document.querySelectorAll("[data-aggregate]")].map((el) => el.dataset.aggregate)), ["premium", "funding", "oi", "share", "live"], `${at}: the aggregate`);
    assert.match(await desk.text('[data-aggregate="live"]'), /Venues live 5/);
    assert.match(await desk.text('[data-aggregate="premium"]'), /^HL vs median [+-]\d\.\d+ bps$/);
    await desk.probe(`${at} · pulse`);
  }
});

test("the PERP PULSE card without the start flag is one line; a venue that is blocked or absent says why on hover; a market with no perps says so", { skip }, async () => {
  await desk.open({ coin: "BTC", prefs: { "kerf.perpPulse": "open" } });
  await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-perp-pulse]")), { what: "the card" });
  await mangle('return message.t === "state" ? { ...message, pulse: { allowed: false } } : message;');
  await desk.run(4);
  // (v1.2.3, C-4: one short line and a control; the long sentence is the control's tooltip, tests/v123-design-rows.test.mjs)
  assert.equal(await desk.text('[data-perp-pulse]'), "Perp pulse Compare with other venues Turn on");
  assert.equal(await desk.count("[data-pulse-venue]"), 0);
  await desk.probe("pulse off");
  await mangle(`if (message.t !== "state" || !message.pulse || !message.pulse.venues) return message;
    const venues = message.pulse.venues.map((v) => v.venue === "Binance" ? { ...v, state: "blocked", reason: "the venue refuses this region", mid: null, basis_bps: null, funding_1h_bps: null, oi_usd: null, volume_24h_usd: null, host: "data-stream.binance.vision" } : v.venue === "OKX" ? { ...v, state: "down", reason: "the socket closed" } : v);
    return { ...message, pulse: { ...message.pulse, venues } };`);
  await unmangle();
  // the real thing: a blocked and a down venue, through the answer of the state
  await mangle(`if (message.t !== "state") return message;
    const p = message.pulse;
    if (!p || !p.allowed) return message;
    return { ...message, pulse: { ...p, venues: p.venues.map((v) => v.venue === "Binance" ? { ...v, state: "blocked", reason: "the venue refuses this region", mid: null, basis_bps: null, funding_1h_bps: null, oi_usd: null, volume_24h_usd: null } : v.venue === "OKX" ? { ...v, state: "down", reason: "the socket closed" } : v) } };`);
  await desk.run(4);
  const states = await desk.page.evaluate(() => [...document.querySelectorAll("[data-pulse-venue]")].map((el) => [el.dataset.pulseVenue, el.dataset.state, el.querySelector("[data-pulse-state]").title.split("\n")[0]]));
  assert.deepEqual(states.filter(([venue]) => venue === "Binance" || venue === "OKX"), [["Binance", "blocked", "Binance: blocked - the venue refuses this region"], ["OKX", "down", "OKX: down - the socket closed"]]);
  assert.match(await desk.text('[data-pulse-venue="Binance"]'), /^Binance - - - - - blocked$/, "no number is made up for a venue without a quote");
  await desk.probe("blocked and down");
  await unmangle();
  // a HIP-3 market: the reason, and the other venues absent
  const hip3 = await desk.page.evaluate(() => [...window.__KERF_SANDBOX__.desk().byCoin.values()].find((m) => m.hip3 && !m.spot).coin);
  await desk.post("/api/select", { coin: hip3 });
  await desk.run(6);
  assert.match(await desk.text("[data-pulse-none]"), /^HIP-3 market: Binance, Bybit and OKX list no perpetual for it$/);
  assert.deepEqual(await desk.page.evaluate(() => [...document.querySelectorAll("[data-pulse-venue]")].slice(1).map((el) => el.dataset.state)), ["absent", "absent", "absent", "absent"]);
  await desk.probe("a market with no perps");
});
