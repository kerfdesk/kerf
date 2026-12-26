// v1.2.3: the Agent Scorecard's logic, on its own (no DOM): reading the core's answer, the order of the rows, every figure as text with its tone and
// the reason a number is missing, the sandbox's port of the core's maths on its fake history, and the one rule that an agent reads only its own row.
// The page that draws it is in v123-agent-scorecard-visual.test.mjs.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ATTRIBUTION_LINE,
  DEFAULT_SORT,
  EMPTY_HINT,
  EMPTY_TITLE,
  SHADOW_LINE,
  cardSections,
  costCell,
  decisionText,
  headline,
  markoutCell,
  modeLine,
  nextSort,
  parseMode,
  parseRange,
  plainCell,
  pnlCell,
  ratioText,
  readScorecard,
  scorecardUrl,
  shadowCoverage,
  sortRows,
  spreadText,
  storeLine,
  usdText,
} from "../src/agentScorecard.ts";
import { askedMode, askedRange, fakeHistorySize, simAgentScorecard, simScorecard } from "../src/demo/agentScorecard.ts";

const NOW = Date.UTC(2026, 11, 10, 12, 0, 0);
const host = (mode = "paper") => ({ now: () => NOW, mode: () => mode });

const horizon = (patch = {}) => ({ measured: 0, waiting: 0, unknown: 0, pnl_usd: null, bps: null, why: "nothing was rejected, expired or cancelled in this range", ...patch });
const measureOf = (patch = {}) => ({ n: 0, usd: null, bps: null, notional: 0, ...patch });
/** a row as the core sends it, with `patch` laid over the empty one */
const wire = (label, patch = {}) => ({
  key: label,
  label,
  source: "mcp",
  client: label.slice(4),
  first_ms: 1,
  last_ms: 2,
  counts: { proposed: 0, pending: 0, confirmed_desk: 0, confirmed_auto: 0, executed: 0, failed: 0, rejected: 0, expired: 0, cancelled: 0, refused_limits: 0 },
  confirm_ms: { n: 0, median_ms: null, p90_ms: null },
  reject_ms: { n: 0, median_ms: null, p90_ms: null },
  executed: {
    proposals: 0,
    with_fills: 0,
    size_usd: 0,
    filled_usd: 0,
    fill_ratio: null,
    volume_usd: 0,
    fees_usd: 0,
    builder_fee_usd: 0,
    realized_usd: null,
    pnl_usd: null,
    pnl_why: "nothing of an executed proposal has been filled yet",
    open: { proposals: 0, usd_at_entry: 0, mark_usd: null, closed_elsewhere_usd: 0, closed_by_own_exit_usd: 0, why: null },
    net_usd: null,
    markout_5s: measureOf(),
    markout_30s: measureOf(),
    slippage_vs_mid: measureOf(),
    slippage_vs_limit: measureOf(),
  },
  shadow: { all: { count: 0, h30s: horizon(), h5m: horizon() }, rejected: { count: 0, h30s: horizon(), h5m: horizon() } },
  ...patch,
});
const feedOf = (rows, patch = {}) => ({ mode: "paper", network: "mainnet", range: "7d", since_ms: 0, now_ms: NOW, truncated: false, store: { kept: 3, limit: 300, full: false, oldest_ms: 1 }, marks_available: true, rows, ...patch });
const read = (rows, patch) => readScorecard(feedOf(rows, patch));

test("the answer is read as it comes: a field the core leaves out is null or zero as its kind says, a missing number is never a zero", () => {
  assert.equal(readScorecard(null), null);
  assert.equal(readScorecard("x"), null);
  assert.equal(readScorecard({}), null, "a core of 1.2.2 has no card");
  assert.equal(readScorecard({ rows: "no" }), null);
  const bare = readScorecard({ rows: [{ label: "mcp:a" }, { label: "" }, { key: "k" }, 7, null] });
  assert.equal(bare.rows.length, 1, "a row with no name cannot be drawn");
  const row = bare.rows[0];
  assert.equal(row.executed.pnl_usd, null);
  assert.equal(row.executed.fill_ratio, null);
  assert.equal(row.executed.markout_5s.bps, null);
  assert.equal(row.counts.proposed, 0);
  assert.equal(row.executed.open.mark_usd, null);
  assert.equal(row.shadow.rejected.h30s.pnl_usd, null);
  assert.equal(bare.mode, "paper");
  assert.equal(bare.marks_available, true);
  // numbers that are not numbers are not numbers
  const odd = readScorecard({ rows: [{ label: "mcp:a", executed: { pnl_usd: "12", volume_usd: Number.NaN, fees_usd: Infinity, markout_5s: { bps: "1", usd: 2, n: 1, notional: 5 } } }] }).rows[0];
  assert.equal(odd.executed.pnl_usd, null);
  assert.equal(odd.executed.volume_usd, 0);
  assert.equal(odd.executed.fees_usd, 0);
  assert.equal(odd.executed.markout_5s.bps, null);
  assert.equal(odd.executed.markout_5s.usd, 2);
  // the agent's name is the agent's own text: invisible and control characters go, and it is cut
  const name = readScorecard({ rows: [{ label: `mcp:ev‮il\u0007${"x".repeat(80)}` }] }).rows[0].label;
  assert.ok(!/[‮\u0007]/.test(name) && name.length <= 48, name);
  assert.equal(parseRange("30d"), "7d");
  assert.equal(parseRange("session"), "session");
  assert.equal(parseMode("demo", "live"), "live");
  assert.equal(scorecardUrl("24h", "live"), "/api/proposals/scorecard?range=24h&mode=live");
});

test("the rows are ordered by the column asked for: a number nobody knows goes last whichever way the column turns", () => {
  const rows = read([
    wire("mcp:quiet", { counts: { ...wire("x").counts, proposed: 1 }, executed: { ...wire("x").executed, pnl_usd: 5, volume_usd: 50 } }),
    wire("mcp:busy", { counts: { ...wire("x").counts, proposed: 9 }, executed: { ...wire("x").executed, pnl_usd: -2, volume_usd: 900 } }),
    wire("mcp:blank", { counts: { ...wire("x").counts, proposed: 4 } }),
    wire("mcp:mid", { counts: { ...wire("x").counts, proposed: 4 }, executed: { ...wire("x").executed, pnl_usd: 1, volume_usd: 100 } }),
  ]).rows;
  const names = (sort) => sortRows(rows, sort).map((r) => r.label);
  assert.deepEqual(names(DEFAULT_SORT), ["mcp:busy", "mcp:blank", "mcp:mid", "mcp:quiet"], "the busiest first, ties by name");
  assert.deepEqual(names({ key: "proposed", dir: -1 }), ["mcp:quiet", "mcp:blank", "mcp:mid", "mcp:busy"]);
  assert.deepEqual(names({ key: "pnl", dir: 1 }), ["mcp:quiet", "mcp:mid", "mcp:busy", "mcp:blank"], "most made first; no P&L last");
  assert.deepEqual(names({ key: "pnl", dir: -1 }), ["mcp:busy", "mcp:mid", "mcp:quiet", "mcp:blank"], "least first; no P&L still last");
  assert.deepEqual(names({ key: "volume", dir: 1 }), ["mcp:busy", "mcp:mid", "mcp:quiet", "mcp:blank"], "a volume of zero is a known zero, after the ones with fills");
  assert.deepEqual(names({ key: "name", dir: 1 }), ["mcp:blank", "mcp:busy", "mcp:mid", "mcp:quiet"]);
  assert.deepEqual(names({ key: "name", dir: -1 }), ["mcp:quiet", "mcp:mid", "mcp:busy", "mcp:blank"]);
  // a press on a header: the same column turns round, another one starts with its own order
  assert.deepEqual(nextSort(DEFAULT_SORT, "proposed"), { key: "proposed", dir: -1 });
  assert.deepEqual(nextSort({ key: "proposed", dir: -1 }, "proposed"), { key: "proposed", dir: 1 });
  assert.deepEqual(nextSort(DEFAULT_SORT, "pnl"), { key: "pnl", dir: 1 });
  // sorting leaves the list it was given alone
  const before = rows.map((r) => r.label);
  sortRows(rows, { key: "name", dir: 1 });
  assert.deepEqual(rows.map((r) => r.label), before);
});

test("figures: dollars keep a true sign, a cost is read the other way, a missing number is a dash with its reason", () => {
  assert.equal(usdText(1.5), "+$1.50");
  assert.equal(usdText(-0.0024), "-$0.0024", "a loss of a fraction of a cent never reads +$0.00");
  assert.equal(usdText(0), "$0.00");
  assert.equal(usdText(1e-9), "$0.00", "dust is a zero");
  assert.equal(usdText(null), "—");
  assert.equal(usdText(Number.NaN), "—");
  const gain = pnlCell(0.66, null, "hint");
  assert.deepEqual([gain.text, gain.tone, gain.missing], ["+$0.66", "text-bid", false]);
  const loss = pnlCell(-0.02, null, "hint");
  assert.deepEqual([loss.text, loss.tone], ["-$0.02", "text-ask"]);
  assert.equal(pnlCell(0, null, "hint").tone, "text-fg-dim");
  const none = pnlCell(null, "nothing was filled yet", "hint");
  assert.deepEqual([none.text, none.title, none.missing, none.tone], ["—", "nothing was filled yet", true, "text-fg-faint"]);
  assert.equal(pnlCell(null, null, "hint").title, "Not known yet", "a reason is always there");
  assert.equal(plainCell(12.5, "hint").text, "$12.50");
  assert.equal(plainCell(null, "hint", "why").title, "why");
  // slippage is a cost: a negative one (a better price than the mid) is the good one and is green
  const better = costCell(measureOf({ n: 1, usd: -0.16, bps: -16.03, notional: 99.84 }), "why", "hint");
  // (v1.2.3, design review DR-16: a better price is said in words, not by a minus printed in green)
  assert.equal(better.text, "better by 16.0 bps ($0.16)");
  assert.equal(better.tone, "text-bid");
  const worse = costCell(measureOf({ n: 1, usd: 0.1, bps: 10, notional: 100 }), "why", "hint");
  assert.equal(worse.tone, "text-ask");
  assert.equal(costCell(measureOf(), "no fill yet", "hint").title, "no fill yet");
  // a markout is positive when the price moved the fill's way
  const good = markoutCell(measureOf({ n: 2, usd: 0.08, bps: 8.01, notional: 99.84 }), "why", "hint");
  assert.deepEqual([good.text, good.tone], ["+8.0 bps (+$0.08)", "text-bid"]);
  assert.equal(markoutCell(measureOf({ n: 1, usd: -0.02, bps: -3.3, notional: 60 }), "why", "hint").tone, "text-ask");
  assert.equal(markoutCell(measureOf(), "not measured", "hint").missing, true);
  assert.equal(ratioText(0.9984), "99.8%");
  assert.equal(ratioText(1), "100%");
  assert.equal(ratioText(0), "0%");
  assert.equal(ratioText(null), "—");
  assert.equal(decisionText(4200), "4.2 s");
  assert.equal(decisionText(0), "0.0 s");
  assert.equal(decisionText(12_000), "12s");
  assert.equal(decisionText(75_000), "1m 15s");
  assert.equal(decisionText(null), "—");
  assert.equal(spreadText({ n: 0, median_ms: null, p90_ms: null }), "—");
  assert.equal(spreadText({ n: 5, median_ms: 4000, p90_ms: 12_000 }), "4.0 s median · 12s p90");
});

test("the headline of a row: the P&L after fees stands alone and what is open is labelled apart", () => {
  const filled = wire("mcp:a", {
    counts: { ...wire("x").counts, proposed: 5, confirmed_desk: 3, confirmed_auto: 2, rejected: 1, expired: 1, cancelled: 1 },
    executed: { ...wire("x").executed, with_fills: 3, volume_usd: 99.84, pnl_usd: -0.02, realized_usd: 0, open: { proposals: 1, usd_at_entry: 99.84, mark_usd: 0.66, closed_elsewhere_usd: 0, why: null }, net_usd: 0.64 },
  });
  const h = headline(read([filled]).rows[0]);
  assert.equal(h.confirmed, "3 + 2 auto");
  assert.equal(h.decided, "1 rejected · 2 lapsed");
  assert.deepEqual([h.pnl.text, h.pnl.tone], ["-$0.02", "text-ask"], "the realized result, not the result with the open part");
  assert.deepEqual([h.open.text, h.open.tone], ["open +$0.66", "text-bid"]);
  assert.equal(h.volume.text, "$99.84");
  // the open part has no price: the label is there with a dash and the reason
  const unpriced = headline(read([{ ...filled, executed: { ...filled.executed, open: { ...filled.executed.open, mark_usd: null, why: "this desk is not running in live" } } }]).rows[0]);
  assert.deepEqual([unpriced.open.text, unpriced.open.title, unpriced.open.missing], ["open unpriced", "this desk is not running in live", true]);
  // nothing open: no label at all
  assert.equal(headline(read([wire("mcp:b")]).rows[0]).open, null);
  // nothing filled: zeros in the faint ink that say why in the tooltip (1.3.0: no dash in a row), and one confirm without the auto words
  const empty = headline(read([wire("mcp:b", { counts: { ...wire("x").counts, proposed: 1, confirmed_desk: 1 } })]).rows[0]);
  assert.equal(empty.confirmed, "1");
  assert.deepEqual([empty.pnl.text, empty.pnl.missing], ["$0.00", false]);
  assert.match(empty.pnl.title, /filled/);
  assert.deepEqual([empty.volume.text, empty.volume.missing], ["$0.00", false]);
});

test("the full card has its three sections, every missing number says why, and the shadow is never a made-up zero", () => {
  const row = read([
    wire("mcp:a", {
      counts: { ...wire("x").counts, proposed: 8, confirmed_desk: 4, failed: 1, rejected: 2, expired: 1, cancelled: 1, refused_limits: 3, executed: 3 },
      confirm_ms: { n: 4, median_ms: 6500, p90_ms: 12_000 },
      executed: {
        ...wire("x").executed,
        proposals: 3,
        with_fills: 3,
        size_usd: 200,
        filled_usd: 180,
        fill_ratio: 0.9,
        volume_usd: 200,
        fees_usd: 0.3,
        realized_usd: 1.2,
        pnl_usd: 0.9,
        open: { proposals: 1, usd_at_entry: 60, mark_usd: null, closed_elsewhere_usd: 10, closed_by_own_exit_usd: 45, why: "the market has no current price, so what is open cannot be marked" },
        net_usd: null,
        markout_5s: measureOf({ n: 2, usd: 0.08, bps: 8.0, notional: 100 }),
        slippage_vs_mid: measureOf({ n: 2, usd: -0.1, bps: -5, notional: 200 }),
      },
      shadow: {
        all: { count: 4, h30s: horizon({ measured: 3, waiting: 0, unknown: 1, pnl_usd: -0.9, bps: -40 }), h5m: horizon({ measured: 0, waiting: 4, why: "this horizon has not come yet" }) },
        rejected: { count: 2, h30s: horizon({ measured: 2, pnl_usd: 0.4, bps: 30 }), h5m: horizon({ measured: 2, pnl_usd: 1.1, bps: 80 }) },
      },
    }),
  ]).rows[0];
  const sections = cardSections(row);
  assert.deepEqual(sections.map((s) => s.title), ["Decisions", "Executed", "Not executed (shadow)"]);
  const line = (section, label) => sections.find((s) => s.title === section).lines.find((l) => l.label === label).cell;
  assert.equal(line("Decisions", "Proposed").text, "8");
  assert.equal(line("Decisions", "Refused by a limit").text, "3");
  assert.equal(line("Decisions", "Time to confirm").text, "6.5 s median · 12s p90");
  assert.equal(line("Decisions", "Time to reject").missing, true, "nothing was decided: a dash, not 0 s");
  assert.equal(line("Executed", "Filled of proposed").text, "90.0%");
  // what left the position is told in two lines, the agent's own exit apart from what someone else's order closed: both at the entry price
  assert.equal(line("Executed", "Closed by its own exit").text, "$45.00");
  assert.match(line("Executed", "Closed by its own exit").title, /its own Chase Exit proposals closed/);
  assert.equal(line("Executed", "Closed elsewhere").text, "$10.00");
  assert.match(line("Executed", "Closed elsewhere").title, /your click, a rule, another agent's proposal/);
  assert.equal(line("Executed", "P&L after fees").text, "+$0.90");
  assert.equal(line("Executed", "Realized").text, "+$1.20");
  // the open part is kept apart, and when it cannot be priced the line says so instead of a zero
  const open = line("Executed", "Open (marked)");
  assert.deepEqual([open.text, open.missing, open.title], ["—", true, "the market has no current price, so what is open cannot be marked"]);
  assert.deepEqual([line("Executed", "Net with open").text, line("Executed", "Net with open").missing], ["—", true]);
  assert.equal(line("Executed", "Markout +5 s").text, "+8.0 bps (+$0.08)");
  assert.equal(line("Executed", "Markout +30 s").missing, true);
  assert.equal(line("Executed", "Slippage vs mid").tone, "text-bid", "a better price than the mid");
  assert.match(line("Executed", "Slippage vs limit").title, /limit/);
  // the shadow: what is known, and a dash with the core's reason for what is not
  assert.equal(line("Not executed (shadow)", "Rejected, +30 s").text, "+$0.40 (+30 bps)");
  assert.equal(line("Not executed (shadow)", "Rejected, +5 min").text, "+$1.10 (+80 bps)");
  assert.equal(line("Not executed (shadow)", "All not run, +30 s").text, "-$0.90 (-40 bps)");
  const waiting = line("Not executed (shadow)", "All not run, +5 min");
  assert.deepEqual([waiting.text, waiting.title], ["—", "this horizon has not come yet"]);
  assert.match(line("Not executed (shadow)", "Rejected, +30 s").title, /ignores fees and slippage/);
  assert.equal(shadowCoverage(row.shadow.all, "h30s"), "3 of 4 measured, 1 without a price");
  assert.equal(shadowCoverage(row.shadow.all, "h5m"), "0 of 4 measured, 4 waiting");
  // a core of 1.2.2 sends no `closed_by_own_exit_usd`: the line says "none", never a dash or a NaN
  const old = read([wire("mcp:b", { executed: { ...wire("x").executed, open: { proposals: 0, usd_at_entry: 0, mark_usd: null, closed_elsewhere_usd: 0, why: null } } })]).rows[0];
  assert.equal(old.executed.open.closed_by_own_exit_usd, 0);
  const oldLines = cardSections(old).find((s) => s.title === "Executed").lines;
  assert.deepEqual(["Closed by its own exit", "Closed elsewhere"].map((name) => oldLines.find((l) => l.label === name).cell.text), ["none", "none"]);
  // a closed-out card with nothing open says "none", not a dash
  const calm = cardSections(read([wire("mcp:b")]).rows[0]).find((s) => s.title === "Executed").lines.find((l) => l.label === "Open (marked)").cell;
  assert.deepEqual([calm.text, calm.missing], ["none", false]);
});

test("the honest lines say what the numbers are and are not", () => {
  assert.equal(SHADOW_LINE, "Shadow P&L ignores fees and slippage.");
  assert.match(ATTRIBUTION_LINE, /fills of the order each proposal started/);
  assert.match(ATTRIBUTION_LINE, /marked to market and kept apart/);
  assert.equal(EMPTY_TITLE, "No agent has a row yet");
  assert.match(EMPTY_HINT, /proposes an order/);
  assert.match(EMPTY_HINT, /Auto-confirm/);
  assert.match(EMPTY_HINT, /confirm here/);
  // the bound of the store is said, and said louder when the range runs past it
  assert.equal(storeLine({ store: { kept: 57, limit: 300, full: false, oldest_ms: 1 }, truncated: false, range: "all" }), "The desk keeps the last 300 decided proposals (57 now).");
  assert.match(storeLine({ store: { kept: 300, limit: 300, full: true, oldest_ms: 1 }, truncated: true, range: "7d" }), /The 7D range reaches back past them: older proposals are not counted\./);
  // the mode is never mixed: the card says which one it is, and when it is not the desk's
  assert.equal(modeLine({ mode: "paper", network: "mainnet", marks_available: true }, "paper"), "Paper on mainnet: this desk's mode");
  assert.equal(modeLine({ mode: "live", network: "mainnet", marks_available: false }, "paper"), "Live on mainnet: not this desk's mode, so open positions cannot be priced");
});

// ---- the sandbox's port of the maths

test("the sandbox's fake history: PAPER and LIVE are apart, and the ranges only widen", () => {
  const paper = (range) => simScorecard(host(), [], range, "paper");
  const proposed = (card) => card.rows.reduce((sum, r) => sum + r.counts.proposed, 0);
  assert.equal(proposed(paper("all")), fakeHistorySize("paper"));
  assert.equal(proposed(simScorecard(host(), [], "all", "live")), fakeHistorySize("live"));
  const counts = ["session", "24h", "7d", "all"].map((range) => proposed(paper(range)));
  assert.deepEqual([...counts].sort((a, b) => a - b), counts, `the wider range holds the narrower: ${counts}`);
  assert.ok(counts[0] > 0 && counts[0] < counts[3], `a populated session and a fuller week: ${counts}`);
  // no row of one mode carries a number of the other: the agent that only LIVE knows is not on the PAPER card
  const labels = (card) => card.rows.map((r) => r.label);
  assert.deepEqual(labels(paper("all")), ["mcp:night-desk", "mcp:research-bot", "mcp:momentum"]);
  assert.deepEqual(labels(simScorecard(host(), [], "all", "live")), ["mcp:night-desk"]);
  // the desk is PAPER: a LIVE card cannot price what is open, and says so
  const live = simScorecard(host(), [], "all", "live");
  assert.equal(live.marks_available, false);
  assert.equal(live.rows[0].executed.open.mark_usd, null);
  assert.match(live.rows[0].executed.open.why, /not running in live/);
  assert.equal(live.rows[0].executed.net_usd, null);
  const mine = paper("all");
  assert.equal(mine.marks_available, true);
  assert.equal(mine.rows[0].executed.open.why, null);
  assert.ok(mine.rows[0].executed.open.mark_usd !== null);
  assert.equal(askedRange("1y"), null);
  assert.equal(askedRange(null), "7d");
  assert.equal(askedMode("demo", "paper"), null);
  assert.equal(askedMode(null, "live"), "live");
  // what the page reads is what the page can read
  const feed = readScorecard(JSON.parse(JSON.stringify(mine)));
  assert.equal(feed.rows.length, 3);
  assert.equal(feed.range, "all");
});

test("the sandbox adds up the way the core does, checked by hand on one agent", () => {
  // momentum: three rejections of $100 BTC buy (-0.25%, -0.70%), $90 ETH sell (+0.30%, +0.90%), $75 HYPE buy (-0.50%, +0.20%), two limit refusals
  const card = simScorecard(host(), [], "all", "paper");
  const row = card.rows.find((r) => r.label === "mcp:momentum");
  assert.deepEqual([row.counts.proposed, row.counts.rejected, row.counts.refused_limits, row.counts.executed], [3, 3, 2, 0]);
  const near = (a, b) => Math.abs(a - b) < 1e-9;
  // a buy that fell and a sell that rose are what a no saved
  assert.ok(near(row.shadow.rejected.h30s.pnl_usd, 100 * -0.0025 - 90 * 0.003 + 75 * -0.005), `${row.shadow.rejected.h30s.pnl_usd}`);
  assert.ok(near(row.shadow.rejected.h5m.pnl_usd, 100 * -0.007 - 90 * 0.009 + 75 * 0.002));
  assert.ok(near(row.shadow.rejected.h30s.bps, (row.shadow.rejected.h30s.pnl_usd / 265) * 10_000));
  assert.equal(row.executed.pnl_usd, null, "nothing was executed: no P&L, not a zero");
  assert.equal(row.executed.fill_ratio, null);
  assert.deepEqual([row.reject_ms.n, row.reject_ms.median_ms, row.reject_ms.p90_ms], [3, 3400, 4800]);
  assert.equal(row.confirm_ms.median_ms, null);
  // cursor's executed BTC $60 buy: filled whole at 0.6 bps under the mid, fee 1.5 bps, +1.8 / +3.1 bps after, open and up 6 bps
  const cursor = card.rows.find((r) => r.label === "mcp:night-desk");
  assert.equal(cursor.counts.confirmed_desk, 4);
  assert.equal(cursor.counts.confirmed_auto, 0);
  assert.equal(cursor.executed.proposals, 4);
  const hand = (usd, bps) => (usd * bps) / 10_000;
  // realized after fees of the four executed items of this agent: the closed parts' moves less every fee (the ETH sell's stop closed 60 percent;
  // the agent's own BTC chase exit sold $45 at +18 bps)
  const realized = hand(40 * 0.6, 38) + hand(45, 18);
  const volume = 60 + (40 + 24) + 72 + 45;
  const fees = hand(volume, 1.5);
  assert.ok(near(cursor.executed.volume_usd, volume), `${cursor.executed.volume_usd} against ${volume}`);
  assert.ok(near(cursor.executed.fees_usd, fees));
  assert.ok(near(cursor.executed.realized_usd, realized));
  assert.ok(near(cursor.executed.pnl_usd, realized - fees));
  // what is open: the $60 buy, the $40 sell's unclosed 40 percent and what is left of the $72 limit buy after the agent's own chase exit took $45 of it,
  // marked by their drift; not in the P&L above
  const open = 60 + 40 * 0.4 + (72 - 45);
  const mark = hand(60, 6) + hand(16, -4) + hand(27, 3);
  assert.equal(cursor.executed.open.proposals, 3);
  assert.ok(near(cursor.executed.open.usd_at_entry, open));
  assert.ok(near(cursor.executed.open.mark_usd, mark));
  assert.ok(near(cursor.executed.net_usd, realized - fees + mark));
  // the $45 the agent's own exit closed is its own close, apart from what left the position by someone else's order
  assert.ok(near(cursor.executed.open.closed_by_own_exit_usd, 45), `${cursor.executed.open.closed_by_own_exit_usd}`);
  assert.equal(cursor.executed.open.closed_elsewhere_usd, 0);
  // research-bot's ETH buy of $25: 30 percent of it was closed by a click of the person's, which is elsewhere and is not the agent's exit
  const bot = card.rows.find((r) => r.label === "mcp:research-bot");
  assert.ok(near(bot.executed.open.closed_elsewhere_usd, 25 * 0.3), `${bot.executed.open.closed_elsewhere_usd}`);
  assert.equal(bot.executed.open.closed_by_own_exit_usd, 0);
  // the markouts are weighted by the size that was filled
  assert.equal(cursor.executed.markout_5s.n, 4);
  assert.ok(near(cursor.executed.markout_5s.usd, hand(60, 1.8) + hand(40, -0.7) + hand(72, -2.2) + hand(45, 2.9)));
  // only one proposal here named a limit price, and a chase exit never opens anything
  assert.equal(cursor.executed.slippage_vs_limit.n, 1);
  assert.ok(near(cursor.executed.slippage_vs_limit.bps, -0.4));
  // the shadow of the expired one that had a price and the cancelled one that had none: unknown, not zero
  assert.equal(cursor.shadow.all.count, 4);
  assert.equal(cursor.shadow.all.h30s.measured, 3);
  assert.equal(cursor.shadow.all.h30s.unknown, 1);
});

test("the sandbox's own proposals join the card, and an agent's tool answers its own row alone", () => {
  const own = [
    { id: "pr-1", source: "mcp", client: "sandbox-agent", label: "mcp:sandbox-agent", coin: "BTC", side: "buy", size_usd: 20, method: "smart_maker", status: "rejected", decided_by: "desk", created_ms: NOW - 60_000, time_to_decision_ms: 2500, mode: "paper" },
    { id: "pr-2", source: "mcp", client: "sandbox-agent", label: "mcp:sandbox-agent", coin: "ETH", side: "buy", size_usd: 20, method: "smart_maker", status: "pending", decided_by: null, created_ms: NOW - 1000, time_to_decision_ms: null, mode: "paper" },
  ];
  const card = simScorecard(host(), own, "session", "paper");
  const row = card.rows.find((r) => r.label === "mcp:sandbox-agent");
  assert.deepEqual([row.counts.proposed, row.counts.rejected, row.counts.pending], [2, 1, 1]);
  assert.equal(row.reject_ms.median_ms, 2500);
  // its rejection has no shadow measured in the sandbox: unknown, with the reason
  assert.equal(row.shadow.rejected.h30s.pnl_usd, null);
  assert.ok(row.shadow.rejected.h30s.why);
  // the tool: the caller's row, nobody else's, and nothing of anybody else in the answer
  const mine = simAgentScorecard(host(), own, { range: "7d" }, "night-desk");
  assert.equal(mine.rows.length, 1);
  assert.equal(mine.rows[0].label, "mcp:night-desk");
  assert.equal(mine.agent, "mcp:night-desk");
  const text = JSON.stringify(mine);
  for (const other of ["research-bot", "momentum", "sandbox-agent"]) assert.ok(!text.includes(other), `${other} is not in the answer`);
  const stranger = simAgentScorecard(host(), own, {}, "a-stranger");
  assert.deepEqual(stranger.rows, []);
  assert.ok(!JSON.stringify(stranger).includes("night-desk"));
});

// ---- the proposal rows of the audit log show in Setup's list

test("the desk's proposal rows of the MCP audit log are in the sandbox's list too, and read as what they are", async () => {
  const { SimProposals } = await import("../src/demo/proposals.ts");
  const { auditWhat, filterAudit } = await import("../src/mcp.ts");
  const rows = [];
  const state = { now: 1_000_000, sent: 0 };
  const market = { coin: "BTC", name: "BTC", spot: false, mid: 64_000, bid: 63_999, ask: 64_001, tick: 1, makerBps: 1.5, builderBps: 0.5, takerBps: 4.5 };
  const sim = new SimProposals({
    now: () => state.now,
    mode: () => "paper",
    botsPaused: () => false,
    market: (coin) => (coin === "BTC" ? market : null),
    position: () => 0,
    stale: () => false,
    oneClick: () => true,
    run: () => ({ ok: true, data: { id: (state.sent += 1) } }),
    log: () => {},
    audit: (row) => rows.unshift(row),
    refuse: (message, status = 400, code) => {
      throw Object.assign(new Error(message), { status, code });
    },
  });
  const a = sim.propose({ coin: "BTC", side: "buy", size_usd: 20, client: "night-desk" });
  // agents share the one place of a market: the second asks once the first is decided
  sim.request("POST", `/api/proposals/${a.id}/confirm`, new URLSearchParams(), {});
  const b = sim.propose({ coin: "BTC", side: "buy", size_usd: 20, client: "other" });
  sim.request("POST", `/api/proposals/${b.id}/reject`, new URLSearchParams(), {});
  sim.request("POST", "/api/proposals/settings", new URLSearchParams(), { max_pending: 5 });
  sim.propose({ coin: "BTC", side: "buy", size_usd: 20, client: "night-desk", ttl_seconds: 5 });
  state.now += 6_000;
  sim.step();
  // newest first, in the shape a tool call has
  assert.deepEqual(rows.map((r) => r.method), ["proposal/expired", "proposal/created", "proposal/settings", "proposal/rejected", "proposal/created", "proposal/executed", "proposal/confirmed", "proposal/created"]);
  const byEvent = (event, client) => rows.find((r) => r.method === `proposal/${event}` && (client === undefined || r.client === client));
  assert.deepEqual([byEvent("confirmed").client, byEvent("confirmed").transport], ["night-desk", "desk"]);
  assert.deepEqual([byEvent("rejected").client, byEvent("rejected").transport, byEvent("rejected").ok], ["other", "desk", true]);
  assert.deepEqual([byEvent("expired").transport, byEvent("expired").ok, byEvent("expired").error], ["core", true, "not decided within 5 s"]);
  assert.deepEqual([byEvent("settings").tool, byEvent("settings").client], [null, "desk"]);
  assert.equal(byEvent("executed").tool, "propose_order");
  assert.match(byEvent("executed").args, new RegExp(`"id":"${a.id}".*"status":"executed".*"task_id":1`));
  assert.ok(rows.every((r) => !/key|token|bearer/i.test(r.args)), "no secret is in a row");
  // Setup names the row by its event, not by the tool every proposal row carries
  assert.equal(auditWhat(byEvent("rejected")), "proposal/rejected");
  assert.equal(auditWhat({ ...byEvent("rejected"), tool: null, method: "tools/call" }), "tools/call");
  assert.equal(auditWhat({ method: "tools/call", tool: "get_proposals" }), "get_proposals");
  // the tool's filter still finds a proposal's rows under propose_order
  assert.ok(filterAudit(rows, "propose_order").length >= 6);
});
