// v1.2.3: agent proposals, the page's rules (src/proposals.ts) and the simulated core's queue (src/demo/proposals.ts). No DOM: what the toast, the
// PROPOSALS tab, the keys and the Setup block decide, and that the sandbox's queue keeps the real core's rules (statuses, limits, time to live,
// double confirm, PAPER auto-confirm). The browser flows are in v123-proposals-visual.test.mjs.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ACTIONS, bindingProblem, defaultBindings, parseCombo, readBindings } from "../src/hotkeyCatalog.ts";
import { gateKey } from "../src/hotkeys.ts";
import {
  DOUBLE_GAP_MS,
  DOUBLE_WINDOW_MS,
  autoConfirmChipOn,
  EXTRAPOLATE_MAX_MS,
  REASON_MAX,
  RESULT_MS,
  autoConfirmState,
  becameOf,
  cleanText,
  confirmBlock,
  confirmKeyState,
  confirmLabel,
  coreNow,
  countdownOf,
  deckOf,
  decisionTime,
  emptyTrack,
  estimateTitle,
  estimateWords,
  wayLine,
  filterHistory,
  isArmed,
  kindWord,
  keysOffNote,
  RANGES,
  limitHelp,
  limitProblem,
  JUST_CAME,
  READ_FIRST,
  READ_MS,
  justCame,
  liveLeaving,
  methodHint,
  methodWords,
  nextPending,
  orderPending,
  placeStack,
  pressConfirm,
  proposalsOffReason,
  readFeed,
  readProposal,
  reasonView,
  refusalCode,
  refusalWords,
  resultOf,
  placesNext,
  sourceChoices,
  sourceName,
  urgencyWords,
  trackFeed,
} from "../src/proposals.ts";
import { SimProposals } from "../src/demo/proposals.ts";
import { DemoDesk } from "../src/demo/sim.ts";

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const row = (id, extra = {}) => ({ id, source: "mcp", client: "cursor", label: "mcp:cursor", coin: "BTC", name: "BTC", side: "buy", size_usd: 40, method: "smart_maker", created_ms: 1_000, expires_ms: 46_000, ttl_s: 45, status: "pending", ...extra });

// ---- text that is not ours

test("an agent's words are cleaned: control characters, invisible and direction marks, markup stays text, very long cuts with an ellipsis", () => {
  const c = (...codes) => String.fromCodePoint(...codes);
  assert.equal(cleanText(`BUY${c(0)}${c(7)} now${c(0x200b)}${c(0xfeff)}`), "BUY now");
  // a right-to-left override and its isolates would turn "BUY" into "YUB" and move what stands next to it
  assert.equal(cleanText(`${c(0x202e)}BUY${c(0x202c)} ${c(0x2066)}SELL${c(0x2069)}`), "BUY SELL");
  assert.equal(cleanText(`a${c(0x2028)}b${c(0x2029)}c`), "abc");
  assert.equal(cleanText("a\u0009\u0009b   c  d"), "a b c d");
  assert.equal(cleanText("line one\r\n\r\n\r\n\r\nline two"), "line one\n\nline two");
  // markup is no markup here: it stays as the characters it is, and React draws it as text
  assert.equal(cleanText('<img src=x onerror="alert(1)"> <a href="https://evil.example">click</a>'), '<img src=x onerror="alert(1)"> <a href="https://evil.example">click</a>');
  const long = cleanText("x".repeat(1000));
  assert.equal(Array.from(long).length, REASON_MAX);
  assert.ok(long.endsWith("…"));
  assert.equal(cleanText(42), "");
  assert.equal(cleanText(null), "");
  // astral characters are one each: a cut never splits a surrogate pair
  const emoji = cleanText("\u{1F600}".repeat(400));
  assert.equal(Array.from(emoji).length, REASON_MAX);
  assert.ok(!/[\ud800-\udbff]$/.test(emoji));
});

test("the reason is clipped to a few lines with its whole text kept for 'more'", () => {
  assert.deepEqual(reasonView(""), { short: "", full: "", more: false });
  assert.deepEqual(reasonView("a short reason"), { short: "a short reason", full: "a short reason", more: false });
  const long = "word ".repeat(80).trim();
  const view = reasonView(long);
  assert.equal(view.more, true);
  assert.ok(view.short.length < view.full.length && view.short.endsWith("…"));
  assert.equal(view.full, cleanText(long));
  // many lines: three shown
  const lines = reasonView("one\ntwo\nthree\nfour\nfive");
  assert.equal(lines.more, true);
  assert.equal(lines.short.split("\n").length, 3);
  // what is shown is cleaned too
  assert.equal(reasonView(`ok${String.fromCodePoint(0x202e)}`).full, "ok");
});

test("the agent's name: the core's label, else source and client, cleaned and never empty", () => {
  assert.equal(sourceName({ label: "mcp:cursor", client: "cursor", source: "mcp" }), "mcp:cursor");
  assert.equal(sourceName({ client: "cursor", source: "mcp" }), "mcp:cursor");
  assert.equal(sourceName({}), "mcp:unknown");
  assert.equal(sourceName({ label: `mcp:${String.fromCodePoint(0x202e)}KERF` }), "mcp:KERF");
  assert.ok(Array.from(sourceName({ client: "x".repeat(200) })).length <= 60);
});

// ---- reading the push

test("a row the page cannot draw is dropped, and the oldest pending proposal comes first", () => {
  assert.equal(readProposal(null), null);
  assert.equal(readProposal({ id: "pr-1" }), null);
  assert.equal(readProposal(row("pr-1", { side: "hold" })), null);
  assert.equal(readProposal(row("pr-1", { method: "market" })), null);
  assert.equal(readProposal(row("pr-1", { status: "maybe" })), null);
  assert.equal(readProposal(row("pr-1", { size_usd: "40" })), null);
  assert.equal(readProposal(row("pr-1")).warnings.length, 0);
  assert.deepEqual(readProposal(row("pr-1", { warnings: ["a", 7, "b"] })).warnings, ["a", "b"]);
  const feed = readFeed({ pending: [row("pr-2", { created_ms: 5_000 }), row("pr-1", { created_ms: 1_000 }), { nonsense: true }], finished: [row("pr-0", { status: "executed" })], seq: 3 });
  assert.deepEqual(feed.pending.map((p) => p.id), ["pr-1", "pr-2"]);
  assert.equal(feed.finished.length, 1);
  assert.equal(feed.seq, 3);
  assert.equal(readFeed(undefined), null, "a core of 1.2.2 sends none");
  assert.equal(readFeed([]), null);
  assert.deepEqual(readFeed({}).pending, []);
});

test("the oldest waits first, ties keep the order the core listed them, and the keys act on the first", () => {
  const list = [row("pr-b", { created_ms: 2_000 }), row("pr-a", { created_ms: 2_000 }), row("pr-c", { created_ms: 1_000 })];
  assert.deepEqual(orderPending(list).map((p) => p.id), ["pr-c", "pr-b", "pr-a"]);
  assert.equal(nextPending({ pending: list }).id, "pr-c");
  assert.equal(nextPending({ pending: [] }), null);
  assert.equal(nextPending(null), null);
  // the list given is not changed
  assert.deepEqual(list.map((p) => p.id), ["pr-b", "pr-a", "pr-c"]);
});

test("a proposal is confirmed only once it has stood in its place: one that has just taken the place of another is left alone", () => {
  const [a, b, c] = [row("pr-1", { created_ms: 1 }), row("pr-2", { created_ms: 2 }), row("pr-3", { created_ms: 3 })];
  const first = placesNext(new Map(), [b, a], 1_000);
  assert.deepEqual([...first], [["pr-1", { at: 0, since: 1_000 }], ["pr-2", { at: 1, since: 1_000 }]], "the oldest is on top");
  assert.equal(justCame(first, "pr-1", 1_000 + READ_MS - 1), true, "it has just come");
  assert.equal(justCame(first, "pr-1", 1_000 + READ_MS), false);
  // a push that changes nothing, or a new one at the end, does not start the clock again
  const more = placesNext(first, [a, b, c], 5_000);
  assert.equal(justCame(more, "pr-1", 5_001), false);
  assert.equal(justCame(more, "pr-3", 5_001), true);
  // the first leaves the queue as the button goes down: neither the next one nor the one after it is confirmed in its place
  const moved = placesNext(more, [b, c], 9_000);
  assert.equal(justCame(moved, "pr-2", 9_010), true);
  assert.equal(justCame(moved, "pr-3", 9_010), true);
  assert.equal(justCame(moved, "pr-2", 9_000 + READ_MS), false);
  assert.equal(justCame(moved, "pr-1", 9_010), false, "gone: the desk's own words say so");
  assert.match(JUST_CAME, /has just changed: nothing was done.*press again/);
});

test("a Smart Maker that turns into a taker says so and when", () => {
  assert.match(urgencyWords({ method: "smart_maker", urgency: "urgent" }), /market order after about 15 s/);
  assert.match(urgencyWords({ method: "smart_maker", urgency: "normal" }), /market order after about 60 s/);
  assert.equal(urgencyWords({ method: "smart_maker", urgency: null }), null);
  assert.equal(urgencyWords({ method: "smart_maker" }), null);
  assert.equal(urgencyWords({ method: "limit", urgency: "urgent" }), null);
});

// ---- the countdown

test("the countdown counts down on the core's clock and holds at the last push when none comes", () => {
  const p = row("pr-1", { created_ms: 0, expires_ms: 45_000, ttl_s: 45 });
  const at = (now) => countdownOf(p, now);
  assert.deepEqual({ ...at(0), text: at(0).text }, { left_ms: 45_000, fraction: 1, text: "45s", expired: false });
  assert.equal(at(30_000).left_ms, 15_000);
  assert.ok(Math.abs(at(30_000).fraction - 1 / 3) < 1e-9);
  assert.equal(at(30_000).text, "15s");
  // a part of a second left reads as a second, never "0s" before the end
  assert.equal(at(44_200).text, "1s");
  assert.deepEqual({ left: at(45_000).left_ms, expired: at(45_000).expired, text: at(45_000).text }, { left: 0, expired: true, text: "expired" });
  assert.equal(at(99_000).left_ms, 0, "never negative");
  assert.equal(at(99_000).fraction, 0);
  // the page counts by itself for a second at most past the push (the core pushes four times a second)
  assert.equal(coreNow(10_000, 200), 10_200);
  assert.equal(coreNow(10_000, 5_000), 10_000 + EXTRAPOLATE_MAX_MS);
  assert.equal(coreNow(10_000, -50), 10_000);
});

// ---- Confirm: when it may go, and the double confirm

test("a size above the double-confirm limit is armed by the first press and sent by the second inside 3 seconds", () => {
  const big = { id: "pr-1", needs_double_confirm: true };
  const small = { id: "pr-2", needs_double_confirm: false };
  assert.equal(DOUBLE_WINDOW_MS, 3000);
  // a small one is sent at once, without `double`
  assert.deepEqual(pressConfirm(null, small, 100), { act: "send", double: false, armed: null });
  const first = pressConfirm(null, big, 1_000);
  assert.deepEqual(first, { act: "arm", armed: { id: "pr-1", until: 4_000 } });
  assert.equal(isArmed(first.armed, "pr-1", 3_999), true);
  assert.equal(isArmed(first.armed, "pr-1", 4_000), false, "the window is 3 s");
  assert.equal(isArmed(first.armed, "pr-2", 1_500), false, "armed for this proposal only");
  assert.equal(isArmed(null, "pr-1", 1_500), false);
  // a double click is not two decisions: the second press counts half a second after the first
  assert.deepEqual(pressConfirm(first.armed, big, 1_150), { act: "wait" });
  assert.deepEqual(pressConfirm(first.armed, big, 1_000 + DOUBLE_GAP_MS - 1), { act: "wait" });
  assert.equal(pressConfirm(first.armed, big, 1_000 + DOUBLE_GAP_MS).act, "send");
  // the second press inside the window sends, with `double`
  assert.deepEqual(pressConfirm(first.armed, big, 3_900), { act: "send", double: true, armed: null });
  // after the window the first press arms again
  assert.deepEqual(pressConfirm(first.armed, big, 4_200), { act: "arm", armed: { id: "pr-1", until: 7_200 } });
  // arming another proposal does not send the first one
  assert.equal(pressConfirm(first.armed, { id: "pr-3", needs_double_confirm: true }, 2_000).act, "arm");
  // what the button says
  assert.equal(confirmLabel({ size_usd: 80 }, false, false), "Confirm");
  assert.equal(confirmLabel({ size_usd: 80 }, true, false), "Press again to confirm $80.00");
  assert.equal(confirmLabel({ size_usd: 250 }, true, false), "Press again to confirm $250");
  assert.equal(confirmLabel({ size_usd: 80 }, true, true), "Sending…");
});

test("Confirm is disabled, with the reason, while the desk would refuse it anyway", () => {
  const p = row("pr-1", { created_ms: 0, expires_ms: 45_000, name: "BTC" });
  const ok = { now: 10_000, botsPaused: false, viewOnly: false, stale: false, oneClick: true, busy: false };
  assert.equal(confirmBlock(p, ok), null);
  assert.equal(confirmBlock(p, { ...ok, now: 45_000 }), "Expired");
  assert.equal(confirmBlock(p, { ...ok, busy: true }), "Sending");
  assert.equal(confirmBlock(p, { ...ok, viewOnly: true }), "View-only window: take control to confirm");
  assert.equal(confirmBlock(p, { ...ok, botsPaused: true }), "PAUSE BOTS is on: resume the bots first");
  assert.equal(confirmBlock(p, { ...ok, stale: true }), "Market data for BTC is stale");
  assert.equal(confirmBlock({ ...p, status: "executed" }, ok), "Already decided");
  // a limit order goes through 1-click: locked, the desk would refuse it (and spend the proposal on the refusal)
  const limit = { ...p, method: "limit" };
  assert.equal(confirmBlock(limit, { ...ok, oneClick: false }), "1-click trading is locked: a limit order needs it unlocked");
  assert.equal(confirmBlock(limit, { ...ok, oneClick: undefined }), null, "not known: the desk decides");
  assert.equal(confirmBlock(p, { ...ok, oneClick: false }), null, "a Smart Maker does not care about 1-click");
  // the order of the reasons: what cannot be helped by waiting first
  assert.equal(confirmBlock(p, { ...ok, now: 50_000, botsPaused: true, stale: true }), "Expired");
});

test("the Confirm key follows the Execution hotkeys switch, the Reject key does not; the note says why a key is dead", () => {
  assert.deepEqual(confirmKeyState("Ctrl+Alt+O", true), { shown: "Ctrl+Alt+O", live: true });
  assert.deepEqual(confirmKeyState("Ctrl+Alt+O", false), { shown: "Ctrl+Alt+O", live: false });
  assert.deepEqual(confirmKeyState("", true), { shown: "", live: false });
  assert.equal(keysOffNote("Ctrl+Alt+O", true), null);
  assert.match(keysOffNote("Ctrl+Alt+O", false), /Execution hotkeys/);
  assert.match(keysOffNote("", true), /no key/);
  const bindings = defaultBindings();
  const confirm = ACTIONS.find((a) => a.id === "proposal_confirm");
  const reject = ACTIONS.find((a) => a.id === "proposal_reject");
  assert.equal(confirm.gate, "exec");
  assert.equal(reject.gate, "always");
  const ctx = { enabled: false, overlayOpen: false, coin: "BTC", stale: false, sizeUsd: 0, hasPosition: false, proposals: 1 };
  const ev = { key: "o", code: "KeyO", ctrlKey: true, altKey: true, shiftKey: false, metaKey: false, repeat: false, targetTag: "BODY", targetEditable: false };
  assert.equal(gateKey(confirm, ev, ctx), null, "switch off: the confirm key is silent");
  assert.deepEqual(gateKey(confirm, ev, { ...ctx, enabled: true }), { id: "proposal_confirm" });
  assert.deepEqual(gateKey(reject, ev, ctx), { id: "proposal_reject" });
  // typing in a field never confirms, nor rejects; neither does auto-repeat or a dialog in front
  for (const targetTag of ["INPUT", "TEXTAREA", "SELECT"]) {
    assert.equal(gateKey(confirm, { ...ev, targetTag }, { ...ctx, enabled: true }), null, targetTag);
    assert.equal(gateKey(reject, { ...ev, targetTag }, ctx), null, targetTag);
  }
  assert.equal(gateKey(confirm, { ...ev, repeat: true }, { ...ctx, enabled: true }), null);
  assert.equal(gateKey(confirm, ev, { ...ctx, enabled: true, overlayOpen: true }), null);
  // nothing waits: told so, not silent
  assert.deepEqual(gateKey(confirm, ev, { ...ctx, enabled: true, proposals: 0 }), { id: "proposal_confirm", blocked: "no agent proposal is waiting" });
  // stale data blocks the confirm, never the reject
  assert.deepEqual(gateKey(confirm, ev, { ...ctx, enabled: true, stale: true }), { id: "proposal_confirm", blocked: "stale market data" });
  assert.deepEqual(gateKey(reject, ev, { ...ctx, stale: true }), { id: "proposal_reject" });
  // a pop-out window has no proposals
  assert.equal(gateKey(confirm, ev, { ...ctx, enabled: true, popout: true }), null);
  assert.equal(gateKey(reject, ev, { ...ctx, popout: true }), null);
  assert.equal(bindings.proposal_confirm, "Ctrl+Alt+O");
  assert.equal(bindings.proposal_reject, "Ctrl+Alt+I");
});

test("the two keys collide with no other default, are no reflex key, and can be moved like any other", () => {
  const defaults = defaultBindings();
  for (const id of ["proposal_confirm", "proposal_reject"]) {
    const action = ACTIONS.find((a) => a.id === id);
    const holders = Object.entries(defaults).filter(([, key]) => key === defaults[id]).map(([other]) => other);
    assert.deepEqual(holders, [id], `${id}: ${defaults[id]} is held by nothing else`);
    const combo = parseCombo(defaults[id]);
    assert.ok(combo.ctrl && combo.alt && !combo.shift && !combo.meta, `${id}: Ctrl+Alt, like the passive orders`);
    assert.notEqual(combo.key, "Enter");
    assert.notEqual(combo.key, "Space");
    assert.equal(bindingProblem(action, combo), null);
  }
  // the key that confirms an order needs a modifier: a bare Y would confirm from a stray touch
  assert.match(bindingProblem(ACTIONS.find((a) => a.id === "proposal_confirm"), parseCombo("Y")), /alone would trade from a stray touch/);
  // re-bound in the settings: the new key is the key, the old one is free
  const moved = readBindings({ v: 3, bindings: { proposal_confirm: "Ctrl+Shift+K", proposal_reject: "" } });
  assert.equal(moved.proposal_confirm, "Ctrl+Shift+K");
  assert.equal(moved.proposal_reject, "");
  assert.equal(readBindings(null).proposal_confirm, "Ctrl+Alt+O");
});

// ---- what the deck shows

test("what became of a proposal: the words of each outcome and of the history", () => {
  const done = (status, extra = {}) => row("pr-1", { status, ...extra });
  assert.deepEqual(resultOf(done("executed", { execution: { task_id: 7, task_label: "chase#7" } })), { text: "Smart Maker started · chase#7", tone: "ok" });
  assert.deepEqual(resultOf(done("executed", { method: "chase_exit", execution: { task_id: 8, task_label: "chase#8" } })), { text: "Chase Exit started · chase#8", tone: "ok" });
  assert.deepEqual(resultOf(done("executed", { method: "limit", execution: { cloid: "0xab" } })), { text: "Limit order placed", tone: "ok" });
  assert.match(resultOf(done("executed", { decided_by: "auto_paper", execution: { task_id: 1, task_label: "chase#1" } })).text, /auto-confirmed in Paper/);
  assert.deepEqual(resultOf(done("failed", { status_reason: "1-click trading is off" })), { text: "Not started: 1-click trading is off", tone: "error" });
  assert.deepEqual(resultOf(done("rejected")), { text: "Rejected", tone: "info" });
  assert.deepEqual(resultOf(done("expired", { status_reason: "not decided within 45 s" })), { text: "Expired: not decided within 45 s", tone: "warn" });
  assert.deepEqual(resultOf(done("cancelled", { status_reason: "cancelled by PAUSE BOTS" })), { text: "Cancelled: by PAUSE BOTS", tone: "warn" });
  assert.equal(becameOf(done("executed", { execution: { task_label: "chase#7" } })), "chase#7");
  assert.equal(becameOf(done("executed", { execution: { cloid: "0xab" } })), "1-click order");
  assert.equal(becameOf(done("failed", { status_reason: "stale data" })), "stale data");
  assert.equal(becameOf(done("rejected")), "rejected at the desk");
  assert.equal(decisionTime({ created_ms: 1_000, decided_ms: 4_400, time_to_decision_ms: 3_400 }), "3.4 s");
  assert.equal(decisionTime({ created_ms: 1_000, decided_ms: 61_000, time_to_decision_ms: 60_000 }), "1m");
  assert.equal(decisionTime({ created_ms: 1_000 }), "");
  assert.equal(methodWords({ method: "limit", limit_px: 64_100 }), "Limit at $64,100");
  assert.equal(methodWords({ method: "smart_maker" }), "Smart Maker");
  assert.equal(methodWords({ method: "smart_maker", urgency: "urgent" }), "Smart Maker · urgent");
  assert.equal(methodWords({ method: "smart_maker", urgency: "normal" }), "Smart Maker · normal");
  assert.match(resultOf(done("executed", { method: "smart_maker", urgency: "urgent" })).text, /^Smart Maker started, urgent/);
  assert.equal(methodWords({ method: "chase_exit" }), "Chase Exit");
  // the estimate says what it knows, and says so when it has no book
  assert.equal(estimateWords({ estimate: { available: false, note: "no book" } }), "No estimate yet: the desk has no book for this market.");
  // a core of 1.3 sends the ticket's own estimate of a pending Smart Maker proposal: the card shows that line
  const way = { way: "smart_maker", urgency: "normal", usd: 0.21, bps: 0.42, median_s: 24, chance: 0.8, within_s: 60, taker_usd: 0.45 };
  // (L-19: in the words of the ticket's cards, "Smart Maker, about 25 s, costs $0.21"; the share and the chance are in the tooltip)
  assert.equal(wayLine({ way }), "Smart Maker, about 25 s, costs $0.21. Market costs $0.45.");
  assert.equal(estimateWords({ estimate: { available: true, fee_bps: 2, fee_usd: 0.008, slippage_bps: 0 }, way }), "Smart Maker, about 25 s, costs $0.21. Market costs $0.45.");
  assert.match(estimateTitle({ estimate: { available: true }, way }), /^0\.4 bps of the order\. 80% of such orders fill whole without taking\.\nAn estimate, not a quote/);
  assert.equal(wayLine({ way: { ...way, usd: -0.012, bps: null, median_s: null, chance: null } }), "Smart Maker, costs -$0.012. Market costs $0.45.");
  assert.match(estimateTitle({ estimate: { available: true }, way: { ...way, bps: null, chance: null } }), /^An estimate, not a quote/);
  // the owner's lead, 23.12: "Smart Maker ≈ $0.013 (1.3 bps) · ~2 s · 99% | taker $0.047" read as another order than the ticket's
  assert.equal(wayLine({ way: { ...way, usd: 0.013, bps: 1.3, median_s: 2, chance: 0.99, taker_usd: 0.047 } }), "Smart Maker, about 2 s, costs $0.013. Market costs $0.047.");
  assert.equal(wayLine({ way: { ...way, way: "taker", usd: 0.45, median_s: 0, chance: null } }), "Market, at once, costs $0.45.");
  for (const line of [wayLine({ way }), wayLine({ way: { ...way, way: "taker" } })]) assert.doesNotMatch(line, /taker|≈|~|\|/i);
  // one that turns into a taker order is counted as one, in its line and in its tooltip
  const urgent = { method: "smart_maker", urgency: "urgent", size_usd: 1_000, estimate: { available: true, fee_bps: 4.5, fee_usd: 0.45, slippage_bps: 0.5 } };
  assert.equal(estimateWords({ ...urgent, way }), "Costs $0.45 if it is taken at market, $0.21 if it fills first.");
  assert.match(estimateTitle({ ...urgent, way }), /^At market: 4\.5 bps of the order\.\nAn estimate, not a quote/);
  assert.equal(estimateWords(urgent), "Fee $0.45 (4.5 bps) · slippage 0.5 bps");
  assert.match(estimateTitle({ ...urgent, way }), /after about 15 s is taken at market/);
  assert.match(methodHint(urgent), /takes what is left at market/);
  assert.equal(wayLine({ way: null }), null);
  assert.equal(wayLine({}), null);
  assert.equal(estimateWords({ estimate: { available: true, fee_bps: 2, fee_usd: 0.008, slippage_bps: 0 } }), "Fee $0.0080 (2.0 bps) · slippage 0.0 bps");
});

test("a proposal that leaves the queue keeps its outcome on screen for a few seconds; the first push is only the baseline", () => {
  const a = row("pr-a", { created_ms: 1_000 });
  const b = row("pr-b", { created_ms: 2_000 });
  const old = row("pr-old", { status: "rejected" });
  // the first push: what finished before is history, nobody is told of it
  let track = trackFeed(emptyTrack(), readFeed({ pending: [a], finished: [old] }), 10_000);
  assert.equal(track.leaving.length, 0);
  assert.equal(track.started, true);
  track = trackFeed(track, readFeed({ pending: [a, b], finished: [old] }), 11_000);
  assert.equal(track.leaving.length, 0);
  // a is confirmed: it leaves with its final row
  const done = row("pr-a", { status: "executed", execution: { task_id: 3, task_label: "chase#3" } });
  track = trackFeed(track, readFeed({ pending: [b], finished: [done, old] }), 12_000);
  assert.deepEqual(track.leaving.map((l) => [l.id, l.proposal.status]), [["pr-a", "executed"]]);
  assert.equal(liveLeaving(track, 12_000 + RESULT_MS - 1).length, 1);
  assert.equal(liveLeaving(track, 12_000 + RESULT_MS).length, 0, "it goes after its time");
  // the same push again does not say it twice
  assert.equal(trackFeed(track, readFeed({ pending: [b], finished: [done, old] }), 12_300).leaving.length, 1);
  // PAUSE BOTS: every waiting proposal leaves at once, each with the reason
  const gone = row("pr-b", { status: "cancelled", status_reason: "cancelled by PAUSE BOTS" });
  track = trackFeed(track, readFeed({ pending: [], finished: [gone, done, old] }), 13_000);
  assert.deepEqual(track.leaving.map((l) => l.id), ["pr-b", "pr-a"]);
  // one that is gone from the list of finished (it holds the last 20) is told as what it most likely was
  const c = row("pr-c", { created_ms: 5_000, expires_ms: 9_000, ttl_s: 4 });
  let t2 = trackFeed(emptyTrack(), readFeed({ pending: [c], finished: [] }), 6_000);
  t2 = trackFeed(t2, readFeed({ pending: [], finished: [] }), 20_000);
  assert.equal(t2.leaving[0].proposal.status, "expired");
  // an auto-confirmed proposal in PAPER was never waiting here: it shows as a line too
  let t3 = trackFeed(emptyTrack(), readFeed({ pending: [], finished: [] }), 1_000);
  t3 = trackFeed(t3, readFeed({ pending: [], finished: [row("pr-auto", { status: "executed", decided_by: "auto_paper" })] }), 2_000);
  assert.deepEqual(t3.leaving.map((l) => l.id), ["pr-auto"]);
  // a bad outcome stays longer than a good one
  const bad = trackFeed(trackFeed(emptyTrack(), readFeed({ pending: [a], finished: [] }), 1_000), readFeed({ pending: [], finished: [row("pr-a", { status: "failed", status_reason: "x" })] }), 2_000);
  assert.equal(liveLeaving(bad, 2_000 + RESULT_MS + 500).length, 1);
});

test("at most three are drawn: the oldest in full, a line each for the next two, then 'N more'", () => {
  const list = Array.from({ length: 6 }, (_, i) => row(`pr-${i}`, { created_ms: i * 100 }));
  const deck = deckOf(list, []);
  assert.equal(deck.full.id, "pr-0");
  assert.deepEqual(deck.lines.map((p) => p.id), ["pr-1", "pr-2"]);
  assert.equal(deck.more, 3);
  assert.equal(deckOf([], []).full, null);
  assert.equal(deckOf(list.slice(0, 1), []).more, 0);
  assert.equal(deckOf(list.slice(0, 2), []).lines.length, 1);
  // a new proposal joins at the bottom: the card the person is about to press does not move
  const later = [...list.slice(0, 2), row("pr-new", { created_ms: 900 })];
  assert.equal(deckOf(later, []).full.id, "pr-0");
  // outcomes: two lines, the rest counted
  const leaving = [1, 2, 3, 4].map((n) => ({ id: `r${n}`, proposal: row(`r${n}`, { status: "cancelled" }), since: 0 }));
  const withResults = deckOf([], leaving);
  assert.equal(withResults.results.length, 2);
  assert.equal(withResults.resultsMore, 2);
});

test("the notice calls a strategy's proposal a strategy's and an agent's an agent's, under the name the source gave", () => {
  assert.equal(kindWord({ source: "script" }), "Strategy");
  assert.equal(kindWord({ source: "mcp" }), "Agent");
  assert.equal(kindWord({ source: undefined }), "Agent");
  assert.equal(sourceName(row("pr-1", { source: "script", client: "EMA cross", label: "script:EMA cross" })), "script:EMA cross");
  assert.deepEqual(sourceChoices([row("pr-1", { source: "script", client: "EMA cross", label: "script:EMA cross" }), row("pr-2")]).map((c) => c.value), ["all", "mcp:cursor", "script:EMA cross"]);
});

test("the history is filtered by agent and by outcome", () => {
  const rows = [row("pr-1", { status: "executed" }), row("pr-2", { status: "rejected", label: "mcp:other", client: "other" }), row("pr-3", { status: "expired" })];
  assert.deepEqual(sourceChoices(rows).map((c) => c.value), ["all", "mcp:cursor", "mcp:other"]);
  assert.equal(filterHistory(rows, { source: "all", status: "all" }).length, 3);
  assert.deepEqual(filterHistory(rows, { source: "mcp:other", status: "all" }).map((p) => p.id), ["pr-2"]);
  assert.deepEqual(filterHistory(rows, { source: "all", status: "expired" }).map((p) => p.id), ["pr-3"]);
  assert.equal(filterHistory(rows, { source: "mcp:other", status: "expired" }).length, 0);
});

// ---- where the stack stands

test("the stack stands on nothing that can be pressed, keeps its place while it is clear, and says when no place is clean", () => {
  const viewport = { w: 1366, h: 768 };
  const size = { w: 380, h: 200 };
  const at = (input) => placeStack({ size, viewport, top: 60, keepouts: [], controls: [], ...input });
  // an empty page: the top centre under the header
  assert.deepEqual(at({}), { left: 493, top: 60, clean: true });
  // a control in the way: the stack goes down, past it
  const moved = at({ controls: [{ left: 480, top: 60, right: 900, bottom: 100 }] });
  assert.equal(moved.clean, true);
  assert.ok(moved.top >= 100 || moved.left + size.w <= 480 || moved.left >= 900, JSON.stringify(moved));
  // a keep-out zone (CANCEL ALL, the order entry) is never touched, a control is avoided where there is room
  const zone = { left: 400, top: 60, right: 1000, bottom: 700 };
  const away = at({ keepouts: [zone] });
  assert.ok(away.left + size.w <= zone.left - 8 || away.left >= zone.right + 8, JSON.stringify(away));
  // it keeps the place it holds while that is clear (a card that jumped under the pointer would be pressed by mistake)
  assert.deepEqual(at({ keep: { left: 100, top: 300 }, controls: [{ left: 480, top: 60, right: 900, bottom: 100 }] }), { left: 100, top: 300, clean: true });
  // and leaves it when something lies there now
  const left = at({ keep: { left: 100, top: 300 }, keepouts: [{ left: 90, top: 290, right: 200, bottom: 320 }] });
  assert.notDeepEqual({ left: left.left, top: left.top }, { left: 100, top: 300 });
  // controls everywhere: no clean place, but the zones are still kept clear
  const wall = at({ controls: [{ left: 0, top: 0, right: 1366, bottom: 768 }], keepouts: [{ left: 0, top: 0, right: 300, bottom: 768 }] });
  assert.equal(wall.clean, false);
  assert.ok(wall.left >= 308);
  // a keep-out zone over the whole page: no place at all
  assert.equal(at({ keepouts: [{ left: 0, top: 0, right: 1366, bottom: 768 }] }), null);
  // never off the window
  const edge = at({ viewport: { w: 400, h: 300 }, size: { w: 380, h: 200 } });
  assert.ok(edge.left >= 4 && edge.left + 380 <= 396 && edge.top + 200 <= 296);
});

test("where the page has no clean place the stack covers passive content only, as little as it can, and never a tab strip", () => {
  const viewport = { w: 1280, h: 720 };
  const size = { w: 380, h: 200 };
  const at = (input) => placeStack({ size, viewport, top: 54, keepouts: [], controls: [], needed: [], ...input });
  // a tab strip under the header with its tabs, and a table of buttons (passive rows) over the rest of the page
  const tabs = { left: 0, top: 54, right: 1280, bottom: 94 };
  const rows = Array.from({ length: 12 }, (_, i) => ({ left: 300 + (i % 2) * 400, top: 100 + Math.floor(i / 2) * 90, right: 680 + (i % 2) * 400, bottom: 180 + Math.floor(i / 2) * 90 }));
  const page = { controls: [tabs, ...rows], needed: [tabs] };
  const spot = at(page);
  assert.equal(spot.clean, false);
  assert.equal(spot.covers, "passive");
  const box = { left: spot.left, top: spot.top, right: spot.left + size.w, bottom: spot.top + size.h };
  const touches = (a, b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
  assert.equal(touches(box, tabs), false, "the tab strip is never covered");
  // the place covers the least of the passive rows that any place can: no other place on the grid covers less
  const area = (r) => rows.reduce((sum, c) => sum + Math.max(0, Math.min(r.right, c.right) - Math.max(r.left, c.left)) * Math.max(0, Math.min(r.bottom, c.bottom) - Math.max(r.top, c.top)), 0);
  for (let top = 94; top + size.h <= 716; top += 8) for (let left = 4; left + size.w <= 1276; left += 16) assert.ok(area(box) <= area({ left, top, right: left + size.w, bottom: top + size.h }) + 1e-9, `${left},${top} covers less`);
  // a keep-out zone is still never touched, in the passive step too
  const zone = { left: 400, top: 94, right: 880, bottom: 716 };
  const around = at({ ...page, keepouts: [zone] });
  assert.ok(around.left + size.w <= zone.left - 8 || around.left >= zone.right + 8, JSON.stringify(around));
  // the place it holds is kept while it covers nothing needed (it does not jump about under the pointer)
  assert.deepEqual(at({ ...page, keep: { left: 20, top: 400 } }), { left: 20, top: 400, clean: false, covers: "passive" });
  // and leaves it when it would lie on a tab strip
  const moved = at({ ...page, keep: { left: 20, top: 60 } });
  assert.ok(!(moved.left === 20 && moved.top === 60));
  // only when the tab strips leave no place at all is the first place clear of the zones taken, and it says so
  const everywhere = at({ controls: [{ left: 0, top: 0, right: 1280, bottom: 720 }], needed: [{ left: 0, top: 0, right: 1280, bottom: 720 }] });
  assert.equal(everywhere.covers, "needed");
  // a clean page is unchanged: nothing is covered and the answer has no `covers`
  assert.deepEqual(at({}), { left: 450, top: 54, clean: true });
});

// ---- the settings and what they say

test("each limit's tooltip says what it does, its bounds (the core's) and its default (the desk's own, as the sandbox starts with)", () => {
  const sim = new DemoDesk({ seed: 42, now: 1_795_800_000_000, warmupTicks: 5 });
  sim.attach(() => {});
  const have = sim.request("GET", "/api/proposals?finished=1").body.data.settings;
  const num = (n) => n.toLocaleString("en-US");
  for (const key of Object.keys(RANGES)) {
    const help = limitHelp(key);
    const { min, max } = RANGES[key];
    assert.match(help, new RegExp(`from \\$?${num(min)} to \\$?${num(max)}`, "i"), `${key}: its bounds are in the tooltip: ${help}`);
    assert.ok(help.length > 80 && help.length < 330, `${key}: what it does, in a sentence or two`);
    assert.ok(!/[\u2014\u2013]/.test(help), "no long dash");
  }
  assert.ok(limitHelp("max_usd_per_proposal").includes("$" + have.max_usd_per_proposal + " by default"));
  assert.ok(limitHelp("max_usd_per_hour").includes("$" + have.max_usd_per_hour + " by default"));
  assert.ok(limitHelp("max_pending").includes(have.max_pending + " by default"));
  assert.ok(limitHelp("ttl_default_s").includes(have.ttl_default_s + " by default"));
  assert.equal(have.double_confirm_usd, have.max_usd_per_proposal / 2, "the sandbox's default is half the limit per proposal");
  assert.match(limitHelp("double_confirm_usd"), /half the limit per proposal by default/);
});

test("each limit is checked against the core's range before it is sent, and the core decides again", () => {
  const s = { max_usd_per_proposal: 100, max_usd_per_hour: 500 };
  assert.equal(limitProblem("max_usd_per_proposal", "80", s), null);
  assert.equal(limitProblem("max_usd_per_proposal", "9", s), "From 10 to 100,000.");
  assert.equal(limitProblem("max_usd_per_proposal", "600", s), "Not above the limit per hour.");
  // empty or 0: no limit (owner 19.12), for the three limits that may be left empty
  assert.equal(limitProblem("max_usd_per_proposal", "", s), null);
  assert.equal(limitProblem("max_usd_per_proposal", "0", s), null);
  assert.equal(limitProblem("max_usd_per_hour", "", s), null);
  assert.equal(limitProblem("max_usd_per_hour", "50", { max_usd_per_proposal: 0, max_usd_per_hour: 0 }), null, "no limit per proposal: an hourly one is not held to it");
  assert.equal(limitProblem("double_confirm_usd", ""), "Enter a number.");
  assert.equal(limitProblem("max_usd_per_proposal", "abc", s), "Enter a number.");
  assert.equal(limitProblem("max_usd_per_hour", "50", s), "Not below the limit per proposal.");
  assert.equal(limitProblem("max_usd_per_hour", "2000", s), null);
  assert.equal(limitProblem("max_pending", "0"), null);
  assert.equal(limitProblem("max_pending", "51"), "From 1 to 50.");
  assert.equal(limitProblem("max_pending", "2.5"), "Enter a whole number.");
  assert.equal(limitProblem("max_pending", "10"), null);
  assert.equal(limitProblem("double_confirm_usd", "0.5"), "From 1 to 1,000,000.");
  assert.equal(limitProblem("double_confirm_usd", "30"), null);
  assert.equal(limitProblem("ttl_default_s", "4"), "From 5 to 300.");
  assert.equal(limitProblem("ttl_default_s", "301"), "From 5 to 300.");
  assert.equal(limitProblem("ttl_default_s", "90"), null);
  assert.equal(limitProblem("ttl_default_s", "45.5"), "Enter a whole number.");
});

test("Auto-confirm in PAPER: off by default, never in LIVE, and its words say which", () => {
  const feed = (mode, on, active) => ({ mode, settings: { auto_confirm_paper: on }, auto_confirm_active: active });
  assert.deepEqual(autoConfirmState(feed("paper", false, false), "paper"), { on: false, active: false, locked: false, note: "Off: every proposal waits for you." });
  const paperOn = autoConfirmState(feed("paper", true, true), "paper");
  assert.equal(paperOn.active, true);
  assert.equal(paperOn.locked, false);
  assert.match(paperOn.note, /confirmed at once/);
  // LIVE: the switch cannot be used, whatever it holds, and nothing is active
  const liveOn = autoConfirmState(feed("live", true, false), "live");
  assert.deepEqual({ on: liveOn.on, active: liveOn.active, locked: liveOn.locked }, { on: true, active: false, locked: true });
  assert.match(liveOn.note, /Never in Live/);
  assert.equal(autoConfirmState(feed("live", false, false), "live").locked, true);
  // the core's word wins over the page's guess; a core that sends no mode is read from the hello
  assert.equal(autoConfirmState(feed("paper", true, true), "live").locked, false);
  assert.equal(autoConfirmState({ settings: { auto_confirm_paper: true } }, "live").locked, true);
  assert.equal(autoConfirmState(null, undefined).locked, false);
  // the chip: the core says it is active and the desk is not LIVE; a LIVE desk never wears it, whatever a push said
  assert.equal(autoConfirmChipOn({ mode: "paper", auto_confirm_active: true }, "paper"), true);
  assert.equal(autoConfirmChipOn({ mode: "paper", auto_confirm_active: false }, "paper"), false);
  assert.equal(autoConfirmChipOn({ mode: "live", auto_confirm_active: true }, "live"), false);
  assert.equal(autoConfirmChipOn({ auto_confirm_active: true }, "live"), false);
  assert.equal(autoConfirmChipOn(undefined, "paper"), false);
  assert.equal(autoConfirmState({ mode: "live", settings: { auto_confirm_paper: true }, auto_confirm_active: true }, "live").active, false);
});

test("a read-only or a stopped MCP says proposals are off, and why", () => {
  assert.equal(proposalsOffReason(null), null);
  assert.match(proposalsOffReason({ enabled: false, read_only: true }), /MCP server is off/);
  assert.match(proposalsOffReason({ enabled: true, read_only: true }), /Read-only is on: an agent can read the desk but cannot propose/);
  assert.equal(proposalsOffReason({ enabled: true, read_only: false }), null);
});

test("a refusal of the confirm is told in plain words by its code, whatever hint came in front", () => {
  assert.equal(refusalCode({ code: "expired" }), "expired");
  assert.equal(refusalCode(new Error("not_pending: this proposal is already executed")), "not_pending");
  // `explain` puts a hint in front of a text it knows: the code is still found
  assert.equal(refusalCode(new Error("The order is below Hyperliquid's $10 minimum. Raise the size to $10 or more.\nHyperliquid: refused: Order must have minimum value of $10.")), "refused");
  assert.equal(refusalCode(new Error("nothing")), "");
  assert.match(refusalWords("expired", "expired: x").text, /expired before it was confirmed\. Nothing was sent/);
  assert.match(refusalWords("bots_paused", "").text, /PAUSE BOTS is on/);
  // a confirm during a FLATTEN ALL run: its own words, a warning (nothing is wrong with the proposal), and it says the proposal still waits
  const flattening = refusalWords("flattening", "flattening: the desk is flattening (FLATTEN ALL is still closing positions): nothing is confirmed until it is over, a few seconds");
  assert.equal(flattening.tone, "warn");
  assert.match(flattening.text, /The desk is flattening: nothing is confirmed until FLATTEN ALL is over/);
  assert.match(flattening.text, /The proposal still waits/);
  assert.equal(refusalCode(new Error("flattening: the desk is flattening (FORCE FLATTEN is still closing positions): nothing is confirmed until it is over")), "flattening");
  assert.match(refusalWords("view_only", "").text, /Another window holds the control/);
  assert.deepEqual(refusalWords("refused", "refused: 1-click trading is off - unlock it").tone, "error");
  assert.equal(refusalWords("refused", "refused: 1-click trading is off - unlock it").text, "Not started: 1-click trading is off - unlock it");
  assert.equal(refusalWords("", "plain words").text, "plain words");
});

// ---- the safety of the surface: a confirm sends the id and nothing else

test("a confirm sends only the proposal's id and `double`: the page never rebuilds the order from what a card says", () => {
  const source = readFileSync(path.join(UI, "src/proposalsStore.ts"), "utf8");
  assert.ok(source.includes("post(`/api/proposals/${encodeURIComponent(id)}/confirm`, step.double ? { double: true } : {})"), "the confirm: the id in the route, and `double` on the second press");
  assert.ok(source.includes("post(`/api/proposals/${encodeURIComponent(id)}/reject`, {})"), "the reject: the id in the route and nothing else");
  // every request this module makes: those two, the settings and the reads
  const routes = [...source.matchAll(/\b(?:post|get)(?:<[^>]*>)?\(\s*[`"]([^`"]+)[`"]/g)].map((m) => m[1].replace(/\$\{[^}]+\}/g, "<id>"));
  assert.deepEqual(routes.sort(), ["/api/proposals/<id>/confirm", "/api/proposals/<id>/reject", "/api/proposals/settings", "/api/proposals?finished=300"].sort());
  // the order's own routes are named nowhere in the page's side of the queue
  for (const file of ["src/proposalsStore.ts", "src/proposals.ts", "src/components/ProposalsToasts.tsx", "src/components/ProposalsTab.tsx", "src/components/ProposalsParts.tsx", "src/components/ProposalsSettings.tsx"]) {
    const text = readFileSync(path.join(UI, file), "utf8");
    for (const route of ["/api/chase/start", "/api/oneclick/order", "/api/positions/chase-exit", "/api/order/market"]) assert.ok(!text.includes(route), `${file} names ${route}`);
    // the agent's words are drawn as text: no raw HTML anywhere on this surface, and no link made of them
    assert.ok(!/dangerouslySetInnerHTML|innerHTML|insertAdjacentHTML/.test(text), `${file} draws raw HTML`);
    assert.ok(!/<a\s/.test(text) || file.endsWith("Settings.tsx"), `${file} has a link`);
  }
});

// ---- the simulated core keeps the real core's rules

/** A desk of the simulated queue's own: two markets, a clock the test moves, the order form's routes recorded. */
function hostOf(extra = {}) {
  const state = { now: 1_000_000, mode: "paper", paused: false, oneClick: true, sent: [], logs: [], positions: { ETH: 0.5 }, stale: false, ...extra };
  const markets = {
    BTC: { coin: "BTC", name: "BTC", spot: false, mid: 64_000, bid: 63_999, ask: 64_001, tick: 1, makerBps: 1.5, builderBps: 0.5, takerBps: 4.5 },
    ETH: { coin: "ETH", name: "ETH", spot: false, mid: 3_000, bid: 2_999.9, ask: 3_000.1, tick: 0.1, makerBps: 1.5, builderBps: 0.5, takerBps: 4.5 },
    "HYPE/USDC": { coin: "@107", name: "HYPE/USDC", spot: true, mid: 40, bid: 39.99, ask: 40.01, tick: 0.01, makerBps: 1.5, builderBps: 0.5, takerBps: 4.5 },
  };
  const host = {
    state,
    now: () => state.now,
    mode: () => state.mode,
    botsPaused: () => state.paused,
    market: (coin) => markets[coin] ?? null,
    position: (coin) => state.positions[coin] ?? 0,
    stale: () => state.stale,
    oneClick: () => state.oneClick,
    run: (route, body) => {
      state.sent.push([route, body]);
      if (route === "/api/oneclick/order" && !state.oneClick) return { ok: false, error: "1-click trading is off - unlock it in the order book header first" };
      return { ok: true, data: route === "/api/oneclick/order" ? { ok: true } : { id: state.sent.length } };
    },
    log: (kind, coin, detail, result, ok) => state.logs.push({ kind, coin, detail, result, ok }),
    refuse: (message, status = 400, code) => {
      throw Object.assign(new Error(message), { status, code });
    },
  };
  return host;
}

const propose = (sim, extra = {}) => sim.propose({ coin: "BTC", side: "buy", size_usd: 20, client: "cursor", ...extra });
const refusal = (fn) => {
  try {
    fn();
  } catch (error) {
    return error;
  }
  assert.fail("it was not refused");
};

test("the simulated queue: a proposal waits and sends nothing; a confirm starts what the order form starts, once", () => {
  const host = hostOf();
  const sim = new SimProposals(host);
  const p = propose(sim, { reason: "why" });
  assert.match(p.id, /^pr-[0-9a-f]{8}$/);
  assert.deepEqual({ status: p.status, source: p.source, label: p.label, ttl: p.ttl_s, needs: p.needs_double_confirm, mode: p.mode }, { status: "pending", source: "mcp", label: "mcp:cursor", ttl: 45, needs: false, mode: "paper" });
  assert.equal(p.expires_ms - p.created_ms, 45_000);
  assert.equal(p.estimate.available, true);
  assert.equal(host.state.sent.length, 0, "nothing is sent while it waits");
  assert.equal(sim.view().pending.length, 1);
  assert.equal(sim.view().seq, 1);
  const done = sim.request("POST", `/api/proposals/${p.id}/confirm`, new URLSearchParams(), {});
  assert.equal(done.status, "executed");
  assert.equal(done.decided_by, "desk");
  assert.deepEqual(host.state.sent, [["/api/chase/start", { coin: "BTC", is_buy: true, usd: 20, offset_ticks: 0, exchange_stop: undefined }]]);
  assert.equal(done.execution.task_id, 1);
  assert.equal(done.execution.task_label, "chase#1");
  assert.equal(sim.view().pending.length, 0);
  assert.equal(sim.view().finished[0].id, p.id);
  // decided at most once
  const again = refusal(() => sim.request("POST", `/api/proposals/${p.id}/confirm`, new URLSearchParams(), {}));
  assert.deepEqual([again.code, again.status], ["not_pending", 409]);
  assert.equal(host.state.sent.length, 1);
  assert.equal(refusal(() => sim.request("POST", "/api/proposals/pr-nope/confirm", new URLSearchParams(), {})).code, "not_found");
  assert.ok(host.state.logs.some((l) => l.detail.includes("waiting for a person")) && host.state.logs.some((l) => l.detail.endsWith("started")));
});

test("the simulated queue: the other methods send the order form's request for them, and a refusal of the desk fails the proposal for good", () => {
  const host = hostOf();
  const sim = new SimProposals(host);
  const stop = propose(sim, { stop_price: 63_000 });
  sim.request("POST", `/api/proposals/${stop.id}/confirm`, new URLSearchParams(), {});
  assert.deepEqual(host.state.sent[0][1].exchange_stop, { stop_px: 63_000 });
  const limit = sim.propose({ coin: "ETH", side: "buy", size_usd: 30, method: "limit", limit_price: 2_990, client: "cursor" });
  assert.equal(limit.limit_px, 2_990);
  const sold = sim.request("POST", `/api/proposals/${limit.id}/confirm`, new URLSearchParams(), {});
  assert.equal(host.state.sent.at(-1)[0], "/api/oneclick/order");
  assert.deepEqual(host.state.sent.at(-1)[1], { coin: "ETH", is_buy: true, px: 2_990, usd: 30 });
  assert.equal(sold.execution.task_id, undefined);
  assert.match(sold.execution.cloid, /^0x/);
  // chase_exit: the fraction of the position the size is of it (0.5 ETH at 3000 = 1500: $30 is 2%)
  const exit = sim.propose({ coin: "ETH", side: "sell", size_usd: 30, method: "chase_exit", client: "cursor" });
  sim.request("POST", `/api/proposals/${exit.id}/confirm`, new URLSearchParams(), {});
  assert.deepEqual(host.state.sent.at(-1), ["/api/positions/chase-exit", { coin: "ETH", fraction: 30 / 1500 }]);
  // 1-click locked: the confirm is refused as a click is, the proposal is failed for good, and the agent proposes again
  host.state.oneClick = false;
  const locked = sim.propose({ coin: "BTC", side: "buy", size_usd: 30, method: "limit", limit_price: 63_000, client: "cursor" });
  assert.deepEqual(sim.view().pending.find((p) => p.id === locked.id).warnings.map((w) => w.slice(0, 25)), ["1-click trading is locked"]);
  const refused = refusal(() => sim.request("POST", `/api/proposals/${locked.id}/confirm`, new URLSearchParams(), {}));
  assert.deepEqual([refused.code, refused.status], ["refused", 409]);
  assert.match(refused.message, /^refused: 1-click trading is off/);
  const failed = sim.view().finished[0];
  assert.equal(failed.status, "failed");
  assert.match(failed.status_reason, /1-click trading is off/);
  assert.equal(sim.view().pending.length, 0);
});

test("the simulated queue: a reject sends nothing; the limits refuse and name themselves; one waits per agent and market", () => {
  const host = hostOf();
  const sim = new SimProposals(host);
  const p = propose(sim);
  const r = sim.request("POST", `/api/proposals/${p.id}/reject`, new URLSearchParams(), {});
  assert.deepEqual([r.status, r.decided_by, r.status_reason, r.mid_at_decision], ["rejected", "desk", "rejected at the desk", 64_000]);
  assert.equal(host.state.sent.length, 0);
  const code = (args) => refusal(() => propose(sim, args)).message.split(":")[0];
  assert.equal(code({ coin: "NOPE" }), "unknown_market");
  assert.equal(code({ size_usd: 9 }), "below_minimum");
  assert.equal(code({ size_usd: 250 }), "limit_per_proposal");
  assert.match(refusal(() => propose(sim, { size_usd: 250 })).message, /this proposal is \$250\.00, above the \$100\.00 limit per proposal/);
  assert.equal(code({ method: "limit" }), "bad_proposal", "a limit needs its price");
  assert.equal(code({ limit_price: 63_000 }), "bad_proposal", "a price belongs to a limit");
  assert.equal(code({ method: "limit", limit_price: 64_005 }), "bad_proposal", "a post-only buy through the ask crosses the book");
  assert.equal(code({ stop_price: 65_000 }), "bad_proposal", "a buy's stop stands below the price");
  assert.equal(code({ method: "chase_exit", side: "sell" }), "no_position");
  assert.equal(code({ coin: "HYPE/USDC", stop_price: 30 }), "bad_proposal", "no stop on spot");
  // one waiting on a market for the agents together
  propose(sim);
  assert.equal(code({}), "limit_one_per_market");
  // under another name it is still the agents' one place on the market, as in the core (an agent names itself)
  assert.match(refusal(() => propose(sim, { client: "another" })).message, /^limit_one_per_market: an agent already has a proposal waiting on BTC: one per market for agents, whatever the name/);
  // a strategy has the name the person gave it: its place on the market is its own
  assert.equal(propose(sim, { client: "my-script", source: "script" }).client, "my-script");
  // the hour: every proposal made in the last 60 minutes that was not rejected counts (the rejected one above does not)
  const hour = new SimProposals(hostOf());
  for (const coin of ["BTC", "ETH", "HYPE/USDC"]) hour.propose({ coin, side: "buy", size_usd: 100, client: "c" });
  hour.propose({ coin: "BTC", side: "buy", size_usd: 100, client: "d", source: "script" });
  hour.propose({ coin: "ETH", side: "buy", size_usd: 100, client: "d", source: "script" });
  assert.match(refusal(() => hour.propose({ coin: "HYPE/USDC", side: "buy", size_usd: 20, client: "d", source: "script" })).message, /^limit_per_hour: \$500\.00 was proposed in the last hour; this \$20\.00 would make \$520\.00, above the \$500\.00 hourly limit/);
});

test("the simulated queue: a close is not held to the dollar limits, is capped to the position and cannot open or grow one", () => {
  // 5 ETH at 3000: a position of $15,000 against a limit of $100 per proposal and $100 an hour
  const host = hostOf({ positions: { ETH: 5 } });
  const sim = new SimProposals(host);
  sim.request("POST", "/api/proposals/settings", new URLSearchParams(), { max_usd_per_hour: 100 });
  const exit = sim.propose({ coin: "ETH", side: "sell", size_usd: 1_000_000, method: "chase_exit", client: "cursor" });
  assert.equal(exit.size_usd, 15_000, "a million dollars of close is the position, no more");
  assert.equal(sim.view().used.hour_usd, 0, "the hour does not count a close");
  // entries have no exemption, and a close takes none from them
  const entry = (extra) => refusal(() => sim.propose({ coin: "BTC", side: "buy", size_usd: 150, client: "cursor", ...extra }));
  assert.equal(entry({}).code, "limit_per_proposal");
  assert.equal(sim.propose({ coin: "BTC", side: "buy", size_usd: 100, client: "cursor" }).status, "pending");
  assert.equal(refusal(() => sim.propose({ coin: "HYPE/USDC", side: "buy", size_usd: 20, client: "cursor" })).code, "limit_per_hour");
  // the side that would add to the position, and a market with nothing held, are refused
  assert.equal(refusal(() => sim.propose({ coin: "ETH", side: "buy", size_usd: 1_000_000, method: "chase_exit", client: "other" })).code, "no_position");
  assert.equal(refusal(() => sim.propose({ coin: "BTC", side: "sell", size_usd: 1_000_000, method: "chase_exit", client: "other" })).code, "no_position");
  // it still waits for a person, needs the second press above the double-confirm size, and is the whole position at most
  assert.equal(exit.status, "pending");
  assert.equal(exit.needs_double_confirm, true);
  assert.equal(refusal(() => sim.request("POST", `/api/proposals/${exit.id}/confirm`, new URLSearchParams(), {})).code, "double_confirm_required");
  assert.equal(host.state.sent.length, 0, "nothing was sent");
  sim.request("POST", `/api/proposals/${exit.id}/confirm`, new URLSearchParams(), { double: true });
  assert.deepEqual(host.state.sent.at(-1), ["/api/positions/chase-exit", { coin: "ETH", fraction: 1 }]);
  // a position under the minimum of a passive close is not proposed for
  const small = new SimProposals(hostOf({ positions: { ETH: 0.002 } }));
  assert.equal(refusal(() => small.propose({ coin: "ETH", side: "sell", size_usd: 500, method: "chase_exit", client: "cursor" })).code, "below_minimum");
  // the queue's own length still holds a close
  const queue = new SimProposals(hostOf({ positions: { ETH: 5 } }));
  queue.request("POST", "/api/proposals/settings", new URLSearchParams(), { max_pending: 1 });
  queue.propose({ coin: "BTC", side: "buy", size_usd: 20, client: "cursor" });
  assert.equal(refusal(() => queue.propose({ coin: "ETH", side: "sell", size_usd: 20, method: "chase_exit", client: "cursor" })).code, "limit_pending");
});

test("the simulated queue: the time to live, the double confirm, and what clears the queue", () => {
  const host = hostOf();
  const sim = new SimProposals(host);
  // ttl: the agent's own time wins, 5 to 300, else the default
  assert.equal(propose(sim, { ttl_seconds: 20 }).ttl_s, 20);
  assert.equal(propose(sim, { coin: "ETH", ttl_seconds: 1 }).ttl_s, 5);
  assert.equal(propose(sim, { coin: "HYPE/USDC", ttl_seconds: 9999 }).ttl_s, 300);
  sim.request("POST", "/api/proposals/settings", new URLSearchParams(), { ttl_default_s: 90 });
  const fresh = new SimProposals(host);
  fresh.request("POST", "/api/proposals/settings", new URLSearchParams(), { ttl_default_s: 90 });
  assert.equal(propose(fresh).ttl_s, 90);
  assert.equal(fresh.view().ttl.default_s, 90);
  // time runs out: it leaves as expired and is never sent; a confirm after it says so
  host.state.now += 6_000;
  sim.step();
  const view = sim.view();
  assert.deepEqual(view.finished.map((p) => [p.ttl_s, p.status, p.status_reason]), [[5, "expired", "not decided within 5 s"]]);
  assert.equal(view.pending.length, 2);
  host.state.now += 15_000;
  const late = view.pending.find((p) => p.ttl_s === 20);
  const gone = refusal(() => sim.request("POST", `/api/proposals/${late.id}/confirm`, new URLSearchParams(), {}));
  assert.deepEqual([gone.code, gone.status], ["expired", 410]);
  assert.equal(sim.view().finished.find((p) => p.id === late.id).status, "expired");
  assert.equal(host.state.sent.length, 0, "nothing of what expired was sent");
  // double confirm: above half the limit per proposal, the confirm wants {"double": true}
  const big = new SimProposals(hostOf());
  const p = propose(big, { size_usd: 80 });
  assert.equal(p.needs_double_confirm, true);
  const once = refusal(() => big.request("POST", `/api/proposals/${p.id}/confirm`, new URLSearchParams(), {}));
  assert.deepEqual([once.code, once.status], ["double_confirm_required", 409]);
  assert.equal(big.view().pending.length, 1, "it stays pending");
  assert.equal(big.request("POST", `/api/proposals/${p.id}/confirm`, new URLSearchParams(), { double: true }).status, "executed");
  assert.equal(propose(big, { coin: "ETH", size_usd: 50 }).needs_double_confirm, false, "above it, not at it");
  // PAUSE BOTS, CANCEL ALL, FLATTEN ALL clear the queue, and while PAUSE BOTS is on none is taken or confirmed
  const clear = hostOf();
  const q = new SimProposals(clear);
  const a = propose(q);
  propose(q, { coin: "ETH" });
  q.clear("CANCEL ALL");
  assert.deepEqual(q.view().finished.map((x) => [x.status, x.status_reason]), [["cancelled", "cancelled by CANCEL ALL"], ["cancelled", "cancelled by CANCEL ALL"]]);
  assert.equal(q.view().pending.length, 0);
  const b = propose(q);
  clear.state.paused = true;
  assert.equal(refusal(() => q.request("POST", `/api/proposals/${b.id}/confirm`, new URLSearchParams(), {})).code, "bots_paused");
  q.step();
  assert.equal(q.view().finished[0].status_reason, "cancelled by PAUSE BOTS");
  assert.equal(refusal(() => propose(q)).message.split(":")[0], "bots_paused");
  assert.equal(a.status, "pending", "the row handed to the agent was the one at that time");
  assert.equal(clear.state.sent.length, 0);
});

test("the simulated queue: the limits change whole or not at all; Auto-confirm confirms in PAPER only, never in LIVE", () => {
  const host = hostOf();
  const sim = new SimProposals(host);
  const set = (body) => sim.request("POST", "/api/proposals/settings", new URLSearchParams(), body);
  for (const bad of [{ max_usd_per_proposal: 5 }, { max_usd_per_hour: 50 }, { max_pending: 51 }, { max_pending: 2.5 }, { auto_confirm_paper: "yes" }, { ttl_default_s: 4 }, { ttl_default_s: 301 }, { nope: 1 }, { double_confirm_usd: 0 }]) {
    const error = refusal(() => set(bad));
    assert.deepEqual([error.status, error.code], [400, "error"], JSON.stringify(bad));
  }
  assert.match(refusal(() => set({ nope: 1 })).message, /unknown setting 'nope'/);
  // one bad value changes nothing of the rest
  refusal(() => set({ max_usd_per_proposal: 80, max_pending: 99 }));
  assert.equal(sim.view().settings.max_usd_per_proposal, 100);
  assert.equal(set({ max_usd_per_proposal: 80, ttl_default_s: 60 }).max_usd_per_proposal, 80);
  assert.equal(sim.view().settings.double_confirm_usd, 40, "half the limit while none is set");
  assert.equal(sim.view().settings.double_confirm_is_default, true);
  assert.equal(set({ double_confirm_usd: 30 }).double_confirm_usd, 30);
  assert.equal(sim.view().settings.double_confirm_is_default, false);
  assert.equal(set({ double_confirm_usd: null }).double_confirm_usd, 40);
  // every limit may be left empty: null or 0 is no limit, a person still confirms (owner 19.12)
  const free = set({ max_usd_per_proposal: null, max_usd_per_hour: 0, max_pending: null });
  assert.deepEqual([free.max_usd_per_proposal, free.max_usd_per_hour, free.max_pending], [0, 0, 0]);
  const big = propose(sim, { coin: "HYPE/USDC", size_usd: 50_000, client: "another agent" });
  assert.equal(big.status, "pending", "no limit: a large proposal waits for a person");
  set({ max_usd_per_proposal: 100, max_pending: 10 });
  // auto-confirm: PAPER executes at once, as `auto_paper`, and the chip's flag is on
  set({ auto_confirm_paper: true });
  assert.equal(sim.view().auto_confirm_active, true);
  const auto = propose(sim);
  assert.deepEqual([auto.status, auto.decided_by], ["executed", "auto_paper"]);
  assert.equal(host.state.sent.length, 1);
  // LIVE: the setting stays on and nothing is confirmed by itself
  host.state.mode = "live";
  assert.equal(sim.view().auto_confirm_active, false);
  const live = propose(sim, { coin: "ETH" });
  assert.equal(live.status, "pending");
  assert.equal(live.mode, "live");
  assert.equal(host.state.sent.length, 1, "LIVE sent nothing by itself");
  assert.equal(sim.view().settings.auto_confirm_paper, true);
});

test("the simulated queue answers the routes as the core does: the history list, a refusal with its code, the page's reads", () => {
  const sim = new SimProposals(hostOf());
  for (let i = 0; i < 25; i += 1) {
    const p = propose(sim, { coin: i % 2 ? "BTC" : "ETH", client: `c${i}` });
    sim.request("POST", `/api/proposals/${p.id}/reject`, new URLSearchParams(), {});
  }
  assert.equal(sim.view().finished.length, 20, "the push carries the last 20");
  assert.equal(sim.view().finished_total, 25);
  const all = sim.request("GET", "/api/proposals", new URLSearchParams("finished=300"), {});
  assert.equal(all.finished.length, 25);
  assert.equal(sim.request("GET", "/api/proposals", new URLSearchParams("finished=3"), {}).finished.length, 3);
  const feed = readFeed(all);
  assert.equal(feed.finished.length, 25, "the page reads what the sandbox sends");
  assert.equal(sim.handles("POST", "/api/proposals/settings"), true);
  assert.equal(sim.handles("GET", "/api/proposals"), true);
  assert.equal(sim.handles("GET", "/api/proposalsX"), false);
});
