// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The three steps of Setup's Account & Mode tab - 1. Wallet, 2. Trade-only agent, 3. Go Live - as plain facts: the one
// status each step has (Ready, Action needed, Locked, Checking), the step a blocker of the core belongs to, the one main
// action of the tab, and the small helpers the steps share (what is wrong with an address while it is typed, the answer of
// the address preview that is the latest one asked, the limits the unlock dialog lists, whether a first start opens Setup
// by itself). No DOM and no React in here, so every combination is tested on its own (tests/setup-steps.test.mjs).

// with its extension, so node --test loads this module as it is
import { shortAddr } from "./format.ts";
import type { AccountPreview, AccountRole, Hello, Network, TiltConfig } from "./types";

export type StepId = "wallet" | "agent" | "live";
export type StepStatus = "ready" | "action" | "locked" | "checking";

export const STEP_IDS: readonly StepId[] = ["wallet", "agent", "live"];
export const STEP_TITLES: Record<StepId, string> = { wallet: "Wallet", agent: "Trade-only agent", live: "Go live" };
/** The control of the search index (src/setupSearch.ts) each step's card carries. */
export const STEP_CONTROL: Record<StepId, string> = { wallet: "connect-wallet", agent: "agent", live: "mode" };

export const STATUS_WORDS: Record<StepStatus, string> = { ready: "Ready", action: "Action needed", locked: "Locked", checking: "Checking" };
export const STATUS_GLYPH: Record<StepStatus, string> = { ready: "✓", action: "●", locked: "○", checking: "…" };

/** The word of a step's status badge: the same four statuses, in the step's own words (a finished wallet is Connected, a finished agent Verified, a Go Live that is done is LIVE). */
export function statusWord(id: StepId, status: StepStatus, sandbox = false): string {
  // a sandbox needs no wallet, no agent and no Live: nothing there is asked of the person
  if (sandbox && status !== "ready" && status !== "checking") return "Not needed here";
  if (status === "ready") return id === "wallet" ? "Connected" : id === "agent" ? "Verified" : "Live";
  if (status === "action" && id === "live") return "Not live";
  return STATUS_WORDS[status];
}

/** What the steps are decided from: the fields of `hello`, and the mode as the page says it now. */
export interface WizardFacts {
  network: Network;
  mode: "live" | "paper";
  account: string | null;
  role: AccountRole;
  agent: string | null;
  agentApproved: boolean | null;
  fee: { active: boolean; approved_tenths: number | null; max_fee_bps: number };
  allowMainnetLive: boolean;
  blockers: string[];
}

type HelloFacts = Pick<Hello, "network" | "exec_mode" | "account" | "account_role" | "agent" | "agent_approved" | "builder" | "allow_mainnet_live" | "live_blockers"> & { mode?: "live" | "paper" };

/** The facts of a `hello`; `mode` and `blockers` may be newer than it (the answer of a route that just changed them). */
export function factsOf(hello: HelloFacts, now?: { mode?: "live" | "paper"; blockers?: string[] }): WizardFacts {
  return {
    network: hello.network,
    mode: now?.mode ?? hello.mode ?? hello.exec_mode,
    account: hello.account,
    role: hello.account_role ?? { kind: "unknown" },
    agent: hello.agent,
    agentApproved: hello.agent_approved,
    fee: { active: hello.builder.active, approved_tenths: hello.builder.approved_tenths, max_fee_bps: hello.builder.max_fee_bps },
    allowMainnetLive: hello.allow_mainnet_live === true,
    blockers: now?.blockers ?? hello.live_blockers ?? [],
  };
}

/** The core's words for the mainnet lock: the step itself is the way through, so they are never listed as a blocker. */
export const isLockBlocker = (text: string): boolean => /allow_mainnet_live|mainnet live trading is locked/i.test(text);

/**
 * The step a blocker of LIVE belongs to, from the words the core uses. One it does not know is the last step's. A key that
 * cannot be read names its file and kerf.toml in the same breath: the word "agent" decides before the config's name does.
 */
export function blockerStep(text: string): StepId {
  const t = text.toLowerCase();
  if (isLockBlocker(t) || /newer kerf|config schema/.test(t)) return "live";
  if (/agent/.test(t)) return "agent";
  if (/account|wallet/.test(t)) return "wallet";
  if (/key|vault|credential|builder|fee/.test(t)) return "agent";
  return "live";
}

export type WalletKind = "none" | "unsupported" | "unknown" | "master" | "sub";
export type AgentKind = "no-key" | "key-problem" | "not-approved" | "approval-unknown" | "fee-unknown" | "fee-missing" | "verified";
export type LiveKind = "live" | "testnet" | "locked" | "unlocked" | "blocked";

/** The builder fee is approved up to the rate the desk charges (or none is charged in this build). */
export function feeOk(fee: WizardFacts["fee"]): boolean {
  return !fee.active || (fee.approved_tenths ?? 0) / 10 >= fee.max_fee_bps;
}

export function walletKind(facts: WizardFacts): WalletKind {
  if (!facts.account) return "none";
  return facts.role.kind;
}

export function agentKind(facts: WizardFacts): AgentKind {
  if (!facts.agent) return facts.blockers.some((text) => blockerStep(text) === "agent" && !/no agent key/i.test(text)) ? "key-problem" : "no-key";
  if (facts.agentApproved === null) return "approval-unknown";
  if (facts.agentApproved === false) return "not-approved";
  if (!facts.fee.active) return "verified";
  if (facts.fee.approved_tenths === null) return "fee-unknown";
  return feeOk(facts.fee) ? "verified" : "fee-missing";
}

export function liveKind(facts: WizardFacts): LiveKind {
  if (facts.mode === "live") return "live";
  if (facts.blockers.some((text) => blockerStep(text) === "live" && !isLockBlocker(text))) return "blocked";
  if (facts.network !== "mainnet") return "testnet";
  return facts.allowMainnetLive ? "unlocked" : "locked";
}

export interface Step {
  id: StepId;
  /** 1, 2 or 3 */
  n: number;
  title: string;
  status: StepStatus;
  /** what the step is now, in one line: the collapsed card says it, and a locked one says what unlocks it */
  line: string;
  /** the blockers of the core that belong to this step, in its words (the mainnet lock is the step itself, never listed) */
  blockers: string[];
}

/** The one main button of the tab. */
export type MainAction = "connect" | "approve" | "unlock" | "go-live" | "lock" | "back-to-paper" | "wait" | "blocked";

export interface Wizard {
  steps: [Step, Step, Step];
  /** the first step that is not Ready: its card is the open one. Null when all three are. */
  current: StepId | null;
  action: MainAction;
  /** the step the main button belongs to: `current`, or the last step when all three are Ready or the desk is LIVE */
  actionStep: StepId;
  wallet: WalletKind;
  agent: AgentKind;
  live: LiveKind;
}

/** "Master account" or "Sub-account of 0x1234...abcd". */
export function roleText(role: AccountRole): string {
  if (role.kind === "master") return "Master account";
  if (role.kind === "sub") return `Sub-account of ${shortAddr(role.master)}`;
  if (role.kind === "unsupported") return "Not a tradable account";
  return "Checking the account type";
}

const WALLET_STATUS: Record<WalletKind, StepStatus> = { none: "action", unsupported: "action", unknown: "checking", master: "ready", sub: "ready" };
const AGENT_STATUS: Record<AgentKind, StepStatus> = { "no-key": "action", "key-problem": "action", "not-approved": "action", "approval-unknown": "checking", "fee-unknown": "checking", "fee-missing": "action", verified: "ready" };

function walletLine(facts: WizardFacts, kind: WalletKind): string {
  if (kind === "none") return "Connect the wallet that holds your Hyperliquid account, or enter its public address.";
  if (kind === "unsupported") return "This address cannot be traded. Use another account.";
  if (kind === "unknown") return `${shortAddr(facts.account)} · waiting for Hyperliquid to say what kind of account it is`;
  return `${shortAddr(facts.account)} · ${roleText(facts.role)} · connected`;
}

const AGENT_LINE: Record<AgentKind, string> = {
  "no-key": "Approve a trade-only agent in your wallet: it can place and cancel orders, never withdraw.",
  "key-problem": "The agent key on this machine cannot be used.",
  "not-approved": "The agent key is made. Approve it in your wallet.",
  "approval-unknown": "Waiting for Hyperliquid to show the agent's approval.",
  "fee-unknown": "Waiting for Hyperliquid to show the builder fee's approval.",
  "fee-missing": "The agent is approved. Approve the builder fee in your wallet.",
  verified: "Trade-only agent & Fees Verified ✓",
};

function liveLine(facts: WizardFacts, kind: LiveKind): string {
  const network = facts.network;
  if (kind === "live") return `Live on ${network}: every order is real, signed by your agent wallet.`;
  if (kind === "blocked") return "Live is not available on this desk yet.";
  if (kind === "testnet") return "Paper. Testnet has no lock: go live with one confirmation.";
  if (kind === "locked") return "Paper. Mainnet Live is locked: unlock it here, with one confirmation and no restart.";
  return "Paper. The mainnet lock is open: go live with one confirmation.";
}

/**
 * The three steps with the one status each has. A step is Locked while an earlier one is not Ready; the desk being LIVE is
 * a fact whatever the earlier steps say, so the last step then shows LIVE. A blocker of the core is listed in the one step
 * it belongs to.
 */
export function wizardOf(facts: WizardFacts): Wizard {
  const wallet = walletKind(facts);
  const agent = agentKind(facts);
  const live = liveKind(facts);
  const walletStatus = WALLET_STATUS[wallet];
  const agentStatus: StepStatus = walletStatus !== "ready" ? "locked" : AGENT_STATUS[agent];
  const liveStatus: StepStatus = live === "live" ? "ready" : agentStatus !== "ready" ? "locked" : "action";
  const listed = (id: StepId) => facts.blockers.filter((text) => blockerStep(text) === id && !isLockBlocker(text));
  const steps: [Step, Step, Step] = [
    { id: "wallet", n: 1, title: STEP_TITLES.wallet, status: walletStatus, line: walletLine(facts, wallet), blockers: wallet === "none" ? [] : listed("wallet") },
    {
      id: "agent",
      n: 2,
      title: STEP_TITLES.agent,
      status: agentStatus,
      line: agentStatus === "locked" ? "Available once a wallet is connected (step 1)." : AGENT_LINE[agent],
      // "no agent key on this machine" is what the step's own button is for: only a key that cannot be read is said in the core's words
      blockers: agentStatus === "locked" || agent === "verified" ? [] : listed("agent").filter((text) => !/no agent key/i.test(text)),
    },
    {
      id: "live",
      n: 3,
      title: STEP_TITLES.live,
      status: liveStatus,
      line: liveStatus === "locked" ? (walletStatus !== "ready" ? "Available once the wallet and the agent are ready (steps 1 and 2)." : "Available once the agent and the fees are verified (step 2).") : liveLine(facts, live),
      blockers: liveStatus === "locked" || live === "live" ? [] : listed("live"),
    },
  ];
  const current = steps.find((step) => step.status !== "ready")?.id ?? null;
  let action: MainAction;
  // a desk that is LIVE is the one fact that needs the way back at hand, whatever an earlier step says while it reads again
  if (live === "live") action = facts.network === "mainnet" ? "lock" : "back-to-paper";
  else if (current === "wallet") action = wallet === "unknown" ? "wait" : "connect";
  else if (current === "agent") action = agentStatus === "checking" ? "wait" : "approve";
  else action = live === "blocked" ? "blocked" : live === "locked" ? "unlock" : "go-live";
  return { steps, current, action, actionStep: live === "live" ? "live" : (current ?? "live"), wallet, agent, live };
}

/** Where the page's wallet is: an extension in this page, the system browser (the desk's own window has none), or nowhere. */
export type WalletPlace = "extension" | "native" | "none";

/** The words of the main button. */
export function mainLabel(action: MainAction, facts: Pick<WizardFacts, "network">, place: WalletPlace): string {
  const network = facts.network;
  switch (action) {
    case "connect":
      return place === "extension" ? "Connect browser wallet (1-Click)" : place === "native" ? "Connect wallet in Your Browser" : "Use this account";
    case "approve":
      return place === "none" ? "Open Setup in Your Browser" : "Approve in Wallet (1-Click)";
    case "unlock":
      return "Unlock & go live on mainnet";
    case "go-live":
    case "blocked":
      return `Go live on ${network}`;
    case "lock":
      return "Lock to Paper";
    case "back-to-paper":
      return "Back to Paper";
    case "wait":
      return "Checking with Hyperliquid…";
  }
}

export type LiveSwitchWay = "switch" | "unlock" | "setup";

/** What a click on the top bar's LIVE does: the switch with its confirmation, the unlock dialog of step 3, or Setup on the step that needs something. */
export function liveSwitchClick(facts: WizardFacts): LiveSwitchWay {
  const wizard = wizardOf(facts);
  if (wizard.current === "live" && wizard.live === "locked") return "unlock";
  if (facts.blockers.length === 0 && (wizard.current === "live" || wizard.current === null)) return "switch";
  return "setup";
}

/**
 * The door the top bar's LIVE goes through. Like `liveSwitchClick`, except that a desk that still needs its wallet or its trading agent
 * goes to the Connect wallet wizard (the one place that walks a person through both), not to Setup's twin of it.
 */
export type LiveDoor = LiveSwitchWay | "wizard";

export function liveDoor(facts: WizardFacts): LiveDoor {
  const way = liveSwitchClick(facts);
  if (way !== "setup") return way;
  const step = wizardOf(facts).current;
  return step === "wallet" || step === "agent" ? "wizard" : "setup";
}

/** The tooltip of the top bar's LIVE while the desk is in PAPER: what a click does, and why LIVE is not one click away when it is not. */
export function liveSwitchTitle(facts: WizardFacts): string {
  const way = liveSwitchClick(facts);
  if (way === "switch") return "Switch to Live: real orders, signed by your agent wallet (asks first)";
  if (way === "unlock") return "Mainnet Live is locked on this desk. Click to unlock it: the last check of the Connect wallet window, two ticks and the word LIVE, no file to edit, no restart.";
  const wizard = wizardOf(facts);
  const step = wizard.steps.find((item) => item.id === wizard.current);
  const why = facts.blockers.length > 0 ? facts.blockers.join("; ") : step ? step.line : "Setup is not finished";
  const stop = `Not available yet: ${why}${/[.!?…]$/.test(why) ? "" : "."}`;
  if (liveDoor(facts) === "wizard") return `${stop} Click to ${wizard.current === "wallet" ? "connect your wallet" : "approve the trading agent"}.`;
  return `${stop} Click to open Setup${step ? `, step ${step.n} (${step.title})` : ""}.`;
}

// ---- what went wrong, in the words of a person ----

export type ProblemKind = "timeout" | "offline" | "busy" | "rejected" | "no-wallet" | "wallet-page" | "wrong-account" | "other";

/** One thing that went wrong: what happened, the one thing to do, the source's own words when they add something, and whether trying again is the fix. */
export interface Problem {
  kind: ProblemKind;
  title: string;
  fix: string;
  detail: string | null;
  retry: boolean;
}

/**
 * The words of a failure (the core's, the wallet's, the browser's) as one plain problem that names the concrete fix. The
 * core's own "check timed out after 5 s" is a timeout; a wallet that was closed, a missing wallet, the wrong account in
 * the wallet and a lost engine each have their own sentence; anything else keeps its first line as the small print.
 */
export function humanProblem(raw: string): Problem {
  const lines = raw.trim().split("\n");
  const first = (lines[0] ?? "").trim();
  const lower = raw.toLowerCase();
  const seconds = /(?:after|within|in)\s+(\d+)\s*(?:s\b|sec)/i.exec(raw)?.[1];
  if (/timed out|timeout|did not answer in time/.test(lower)) {
    return { kind: "timeout", title: `Hyperliquid did not answer in ${seconds ? `${seconds} seconds` : "time"}`, fix: "Check your internet connection, then press Retry. The address itself is fine.", detail: null, retry: true };
  }
  if (/^(?!.*exchange rejected the request).*(?:user rejected|user denied|rejected the request|request was declined|declined in the wallet)/s.test(lower)) {
    return { kind: "rejected", title: "The wallet prompt was closed", fix: "Nothing was signed. Press the button again and approve the request in your wallet.", detail: null, retry: true };
  }
  if (/could not open the wallet page/.test(lower)) {
    return { kind: "wallet-page", title: "The wallet page did not open", fix: "Press the button again. If it keeps failing, open Setup in a browser that has MetaMask or Rabby.", detail: lines.slice(1).join(" ").trim() || null, retry: true };
  }
  if (/no browser wallet|no wallet extension/.test(lower)) {
    return { kind: "no-wallet", title: "No browser wallet found", fix: "Install MetaMask or Rabby and reload this page, or paste your public address instead.", detail: null, retry: false };
  }
  if (/already pending|already processing/.test(lower)) {
    return { kind: "rejected", title: "Your wallet is asking already", fix: "Open the wallet's window from its icon in the browser's toolbar and answer there, then press the button again.", detail: null, retry: true };
  }
  if (/wallet returned no account|not an ethereum address/.test(lower)) {
    return { kind: "other", title: "The wallet gave no account", fix: first.replace(/^.*?the wallet (returned no account|gave something that is not an ethereum address)\. /i, ""), detail: null, retry: true };
  }
  if (/account in the wallet changed/.test(lower)) {
    return { kind: "wrong-account", title: "The account in the wallet changed", fix: "Nothing was saved or signed. Look at the account shown now, then press the button again.", detail: null, retry: true };
  }
  if (/must be signed by|wallet is on 0x/.test(lower)) {
    return { kind: "wrong-account", title: "The wallet is on a different account", fix: "Switch to the account named below in your wallet, then press the button again.", detail: first, retry: true };
  }
  if (/rate limit|\b429\b/.test(lower)) {
    return { kind: "busy", title: "Hyperliquid is busy", fix: "Wait a few seconds, then press Retry.", detail: null, retry: true };
  }
  if (/failed to fetch|no answer from the local kerf engine|networkerror|load failed|engine has stopped/.test(lower)) {
    return { kind: "offline", title: "KERF's local engine did not answer", fix: "Check that kerf is still running on this computer, then press Retry.", detail: null, retry: true };
  }
  // the desk's own refusals already say what to do (errors.ts puts the hint first and the source's words under it)
  const rest = lines.slice(1).join(" ").trim();
  return { kind: "other", title: "That did not work", fix: first === "" ? "Try once more. If it repeats, open Advanced and use Copy sanitized diagnostics." : first, detail: rest === "" ? null : rest, retry: true };
}

/** A refusal of the desk as one problem: the title says what was not done, the first line of its words is the fix and the rest the small print. */
export function refusalProblem(title: string, raw: string): Problem {
  const [first, ...rest] = raw.trim().split("\n");
  return { kind: "other", title, fix: first === "" ? "The desk gave no reason." : first, detail: rest.join(" ").trim() || null, retry: false };
}

/** The small line under a step's name in the rail: what the step is now, short enough for a third of the window. `name` is the saved name of the account. */
export function railCaption(step: Step, facts: Pick<WizardFacts, "account" | "role">, name: string | null): string {
  const short = facts.account ? shortAddr(facts.account) : "";
  switch (step.id) {
    case "wallet":
      if (step.status === "ready") return `${name ?? "Account"} · ${short}`;
      if (step.status === "checking") return "Asking Hyperliquid…";
      return facts.role.kind === "unsupported" ? "This address cannot trade" : "Connect to start";
    case "agent":
      if (step.status === "ready") return "Can trade, never withdraw";
      if (step.status === "locked") return "After step 1";
      return step.status === "checking" ? "Waiting for Hyperliquid…" : "Approve once in your wallet";
    default:
      if (step.status === "ready") return "Real orders";
      if (step.status === "locked") return "After step 2";
      return "Simulated fills";
  }
}

// ---- the public address, while it is typed ----

export const isAddress = (text: string): boolean => /^0x[0-9a-fA-F]{40}$/.test(text);

/** What is wrong with an address as far as it is typed, in a few words; null for nothing typed and for a whole address. */
export function addressProblem(text: string): string | null {
  const typed = text.trim();
  if (typed === "") return null;
  if (!/^0x/i.test(typed)) return typed === "0" ? null : "an address starts with 0x";
  const digits = typed.slice(2);
  const bad = /[^0-9a-fA-F]/.exec(digits);
  if (bad) return `"${bad[0]}" is not a hex digit (0-9, a-f): character ${bad.index + 3}`;
  if (digits.length < 40) return `${digits.length} of 40 hex digits so far`;
  if (digits.length > 40) return `${digits.length} hex digits: an address has 40`;
  return null;
}

/** The name an account is saved under when none was typed: "Main" for the first, then "Account 2", "Account 3"... (never one that is taken). */
export function defaultAccountName(taken: readonly string[]): string {
  const used = new Set(taken.map((name) => name.trim().toLowerCase()));
  if (!used.has("main")) return "Main";
  for (let n = 2; ; n += 1) if (!used.has(`account ${n}`)) return `Account ${n}`;
}

// ---- the preview of an address: asked after a pause, and the latest one asked is the one shown ----

export const PREVIEW_DELAY_MS = 350;

export interface PreviewState {
  /** the address the preview is for; "" while nothing well-formed is typed */
  address: string;
  /** counts the addresses asked: an answer for an older count is dropped */
  seq: number;
  status: "idle" | "waiting" | "done" | "failed";
  answer: AccountPreview | null;
  error: string;
}

export const NO_PREVIEW: PreviewState = { address: "", seq: 0, status: "idle", answer: null, error: "" };

export type PreviewEvent = { t: "typed"; text: string } | { t: "retry" } | { t: "answer"; seq: number; answer: AccountPreview } | { t: "failed"; seq: number; error: string };

export function previewReduce(state: PreviewState, event: PreviewEvent): PreviewState {
  // Retry asks again for the address in the field, after a read that failed
  if (event.t === "retry") return state.status === "failed" && isAddress(state.address) ? { address: state.address, seq: state.seq + 1, status: "waiting", answer: null, error: "" } : state;
  if (event.t === "typed") {
    const address = event.text.trim();
    if (!isAddress(address)) return state.status === "idle" && state.address === "" ? state : { ...NO_PREVIEW, seq: state.seq + 1 };
    if (address.toLowerCase() === state.address.toLowerCase() && state.status !== "idle") return state;
    return { address, seq: state.seq + 1, status: "waiting", answer: null, error: "" };
  }
  // an answer of an address that is not the one on screen any more
  if (event.seq !== state.seq || state.status !== "waiting") return state;
  return event.t === "answer" ? { ...state, status: "done", answer: event.answer } : { ...state, status: "failed", error: event.error };
}

const money = (value: number): string => `$${value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** Whether an account of this role can be saved and traded. */
export const tradable = (role: AccountRole): boolean => role.kind === "master" || role.kind === "sub";

/** The line under the address field once Hyperliquid answered: "Master account · $1,240.52 available". `simulated`: the sandbox's made-up figures say so. */
export function previewLine(answer: AccountPreview, simulated = false): { text: string; bad: boolean } {
  if (answer.role.kind === "unsupported") return { text: `This address cannot be traded: ${answer.role.reason}`, bad: true };
  const parts = [answer.role.kind === "unknown" ? "Hyperliquid has not said what kind of account this is yet" : roleText(answer.role)];
  parts.push(answer.balance ? `${money(answer.balance.available_usd)} available${simulated ? " (simulated)" : ""}` : "balance not read yet");
  if (answer.saved) parts.push(answer.name ? `saved as ${answer.name}` : "saved already");
  return { text: parts.join(" · "), bad: false };
}

// ---- the limits the unlock dialog lists ----

/** The Tilt Guard in one line: "Off", or its mode and the limits that are set. */
export function tiltLimitsLine(config: TiltConfig | null | undefined): string {
  if (!config) return "not read yet";
  if (config.mode === "off") return "Off - no limit is checked";
  const limits: string[] = [];
  if (config.daily_max_loss_usd != null) limits.push(`daily max loss ${money(config.daily_max_loss_usd)}`);
  if (config.daily_max_loss_pct != null) limits.push(`daily max loss ${config.daily_max_loss_pct}%`);
  if (config.max_consecutive_losses != null) limits.push(`${config.max_consecutive_losses} losses in a row, then ${config.cooldown_min} min off`);
  if (config.revenge_multiplier != null) limits.push(`size up to ${config.revenge_multiplier}x for ${config.revenge_window_min} min after a loss`);
  const mode = config.mode === "hard" ? "Hard" : "Soft (warns only)";
  return limits.length > 0 ? `${mode} · ${limits.join(" · ")}` : `${mode} · no limit is set`;
}

/** The cap on a hotkey order, or on a task of the automation API. */
export function capLine(usd: number | null | undefined): string {
  return usd == null ? "no cap" : `$${usd.toLocaleString("en-US")}`;
}

// ---- the first start ----

/**
 * Whether Setup opens by itself: once, on a desk that has no account and has never shown the wizard. Never in the sandbox
 * (a visitor of the website has not asked for a dialog), and only once the saved settings were read.
 */
export function opensByItself(facts: { sandbox: boolean; account: string | null; welcomed: boolean; prefsReady: boolean }): boolean {
  return facts.prefsReady && !facts.sandbox && !facts.account && !facts.welcomed;
}
