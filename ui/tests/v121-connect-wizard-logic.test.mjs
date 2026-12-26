// v1.2.1, the Connect wallet wizard's rules (src/connectWizard.ts): what is wrong with an address while it is typed, what Hyperliquid said
// of it, the step the wizard opens on for every state of the desk, the words of the approval progress with and without a builder fee,
// the two signatures with their one line of why, and what Already approved? Check status found. Pure: no DOM, no browser.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ADDRESS_HINT,
  CONNECTED_WORDS,
  GO_LIVE_HINT,
  GO_LIVE_LABEL,
  KEY_STAYS_CAPTION,
  MODE_HINT,
  SIGNATURE_REASONS,
  WAITING_WORDS,
  WIZARD_STEPS,
  approvalProgress,
  checkAddress,
  checkWords,
  factsOfHello,
  feeReason,
  firstStartPlan,
  idleWords,
  isConnected,
  isFirstStart,
  linkNotice,
  openStepFor,
  previewWords,
  signatureRows,
  signatureStates,
  stepBefore,
  stepNumber,
} from "../src/connectWizard.ts";

const ADDRESS = "0x8c967e73e7b15087c42a10d344cff4c96d877f1d";
const AGENT = "0xa9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9";
const FEE = { active: true, approved_tenths: 0, max_fee_bps: 5 };
const NO_FEE = { active: false, approved_tenths: null, max_fee_bps: 0 };

const facts = (over = {}) => ({ account: null, agent: null, agentApproved: null, builder: FEE, ...over });

test("an address is checked as it is typed, and what is wrong is said exactly", () => {
  assert.deepEqual(checkAddress(""), { kind: "empty", address: "", message: null });
  assert.deepEqual(checkAddress("   "), { kind: "empty", address: "", message: null }, "spaces are no address");
  assert.equal(checkAddress(ADDRESS).kind, "ok");
  assert.equal(checkAddress(ADDRESS).message, null);
  assert.equal(checkAddress(`  ${ADDRESS}\n`).address, ADDRESS, "trimmed, as it will be sent");
  assert.equal(checkAddress(ADDRESS.toUpperCase().replace("0X", "0x")).kind, "ok", "capital letters are hex too");

  // missing 0x
  assert.deepEqual(checkAddress("8c967e73e7b15087c42a10d344cff4c96d877f1d"), { kind: "missing-0x", address: "8c967e73e7b15087c42a10d344cff4c96d877f1d", message: "Missing 0x: an address starts with 0x." });
  assert.equal(checkAddress("1234").kind, "missing-0x");
  assert.equal(checkAddress("0X8c967e73e7b15087c42a10d344cff4c96d877f1d").message, "Start with a lowercase 0x.");
  // "0" is the first key of "0x": it is short, not wrong
  assert.equal(checkAddress("0").kind, "too-short");

  // too short, and by how much
  assert.equal(checkAddress("0x").message, "Too short: 0 of 40 characters after 0x.");
  assert.equal(checkAddress("0x8c967e").message, "Too short: 6 of 40 characters after 0x.");
  assert.equal(checkAddress(ADDRESS.slice(0, -1)).message, "Too short: 39 of 40 characters after 0x.");
  // too long
  assert.equal(checkAddress(`${ADDRESS}a`).message, "Too long: 41 characters after 0x, an address has 40.");
  assert.equal(checkAddress(`${ADDRESS}abcdef`).kind, "too-long");

  // not hex: the character and its place in the text
  assert.equal(checkAddress("0xg").message, '"g" is not a hex digit (0-9, a-f), character 3.');
  assert.equal(checkAddress(`0x8c96${"z"}e73e7b15087c42a10d344cff4c96d877f1d`).message, '"z" is not a hex digit (0-9, a-f), character 7.');
  assert.equal(checkAddress("0x8c 967e").kind, "not-hex", "a space inside is not hex");
  assert.equal(checkAddress(`${ADDRESS.slice(0, 41)}!`).kind, "not-hex", "a whole length with a bad character is a bad character, not a good address");

  // a private key is named as one (64 hex digits, with or without 0x)
  const key = "ab".repeat(32);
  for (const text of [key, `0x${key}`]) {
    const found = checkAddress(text);
    assert.equal(found.kind, "private-key");
    assert.match(found.message, /looks like a private key/);
    assert.match(found.message, /Never paste a private key anywhere/);
  }
  // the words the field and the caption carry
  assert.match(ADDRESS_HINT, /^Your public address: 0x followed by 40 letters and digits/);
  assert.equal(KEY_STAYS_CAPTION, "Your private key never leaves your wallet.");
});

test("what Hyperliquid says of an address, in one line", () => {
  const base = { address: ADDRESS, network: "mainnet", role: { kind: "master" }, balance: { collateral_usd: 1500.5, available_usd: 1240.5 }, mode_label: "Unified", saved: false, name: null };
  assert.deepEqual(previewWords(base), { text: "Master account · $1,240.50 available", tone: "ok", usable: true });
  assert.equal(previewWords(base, true).text, "Master account · $1,240.50 available (simulated)");
  assert.equal(previewWords({ ...base, balance: { collateral_usd: 0, available_usd: 0 } }).text, "Master account · No deposits yet");
  assert.equal(previewWords({ ...base, balance: null }).text, "Master account · Balance not read yet");
  assert.equal(previewWords({ ...base, saved: true, name: "Main" }).text, "Master account · $1,240.50 available · Saved as Main");
  assert.equal(previewWords({ ...base, saved: true, name: null }).text, "Master account · $1,240.50 available · Saved already");
  // a sub-account names its master
  const sub = previewWords({ ...base, role: { kind: "sub", master: "0x1111111111111111111111111111111111111111" } });
  assert.equal(sub.text, "Sub-account of 0x1111...1111 · $1,240.50 available");
  assert.equal(sub.usable, true);
  // an address that cannot trade is not usable, and says why
  const refused = previewWords({ ...base, role: { kind: "unsupported", reason: "it is a vault" }, balance: null });
  assert.deepEqual(refused, { text: "This address cannot trade: it is a vault", tone: "bad", usable: false });
  // a role Hyperliquid has not said yet is neutral, and still usable
  assert.deepEqual(previewWords({ ...base, role: { kind: "unknown" } }), { text: "Hyperliquid has not said what kind of account this is yet · $1,240.50 available", tone: "neutral", usable: true });
});

test("the step the wizard opens on: no account -> start, an account that is not approved -> approve, everything approved -> Connected", () => {
  // no account: the first step, whatever else the desk says
  assert.equal(openStepFor(facts()), "mode");
  assert.equal(openStepFor(facts({ agent: AGENT, agentApproved: true, builder: { ...FEE, approved_tenths: 50 } })), "mode", "an agent without an account is nothing yet");
  // an account without an agent, with an agent that is not approved, with an approval that is still being read
  assert.equal(openStepFor(facts({ account: ADDRESS })), "approve", "no agent key yet");
  assert.equal(openStepFor(facts({ account: ADDRESS, agent: AGENT, agentApproved: false })), "approve");
  assert.equal(openStepFor(facts({ account: ADDRESS, agent: AGENT, agentApproved: null })), "approve", "not read yet is not approved");
  // the agent is approved, the builder fee is not (not enough, or not read yet)
  assert.equal(openStepFor(facts({ account: ADDRESS, agent: AGENT, agentApproved: true, builder: { ...FEE, approved_tenths: 20 } })), "approve", "2.0 of 5 bps is not enough");
  assert.equal(openStepFor(facts({ account: ADDRESS, agent: AGENT, agentApproved: true, builder: { ...FEE, approved_tenths: null } })), "approve");
  // everything approved: the wizard says Connected
  assert.equal(openStepFor(facts({ account: ADDRESS, agent: AGENT, agentApproved: true, builder: { ...FEE, approved_tenths: 50 } })), "connected");
  assert.equal(openStepFor(facts({ account: ADDRESS, agent: AGENT, agentApproved: true, builder: { ...FEE, approved_tenths: 70 } })), "connected", "more than the rate is enough");
  // a build that charges no builder fee needs the agent only
  assert.equal(openStepFor(facts({ account: ADDRESS, agent: AGENT, agentApproved: true, builder: NO_FEE })), "connected");
  assert.equal(openStepFor(facts({ account: ADDRESS, agent: AGENT, agentApproved: false, builder: NO_FEE })), "approve");
  assert.equal(isConnected(facts({ account: ADDRESS, agent: AGENT, agentApproved: true, builder: NO_FEE })), true);
  assert.equal(isConnected(facts({ account: ADDRESS, agent: null, agentApproved: true, builder: NO_FEE })), false, "approved with no key on this machine is not connected");

  // from the fields of a hello
  const hello = { account: ADDRESS, agent: AGENT, agent_approved: true, builder: { ...FEE, approved_tenths: 50 }, network: "mainnet" };
  assert.deepEqual(factsOfHello(hello), { account: ADDRESS, agent: AGENT, agentApproved: true, builder: { ...FEE, approved_tenths: 50 } });

  // the steps and Back
  assert.deepEqual(WIZARD_STEPS.map((s) => s.id), ["mode", "address", "approve"]);
  assert.deepEqual(["mode", "address", "approve"].map(stepNumber), [1, 2, 3]);
  assert.deepEqual(["mode", "address", "approve"].map(stepBefore), [null, "mode", "address"]);
});

test("the first start happens once: no account, no agent key, never welcomed, settings read, and never in the sandbox", () => {
  const first = { sandbox: false, account: null, agent: null, welcomed: false, prefsReady: true };
  assert.equal(isFirstStart(first), true);
  assert.equal(isFirstStart({ ...first, welcomed: true }), false, "once");
  assert.equal(isFirstStart({ ...first, prefsReady: false }), false, "after the settings were read");
  assert.equal(isFirstStart({ ...first, sandbox: true }), false, "a visitor of the website has not asked for a different screen");
  assert.equal(isFirstStart({ ...first, account: ADDRESS }), false);
  assert.equal(isFirstStart({ ...first, agent: AGENT }), false);
});

test("what the first start does: it welcomes the desk, and puts it on CLEAN only when nothing of the person's is saved and the page is the factory page", () => {
  const first = { sandbox: false, account: null, agent: null, welcomed: false, prefsReady: true, workspaceReady: true, workspaceSaved: false, factoryPage: true };
  assert.deepEqual(firstStartPlan(first), { welcome: true, clean: true });
  // a workspace that was saved is never touched; the desk is still welcomed (once)
  assert.deepEqual(firstStartPlan({ ...first, workspaceSaved: true }), { welcome: true, clean: false });
  // a page that is not the factory page (a preset, a layout of the person's) is not touched either
  assert.deepEqual(firstStartPlan({ ...first, factoryPage: false }), { welcome: true, clean: false });
  // the workspace is read from the settings first: before that nothing is decided about it
  assert.deepEqual(firstStartPlan({ ...first, workspaceReady: false }), { welcome: true, clean: false });
  // not a first start: nothing at all
  for (const not of [{ welcomed: true }, { account: ADDRESS }, { agent: AGENT }, { sandbox: true }, { prefsReady: false }]) {
    assert.deepEqual(firstStartPlan({ ...first, ...not }), { welcome: false, clean: false }, JSON.stringify(not));
  }
});

test("the fee's card says the rate the desk says, and says so when the desk has not said one", () => {
  // the number is the desk's (max_fee_bps of its hello), never one kept in the page
  assert.equal(feeReason({ max_fee_bps: 0.5 }), "At most 0.5 bps, and only on Passive TWAP and orders a bot asks KERF to fill. Your own orders: $0.");
  assert.equal(feeReason({ max_fee_bps: 1 }), "At most 1.0 bps, and only on Passive TWAP and orders a bot asks KERF to fill. Your own orders: $0.");
  assert.equal(feeReason({ max_fee_bps: 0.25 }), "At most 0.25 bps, and only on Passive TWAP and orders a bot asks KERF to fill. Your own orders: $0.");
  // two lines of the card at most: that step 3 fits a 720 px window with them is seen in the browser (v121-connect-wizard, v131-wallet-first-visual)
  assert.ok(feeReason({ max_fee_bps: 0.25 }).length <= 110, "no third line");
  // no number yet (an older core, a hello that has not said): the card says so and shows none
  for (const none of [undefined, null, 0, -1, Number.NaN, Number.POSITIVE_INFINITY, "0.5"]) {
    const words = feeReason({ max_fee_bps: none });
    assert.equal(words, "The rate is not known yet. It is only on Passive TWAP and orders a bot asks KERF to fill. Your own orders: $0.", String(none));
    assert.doesNotMatch(words.replace("Your own orders: $0.", ""), /\d/, "no rate at all");
  }
  assert.equal(SIGNATURE_REASONS.approveBuilderFee, feeReason({ max_fee_bps: undefined }));
  // the rows carry the desk's number
  const rows = signatureRows({ active: true, approved_tenths: 0, max_fee_bps: 0.5 });
  assert.match(rows[1].reason, /^At most 0\.5 bps, /);
});

test("Go LIVE: what the button is called and what the line beside it promises", () => {
  assert.equal(GO_LIVE_LABEL, "Go live");
  assert.match(GO_LIVE_HINT, /opens a last check/);
  assert.match(GO_LIVE_HINT, /two ticks and the word LIVE/);
  assert.match(GO_LIVE_HINT, /Nothing is sent before you confirm there/);
  assert.match(GO_LIVE_HINT, /can place and cancel orders, never withdraw\.$/);
  assert.doesNotMatch(GO_LIVE_HINT, /—|robust|seamless/);
});

test("the progress words: nothing, one of two, two of two, with a builder fee; one of one without", () => {
  // with a builder fee: the agent first, then the fee
  const none = approvalProgress(facts({ account: ADDRESS, agent: AGENT, agentApproved: false }));
  assert.deepEqual(none, { phase: "waiting", done: 0, total: 2, count: "", label: "", words: WAITING_WORDS });
  assert.equal(WAITING_WORDS, "Waiting for your wallet…");
  assert.equal(approvalProgress(facts()).words, WAITING_WORDS, "an agent that is not read yet is nothing yet");
  const one = approvalProgress(facts({ account: ADDRESS, agent: AGENT, agentApproved: true }));
  assert.deepEqual(one, { phase: "partial", done: 1, total: 2, count: "1 of 2", label: "Agent approved", words: "1 of 2  Agent approved" });
  const both = approvalProgress(facts({ account: ADDRESS, agent: AGENT, agentApproved: true, builder: { ...FEE, approved_tenths: 50 } }));
  assert.deepEqual(both, { phase: "complete", done: 2, total: 2, count: "2 of 2", label: "Builder fee approved", words: "2 of 2  Builder fee approved" });
  assert.equal(CONNECTED_WORDS, "Connected ✓");
  // a fee that is approved before the agent (an older approval): one of two, and it says which
  const feeOnly = approvalProgress(facts({ agentApproved: false, builder: { ...FEE, approved_tenths: 50 } }));
  assert.deepEqual([feeOnly.phase, feeOnly.count, feeOnly.label], ["partial", "1 of 2", "Builder fee approved"]);
  // a fee that is approved for less than the rate does not count
  assert.equal(approvalProgress(facts({ agentApproved: true, builder: { ...FEE, approved_tenths: 20 } })).count, "1 of 2");
  // a fee that has not been read is not approved
  assert.equal(approvalProgress(facts({ agentApproved: true, builder: { ...FEE, approved_tenths: null } })).count, "1 of 2");

  // a build that charges no builder fee: one signature, "1 of 1"
  const noneFree = approvalProgress(facts({ agentApproved: false, builder: NO_FEE }));
  assert.deepEqual([noneFree.phase, noneFree.total, noneFree.words], ["waiting", 1, WAITING_WORDS]);
  const doneFree = approvalProgress(facts({ agentApproved: true, builder: NO_FEE }));
  assert.deepEqual(doneFree, { phase: "complete", done: 1, total: 1, count: "1 of 1", label: "Agent approved", words: "1 of 1  Agent approved" });

  // before the page was opened nothing is waited for
  assert.equal(idleWords(2), "Two signatures to approve");
  assert.equal(idleWords(1), "One signature to approve");
  assert.equal(idleWords(0), "Signed, not confirmed yet");
});

test("the two signatures, each with the one line that says why, and where each stands", () => {
  const rows = signatureRows({ ...FEE, max_fee_bps: 0.5 });
  assert.deepEqual(rows.map((r) => [r.kind, r.n, r.of, r.title]), [
    ["approveAgent", 1, 2, "Approve the trading agent"],
    ["approveBuilderFee", 2, 2, "Approve the builder fee"],
  ]);
  assert.equal(rows[0].reason, "Lets KERF place and cancel orders for you. It can never withdraw.");
  assert.equal(rows[1].reason, "At most 0.5 bps, and only on Passive TWAP and orders a bot asks KERF to fill. Your own orders: $0.");
  assert.equal(SIGNATURE_REASONS.approveAgent, rows[0].reason);
  // no builder fee: one signature, "1 of 1"
  assert.deepEqual(signatureRows(NO_FEE).map((r) => [r.kind, r.n, r.of]), [["approveAgent", 1, 1]]);

  const states = (f, run = null, asking = false) => signatureStates(f, run, asking).map((s) => s.state);
  // nothing is approved: all wait; once the page was opened the first one is asked for
  assert.deepEqual(states(facts({ agentApproved: false })), ["waiting", "waiting"]);
  assert.deepEqual(states(facts({ agentApproved: false }), null, true), ["sign", "waiting"]);
  // what Hyperliquid shows is done, and the next one is asked for
  assert.deepEqual(states(facts({ agentApproved: true }), null, true), ["done", "sign"]);
  assert.deepEqual(states(facts({ agentApproved: true, builder: { ...FEE, approved_tenths: 50 } }), null, true), ["done", "done"]);
  // a fee read at less than the rate is not done
  assert.deepEqual(states(facts({ agentApproved: true, builder: { ...FEE, approved_tenths: 20 } })), ["done", "waiting"]);
  // the flow's own steps (the page, a desk that has a wallet): the running step is the one the wallet asks for, a failed one says so
  assert.deepEqual(states(facts({ agentApproved: false }), { approveAgent: "running", approveBuilderFee: "pending" }), ["sign", "waiting"]);
  assert.deepEqual(states(facts({ agentApproved: false }), { approveAgent: "failed", approveBuilderFee: "pending" }), ["failed", "waiting"]);
  assert.deepEqual(states(facts({ agentApproved: false }), { approveAgent: "done", approveBuilderFee: "running" }), ["done", "sign"]);
  assert.deepEqual(states(facts({ agentApproved: false }), { approveAgent: "skipped", approveBuilderFee: "skipped" }), ["done", "done"]);
  // one signature
  assert.deepEqual(states(facts({ agentApproved: false, builder: NO_FEE }), null, true), ["sign"]);
  assert.deepEqual(states(facts({ agentApproved: true, builder: NO_FEE })), ["done"]);
});

test("what Already approved? Check status found, in words", () => {
  const answer = (over) => ({ account: ADDRESS, agent: AGENT, agent_approved: true, fee_approved: true, ...over });
  assert.deepEqual(checkWords(answer({}), true), { text: "Both approvals are in place.", tone: "ok" });
  assert.deepEqual(checkWords(answer({ fee_approved: true }), false), { text: "The agent is approved.", tone: "ok" }, "no builder fee in this build");
  assert.deepEqual(checkWords(answer({ fee_approved: false }), true), { text: "The agent is approved. The builder fee is not yet: approve it in your wallet.", tone: "pending" });
  assert.deepEqual(checkWords(answer({ fee_approved: null }), true), { text: "The agent is approved. The builder fee could not be read: try again in a moment.", tone: "pending" });
  assert.deepEqual(checkWords(answer({ agent_approved: false, fee_approved: false }), true), { text: "Hyperliquid does not show the agent as approved yet.", tone: "pending" });
  assert.deepEqual(checkWords(answer({ agent_approved: null, fee_approved: null }), true), { text: "Hyperliquid did not answer in time. Try again in a moment.", tone: "pending" });
  assert.deepEqual(checkWords(answer({ agent: null, agent_approved: null }), true), { text: "No trading agent exists yet. Approve it with the button above.", tone: "bad" });
  assert.deepEqual(checkWords(answer({ account: null, agent: null }), true), { text: "No account is set yet. Connect your wallet on the page in your browser, or go back and paste the address.", tone: "bad" });
});

test("the link's words and the hint on switching Paper and Live", () => {
  assert.equal(linkNotice(600), "Continue in your browser. The link works once, for 10 minutes.");
  assert.equal(linkNotice(60), "Continue in your browser. The link works once, for 1 minute.");
  assert.equal(linkNotice(5), "Continue in your browser. The link works once, for 1 minute.", "never zero minutes");
  assert.match(MODE_HINT, /switch between Paper and Live with the switch in the top bar/);
  assert.match(MODE_HINT, /Live always asks you to confirm first/);
});
