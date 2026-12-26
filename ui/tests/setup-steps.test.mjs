// The three steps of Setup's Account & Mode tab as plain facts (src/setupSteps.ts): the one status each step has for every
// combination the desk can be in, the step a blocker belongs to, the one main action of the tab, what is wrong with an
// address while it is typed, the preview of an address (the latest answer wins), the limits the unlock dialog lists, the top
// bar's LIVE switch and the first start. No DOM. Run: npm test.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  NO_PREVIEW,
  PREVIEW_DELAY_MS,
  STATUS_GLYPH,
  STATUS_WORDS,
  STEP_CONTROL,
  STEP_IDS,
  STEP_TITLES,
  addressProblem,
  agentKind,
  blockerStep,
  capLine,
  defaultAccountName,
  factsOf,
  feeOk,
  humanProblem,
  isAddress,
  isLockBlocker,
  liveKind,
  liveDoor,
  liveSwitchClick,
  liveSwitchTitle,
  mainLabel,
  opensByItself,
  previewLine,
  previewReduce,
  railCaption,
  refusalProblem,
  roleText,
  statusWord,
  tiltLimitsLine,
  tradable,
  walletKind,
  wizardOf,
} from "../src/setupSteps.ts";
import { controlById } from "../src/setupSearch.ts";

const ACCOUNT = "0x1234567890abcdef1234567890abcdef12345678";
const MASTER = "0xabcdefabcdefabcdefabcdefabcdefabcdefabcd";
const AGENT = "0x9999999999999999999999999999999999999999";
const LOCK = "mainnet live trading is locked (allow_mainnet_live = false)";
const NO_KEY = "no agent key on this machine";
const NEWER = "kerf.toml was written by a newer KERF (config schema 9): update KERF to trade live";
const UNREADABLE = "cannot read the agent key C:\\Users\\x\\.kerf\\agent-mainnet.key: access denied. Check agent_key_file under [mainnet] in C:\\Users\\x\\.kerf\\kerf.toml and the file's permissions.";

/** A desk that is all in place on mainnet with the lock closed; `over` changes what a case needs. */
const facts = (over = {}) => ({
  network: "mainnet",
  mode: "paper",
  account: ACCOUNT,
  role: { kind: "master" },
  agent: AGENT,
  agentApproved: true,
  fee: { active: true, approved_tenths: 5, max_fee_bps: 0.5 },
  allowMainnetLive: false,
  blockers: [LOCK],
  ...over,
});

const statuses = (wizard) => wizard.steps.map((step) => step.status);

test("a step has one status, from the words Ready, Action needed, Locked and Checking; the steps are numbered and named as the brief says", () => {
  assert.deepEqual(STEP_IDS, ["wallet", "agent", "live"]);
  assert.deepEqual(STEP_TITLES, { wallet: "Wallet", agent: "Trade-only agent", live: "Go live" });
  assert.deepEqual(STATUS_WORDS, { ready: "Ready", action: "Action needed", locked: "Locked", checking: "Checking" });
  assert.deepEqual(STATUS_GLYPH, { ready: "✓", action: "●", locked: "○", checking: "…" });
  // the cards carry the control the search scrolls to, and the index knows each of them
  assert.deepEqual(STEP_CONTROL, { wallet: "connect-wallet", agent: "agent", live: "mode" });
  for (const id of Object.values(STEP_CONTROL)) assert.equal(controlById(id)?.tab, "account", id);
  const wizard = wizardOf(facts());
  assert.deepEqual(wizard.steps.map((step) => [step.n, step.id, step.title]), [[1, "wallet", "Wallet"], [2, "agent", "Trade-only agent"], [3, "live", "Go live"]]);
});

// every state the brief names, with what the tab must say about it
const CASES = [
  {
    name: "no account",
    facts: facts({ account: null, role: { kind: "unknown" }, agent: null, agentApproved: null, fee: { active: true, approved_tenths: null, max_fee_bps: 0.5 }, blockers: ["account address is not set", NO_KEY, LOCK] }),
    statuses: ["action", "locked", "locked"],
    current: "wallet",
    action: "connect",
    wallet: "none",
  },
  {
    name: "an account Hyperliquid refuses (a vault, an agent address)",
    facts: facts({ role: { kind: "unsupported", reason: "this address is a vault" }, agent: null, agentApproved: null }),
    statuses: ["action", "locked", "locked"],
    current: "wallet",
    action: "connect",
    wallet: "unsupported",
  },
  {
    name: "the role is not known yet",
    facts: facts({ role: { kind: "unknown" }, agent: null, agentApproved: null }),
    statuses: ["checking", "locked", "locked"],
    current: "wallet",
    action: "wait",
    wallet: "unknown",
  },
  {
    name: "a master account without an agent key",
    facts: facts({ agent: null, agentApproved: null, blockers: [NO_KEY, LOCK] }),
    statuses: ["ready", "action", "locked"],
    current: "agent",
    action: "approve",
    agent: "no-key",
  },
  {
    name: "an agent key that cannot be read",
    facts: facts({ agent: null, agentApproved: null, blockers: [UNREADABLE, LOCK] }),
    statuses: ["ready", "action", "locked"],
    current: "agent",
    action: "approve",
    agent: "key-problem",
  },
  {
    name: "an agent key made and not approved",
    facts: facts({ agentApproved: false, fee: { active: true, approved_tenths: null, max_fee_bps: 0.5 } }),
    statuses: ["ready", "action", "locked"],
    current: "agent",
    action: "approve",
    agent: "not-approved",
  },
  {
    name: "Hyperliquid has not shown the agent's approval yet",
    facts: facts({ agentApproved: null }),
    statuses: ["ready", "checking", "locked"],
    current: "agent",
    action: "wait",
    agent: "approval-unknown",
  },
  {
    name: "the agent is approved and the builder fee is not read yet",
    facts: facts({ fee: { active: true, approved_tenths: null, max_fee_bps: 0.5 } }),
    statuses: ["ready", "checking", "locked"],
    current: "agent",
    action: "wait",
    agent: "fee-unknown",
  },
  {
    name: "the agent is approved and the builder fee is not (or not enough)",
    facts: facts({ fee: { active: true, approved_tenths: 2, max_fee_bps: 0.5 } }),
    statuses: ["ready", "action", "locked"],
    current: "agent",
    action: "approve",
    agent: "fee-missing",
  },
  {
    name: "the builder fee is not needed in this build",
    facts: facts({ fee: { active: false, approved_tenths: null, max_fee_bps: 0 } }),
    statuses: ["ready", "ready", "action"],
    current: "live",
    action: "unlock",
    agent: "verified",
    live: "locked",
  },
  {
    name: "everything verified, the mainnet lock closed",
    facts: facts(),
    statuses: ["ready", "ready", "action"],
    current: "live",
    action: "unlock",
    agent: "verified",
    live: "locked",
  },
  {
    name: "everything verified, the mainnet lock open, PAPER",
    facts: facts({ allowMainnetLive: true, blockers: [] }),
    statuses: ["ready", "ready", "action"],
    current: "live",
    action: "go-live",
    live: "unlocked",
  },
  {
    name: "LIVE on mainnet",
    facts: facts({ mode: "live", allowMainnetLive: true, blockers: [] }),
    statuses: ["ready", "ready", "ready"],
    current: null,
    action: "lock",
    live: "live",
  },
  {
    name: "LIVE while the agent's approval is read again: LIVE is still the fact, and its way back is the main button",
    facts: facts({ mode: "live", agentApproved: null, allowMainnetLive: true, blockers: [] }),
    statuses: ["ready", "checking", "ready"],
    current: "agent",
    action: "lock",
    live: "live",
    actionStep: "live",
  },
  {
    name: "testnet, PAPER (no lock there)",
    facts: facts({ network: "testnet", blockers: [] }),
    statuses: ["ready", "ready", "action"],
    current: "live",
    action: "go-live",
    live: "testnet",
  },
  {
    name: "LIVE on testnet",
    facts: facts({ network: "testnet", mode: "live", blockers: [] }),
    statuses: ["ready", "ready", "ready"],
    current: null,
    action: "back-to-paper",
    live: "live",
  },
  {
    name: "a config of a newer schema: LIVE cannot be reached, and the step says why in the core's words",
    facts: facts({ allowMainnetLive: true, blockers: [NEWER] }),
    statuses: ["ready", "ready", "action"],
    current: "live",
    action: "blocked",
    live: "blocked",
  },
  {
    name: "a sub-account",
    facts: facts({ role: { kind: "sub", master: MASTER }, blockers: [LOCK] }),
    statuses: ["ready", "ready", "action"],
    current: "live",
    action: "unlock",
    wallet: "sub",
  },
];

for (const item of CASES) {
  test(`step statuses, main action and kinds: ${item.name}`, () => {
    const wizard = wizardOf(item.facts);
    assert.deepEqual(statuses(wizard), item.statuses);
    assert.equal(wizard.current, item.current);
    assert.equal(wizard.action, item.action);
    assert.equal(wizard.actionStep, item.actionStep ?? item.current ?? "live");
    if (item.wallet) assert.equal(wizard.wallet, item.wallet);
    if (item.agent) assert.equal(wizard.agent, item.agent);
    if (item.live) assert.equal(wizard.live, item.live);
  });
}

test("the core's words for the lock are never listed as a blocker: the third step is the way through", () => {
  assert.equal(isLockBlocker(LOCK), true);
  assert.equal(isLockBlocker("mainnet live trading is locked"), true);
  assert.equal(isLockBlocker(NO_KEY), false);
  for (const item of CASES) for (const step of wizardOf(item.facts).steps) assert.ok(!step.blockers.some(isLockBlocker), `${item.name}: ${step.id}`);
});

test("a blocker is shown only inside the step it belongs to, and never in a step that is locked", () => {
  assert.equal(blockerStep("account address is not set"), "wallet");
  assert.equal(blockerStep("the sandbox has no wallet and no exchange connection"), "wallet");
  assert.equal(blockerStep(NO_KEY), "agent");
  // a key that cannot be read names kerf.toml in the same breath: it is still the agent's
  assert.equal(blockerStep(UNREADABLE), "agent");
  assert.equal(blockerStep("the agent key kerf.toml names (mainnet) is not in the credential store any more. Make a new key"), "agent");
  assert.equal(blockerStep("builder fee not approved"), "agent");
  assert.equal(blockerStep(LOCK), "live");
  assert.equal(blockerStep(NEWER), "live");
  assert.equal(blockerStep("something the core says next year"), "live");

  // the key that cannot be read is said in the agent step, in the core's words; "no agent key" is the step's own button
  const unreadable = wizardOf(facts({ agent: null, agentApproved: null, blockers: [UNREADABLE, LOCK] }));
  assert.deepEqual(unreadable.steps[1].blockers, [UNREADABLE]);
  assert.deepEqual(unreadable.steps[0].blockers, []);
  assert.deepEqual(unreadable.steps[2].blockers, []);
  const none = wizardOf(facts({ agent: null, agentApproved: null, blockers: [NO_KEY, LOCK] }));
  assert.deepEqual(none.steps[1].blockers, []);
  // a newer config shows in step 3 once it unlocks, and not before
  assert.deepEqual(wizardOf(facts({ allowMainnetLive: true, blockers: [NEWER] })).steps[2].blockers, [NEWER]);
  assert.deepEqual(wizardOf(facts({ agent: null, agentApproved: null, blockers: [NO_KEY, NEWER] })).steps[2].blockers, []);
  // nothing is said of the wallet step while there is no account: the step is the way in
  assert.deepEqual(wizardOf(facts({ account: null, role: { kind: "unknown" }, agent: null, agentApproved: null, blockers: ["account address is not set"] })).steps[0].blockers, []);
  // a verified agent says nothing of an old blocker; LIVE says nothing at all
  assert.deepEqual(wizardOf(facts({ blockers: [NO_KEY, LOCK] })).steps[1].blockers, []);
  assert.deepEqual(wizardOf(facts({ mode: "live", allowMainnetLive: true, blockers: [NEWER] })).steps[2].blockers, []);
});

test("every combination of the desk's facts: one status per step, a step is Locked exactly while an earlier one is not Ready, one main action, no blocker twice", () => {
  const roles = [{ kind: "unknown" }, { kind: "master" }, { kind: "sub", master: MASTER }, { kind: "unsupported", reason: "a vault" }];
  const accounts = [null, ACCOUNT];
  const agents = [null, AGENT];
  const approvals = [null, false, true];
  const fees = [{ active: false, approved_tenths: null, max_fee_bps: 0 }, { active: true, approved_tenths: null, max_fee_bps: 0.5 }, { active: true, approved_tenths: 2, max_fee_bps: 0.5 }, { active: true, approved_tenths: 5, max_fee_bps: 0.5 }];
  const blockerSets = [[], [LOCK], [NO_KEY, LOCK], [UNREADABLE], [NEWER], ["account address is not set", NO_KEY, LOCK]];
  let count = 0;
  for (const network of ["mainnet", "testnet"])
    for (const mode of ["paper", "live"])
      for (const account of accounts)
        for (const role of roles)
          for (const agent of agents)
            for (const agentApproved of approvals)
              for (const fee of fees)
                for (const allowMainnetLive of [false, true])
                  for (const blockers of blockerSets) {
                    const state = facts({ network, mode, account, role, agent, agentApproved, fee, allowMainnetLive, blockers });
                    const wizard = wizardOf(state);
                    const at = JSON.stringify(state);
                    count += 1;
                    assert.equal(wizard.steps.length, 3, at);
                    for (const step of wizard.steps) assert.ok(["ready", "action", "locked", "checking"].includes(step.status), `${at}: ${step.id} ${step.status}`);
                    // Locked while an earlier step is not Ready; the desk being LIVE is a fact whatever the earlier steps say
                    const [wallet, agentStep, live] = wizard.steps;
                    assert.equal(agentStep.status === "locked", wallet.status !== "ready", `${at}: step 2 locked`);
                    if (wizard.live === "live") assert.equal(live.status, "ready", `${at}: LIVE is Ready`);
                    else assert.equal(live.status === "locked", agentStep.status !== "ready", `${at}: step 3 locked`);
                    // the open card is the first step that is not Ready; all three Ready is the last card; a LIVE desk is the last card too
                    const first = wizard.steps.find((step) => step.status !== "ready");
                    assert.equal(wizard.current, first ? first.id : null, at);
                    assert.equal(wizard.actionStep, wizard.live === "live" || !first ? "live" : first.id, at);
                    // the one main action belongs to that step, and has words
                    assert.ok(["connect", "approve", "unlock", "go-live", "lock", "back-to-paper", "wait", "blocked"].includes(wizard.action), at);
                    const place = ["extension", "native", "none"][count % 3];
                    assert.ok(mainLabel(wizard.action, { network }, place).length > 3, at);
                    if (wizard.live === "live") assert.equal(wizard.action, network === "mainnet" ? "lock" : "back-to-paper", `${at}: LIVE has one way back`);
                    else {
                      if (wizard.current === "wallet") assert.ok(["connect", "wait"].includes(wizard.action), at);
                      if (wizard.current === "agent") assert.ok(["approve", "wait"].includes(wizard.action), at);
                      if (wizard.current === "live") assert.ok(["unlock", "go-live", "blocked"].includes(wizard.action), at);
                      // a Checking step waits: it never offers a button that would do something
                      if (first?.status === "checking") assert.equal(wizard.action, "wait", at);
                    }
                    if (wizard.current === null) assert.ok(["lock", "back-to-paper"].includes(wizard.action), at);
                    // a locked step says what unlocks it, in one line; a blocker is in one step only and never in a locked one
                    for (const step of wizard.steps) {
                      assert.ok(step.line.length > 10, `${at}: ${step.id} has a line`);
                      if (step.status === "locked") {
                        assert.match(step.line, /^Available once/, at);
                        assert.deepEqual(step.blockers, [], at);
                      }
                    }
                    const listed = wizard.steps.flatMap((step) => step.blockers);
                    assert.equal(new Set(listed).size, listed.length, `${at}: a blocker twice`);
                    // the kinds agree with the statuses
                    assert.equal(wallet.status, { none: "action", unsupported: "action", unknown: "checking", master: "ready", sub: "ready" }[wizard.wallet], at);
                  }
  assert.ok(count > 9000, `${count} combinations`);
});

test("the wallet, the agent and the live kind from the facts", () => {
  assert.equal(walletKind(facts({ account: null })), "none");
  assert.equal(walletKind(facts({ role: { kind: "sub", master: MASTER } })), "sub");
  assert.equal(agentKind(facts({ agent: null, blockers: [NO_KEY] })), "no-key");
  assert.equal(agentKind(facts({ agent: null, blockers: [] })), "no-key");
  assert.equal(agentKind(facts({ agent: null, blockers: [UNREADABLE] })), "key-problem");
  assert.equal(agentKind(facts({ agentApproved: null })), "approval-unknown");
  assert.equal(agentKind(facts({ agentApproved: false })), "not-approved");
  assert.equal(agentKind(facts({ fee: { active: false, approved_tenths: null, max_fee_bps: 0 } })), "verified");
  assert.equal(liveKind(facts({ mode: "live" })), "live");
  assert.equal(liveKind(facts({ network: "testnet", blockers: [] })), "testnet");
  assert.equal(liveKind(facts()), "locked");
  assert.equal(liveKind(facts({ allowMainnetLive: true, blockers: [] })), "unlocked");
  assert.equal(liveKind(facts({ allowMainnetLive: true, blockers: [NEWER] })), "blocked");
  // the builder fee: approved up to the rate the desk charges (tenths of a basis point), or none charged
  assert.equal(feeOk({ active: false, approved_tenths: null, max_fee_bps: 0.5 }), true);
  assert.equal(feeOk({ active: true, approved_tenths: 5, max_fee_bps: 0.5 }), true);
  assert.equal(feeOk({ active: true, approved_tenths: 6, max_fee_bps: 0.5 }), true);
  assert.equal(feeOk({ active: true, approved_tenths: 4, max_fee_bps: 0.5 }), false);
  assert.equal(feeOk({ active: true, approved_tenths: null, max_fee_bps: 0.5 }), false);
});

test("the facts of a hello, and of the answer of a route that is newer than it", () => {
  const hello = {
    network: "mainnet",
    exec_mode: "paper",
    account: ACCOUNT,
    account_role: { kind: "master" },
    agent: AGENT,
    agent_approved: true,
    builder: { active: true, approved_tenths: 5, max_fee_bps: 0.5, address: "0x1" },
    allow_mainnet_live: false,
    live_blockers: [LOCK],
  };
  assert.deepEqual(factsOf(hello), facts());
  // the mode and the blockers of an answer win over the hello's
  assert.deepEqual(factsOf(hello, { mode: "live", blockers: [] }), facts({ mode: "live", blockers: [] }));
  assert.equal(factsOf({ ...hello, mode: "paper", exec_mode: "live" }).mode, "paper", "`mode` is read before `exec_mode`");
  // an older core says nothing of the role or the lock: unknown, and locked
  const older = factsOf({ ...hello, account_role: undefined, allow_mainnet_live: undefined, live_blockers: undefined });
  assert.deepEqual(older.role, { kind: "unknown" });
  assert.equal(older.allowMainnetLive, false);
  assert.deepEqual(older.blockers, []);
});

test("the words of the main button follow the action, the network and where the wallet is", () => {
  assert.equal(mainLabel("connect", { network: "mainnet" }, "extension"), "Connect browser wallet (1-Click)");
  assert.equal(mainLabel("connect", { network: "mainnet" }, "native"), "Connect wallet in Your Browser");
  assert.equal(mainLabel("connect", { network: "mainnet" }, "none"), "Use this account");
  assert.equal(mainLabel("approve", { network: "mainnet" }, "extension"), "Approve in Wallet (1-Click)");
  assert.equal(mainLabel("approve", { network: "mainnet" }, "native"), "Approve in Wallet (1-Click)");
  assert.equal(mainLabel("approve", { network: "mainnet" }, "none"), "Open Setup in Your Browser");
  assert.equal(mainLabel("unlock", { network: "mainnet" }, "none"), "Unlock & go live on mainnet");
  assert.equal(mainLabel("go-live", { network: "mainnet" }, "none"), "Go live on mainnet");
  assert.equal(mainLabel("go-live", { network: "testnet" }, "none"), "Go live on testnet");
  assert.equal(mainLabel("lock", { network: "mainnet" }, "none"), "Lock to Paper");
  assert.equal(mainLabel("back-to-paper", { network: "testnet" }, "none"), "Back to Paper");
  assert.match(mainLabel("wait", { network: "mainnet" }, "none"), /^Checking with Hyperliquid/);
  assert.equal(roleText({ kind: "master" }), "Master account");
  assert.equal(roleText({ kind: "sub", master: "0xabcdefabcdefabcdefabcdefabcdefabcdefabcd" }), "Sub-account of 0xabcd...abcd");
  assert.equal(roleText({ kind: "unsupported", reason: "a vault" }), "Not a tradable account");
  assert.equal(roleText({ kind: "unknown" }), "Checking the account type");
  assert.equal(tradable({ kind: "master" }) && tradable({ kind: "sub", master: MASTER }), true);
  assert.equal(tradable({ kind: "unknown" }) || tradable({ kind: "unsupported", reason: "x" }), false);
});

test("the top bar's LIVE: the switch when nothing stands in the way, the unlock dialog when the mainnet lock is the one thing left, Setup otherwise", () => {
  assert.equal(liveSwitchClick(facts()), "unlock");
  assert.equal(liveSwitchClick(facts({ allowMainnetLive: true, blockers: [] })), "switch");
  assert.equal(liveSwitchClick(facts({ network: "testnet", blockers: [] })), "switch");
  assert.equal(liveSwitchClick(facts({ agent: null, agentApproved: null, blockers: [NO_KEY, LOCK] })), "setup");
  assert.equal(liveSwitchClick(facts({ account: null, role: { kind: "unknown" }, blockers: ["account address is not set"] })), "setup");
  assert.equal(liveSwitchClick(facts({ allowMainnetLive: true, blockers: [NEWER] })), "setup");
  // the tooltip says what a click does: no dead end, no file to edit
  assert.match(liveSwitchTitle(facts()), /^Mainnet Live is locked on this desk\. Click to unlock it: the last check of the Connect wallet window, two ticks and the word LIVE/);
  assert.doesNotMatch(liveSwitchTitle(facts()), /kerf\.toml|restart the desk|allow_mainnet_live = true/);
  assert.match(liveSwitchTitle(facts({ allowMainnetLive: true, blockers: [] })), /^Switch to Live: real orders, signed by your agent wallet \(asks first\)/);
  const noKey = liveSwitchTitle(facts({ agent: null, agentApproved: null, blockers: [NO_KEY, LOCK] }));
  assert.match(noKey, /^Not available yet: /);
  assert.match(noKey, /Click to approve the trading agent\.$/);
  assert.match(liveSwitchTitle(facts({ account: null, role: { kind: "unknown" }, blockers: [] })), /Click to connect your wallet\.$/);
  // what is left for Setup keeps its words
  assert.match(liveSwitchTitle(facts({ allowMainnetLive: true, blockers: [NEWER] })), /Click to open Setup, step 3 \(Go live\)\.$/);
});

test("the top bar's LIVE has one door: the wizard while the wallet or the trading agent is missing, the unlock dialog when only the lock is left, the plain switch, Setup for the rest", () => {
  assert.equal(liveDoor(facts()), "unlock");
  assert.equal(liveDoor(facts({ allowMainnetLive: true, blockers: [] })), "switch");
  assert.equal(liveDoor(facts({ network: "testnet", blockers: [] })), "switch");
  assert.equal(liveDoor(facts({ agent: null, agentApproved: null, blockers: [NO_KEY, LOCK] })), "wizard", "no agent key: the wizard's approval step");
  assert.equal(liveDoor(facts({ account: null, role: { kind: "unknown" }, blockers: ["account address is not set"] })), "wizard", "no account: the wizard's first step");
  assert.equal(liveDoor(facts({ allowMainnetLive: true, blockers: [NEWER] })), "setup", "a blocker the wizard does not walk is Setup's");
  // the wizard door is the old Setup door's replacement, never an addition: whatever liveSwitchClick sends to Setup goes to the wizard or to Setup
  for (const f of [facts({ agent: null, agentApproved: null, blockers: [NO_KEY] }), facts({ account: null, role: { kind: "unknown" }, blockers: [] }), facts({ allowMainnetLive: true, blockers: [NEWER] })]) {
    assert.equal(liveSwitchClick(f), "setup");
    assert.ok(["wizard", "setup"].includes(liveDoor(f)));
  }
});

test("what is wrong with an address is said as far as it is typed, and an empty field or a whole address says nothing", () => {
  assert.equal(addressProblem(""), null);
  assert.equal(addressProblem("   "), null);
  assert.equal(addressProblem("0"), null, "the first key of 0x");
  assert.equal(addressProblem("0x"), "0 of 40 hex digits so far");
  assert.equal(addressProblem("0x12"), "2 of 40 hex digits so far");
  assert.equal(addressProblem("0X12"), "2 of 40 hex digits so far", "0X is fine");
  assert.equal(addressProblem("12345"), "an address starts with 0x");
  assert.equal(addressProblem("abc"), "an address starts with 0x");
  assert.equal(addressProblem("0x12g4"), '"g" is not a hex digit (0-9, a-f): character 5');
  assert.equal(addressProblem("0x 12"), '" " is not a hex digit (0-9, a-f): character 3');
  assert.equal(addressProblem(`0x${"a".repeat(41)}`), "41 hex digits: an address has 40");
  assert.equal(addressProblem(ACCOUNT), null);
  assert.equal(addressProblem(`  ${ACCOUNT}  `), null, "what is pasted with spaces around it");
  // a wrong character is named before the length is
  assert.equal(addressProblem(`0x${"a".repeat(39)}z`), '"z" is not a hex digit (0-9, a-f): character 42');
  assert.equal(isAddress(ACCOUNT), true);
  assert.equal(isAddress(ACCOUNT.toUpperCase().replace("0X", "0x")), true);
  assert.equal(isAddress(`${ACCOUNT}0`), false);
  assert.equal(isAddress(ACCOUNT.slice(0, -1)), false);
  assert.equal(isAddress(ACCOUNT.replace("0x", "1x")), false);
  assert.equal(isAddress(` ${ACCOUNT}`), false, "isAddress is for the trimmed text");
});

test("the name an account is saved under when none was typed: Main, then Account 2, 3... and never one that is taken", () => {
  assert.equal(defaultAccountName([]), "Main");
  assert.equal(defaultAccountName(["Scalps"]), "Main");
  assert.equal(defaultAccountName(["Main"]), "Account 2");
  assert.equal(defaultAccountName(["main"]), "Account 2", "case does not matter");
  assert.equal(defaultAccountName([" Main "]), "Account 2", "nor spaces");
  assert.equal(defaultAccountName(["Main", "Account 2"]), "Account 3");
  assert.equal(defaultAccountName(["Main", "Account 3"]), "Account 2");
  assert.equal(defaultAccountName(["Main", "Account 2", "Account 3"]), "Account 4");
});

const ANSWER = (address, over = {}) => ({ address, network: "mainnet", role: { kind: "master" }, balance: { collateral_usd: 1240.52, available_usd: 1240.52 }, mode_label: "Unified", saved: false, name: null, ...over });
const A1 = `0x${"1".repeat(40)}`;
const A2 = `0x${"2".repeat(40)}`;

test("the preview of an address: nothing is asked until the address is whole, and the latest one asked is the one shown", () => {
  assert.ok(PREVIEW_DELAY_MS >= 250 && PREVIEW_DELAY_MS <= 600, "a pause after the last key");
  // nothing well-formed is typed: nothing is asked, and the state stays the same object
  let state = NO_PREVIEW;
  assert.equal(previewReduce(state, { t: "typed", text: "" }), state);
  assert.equal(previewReduce(state, { t: "typed", text: "0x12" }), state);
  // a whole address is waited for, once
  state = previewReduce(state, { t: "typed", text: A1 });
  assert.deepEqual([state.status, state.address, state.seq, state.answer], ["waiting", A1, 1, null]);
  assert.equal(previewReduce(state, { t: "typed", text: ` ${A1} ` }), state, "the same address (spaces and case aside) is not asked again");
  assert.equal(previewReduce(state, { t: "typed", text: A1.toUpperCase().replace("0X", "0x") }), state);
  // an answer for the one asked is shown
  const done = previewReduce(state, { t: "answer", seq: 1, answer: ANSWER(A1) });
  assert.equal(done.status, "done");
  assert.equal(done.answer.role.kind, "master");
  assert.equal(previewReduce(done, { t: "typed", text: A1 }), done, "a settled address is not asked again");
  // the address changes while an answer is on its way: the old answer is dropped, the new one wins
  const second = previewReduce(state, { t: "typed", text: A2 });
  assert.deepEqual([second.status, second.address, second.seq], ["waiting", A2, 2]);
  assert.equal(previewReduce(second, { t: "answer", seq: 1, answer: ANSWER(A1) }), second, "the answer of the first address arrives late");
  assert.equal(previewReduce(second, { t: "failed", seq: 1, error: "late" }), second);
  assert.equal(previewReduce(second, { t: "answer", seq: 2, answer: ANSWER(A2) }).answer.address, A2);
  // a failed read says so, and a later address is asked as usual
  const failed = previewReduce(second, { t: "failed", seq: 2, error: "Hyperliquid did not answer" });
  assert.deepEqual([failed.status, failed.error, failed.answer], ["failed", "Hyperliquid did not answer", null]);
  assert.equal(previewReduce(failed, { t: "answer", seq: 2, answer: ANSWER(A2) }), failed, "an answer after the failure of the same ask changes nothing");
  assert.equal(previewReduce(failed, { t: "typed", text: A1 }).status, "waiting");
  // Retry asks again for the address that failed (a new ask: the late answer of the old one is dropped), and does nothing in any other state
  const retried = previewReduce(failed, { t: "retry" });
  assert.deepEqual([retried.status, retried.address, retried.error, retried.seq], ["waiting", A2, "", failed.seq + 1]);
  assert.equal(previewReduce(retried, { t: "answer", seq: failed.seq, answer: ANSWER(A2) }), retried, "the answer of the ask before the retry is dropped");
  assert.equal(previewReduce(retried, { t: "answer", seq: retried.seq, answer: ANSWER(A2) }).status, "done");
  assert.equal(previewReduce(done, { t: "retry" }), done);
  assert.equal(previewReduce(NO_PREVIEW, { t: "retry" }), NO_PREVIEW);
  // the address is edited into a short one: what was shown goes, the old answer cannot come back
  const cut = previewReduce(done, { t: "typed", text: A1.slice(0, -1) });
  assert.deepEqual([cut.status, cut.address, cut.answer], ["idle", "", null]);
  assert.ok(cut.seq > done.seq);
  assert.equal(previewReduce(cut, { t: "answer", seq: done.seq, answer: ANSWER(A1) }), cut);
  // an answer with nothing asked is ignored
  assert.equal(previewReduce(NO_PREVIEW, { t: "answer", seq: 0, answer: ANSWER(A1) }), NO_PREVIEW);
});

test("the line under the field: the type and the balance, an address that cannot be traded, a balance not read, an account saved already", () => {
  assert.deepEqual(previewLine(ANSWER(A1)), { text: "Master account · $1,240.52 available", bad: false });
  assert.deepEqual(previewLine(ANSWER(A1), true), { text: "Master account · $1,240.52 available (simulated)", bad: false });
  assert.equal(previewLine(ANSWER(A1, { role: { kind: "sub", master: MASTER } })).text, "Sub-account of 0xabcd...abcd · $1,240.52 available");
  assert.equal(previewLine(ANSWER(A1, { balance: null })).text, "Master account · balance not read yet");
  assert.equal(previewLine(ANSWER(A1, { saved: true, name: "Scalps" })).text, "Master account · $1,240.52 available · saved as Scalps");
  assert.equal(previewLine(ANSWER(A1, { saved: true, name: null })).text, "Master account · $1,240.52 available · saved already");
  assert.equal(previewLine(ANSWER(A1, { role: { kind: "unknown" } })).text, "Hyperliquid has not said what kind of account this is yet · $1,240.52 available");
  assert.deepEqual(previewLine(ANSWER(A1, { role: { kind: "unsupported", reason: "this address is a vault" } })), { text: "This address cannot be traded: this address is a vault", bad: true });
  assert.equal(previewLine(ANSWER(A1, { balance: { collateral_usd: 0, available_usd: 0 } })).text, "Master account · $0.00 available");
});

test("the limits the unlock dialog lists: the Tilt Guard in one line, the caps, and what is not known yet", () => {
  assert.equal(tiltLimitsLine(null), "not read yet");
  assert.equal(tiltLimitsLine(undefined), "not read yet");
  const base = { mode: "off", daily_max_loss_usd: null, daily_max_loss_pct: null, max_consecutive_losses: null, revenge_multiplier: null, revenge_window_min: 30, cooldown_min: 30, day_start_utc_hour: 0 };
  assert.equal(tiltLimitsLine(base), "Off - no limit is checked");
  assert.equal(tiltLimitsLine({ ...base, mode: "hard" }), "Hard · no limit is set");
  assert.equal(tiltLimitsLine({ ...base, mode: "soft" }), "Soft (warns only) · no limit is set");
  assert.equal(
    tiltLimitsLine({ ...base, mode: "hard", daily_max_loss_usd: 50, daily_max_loss_pct: 2, max_consecutive_losses: 3, revenge_multiplier: 2 }),
    "Hard · daily max loss $50.00 · daily max loss 2% · 3 losses in a row, then 30 min off · size up to 2x for 30 min after a loss",
  );
  assert.equal(capLine(null), "no cap");
  assert.equal(capLine(undefined), "no cap");
  assert.equal(capLine(5000), "$5,000");
  assert.equal(capLine(1234567), "$1,234,567");
});

test("the first start: Setup opens by itself once, on a desk with no account that never showed the wizard, once the settings were read, and never in the sandbox", () => {
  const first = { sandbox: false, account: null, welcomed: false, prefsReady: true };
  assert.equal(opensByItself(first), true);
  assert.equal(opensByItself({ ...first, sandbox: true }), false);
  assert.equal(opensByItself({ ...first, account: ACCOUNT }), false);
  assert.equal(opensByItself({ ...first, welcomed: true }), false);
  assert.equal(opensByItself({ ...first, prefsReady: false }), false);
});

test("a step's badge says its own word: a wallet is Connected, an agent Verified, a finished Go Live is LIVE", () => {
  assert.deepEqual(["wallet", "agent", "live"].map((id) => statusWord(id, "ready")), ["Connected", "Verified", "Live"]);
  assert.deepEqual(["wallet", "agent", "live"].map((id) => statusWord(id, "action")), ["Action needed", "Action needed", "Not live"]);
  for (const id of ["wallet", "agent", "live"]) {
    assert.equal(statusWord(id, "locked"), "Locked");
    assert.equal(statusWord(id, "checking"), "Checking");
  }
});

test("the caption of a step in the rail: the account and its address, what the agent can do, what comes next", () => {
  const some = facts();
  const wizard = wizardOf(some);
  assert.equal(railCaption(wizard.steps[0], some, "Main"), "Main · 0x1234...5678");
  assert.equal(railCaption(wizard.steps[0], some, null), "Account · 0x1234...5678");
  assert.equal(railCaption(wizard.steps[1], some, "Main"), "Can trade, never withdraw");
  assert.equal(railCaption(wizard.steps[2], some, "Main"), "Simulated fills");
  const none = facts({ account: null, role: { kind: "unknown" }, agent: null, agentApproved: null, blockers: [] });
  const start = wizardOf(none);
  assert.equal(railCaption(start.steps[0], none, null), "Connect to start");
  assert.equal(railCaption(start.steps[1], none, null), "After step 1");
  assert.equal(railCaption(start.steps[2], none, null), "After step 2");
  const refused = facts({ account: MASTER, role: { kind: "unsupported", reason: "a vault" } });
  assert.equal(railCaption(wizardOf(refused).steps[0], refused, null), "This address cannot trade");
  const reading = facts({ account: MASTER, role: { kind: "unknown" } });
  assert.equal(railCaption(wizardOf(reading).steps[0], reading, null), "Asking Hyperliquid…");
  const keyed = facts({ account: MASTER, role: { kind: "master" }, agent: "0xa", agentApproved: false });
  assert.equal(railCaption(wizardOf(keyed).steps[1], keyed, null), "Approve once in your wallet");
});

test("a failure is one plain problem with the fix named: the core's 5 s timeout, a closed wallet prompt, no wallet, the wrong account, a busy exchange, a lost engine, anything else", () => {
  const timeout = humanProblem("check timed out after 5 s - Retry");
  assert.deepEqual([timeout.kind, timeout.title, timeout.retry, timeout.detail], ["timeout", "Hyperliquid did not answer in 5 seconds", true, null]);
  assert.match(timeout.fix, /Check your internet connection, then press Retry/);
  assert.equal(humanProblem("Hyperliquid did not answer for 0xeeee: timed out").title, "Hyperliquid did not answer in time");
  assert.notEqual(humanProblem("exchange rejected the request: Must sign with another key.").kind, "rejected", "Hyperliquid said no, nobody closed a prompt");
  const rejected = humanProblem("The request was declined in the wallet, so nothing was signed.\nUser rejected the request.");
  assert.deepEqual([rejected.kind, rejected.title], ["rejected", "The wallet prompt was closed"]);
  assert.match(rejected.fix, /Nothing was signed/);
  const noWallet = humanProblem("No browser wallet found. Install MetaMask or Rabby and reload this page, or use the alternative under Technical details.");
  assert.deepEqual([noWallet.kind, noWallet.retry], ["no-wallet", false]);
  const wrong = humanProblem("The wallet is on 0x1111...2222, but this approval must be signed by 0x3333...4444. Switch account in the wallet.");
  assert.deepEqual([wrong.kind, wrong.retry], ["wrong-account", true]);
  assert.match(wrong.detail, /0x3333\.\.\.4444/, "the account to switch to is in the small print");
  assert.equal(humanProblem("Hyperliquid is rate limiting this address.").kind, "busy");
  assert.equal(humanProblem("HTTP 429").kind, "busy");
  assert.equal(humanProblem("a balance of $4290 was read").kind, "other", "429 inside another number is no rate limit");
  const offline = humanProblem("No answer from the local KERF engine. Check that kerf is still running on this computer, then try again.\nFailed to fetch");
  assert.deepEqual([offline.kind, offline.retry], ["offline", true]);
  // anything else: the desk's own hint is the fix, its original words the small print
  const other = humanProblem("The order is below Hyperliquid's $10 minimum. Raise the size to $10 or more.\nOrder must have minimum value of $10.");
  assert.deepEqual([other.kind, other.title, other.fix, other.detail, other.retry], ["other", "That did not work", "The order is below Hyperliquid's $10 minimum. Raise the size to $10 or more.", "Order must have minimum value of $10.", true]);
  assert.match(humanProblem("").fix, /Try once more/);
  // a refusal of the desk: the title says what was not done
  const refusal = refusalProblem("The mode was not switched", "stop active engines first: 2 tasks running\nthe desk switches mode only when nothing runs");
  assert.deepEqual(refusal, { kind: "other", title: "The mode was not switched", fix: "stop active engines first: 2 tasks running", detail: "the desk switches mode only when nothing runs", retry: false });
  assert.equal(refusalProblem("x", "").fix, "The desk gave no reason.");
});
