// The Execution Leak Audit's logic (src/tca.ts): the one sentence and its plain phrase for each key,
// the advice of the block that is the main leak, dollars / bps / dashes / gains on screen, the bars on
// one scale, the cards and what the page makes of an answer that has holes. Pure functions: no DOM.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  LEAK_ADVICE,
  LEAK_PHRASE,
  TCA_NOTES,
  barFraction,
  barScale,
  captionOf,
  costBps,
  costMoney,
  costTone,
  impactOf,
  isLeakKey,
  leakBps,
  leakMoney,
  leakSentence,
  measuredText,
  pctText,
  rangePhrase,
  readTca,
  scaleCosts,
  signedMoney,
  tcaCards,
  tcaUrl,
  verdictOf,
} from "../src/tca.ts";

/** The contract's own example (CONTRACT-A.md, section 3). */
function contractAnswer(patch = {}) {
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
const view = (patch) => readTca(contractAnswer(patch));
const row = (card, id) => card.rows.find((r) => r.id === id);

// the sentence

test("the sentence names the main leak the way the brief writes it", () => {
  assert.equal(leakSentence(view()), "Main leak this session: adverse selection after maker fills, $9.40 (1.04 bps)");
});

test("each key has its own plain phrase, and the sentence is built from main_leak", () => {
  assert.deepEqual(Object.keys(LEAK_PHRASE).sort(), ["adverse", "fees", "funding", "slippage", "stop_overrun"]);
  const cases = {
    fees: ["trading fees", 31.2, 2.5],
    adverse: ["adverse selection after maker fills", 9.4, 1.04],
    funding: ["funding payments", 2.3, 0.18],
    slippage: ["slippage on taker fills", 5.5, 1.57],
    stop_overrun: ["stops filling beyond their trigger", 4, 3.2],
  };
  for (const [key, [phrase, usd, bps]] of Object.entries(cases)) {
    assert.equal(LEAK_PHRASE[key], phrase, key);
    const text = leakSentence(view({ main_leak: { key, usd, bps } }));
    assert.equal(text, `Main leak this session: ${phrase}, $${usd.toFixed(2)} (${bps.toFixed(2)} bps)`, key);
    assert.ok(!/\bundefined\b|\bnull\b|NaN/.test(text), key);
  }
});

test("a calm sentence when nothing leaks, and 'Not enough fills yet' when there are no fills", () => {
  assert.equal(leakSentence(view({ main_leak: { key: "none", usd: null, bps: null } })), "No measurable leak this session");
  assert.equal(leakSentence(view({ main_leak: { key: "none", usd: 0, bps: 0 } })), "No measurable leak this session");
  assert.equal(leakSentence(view({ fills: 0, main_leak: { key: "none", usd: null, bps: null } })), "Not enough fills yet");
  // no fills wins over a leak the core still names
  assert.equal(leakSentence(view({ fills: 0 })), "Not enough fills yet");
  // nothing read yet
  assert.equal(leakSentence(null), "Not enough fills yet");
  assert.equal(leakSentence(undefined), "Not enough fills yet");
  assert.equal(verdictOf(view({ fills: 0 })).kind, "none-yet");
  assert.equal(verdictOf(view({ main_leak: { key: "none", usd: null, bps: null } })).kind, "clean");
  assert.equal(verdictOf(view()).kind, "leak");
});

test("the sentence says which range it is about", () => {
  assert.equal(rangePhrase("session"), "this session");
  assert.equal(rangePhrase("7d"), "in the last 7 days");
  assert.equal(rangePhrase("30d"), "in the last 30 days");
  assert.equal(rangePhrase("all"), "over all recorded fills");
  assert.equal(leakSentence(view({ range: "7d" })), "Main leak in the last 7 days: adverse selection after maker fills, $9.40 (1.04 bps)");
  assert.equal(leakSentence(view({ range: "all", main_leak: { key: "none", usd: null, bps: null } })), "No measurable leak over all recorded fills");
  // a range the page does not know is read as the session
  assert.equal(view({ range: "week" }).range, "session");
});

test("a missing number is left out of the sentence, a key from a newer core still gets one", () => {
  assert.equal(leakSentence(view({ main_leak: { key: "fees", usd: 31.2, bps: null } })), "Main leak this session: trading fees, $31.20");
  assert.equal(leakSentence(view({ main_leak: { key: "fees", usd: null, bps: null } })), "Main leak this session: trading fees");
  const odd = verdictOf(view({ main_leak: { key: "latency", usd: 1.5, bps: 0.2 } }));
  assert.equal(odd.kind, "leak");
  assert.equal(odd.text, "Main leak this session: an execution cost, $1.50 (0.20 bps)");
  assert.equal(isLeakKey("latency"), false);
  assert.equal(isLeakKey("adverse"), true);
  assert.equal(isLeakKey("none"), false);
  // inherited names of an object are not keys
  assert.equal(isLeakKey("toString"), false);
});

test("the pieces of the sentence join into its text", () => {
  const v = verdictOf(view());
  assert.equal(v.lead, "Main leak this session: ");
  assert.equal(v.phrase, "adverse selection after maker fills");
  assert.equal(v.amount, "$9.40 (1.04 bps)");
  assert.equal(`${v.lead}${v.phrase}, ${v.amount}`, v.text);
});

test("the size of a leak has no sign, however the core signed it", () => {
  assert.equal(leakMoney(9.4), "$9.40");
  assert.equal(leakMoney(-9.4), "$9.40");
  assert.equal(leakMoney(0.0123), "$0.0123");
  assert.equal(leakMoney(12345.6), "$12,346");
  assert.equal(leakBps(1.04), "1.04 bps");
  assert.equal(leakBps(-1.044), "1.04 bps");
  assert.equal(leakBps(0), "0.00 bps");
});

// advice

test("each block has one line of advice that is a pointer, never a promise", () => {
  assert.deepEqual(Object.keys(LEAK_ADVICE).sort(), Object.keys(LEAK_PHRASE).sort());
  assert.match(LEAK_ADVICE.adverse, /Anti-Snipe/);
  assert.match(LEAK_ADVICE.adverse, /wider offset/);
  assert.match(LEAK_ADVICE.fees, /Smart Maker/);
  assert.match(LEAK_ADVICE.stop_overrun, /stop-limit/);
  for (const [key, text] of Object.entries(LEAK_ADVICE)) {
    assert.ok(!text.includes("\n"), `${key} is one line`);
    assert.ok(text.length < 130, `${key} is short`);
    assert.ok(!/\b(guarantee|will (save|fix|cut|stop|remove)|always|never loses|eliminate)\b/i.test(text), `${key} promises nothing`);
    assert.ok(!/->|[<>]/.test(text), `${key} keeps JSX-safe characters`);
  }
});

test("only the block that holds the main leak carries advice, and exactly one does", () => {
  for (const [key, card] of [["fees", "fees"], ["adverse", "adverse"], ["funding", "funding"], ["slippage", "slippage"], ["stop_overrun", "slippage"]]) {
    const cards = tcaCards(view({ main_leak: { key, usd: 1, bps: 1 } }));
    const withAdvice = cards.filter((c) => c.advice !== null);
    assert.equal(withAdvice.length, 1, key);
    assert.equal(withAdvice[0].key, card, key);
    assert.equal(withAdvice[0].advice, LEAK_ADVICE[key]);
    assert.equal(cards.filter((c) => c.main).length, 1);
    assert.equal(cards.find((c) => c.main).key, card);
  }
  for (const none of [{ key: "none", usd: null, bps: null }, { key: "latency", usd: 1, bps: 1 }]) {
    const cards = tcaCards(view({ main_leak: none }));
    assert.equal(cards.filter((c) => c.advice !== null).length, 0);
    assert.equal(cards.filter((c) => c.main).length, 0);
  }
});

// numbers on screen

test("dollars and bps read as profit and loss: a cost is a minus, a gain is a plus", () => {
  assert.equal(costMoney(9.4), "-$9.40");
  assert.equal(costMoney(-1.2), "+$1.20");
  assert.equal(costMoney(0), "$0.00");
  assert.equal(costMoney(0.00001), "$0.00");
  assert.equal(costMoney(0.10), "-$0.10");
  assert.equal(costMoney(0.0999), "-$0.0999");
  assert.equal(costMoney(0.0412), "-$0.0412");
  assert.equal(costMoney(-0.0412), "+$0.0412");
  assert.equal(costMoney(1234.5), "-$1,234.50");
  assert.equal(costBps(1.04), "-1.04 bps");
  assert.equal(costBps(-0.3), "+0.30 bps");
  assert.equal(costBps(0), "0.00 bps");
  assert.equal(costBps(0.001), "0.00 bps");
  assert.equal(signedMoney(27), "+$27.00");
  assert.equal(signedMoney(-3), "-$3.00");
  assert.equal(impactOf(9.4), -9.4);
  assert.equal(impactOf(-1.2), 1.2);
  assert.equal(Object.is(impactOf(0), 0), true);
});

test("a number the core could not give is a dash, never a zero", () => {
  for (const bad of [null, undefined, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(costMoney(bad), "—");
    assert.equal(costBps(bad), "—");
    assert.equal(signedMoney(bad), "—");
    assert.equal(impactOf(bad), null);
    assert.equal(costTone(bad), "none");
    assert.equal(pctText(bad), "—");
  }
  assert.equal(pctText(72), "72.0%");
  assert.equal(measuredText(26, 30), "26 of 30 fills");
  assert.equal(measuredText(1, 1), "1 of 1 fill");
});

test("a cost is red only when it is a loss, green when it is a gain", () => {
  assert.equal(costTone(9.4), "neg");
  assert.equal(costTone(-1.2), "pos");
  assert.equal(costTone(0), "flat");
  assert.equal(costTone(0.00001), "flat");
  assert.equal(costTone(null), "none");
});

// the bars

test("the bars share one scale: the biggest cost is a full bar", () => {
  assert.equal(barScale([31.2, 9.4, 2.3, 5.5, 4]), 31.2);
  assert.equal(barScale([null, undefined, Number.NaN]), 0);
  assert.equal(barScale([]), 0);
  // a gain counts by its size
  assert.equal(barScale([2, -5, null]), 5);
  assert.equal(barFraction(31.2, 31.2), 1);
  assert.ok(Math.abs(barFraction(9.4, 31.2) - 9.4 / 31.2) < 1e-12);
  assert.equal(barFraction(-5, 5), 1);
  assert.equal(barFraction(0, 31.2), 0);
  assert.equal(barFraction(null, 31.2), 0);
  assert.equal(barFraction(5, 0), 0);
  // nothing bigger than a full bar, and a cost that is not zero keeps a sliver
  assert.equal(barFraction(50, 31.2), 1);
  assert.equal(barFraction(0.0001, 31.2), 0.02);
});

test("the cost rows of the four cards sit on the same scale; the biggest cost has the longest bar", () => {
  const cards = tcaCards(view());
  const bars = cards.flatMap((card) => card.rows.filter((r) => r.bar).map((r) => [r.id, r.bar.fraction]));
  assert.deepEqual(bars.map(([id]) => id), ["fees_paid", "adverse_30s", "funding_net", "slippage", "stop_overrun"]);
  const byId = Object.fromEntries(bars);
  assert.equal(byId.fees_paid, 1);
  assert.ok(Math.abs(byId.adverse_30s - 9.4 / 31.2) < 1e-12);
  assert.ok(Math.abs(byId.funding_net - 2.3 / 31.2) < 1e-12);
  assert.ok(Math.abs(byId.slippage - 5.5 / 31.2) < 1e-12);
  assert.ok(Math.abs(byId.stop_overrun - 4 / 31.2) < 1e-12);
  assert.deepEqual(scaleCosts(view()), [31.2, 9.4, 2.3, 5.5, 4]);
});

test("a gain has a green bar, a loss a red one, and a gain is measured by its size", () => {
  const cards = tcaCards(view({ funding: { net_usd: 12, paid_usd: 0, received_usd: 12, cost_bps: -0.9 }, main_leak: { key: "fees", usd: 31.2, bps: 2.5 } }));
  const funding = row(cards[2], "funding_net");
  assert.equal(funding.bar.tone, "pos");
  assert.equal(funding.value, "+$12.00");
  assert.equal(funding.bps, "+0.90 bps");
  assert.equal(funding.tone, "pos");
  assert.ok(Math.abs(funding.bar.fraction - 12 / 31.2) < 1e-12);
  assert.equal(row(cards[0], "fees_paid").bar.tone, "neg");
});

// the cards

test("four cards in the order of the brief, each with its rows", () => {
  const cards = tcaCards(view());
  assert.deepEqual(cards.map((c) => c.key), ["fees", "adverse", "funding", "slippage"]);
  // the jargon of a title has a few plain words under it, short enough for one line of a narrow card
  for (const card of cards) assert.ok(card.gist.length >= 20 && card.gist.length <= 40, `${card.key}: "${card.gist}"`);
  assert.match(cards[1].gist, /Sniper cost/);
  assert.deepEqual(cards.map((c) => c.title), ["Maker vs taker fees", "Adverse selection", "Funding impact", "Slippage & stop overrun"]);
  assert.deepEqual(cards.map((c) => c.rows.map((r) => r.id)), [
    ["fees_paid", "maker_share", "maker_saved", "vip_saved"],
    ["adverse_30s", "adverse_5s", "adverse_measured"],
    ["funding_net", "funding_paid", "funding_received"],
    ["slippage", "stop_overrun"],
  ]);
});

test("the contract's example comes out in dollars and bps", () => {
  const [fees, adverse, funding, slippage] = tcaCards(view());
  assert.deepEqual([row(fees, "fees_paid").value, row(fees, "fees_paid").bps], ["-$31.20", "-2.50 bps"]);
  assert.equal(row(fees, "maker_share").value, "72.0%");
  assert.equal(row(fees, "maker_saved").value, "+$27.00");
  assert.equal(row(fees, "maker_saved").tone, "pos");
  assert.equal(row(fees, "vip_saved").value, "+$3.10");
  // v1.2.0: the row is named by what it is. KERF's fee at the Standard tier less the fee charged is the tier's discount and also the emergency
  // closes that carry no KERF fee: an account on the Standard tier read "Saved by VIP tier" after a FLATTEN ALL
  assert.equal(row(fees, "vip_saved").label, "KERF fee saved");
  assert.match(row(fees, "vip_saved").hint, /the discount of your VIP tier, and the closes that carry no KERF fee \(FLATTEN ALL/);
  assert.ok(!/VIP tier saved|Saved by VIP/i.test(JSON.stringify(tcaCards(view()))), "no text says a VIP tier saved it");
  assert.deepEqual([row(adverse, "adverse_30s").value, row(adverse, "adverse_30s").bps], ["-$9.40", "-1.04 bps"]);
  assert.equal(row(adverse, "adverse_5s").value, "-$6.10 · -0.68 bps");
  assert.equal(row(adverse, "adverse_measured").value, "26 of 30 fills");
  assert.match(row(adverse, "adverse_measured").hint, /28 of 30 fills/);
  assert.deepEqual([row(funding, "funding_net").value, row(funding, "funding_net").bps], ["-$2.30", "-0.18 bps"]);
  assert.equal(row(funding, "funding_paid").value, "-$3.00");
  assert.equal(row(funding, "funding_paid").tone, "neg");
  assert.equal(row(funding, "funding_received").value, "+$0.70");
  assert.equal(row(funding, "funding_received").tone, "pos");
  assert.deepEqual([row(slippage, "slippage").value, row(slippage, "slippage").bps], ["-$5.50", "-1.57 bps"]);
  assert.deepEqual([row(slippage, "stop_overrun").value, row(slippage, "stop_overrun").bps], ["-$4.00", "-3.20 bps"]);
  assert.equal(slippage.caption, "12 taker fills · 3 stops");
  assert.equal(fees.caption, "all taker $58.20");
  assert.match(fees.captionHint, /all taker fills at the Standard tier would have paid \$58\.20/);
});

test("the fee tier, when the page knows it, is named in the first card", () => {
  const [standard] = tcaCards(view(), "standard");
  assert.equal(standard.caption, "Standard tier · all taker $58.20");
  assert.match(standard.captionHint, /on the Standard tier/);
  assert.equal(tcaCards(view(), "pro")[0].caption, "Pro VIP tier · all taker $58.20");
  assert.equal(tcaCards(view(), "desk")[0].caption, "Desk VIP tier · all taker $58.20");
  // no tier (the page has not read it): the same without it
  assert.equal(tcaCards(view(), null)[0].caption, "all taker $58.20");
  // neither tier nor reference: no caption
  const bare = tcaCards(view({ fees: { ...contractAnswer().fees, taker_only_usd: null } }), null)[0];
  assert.equal(bare.caption, null);
  assert.equal(bare.captionHint, null);
});

test("a savings row can read as a loss too (the exchange charged more than the reference)", () => {
  const fees = tcaCards(view({ fees: { ...contractAnswer().fees, maker_saved_usd: -0.5 } }))[0];
  assert.equal(row(fees, "maker_saved").value, "-$0.50");
  assert.equal(row(fees, "maker_saved").tone, "neg");
});

test("numbers the journal lacks show as dashes with a 'not recorded' hint, and carry no bar", () => {
  const nulls = view({
    adverse: { maker_fills: 30, measured_5s: 0, measured_30s: 0, cost_5s_usd: null, cost_5s_bps: null, cost_30s_usd: null, cost_30s_bps: null },
    slippage: { taker_fills: 0, slippage_usd: null, slippage_bps: null, stops: 0, stop_overrun_usd: null, stop_overrun_bps: null },
    fees: { ...contractAnswer().fees, vip_saved_usd: null, maker_pct: null },
    funding: { net_usd: null, paid_usd: null, received_usd: null, cost_bps: null },
    main_leak: { key: "fees", usd: 31.2, bps: 2.5 },
  });
  const [fees, adverse, funding, slippage] = tcaCards(nulls);
  for (const missing of [row(adverse, "adverse_30s"), row(adverse, "adverse_5s"), row(slippage, "slippage"), row(slippage, "stop_overrun"), row(funding, "funding_net"), row(funding, "funding_paid"), row(funding, "funding_received"), row(fees, "vip_saved"), row(fees, "maker_share")]) {
    assert.equal(missing.missing, true, missing.id);
    assert.equal(missing.value, "—", missing.id);
    assert.equal(missing.bar, null, missing.id);
    assert.match(missing.hint, /Not recorded/, missing.id);
    assert.equal(missing.tone, "none", missing.id);
  }
  // a row that is there is not marked
  assert.equal(row(fees, "fees_paid").missing, false);
  assert.doesNotMatch(row(fees, "fees_paid").hint, /Not recorded/);
  // the measured count is real: 0 of 30
  assert.equal(row(adverse, "adverse_measured").value, "0 of 30 fills");
  // the bars that remain still sit on the scale of what is known
  assert.equal(row(fees, "fees_paid").bar.fraction, 1);
});

test("no maker fills: nothing to measure, shown as a dash", () => {
  const adverse = tcaCards(view({ adverse: { maker_fills: 0, measured_5s: 0, measured_30s: 0, cost_5s_usd: null, cost_5s_bps: null, cost_30s_usd: null, cost_30s_bps: null } }))[1];
  const measured = row(adverse, "adverse_measured");
  assert.equal(measured.value, "—");
  assert.equal(measured.missing, true);
});

test("a gain in adverse selection (the price went our way) is green and never a leak by itself", () => {
  const cards = tcaCards(view({ adverse: { maker_fills: 4, measured_5s: 4, measured_30s: 4, cost_5s_usd: -0.4, cost_5s_bps: -0.2, cost_30s_usd: -1.1, cost_30s_bps: -0.6 }, main_leak: { key: "fees", usd: 31.2, bps: 2.5 } }));
  const adverse = cards[1];
  assert.equal(row(adverse, "adverse_30s").value, "+$1.10");
  assert.equal(row(adverse, "adverse_30s").tone, "pos");
  assert.equal(row(adverse, "adverse_30s").bar.tone, "pos");
  assert.equal(row(adverse, "adverse_5s").tone, "pos");
  assert.equal(adverse.main, false);
});

test("every row says what its number is, and the notes explain how each is made", () => {
  for (const card of tcaCards(view())) {
    assert.ok(card.question.length > 20, card.key);
    for (const r of card.rows) {
      assert.ok(r.hint.length > 15, r.id);
      assert.ok(r.label.length > 2, r.id);
    }
  }
  const titles = TCA_NOTES.map((n) => n.title);
  for (const needed of ["Fees", "Adverse selection", "Funding", "Slippage", "Stop overrun", "Main leak", "Reading the colours"]) assert.ok(titles.includes(needed), needed);
  for (const note of TCA_NOTES) {
    assert.ok(note.text.length > 40, note.title);
    assert.ok(!/->|[<>]/.test(note.text), `${note.title} keeps JSX-safe characters`);
  }
});

// the range

test("the audit follows the tab's range words", () => {
  for (const range of ["session", "7d", "30d", "all"]) assert.equal(tcaUrl(range), `/api/analytics/tca?range=${range}`);
  assert.equal(captionOf(view(), "session"), "This session · 42 fills · $125,000 traded");
  assert.equal(captionOf(view({ fills: 1, volume_usd: 12.5 }), "7d"), "Last 7 days · 1 fill · $12.50 traded");
  assert.equal(captionOf(view({ volume_usd: null }), "30d"), "Last 30 days · 42 fills");
  assert.equal(captionOf(null, "all"), "All time");
});

// reading the answer

test("the answer is read as it is: numbers stay numbers, holes become null", () => {
  const v = view();
  assert.equal(v.fills, 42);
  assert.equal(v.volume_usd, 125000);
  assert.equal(v.fees.paid_usd, 31.2);
  assert.equal(v.adverse.measured_30s, 26);
  assert.equal(v.funding.net_usd, -2.3);
  assert.equal(v.slippage.stop_overrun_bps, 3.2);
  assert.deepEqual(v.main_leak, { key: "adverse", usd: 9.4, bps: 1.04 });
});

test("an answer with missing blocks, wrong types or no numbers does not break the page", () => {
  assert.equal(readTca(null), null);
  assert.equal(readTca(undefined), null);
  assert.equal(readTca("x"), null);
  assert.equal(readTca([]), null);
  const empty = readTca({});
  assert.equal(empty.fills, 0);
  assert.equal(empty.fees.paid_usd, null);
  assert.equal(empty.adverse.maker_fills, 0);
  assert.equal(empty.adverse.cost_30s_usd, null);
  assert.equal(empty.slippage.stops, 0);
  assert.deepEqual(empty.main_leak, { key: "none", usd: null, bps: null });
  assert.equal(leakSentence(empty), "Not enough fills yet");
  const weird = readTca({ fills: "many", volume_usd: "1", fees: { paid_usd: Number.NaN, maker_pct: Infinity, paid_bps: "2" }, adverse: [], funding: 4, slippage: null, main_leak: { key: 5, usd: "x" } });
  assert.equal(weird.fills, 0);
  assert.equal(weird.volume_usd, null);
  assert.equal(weird.fees.paid_usd, null);
  assert.equal(weird.fees.maker_pct, null);
  assert.equal(weird.fees.paid_bps, null);
  assert.equal(weird.adverse.cost_30s_usd, null);
  assert.equal(weird.funding.net_usd, null);
  assert.equal(weird.main_leak.key, "none");
  // counts are whole and never negative
  assert.equal(readTca({ fills: 3.9 }).fills, 3);
  assert.equal(readTca({ fills: -2 }).fills, 0);
  // and the cards of such an answer are all there, with dashes
  const cards = tcaCards({ ...empty, fills: 5 });
  assert.equal(cards.length, 4);
  for (const card of cards) for (const r of card.rows) assert.ok(!/NaN|undefined|Infinity/.test(`${r.value} ${r.bps} ${r.hint}`), r.id);
});
