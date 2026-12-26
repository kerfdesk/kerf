// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The Connect wallet wizard as plain facts: what is wrong with an address while it is typed, what Hyperliquid said of it,
// which step the wizard opens on for a given desk, the words of the approval progress ("Waiting for your wallet...",
// "1 of 2  Agent approved", ...), the two signatures with the one line that says why each is asked, and what a status
// check found. No DOM and no React in here, so every combination is tested on its own (tests/v121-connect-wizard-logic.test.mjs).

// with its extension, so node --test loads this module as it is
import { feeApproved } from "./onboarding.ts";
import type { AccountPreview, OnboardingCheckAnswer } from "./types";

// ---- the steps of the wizard ----

export type WizardStepId = "mode" | "address" | "approve";

export const WIZARD_STEPS: readonly { id: WizardStepId; title: string }[] = [
  { id: "mode", title: "Start" },
  { id: "address", title: "Wallet" },
  { id: "approve", title: "Approve" },
];

/** The name of step 2 for whoever only watches an address: no wallet takes part. */
export const WATCH_STEP_TITLE = "Address";

/** 1, 2 or 3. */
export const stepNumber = (step: WizardStepId): number => WIZARD_STEPS.findIndex((item) => item.id === step) + 1;

/** The step Back goes to; null on the first. */
export function stepBefore(step: WizardStepId): WizardStepId | null {
  const at = WIZARD_STEPS.findIndex((item) => item.id === step);
  return at > 0 ? WIZARD_STEPS[at - 1].id : null;
}

// ---- what the wizard reads of the desk ----

/** The fields of `hello` the wizard decides from. */
export interface ConnectFacts {
  account: string | null;
  agent: string | null;
  agentApproved: boolean | null;
  builder: { active: boolean; approved_tenths: number | null; max_fee_bps: number };
}

type HelloLike = { account: string | null; agent: string | null; agent_approved: boolean | null; builder: ConnectFacts["builder"] };

export function factsOfHello(hello: HelloLike): ConnectFacts {
  return { account: hello.account, agent: hello.agent, agentApproved: hello.agent_approved, builder: hello.builder };
}

/** An account, an agent key, and both approvals (or the one when this build charges no builder fee) confirmed by Hyperliquid. */
export function isConnected(facts: ConnectFacts): boolean {
  return !!facts.account && !!facts.agent && facts.agentApproved === true && feeApproved(facts.builder);
}

/** `connected`: everything is in place, the wizard says so; `live`: the last check before mainnet LIVE (two ticks and the word LIVE). Neither is one of the three steps of the header. */
export type OpenStep = WizardStepId | "connected" | "live";

/**
 * The step the wizard opens on when nobody asked for one: no account -> the first step (Paper or a wallet); an account whose agent
 * or fee is not approved yet -> the approval; everything approved -> the wizard says Connected.
 */
export function openStepFor(facts: ConnectFacts): OpenStep {
  if (!facts.account) return "mode";
  return isConnected(facts) ? "connected" : "approve";
}

/** What the first start looks at. */
export interface FirstStartFacts {
  sandbox: boolean;
  account: string | null;
  agent: string | null;
  welcomed: boolean;
  prefsReady: boolean;
}

/**
 * Whether this is a first start: once, on a desk that has no account and no agent key and has never been welcomed. Never in the
 * sandbox (a visitor of the website has not asked for anything to change), and only once the saved settings were read.
 */
export function isFirstStart(facts: FirstStartFacts): boolean {
  return facts.prefsReady && !facts.sandbox && !facts.account && !facts.agent && !facts.welcomed;
}

/**
 * What a first start does. It opens no dialog: the person sees the live desk, and the CONNECT WALLET chip in the top bar is the way in.
 * It remembers that the desk was welcomed (so this happens once), and puts the desk on the CLEAN workspace (the chart large, the order
 * entry and the positions) when nothing of the person's is saved yet: a saved workspace, or one that is not the factory page, is never touched.
 */
export function firstStartPlan(facts: FirstStartFacts & { workspaceReady: boolean; workspaceSaved: boolean; factoryPage: boolean }): { welcome: boolean; clean: boolean } {
  const welcome = isFirstStart(facts);
  return { welcome, clean: welcome && facts.workspaceReady && !facts.workspaceSaved && facts.factoryPage };
}

// ---- the public address, while it is typed ----

export type AddressKind = "empty" | "missing-0x" | "not-hex" | "too-short" | "too-long" | "private-key" | "ok";

export interface AddressCheck {
  kind: AddressKind;
  /** the address as it will be sent (trimmed); "" when nothing is typed */
  address: string;
  /** what is wrong, in plain words; null for an empty field and for an address that is whole */
  message: string | null;
}

/** What the field says before anything is typed. */
export const ADDRESS_HINT = "Your public address: 0x followed by 40 letters and digits (0-9, a-f).";

/** The same before a wallet was connected: the field is the second way in, for what the wallet cannot give. */
export const ADDRESS_OTHER_HINT = "For a sub-account, or a wallet that is not in this computer's browser.";

/** The caption under the field, always there. */
export const KEY_STAYS_CAPTION = "Your private key never leaves your wallet.";

/**
 * What is wrong with an address as far as it is typed, said exactly: missing 0x, a character that is not hex, too short (and by
 * how much), too long. A pasted private key (64 hex digits) is named as one: it must never be pasted anywhere.
 */
export function checkAddress(text: string): AddressCheck {
  const address = text.trim();
  if (address === "") return { kind: "empty", address, message: null };
  const keyLike = /^(0x)?[0-9a-fA-F]{64}$/.test(address);
  if (keyLike) return { kind: "private-key", address, message: "That looks like a private key (64 characters). Never paste a private key anywhere. Use your public address: 0x and 40 characters." };
  if (!address.startsWith("0x")) {
    if (/^0X/.test(address)) return { kind: "missing-0x", address, message: "Start with a lowercase 0x." };
    // "0" is the first key of "0x": not yet wrong
    if (address === "0") return { kind: "too-short", address, message: "Too short: an address starts with 0x and has 40 more characters." };
    return { kind: "missing-0x", address, message: "Missing 0x: an address starts with 0x." };
  }
  const digits = address.slice(2);
  const bad = /[^0-9a-fA-F]/.exec(digits);
  if (bad) return { kind: "not-hex", address, message: `"${bad[0]}" is not a hex digit (0-9, a-f), character ${bad.index + 3}.` };
  if (digits.length < 40) return { kind: "too-short", address, message: `Too short: ${digits.length} of 40 characters after 0x.` };
  if (digits.length > 40) return { kind: "too-long", address, message: `Too long: ${digits.length} characters after 0x, an address has 40.` };
  return { kind: "ok", address, message: null };
}

// ---- what Hyperliquid knows of the address ----

export interface PreviewWords {
  text: string;
  /** `ok`: a tradable account; `neutral`: read, nothing to celebrate; `bad`: it cannot be used */
  tone: "ok" | "neutral" | "bad";
  /** the address may be saved as the account */
  usable: boolean;
}

const money = (value: number): string => `$${value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const short = (address: string): string => `${address.slice(0, 6)}...${address.slice(-4)}`;

/**
 * What the preview of an address says, in one line: the kind of account, what it holds ("No deposits yet" for an empty one), and
 * whether it is saved already. `simulated`: the sandbox's figures are its own paper account's.
 */
export function previewWords(preview: AccountPreview, simulated = false): PreviewWords {
  const role = preview.role;
  if (role.kind === "unsupported") return { text: `This address cannot trade: ${role.reason}`, tone: "bad", usable: false };
  const parts: string[] = [];
  if (role.kind === "sub") parts.push(`Sub-account of ${short(role.master)}`);
  else if (role.kind === "master") parts.push("Master account");
  else parts.push("Hyperliquid has not said what kind of account this is yet");
  const balance = preview.balance;
  if (!balance) parts.push("Balance not read yet");
  else if (balance.collateral_usd <= 0 && balance.available_usd <= 0) parts.push("No deposits yet");
  else parts.push(`${money(balance.available_usd)} available${simulated ? " (simulated)" : ""}`);
  if (preview.saved) parts.push(preview.name ? `Saved as ${preview.name}` : "Saved already");
  return { text: parts.join(" · "), tone: role.kind === "master" || role.kind === "sub" ? "ok" : "neutral", usable: true };
}

// ---- the two signatures ----

/** The optional line for a person who has no Hyperliquid account yet: what the link changes for them, and what KERF gets. */
export const NEW_ACCOUNT = {
  ask: "No Hyperliquid account yet?",
  link: "Open one with the code KERF",
  terms: "(optional): 4% off Hyperliquid's fees on your first $25M of volume. Hyperliquid pays KERF a part of its fees for it; your price is lower, not higher.",
} as const;

export type SignatureKind = "approveAgent" | "approveBuilderFee";

export interface SignatureRow {
  kind: SignatureKind;
  /** the place of this signature: 1, then 2 */
  n: number;
  /** how many signatures this build asks (1 when it charges no builder fee) */
  of: number;
  title: string;
  /** the one line that says why it is asked */
  reason: string;
}

export const SIGNATURE_TITLES: Record<SignatureKind, string> = { approveAgent: "Approve the trading agent", approveBuilderFee: "Approve the builder fee" };
/** The orders the fee is on (`exemption` in hl-core's builder.rs): every other one is sent without KERF's code, so it needs no approval and pays nothing. */
const FEE_ONLY_ON = "only on Passive TWAP and orders a bot asks KERF to fill. Your own orders: $0.";
/** What the fee's card says while the desk has not told its rate: it says so, it shows no number. */
const FEE_UNKNOWN = `The rate is not known yet. It is ${FEE_ONLY_ON}`;
export const SIGNATURE_REASONS: Record<SignatureKind, string> = {
  approveAgent: "Lets KERF place and cancel orders for you. It can never withdraw.",
  approveBuilderFee: FEE_UNKNOWN,
};

const bpsText = (bps: number): string => `${Number.isInteger(bps * 10) ? bps.toFixed(1) : String(bps)} bps`;

/**
 * The reason line of the fee's signature: the most the person approves, from the desk's own hello (`max_fee_bps`, never a number kept in the
 * page). The fee charged is that or less (the HIP-3 growth rate and the volume tiers are lower). A desk that has not said a rate gets the line
 * without one. It is two lines of the card at most: step 3 fits a 720 px window with them (v121-connect-wizard, v131-wallet-first-visual).
 */
export function feeReason(builder: Pick<ConnectFacts["builder"], "max_fee_bps">): string {
  const max = builder.max_fee_bps;
  if (typeof max !== "number" || !Number.isFinite(max) || max <= 0) return FEE_UNKNOWN;
  return `At most ${bpsText(max)}, and ${FEE_ONLY_ON}`;
}

/** The signatures this build asks, in order: the agent, then the builder fee when this build charges one. */
export function signatureRows(builder: ConnectFacts["builder"]): SignatureRow[] {
  const kinds: SignatureKind[] = builder.active ? ["approveAgent", "approveBuilderFee"] : ["approveAgent"];
  return kinds.map((kind, index) => ({ kind, n: index + 1, of: kinds.length, title: SIGNATURE_TITLES[kind], reason: kind === "approveBuilderFee" ? feeReason(builder) : SIGNATURE_REASONS[kind] }));
}

export type SignatureState = "done" | "sign" | "waiting" | "failed";

export const SIGNATURE_STATE_WORDS: Record<SignatureState, string> = { done: "Done", sign: "Sign in your wallet", waiting: "Waiting", failed: "Not signed" };

/** What a step of the one-click flow (src/onboarding.ts) is doing, as far as the signatures care. */
export type RunStatus = "pending" | "running" | "done" | "skipped" | "failed";

/**
 * The state of each signature. A signature is done when Hyperliquid shows it (the desk's `hello`) or the flow made it; the flow's
 * running step is the one the wallet asks for now, a failed one says so. Without a flow (the desk's own window: the wallet is in
 * the browser) the first signature that is not done is the one asked for once the page was opened (`asking`), else all wait.
 */
export function signatureStates(facts: ConnectFacts, run: Partial<Record<SignatureKind, RunStatus>> | null, asking: boolean): { row: SignatureRow; state: SignatureState }[] {
  const rows = signatureRows(facts.builder);
  const shown: Record<SignatureKind, boolean> = { approveAgent: facts.agentApproved === true, approveBuilderFee: feeApproved(facts.builder) && facts.builder.approved_tenths !== null };
  let first = true;
  return rows.map((row) => {
    const status = run?.[row.kind];
    let state: SignatureState;
    if (shown[row.kind] || status === "done" || status === "skipped") state = "done";
    else if (status === "failed") state = "failed";
    else if (status === "running") state = "sign";
    else state = "waiting";
    // the first signature still to come is the one asked for, once the wallet page is open
    if (state === "waiting" && first && asking && !run) state = "sign";
    if (state !== "done") first = false;
    return { row, state };
  });
}

// ---- the approval progress ----

export type ProgressPhase = "waiting" | "partial" | "complete";

export interface ApprovalProgress {
  phase: ProgressPhase;
  /** how many of the signatures Hyperliquid shows */
  done: number;
  total: number;
  /** "1 of 2" while it is under way; "" while nothing is approved */
  count: string;
  /** what the last approval was: "Agent approved", "Builder fee approved"; "" while nothing is approved */
  label: string;
  /** the progress in the words of the screen: "Waiting for your wallet…", "1 of 2  Agent approved", "2 of 2  Builder fee approved" */
  words: string;
}

export const WAITING_WORDS = "Waiting for your wallet…";
export const CONNECTED_WORDS = "Connected ✓";

/** What the progress says while nothing is asked of the wallet (before the first press, after one that failed): how many signatures are left, not "Waiting". */
export const idleWords = (left: number): string => (left <= 0 ? "Signed, not confirmed yet" : left === 1 ? "One signature to approve" : "Two signatures to approve");

/**
 * The approval progress from what Hyperliquid shows: nothing yet, one of two (or of one), all of them. The agent comes first and
 * the builder fee second, so the last approval is the fee once it is shown; a build with no builder fee asks one signature.
 */
export function approvalProgress(facts: ConnectFacts): ApprovalProgress {
  const total = facts.builder.active ? 2 : 1;
  const agent = facts.agentApproved === true;
  const fee = facts.builder.active && facts.builder.approved_tenths !== null && feeApproved(facts.builder);
  const done = (agent ? 1 : 0) + (fee ? 1 : 0);
  if (done === 0) return { phase: "waiting", done, total, count: "", label: "", words: WAITING_WORDS };
  const label = fee ? "Builder fee approved" : "Agent approved";
  const count = `${done} of ${total}`;
  return { phase: done >= total ? "complete" : "partial", done, total, count, label, words: `${count}  ${label}` };
}

// ---- a wait: what for, after a second; why it is long and what can be done, after five ----

export const WAIT_SAID_MS = 1_000;
export const WAIT_WHY_MS = 5_000;

/** What the page waits for: a step of the one-click flow (src/onboarding.ts), or Hyperliquid's word on the wallet's address. */
export type WaitFor = "connect" | "account" | "agent" | "approveAgent" | "approveFee" | "confirm" | "preview";

const WAIT_WHAT: Record<WaitFor, string> = {
  connect: "Waiting for your wallet to answer",
  account: "Saving the account",
  agent: "Making the trading key on this computer",
  approveAgent: "Waiting for your signature: the trading key",
  approveFee: "Waiting for your signature: the builder fee",
  confirm: "Signed. Waiting for Hyperliquid to show it",
  preview: "Asking Hyperliquid about this address",
};

const IN_WALLET = "No window of your wallet? Press its icon in the browser's toolbar.";

const WAIT_WHY: Record<WaitFor, string> = {
  connect: IN_WALLET,
  account: "KERF is starting again with this account.",
  agent: "KERF is starting again with the new key.",
  approveAgent: IN_WALLET,
  approveFee: IN_WALLET,
  confirm: "Hyperliquid has not shown it yet. Nothing has to be signed again.",
  preview: "Hyperliquid has not answered yet.",
};

export interface WaitWords {
  what: string;
  /** why it is long; null in the first seconds */
  why: string | null;
  /** asking Hyperliquid once more can help now */
  retry: boolean;
}

/**
 * The words of a wait that has lasted `ms`; null in its first second. `line`: the desk's own reads wait for room in the minute (`ip_429.waiting`),
 * which is why Hyperliquid was not asked yet. A Retry is offered only where one more question can help: never while the wallet has the word, and not
 * while the desk's own line is what is waited for (one more question would stand in the same line).
 */
export function waitWords(on: WaitFor, ms: number, line: { reads: number; next_ms: number } | null | undefined): WaitWords | null {
  if (ms < WAIT_SAID_MS) return null;
  if (ms < WAIT_WHY_MS) return { what: WAIT_WHAT[on], why: null, retry: false };
  const asks = on === "confirm" || on === "preview";
  if (asks && line && line.reads > 0) {
    const seconds = Math.max(1, Math.ceil(line.next_ms / 1000));
    return { what: WAIT_WHAT[on], why: `KERF has used its share of requests for this minute and asks again in about ${seconds} s.`, retry: false };
  }
  return { what: WAIT_WHAT[on], why: WAIT_WHY[on], retry: asks };
}

// ---- what Already approved? Check status found ----

export interface CheckWords {
  text: string;
  tone: "ok" | "pending" | "bad";
}

/** The answer of `POST /api/onboarding/check`, in words. `builderActive`: this build charges a builder fee. */
export function checkWords(answer: OnboardingCheckAnswer, builderActive: boolean): CheckWords {
  if (!answer.account) return { text: "No account is set yet. Connect your wallet on the page in your browser, or go back and paste the address.", tone: "bad" };
  if (!answer.agent) return { text: "No trading agent exists yet. Approve it with the button above.", tone: "bad" };
  if (answer.agent_approved === null) return { text: "Hyperliquid did not answer in time. Try again in a moment.", tone: "pending" };
  if (answer.agent_approved === false) return { text: "Hyperliquid does not show the agent as approved yet.", tone: "pending" };
  if (!builderActive) return { text: "The agent is approved.", tone: "ok" };
  if (answer.fee_approved === null) return { text: "The agent is approved. The builder fee could not be read: try again in a moment.", tone: "pending" };
  if (answer.fee_approved === false) return { text: "The agent is approved. The builder fee is not yet: approve it in your wallet.", tone: "pending" };
  return { text: "Both approvals are in place.", tone: "ok" };
}

// ---- the words of the steps ----

/** Where PAPER and LIVE are switched once the wizard is done. */
export const MODE_HINT = "Afterwards, switch between Paper and Live with the switch in the top bar. Live always asks you to confirm first.";

/** The Connected step's way on: what the button does and what is safe about it, in two plain sentences. */
export const GO_LIVE_LABEL = "Go live";
export const GO_LIVE_HINT = "Go live opens a last check: your account and limits, two ticks and the word LIVE. Nothing is sent before you confirm there. The trading key can place and cancel orders, never withdraw.";

/** What the link says once it was handed to the system browser (the link works once). */
export function linkNotice(expiresSeconds: number): string {
  const minutes = Math.max(1, Math.round(expiresSeconds / 60));
  return `Continue in your browser. The link works once, for ${minutes} minute${minutes === 1 ? "" : "s"}.`;
}

/** What the desk says of a link that is past its time while no address has come from the wallet. */
export const LINK_EXPIRED = "The link's time is over. If the page did not open or says so, open a new one with the button.";

/** Said when the desk is of an older version that cannot hand the link back. */
export const NO_LINK_WORDS = "This version of KERF cannot hand the link back. Use Open in Chrome / Default Browser.";
