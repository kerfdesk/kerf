// What the desk says about its mode (src/modeLine.ts): the header chip, the line after an account is bound
// ("PAPER - <why>"), the button that goes LIVE, the list of what stands in its way with what to do for each,
// and the order of the answer of a route against the `hello` the page already has. Run: npm test.
import assert from "node:assert/strict";
import { test } from "node:test";
import { UNLOCK_TODO, blockerTodo, chipText, currentMode, goLiveLabel, goLiveOf, modeFacts, modeLine, noteModeAnswer, requestGoLive, goLiveRequest } from "../src/modeLine.ts";

test("the chip says PAPER, LIVE · MAINNET or LIVE · TESTNET (as the top bar does), and the button says GO LIVE with the network", () => {
  assert.equal(chipText("paper", "mainnet"), "PAPER");
  assert.equal(chipText("paper", "testnet"), "PAPER");
  assert.equal(chipText("live", "mainnet"), "LIVE · MAINNET");
  assert.equal(chipText("live", "testnet"), "LIVE · TESTNET");
  assert.equal(goLiveLabel("mainnet"), "GO LIVE (MAINNET)");
  assert.equal(goLiveLabel("testnet"), "GO LIVE (TESTNET)");
});

test("`mode` is read first, `exec_mode` for an older core, and an older core is ready when nothing blocks LIVE", () => {
  assert.deepEqual(modeFacts({ mode: "paper", exec_mode: "paper", mode_reason: "started in PAPER", live_ready: true, live_blockers: [] }), { mode: "paper", reason: "started in PAPER", ready: true, blockers: [] });
  assert.equal(modeFacts({ mode: "live", exec_mode: "paper" }).mode, "live", "`mode` wins");
  assert.deepEqual(modeFacts({ exec_mode: "paper", live_blockers: [] }), { mode: "paper", reason: null, ready: true, blockers: [] });
  assert.deepEqual(modeFacts({ exec_mode: "paper", live_blockers: ["no agent"] }), { mode: "paper", reason: null, ready: false, blockers: ["no agent"] });
  // an answer that says `live_ready` has the last word
  assert.equal(modeFacts({ mode: "paper", live_ready: false, live_blockers: [] }).ready, false);
  // LIVE has no reason; anything that is not a mode says nothing
  assert.equal(modeFacts({ mode: "live", mode_reason: "stale words" }).reason, null);
  assert.equal(modeFacts(null), null);
  assert.equal(modeFacts({}), null);
  assert.equal(modeFacts({ exec_mode: "demo" }), null);
  assert.deepEqual(modeFacts({ mode: "paper", live_blockers: ["a", 3, null, "b"] }).blockers, ["a", "b"]);
});

test("after an account is bound the line says PAPER and why, in the core's words", () => {
  const facts = modeFacts({ mode: "paper", mode_reason: "the desk was started in PAPER; press GO LIVE to switch", live_ready: true, live_blockers: [] });
  assert.equal(modeLine(facts, "mainnet"), "PAPER - the desk was started in PAPER; press GO LIVE to switch");
  assert.match(modeLine(modeFacts({ mode: "paper", live_ready: false }), "mainnet"), /^PAPER - simulated fills on real market data/, "without a reason it still says what PAPER is");
  assert.equal(modeLine(modeFacts({ mode: "live" }), "mainnet"), "LIVE on MAINNET - real orders, signed by your agent wallet");
  assert.equal(modeLine(modeFacts({ mode: "live" }), "testnet"), "LIVE on TESTNET - real orders, signed by your agent wallet");
});

test("each blocker of LIVE has what to do about it, and an unknown one the way to Setup", () => {
  // every to-do is a way through the page: the steps of Setup's Account & Mode tab, never a file to edit and a restart
  assert.match(blockerTodo("no account is set up").todo, /Setup, step 1 \(Wallet\)/);
  assert.match(blockerTodo("account address is not set").todo, /Setup, step 1 \(Wallet\)/);
  assert.match(blockerTodo("the agent is not approved on chain yet").todo, /Setup, step 2 \(Trade-Only Agent\)/);
  assert.match(blockerTodo("no agent key on this machine").todo, /^Approve the trade-only agent in your wallet/);
  assert.match(blockerTodo("builder fee not approved").todo, /builder fee.*step 2/);
  assert.equal(blockerTodo("mainnet live trading is locked (allow_mainnet_live = false)").todo, UNLOCK_TODO);
  assert.equal(UNLOCK_TODO, "Unlock mainnet LIVE in Setup, step 3.");
  assert.equal(blockerTodo("mainnet live trading is not allowed in the config").todo, UNLOCK_TODO);
  assert.match(blockerTodo("kerf.toml was written by a newer KERF (config schema 9): update KERF to trade live").todo, /^Update KERF/);
  assert.match(blockerTodo("the sandbox has no wallet and no exchange connection").todo, /Setup, step 1/);
  for (const text of ["no account is set up", "no agent key on this machine", "builder fee not approved", "mainnet live trading is locked (allow_mainnet_live = false)", "something new"]) assert.doesNotMatch(blockerTodo(text).todo, /restart|edit|config/i, text);
  assert.deepEqual(blockerTodo("something new"), { text: "something new", todo: "Open Setup and follow its three steps." });
  assert.equal(blockerTodo("agent missing").text, "agent missing", "the core's words are kept whole");
});

test("the palette's Go LIVE is there while the desk is in PAPER, ready or with the first blocker as its reason, and gone in LIVE", () => {
  assert.deepEqual(goLiveOf({ network: "mainnet", mode: "paper", live_ready: true }), { ready: true, why: null, network: "mainnet" });
  assert.deepEqual(goLiveOf({ network: "testnet", exec_mode: "paper", live_blockers: ["no account is set up", "no agent"] }), { ready: false, why: "no account is set up", network: "testnet" });
  assert.equal(goLiveOf({ network: "mainnet", mode: "live" }), null);
  assert.equal(goLiveOf(null), null);
});

test("an answer of an account route is the news until a newer hello comes, then the hello is", () => {
  const hello = { network: "mainnet", mode: "paper", exec_mode: "paper", mode_reason: "no account", live_ready: false, live_blockers: ["no account"] };
  assert.deepEqual(currentMode(hello).facts, { mode: "paper", reason: "no account", ready: false, blockers: ["no account"] });
  assert.equal(currentMode(hello).network, "mainnet");
  noteModeAnswer({ account: "0xabc", mode: "paper", mode_reason: "bound; PAPER until you go live", live_ready: true, live_blockers: [] }, hello);
  assert.deepEqual(currentMode(hello).facts, { mode: "paper", reason: "bound; PAPER until you go live", ready: true, blockers: [] }, "said at once, before the next hello");
  // a newer hello (another object) says it itself
  const next = { ...hello, mode_reason: "from the hello", live_ready: true, live_blockers: [] };
  assert.equal(currentMode(next).facts.reason, "from the hello");
  // an answer that says nothing about the mode changes nothing
  noteModeAnswer({ id: 4 }, next);
  noteModeAnswer(null, next);
  assert.equal(currentMode(next).facts.reason, "from the hello");
  // a switch to LIVE answered by /api/session
  noteModeAnswer({ network: "mainnet", exec_mode: "live", live_blockers: [] }, next);
  assert.equal(currentMode(next).facts.mode, "live");
  assert.equal(currentMode(null).facts, null);
});

test("Go LIVE from the palette is a request the header answers in its own dialog, once per press", () => {
  const before = goLiveRequest.get();
  requestGoLive();
  requestGoLive();
  assert.equal(goLiveRequest.get(), before + 2);
});
