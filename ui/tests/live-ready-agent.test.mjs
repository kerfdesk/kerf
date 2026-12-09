// 1.2.2 (the live run of 2026-12-08): a desk whose agent Hyperliquid does not list for the account said `agent_approved: false`
// next to `live_ready: true` and no blocker. The core now says `live_ready: false` and a line in `live_blockers`
// (crates/kerf/src/core_v122.rs, `AGENT_NOT_APPROVED`). This file holds the page to those exact words: Setup files the line under
// step 2 with what to do about it, the Go LIVE command is not ready and says why, and the mode line says it. No DOM. Run: npm test.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { blockerTodo, goLiveOf, modeFacts, modeLine } from "../src/modeLine.ts";
import { agentKind, blockerStep, factsOf, liveKind, wizardOf } from "../src/setupSteps.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const core = readFileSync(path.join(ROOT, "crates/kerf/src/core_v122.rs"), "utf8");
// the words as the core has them, read from its source so that a change there fails here
const AGENT_NOT_APPROVED = core.match(/pub\(crate\) const AGENT_NOT_APPROVED: &str =\s*"([^"]+)";/)?.[1];
const LOCK = "mainnet live trading is locked (allow_mainnet_live = false)";

const hello = (over = {}) => ({
  network: "mainnet",
  exec_mode: "paper",
  mode: "paper",
  account: "0x1111111111111111111111111111111111111111",
  account_role: { kind: "master" },
  agent: "0x2222222222222222222222222222222222222222",
  agent_approved: false,
  builder: { active: true, approved_tenths: null, max_fee_bps: 0.5 },
  allow_mainnet_live: true,
  live_ready: false,
  live_blockers: [AGENT_NOT_APPROVED],
  mode_reason: `LIVE is not possible yet: ${AGENT_NOT_APPROVED}`,
  ...over,
});

test("the core's words for an agent that is not approved are read from its source", () => {
  assert.equal(AGENT_NOT_APPROVED, "the agent wallet is not approved on Hyperliquid yet (approve it in Setup, step 2, then Check status)");
});

test("Setup files the line under step 2 (Trade-Only Agent), with what to do, and never under the wallet or the lock", () => {
  assert.equal(blockerStep(AGENT_NOT_APPROVED), "agent");
  assert.equal(blockerTodo(AGENT_NOT_APPROVED).todo, "Approve the trade-only agent in your wallet: Setup, step 2 (Trade-Only Agent).");
  const wizard = wizardOf(factsOf(hello()));
  const [wallet, agent, live] = wizard.steps;
  assert.equal(wallet.status, "ready");
  assert.equal(agent.status, "action");
  assert.deepEqual(agent.blockers, [AGENT_NOT_APPROVED], "the reason is listed in the step it belongs to");
  assert.deepEqual([wallet.blockers, live.blockers], [[], []]);
  assert.equal(wizard.current, "agent");
  assert.equal(wizard.action, "approve");
  assert.equal(agentKind(factsOf(hello())), "not-approved");
});

test("the desk is not one switch away from LIVE: the palette's Go LIVE and the mode line say why", () => {
  const facts = modeFacts(hello());
  assert.equal(facts.ready, false);
  assert.deepEqual(facts.blockers, [AGENT_NOT_APPROVED]);
  assert.deepEqual(goLiveOf(hello()), { ready: false, why: AGENT_NOT_APPROVED, network: "mainnet" });
  assert.equal(modeLine(facts, "mainnet"), `PAPER - LIVE is not possible yet: ${AGENT_NOT_APPROVED}`);
});

test("with the mainnet lock closed as well both are said, each in its own step", () => {
  const both = hello({ allow_mainnet_live: false, live_blockers: [AGENT_NOT_APPROVED, LOCK] });
  const wizard = wizardOf(factsOf(both));
  assert.deepEqual(wizard.steps[1].blockers, [AGENT_NOT_APPROVED]);
  assert.equal(wizard.steps[2].status, "locked", "the lock is the last step itself, behind the agent's");
  assert.equal(liveKind(factsOf(both)), "locked");
  assert.equal(goLiveOf(both).why, AGENT_NOT_APPROVED, "the first thing to do is said first");
});

test("once the agent is approved the line is gone and the desk is ready again", () => {
  const approved = hello({ agent_approved: true, builder: { active: true, approved_tenths: 5, max_fee_bps: 0.5 }, live_ready: true, live_blockers: [], mode_reason: "PAPER by choice" });
  const wizard = wizardOf(factsOf(approved));
  assert.deepEqual(wizard.steps.map((step) => step.status), ["ready", "ready", "action"], "the last step is the person's: Go Live");
  assert.equal(wizard.action, "go-live");
  assert.deepEqual(wizard.steps[1].blockers, []);
  assert.deepEqual(goLiveOf(approved), { ready: true, why: null, network: "mainnet" });
});

test("a desk that is LIVE with such an agent keeps saying it in step 2 (the exchange refuses its orders until the approval)", () => {
  const live = hello({ exec_mode: "live", mode: "live", mode_reason: null });
  const wizard = wizardOf(factsOf(live));
  assert.equal(wizard.steps[1].status, "action");
  assert.deepEqual(wizard.steps[1].blockers, [AGENT_NOT_APPROVED]);
  assert.equal(modeFacts(live).ready, false);
  assert.equal(goLiveOf(live), null, "nothing to go to: it is LIVE already");
});
