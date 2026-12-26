// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Setup's one-click onboarding: connect the browser wallet, save the account, generate the agent
// key, sign the two approvals and wait until Hyperliquid shows them. The flow talks to the wallet
// and to the core only through what it is given (`ethereum`, `post`, `hello`), so it is tested
// with a fake wallet and a fake core (tests/onboarding.test.mjs). No DOM and no React in here.
//
// The master key never leaves the wallet: the core prepares the typed data, the wallet signs it,
// and only the signature goes back.

// with its extension, so node --test loads this module as it is
import { explainError } from "./errors.ts";
import { shortAddr } from "./format.ts";
import type { ConnectLinkAnswer, Hello, Network, OnboardingCheckAnswer } from "./types";

export interface Ethereum {
  request(args: { method: string; params?: unknown[] }): Promise<unknown>;
  /** EIP-1193 events, where the wallet has them: `accountsChanged` */
  on?(event: string, listener: (value: unknown) => void): unknown;
  removeListener?(event: string, listener: (value: unknown) => void): unknown;
}

export type Post = <T = unknown>(path: string, body?: unknown) => Promise<T>;

export type ApprovalKind = "approveAgent" | "approveBuilderFee";

/** `/api/onboarding/typed-data`: what the wallet signs, for the network the core prepared it on. */
interface PreparedApproval {
  typed_data: unknown;
  action: unknown;
  nonce: number;
  network?: Network;
}

export const NO_WALLET = "No browser wallet found. Install MetaMask or Rabby and reload this page, or use the alternative under Technical details.";

/** What the page says in a browser without a wallet extension. */
export const NO_WALLET_IN_BROWSER = "No wallet extension found in this browser: install MetaMask or Rabby, or paste the agent address at app.hyperliquid.xyz/API";

/** What the desk's own window says when it could not open the wallet page in the system browser (the reason follows on the next line). */
export const NATIVE_NO_WALLET = "The desk's own window has no wallet extension, and KERF could not open the wallet page in your browser. Press the button again.";

/**
 * The desk's own window has no wallet extension: the desk opens a one-time page in the system
 * browser, where the same steps run (the connect-link request is answered once it has opened it).
 */
export async function openWalletPage(post: Post, request: { open?: boolean } = {}): Promise<ConnectLinkAnswer> {
  try {
    return await post<ConnectLinkAnswer>("/api/onboarding/connect-link", request);
  } catch (error) {
    throw new Error(`${NATIVE_NO_WALLET}\n${explainError(error)}`);
  }
}

/** What the window says when the one-time link could not be made (the reason follows on the next line). */
export const LINK_NOT_MADE = "KERF could not make the wallet link. Try again.";

/**
 * The one-time link itself, for the clipboard: the core opens nothing and hands it back (`open: false`). An older core sends no
 * `url`: the answer then has none and the caller says so.
 */
export async function walletLink(post: Post): Promise<ConnectLinkAnswer> {
  try {
    return await post<ConnectLinkAnswer>("/api/onboarding/connect-link", { open: false });
  } catch (error) {
    throw new Error(`${LINK_NOT_MADE}\n${explainError(error)}`);
  }
}

/** `POST /api/onboarding/check`: the core reads the approvals from Hyperliquid now instead of at its next minute (a fresh hello follows). */
export function checkApprovals(post: Post): Promise<OnboardingCheckAnswer> {
  return post<OnboardingCheckAnswer>("/api/onboarding/check", {});
}

/** The notice under the button once the wallet page is open in the browser. */
export function walletPageNotice(answer: Pick<ConnectLinkAnswer, "expires_s">): string {
  const minutes = Math.max(1, Math.round(answer.expires_s / 60));
  return `Continue in your browser: KERF opened the wallet page there (the link works once, for ${minutes} minute${minutes === 1 ? "" : "s"})`;
}

export function sameAddress(a: string | null | undefined, b: string | null | undefined): boolean {
  return !!a && !!b && a.toLowerCase() === b.toLowerCase();
}

/**
 * Signs an onboarding action with the browser wallet. The typed data comes from the local
 * binary; the master key never leaves the wallet and only the signature is sent back. `network`
 * is what the desk showed when the button was clicked: both requests carry it, and the wallet is
 * never asked to sign an approval the core prepared for another network. `expectedSigner` is the
 * account that must sign (the master for a sub-account); null accepts whatever the wallet holds.
 */
export async function approveWithWallet(deps: { ethereum: Ethereum | undefined; post: Post }, kind: ApprovalKind, expectedSigner: string | null, network: Network): Promise<void> {
  const { ethereum, post } = deps;
  if (!ethereum) throw new Error(NO_WALLET);
  const accounts = (await ethereum.request({ method: "eth_requestAccounts" })) as string[];
  const from = accounts?.[0];
  if (!from) throw new Error("The wallet returned no account. Unlock it, connect an account to this page and press the button again.");
  if (expectedSigner && !sameAddress(from, expectedSigner)) {
    throw new Error(`The wallet is on ${shortAddr(from)}, but this approval must be signed by ${shortAddr(expectedSigner)}. Switch account in the wallet.`);
  }
  const chainHex = (await ethereum.request({ method: "eth_chainId" })) as string;
  const prepared = await post<PreparedApproval>("/api/onboarding/typed-data", {
    kind,
    chain_id: parseInt(chainHex, 16),
    network,
    signer: from,
  });
  if (prepared.network !== network) {
    const other = prepared.network ? prepared.network.toUpperCase() : "a network it did not name";
    throw new Error(`Network mismatch: the desk shows ${network.toUpperCase()}, the approval was prepared for ${other}. Nothing was signed. Reload the page and press the button again.`);
  }
  const signature = (await ethereum.request({ method: "eth_signTypedData_v4", params: [from, JSON.stringify(prepared.typed_data)] })) as string;
  await post("/api/onboarding/submit", { action: prepared.action, nonce: prepared.nonce, signature, network });
}

export type StepId = "connect" | "account" | "agent" | "approveAgent" | "approveFee" | "confirm";

export const STEP_ORDER: readonly StepId[] = ["connect", "account", "agent", "approveAgent", "approveFee", "confirm"];

export const STEP_LABELS: Record<StepId, string> = {
  connect: "Connect wallet",
  account: "Save account",
  agent: "Generate agent key",
  approveAgent: "Approve agent",
  approveFee: "Approve builder fee",
  confirm: "Confirm on Hyperliquid",
};

export type StepStatus = "pending" | "running" | "done" | "skipped" | "failed";

export interface StepState {
  id: StepId;
  label: string;
  status: StepStatus;
  /** what the step did, or why it was not needed */
  detail: string | null;
  /** why it failed, as the screen shows it */
  error: string | null;
}

/** The part of `hello` the flow reads. */
export type OnboardingHello = Pick<Hello, "network" | "account" | "account_role" | "agent" | "agent_approved" | "builder">;

export interface OnboardingDeps {
  ethereum: Ethereum | undefined;
  post: Post;
  /** the desk's latest `hello`; the flow reads it again after every step */
  hello: () => OnboardingHello | null;
  /** the network the desk showed when the button was pressed */
  network: Network;
  /** the wallet's account the person saw before the press (../walletPick.ts): on any other one nothing is saved and nothing signed */
  chosen?: string;
  /** called with the whole stepper whenever a step changes */
  progress: (steps: StepState[]) => void;
  /** true once nobody looks at the result any more: no further step starts */
  stopped?: () => boolean;
  /** the flow ends after this step, with the later ones left for another press (Setup's step 1 connects and saves the account; the approvals are step 2's) */
  stopAfter?: StepId;
  sleep?: (ms: number) => Promise<void>;
  clock?: () => number;
  /** how long to wait for Hyperliquid to show the approvals (default 30 s: the core looks for a new approval every five seconds that long) */
  waitMs?: number;
  /** how long to wait for a status the desk is still checking (default 4 s) */
  settleMs?: number;
  /** how often the desk's `hello` is looked at while waiting (default 500 ms) */
  pollMs?: number;
}

/**
 * What the flow has done, kept by the caller from one attempt to the next: a retry skips what is
 * done even when the desk's `hello` has not caught up with it yet. It starts over when the network
 * changes, and the approvals start over when another account signs.
 */
export interface OnboardingMemory {
  network: Network | null;
  signer: string | null;
  /** the address the flow saved as the account */
  account: string | null;
  agent: boolean;
  agentApproved: boolean;
  feeApproved: boolean;
}

export function newMemory(): OnboardingMemory {
  return { network: null, signer: null, account: null, agent: false, agentApproved: false, feeApproved: false };
}

export type OnboardingResult = { ok: true } | { ok: false; step: StepId; message: string };

/** The builder fee is approved up to the rate the desk charges (or none is charged). */
export function feeApproved(builder: Pick<Hello["builder"], "active" | "approved_tenths" | "max_fee_bps">): boolean {
  return !builder.active || (builder.approved_tenths ?? 0) / 10 >= builder.max_fee_bps;
}

function feeText(builder: Hello["builder"]): string {
  if (!builder.active) return "not needed in this build";
  if (feeApproved(builder)) return "approved";
  return builder.approved_tenths == null ? "not checked yet" : `${(builder.approved_tenths / 10).toFixed(1)} of ${builder.max_fee_bps} bps approved`;
}

function agentText(approved: boolean | null): string {
  return approved === true ? "approved" : approved === false ? "not approved" : "not checked yet";
}

interface Outcome {
  /** the step was not needed */
  skipped?: boolean;
  detail?: string;
}

const sleepFor = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Runs the flow from the first step that is not done. Each step either finishes, is skipped
 * because it was done already, or fails: the flow stops there and says which step and why. Press
 * again with the same `memory` to resume from the step that failed.
 */
export async function runOnboarding(deps: OnboardingDeps, memory: OnboardingMemory): Promise<OnboardingResult> {
  const clock = deps.clock ?? Date.now;
  const sleep = deps.sleep ?? sleepFor;
  const pollMs = deps.pollMs ?? 500;
  const settleMs = deps.settleMs ?? 4_000;
  const waitMs = deps.waitMs ?? 30_000;
  const network = deps.network;

  if (memory.network !== network) Object.assign(memory, newMemory(), { network });

  const steps: StepState[] = STEP_ORDER.map((id) => ({ id, label: STEP_LABELS[id], status: "pending", detail: null, error: null }));
  const show = (id: StepId, patch: Partial<StepState>) => {
    Object.assign(steps.find((step) => step.id === id)!, patch);
    deps.progress(steps.map((step) => ({ ...step })));
  };
  deps.progress(steps.map((step) => ({ ...step })));

  /** the desk's state now; the flow never goes on after the desk changed network under it */
  const hello = (): OnboardingHello => {
    const h = deps.hello();
    if (!h) throw new Error("The desk has not reported its state yet. Wait a moment and press the button again.");
    if (h.network !== network) {
      throw new Error(`The desk switched from ${network.toUpperCase()} to ${h.network.toUpperCase()} while this ran. Nothing more was signed. Press the button again.`);
    }
    return h;
  };

  /** reads the desk's state until `ready` holds or `ms` have passed; the last state read either way */
  const settle = async (ready: (h: OnboardingHello) => boolean, ms: number): Promise<OnboardingHello> => {
    const until = clock() + ms;
    let h = hello();
    while (!ready(h) && clock() < until && !deps.stopped?.()) {
      await sleep(pollMs);
      h = hello();
    }
    return h;
  };

  let from = "";
  let signer = "";
  // a key made in this run cannot be approved yet, whatever an older `hello` says
  let generated = false;

  const adopt = (owner: string) => {
    if (memory.signer && !sameAddress(memory.signer, owner)) {
      memory.agentApproved = false;
      memory.feeApproved = false;
    }
    memory.signer = owner;
    signer = owner;
  };

  const connect = async (): Promise<Outcome> => {
    if (!deps.ethereum) throw new Error(NO_WALLET);
    const accounts = await deps.ethereum.request({ method: "eth_requestAccounts" });
    const first = Array.isArray(accounts) ? (accounts[0] as unknown) : undefined;
    if (typeof first !== "string" || !first) throw new Error("The wallet returned no account. Unlock it, connect an account to this page and press the button again.");
    if (deps.chosen && !sameAddress(first, deps.chosen)) {
      throw new Error(`The account in the wallet changed: this page showed ${shortAddr(deps.chosen)}, the wallet is now on ${shortAddr(first)}. Nothing was saved or signed.`);
    }
    const chain = parseInt(String(await deps.ethereum.request({ method: "eth_chainId" })), 16);
    if (!Number.isFinite(chain)) throw new Error("The wallet did not say which chain it is on. Unlock it and press the button again.");
    from = first;
    return { detail: from };
  };

  const account = async (): Promise<Outcome> => {
    const h = hello();
    const saved = h.account ?? memory.account;
    if (!saved) {
      await deps.post("/api/onboarding/account", { address: from });
      memory.account = from;
      adopt(from);
      return { detail: `saved ${from}` };
    }
    if (!h.account) {
      // saved by this flow a moment ago: the desk's `hello` has not caught up
      adopt(saved);
      return { skipped: true, detail: `saved ${saved}` };
    }
    const role = h.account_role.kind === "unknown" ? (await settle((x) => x.account_role.kind !== "unknown", settleMs)).account_role : h.account_role;
    if (role.kind === "unsupported") throw new Error(`The saved account ${saved} cannot be traded: ${role.reason}`);
    const owner = role.kind === "sub" ? role.master : saved;
    if (!sameAddress(from, owner)) {
      if (role.kind === "unknown") {
        throw new Error(`Hyperliquid has not confirmed what kind of account ${saved} is. It is signed for by that address, or by its master if it is a sub-account; the wallet is on ${from}. Press Retry in a moment.`);
      }
      throw new Error(
        role.kind === "sub"
          ? `${saved} is a sub-account: its master ${owner} signs the approvals. The wallet is on ${from}. Switch to ${owner} in the wallet and press Retry.`
          : `The saved account is ${owner}, but the wallet is on ${from}. Switch to ${owner} in the wallet and press Retry.`,
      );
    }
    adopt(owner);
    return { skipped: true, detail: role.kind === "sub" ? `sub-account ${saved}, signed by its master ${owner}` : `already saved: ${saved}` };
  };

  const agent = async (): Promise<Outcome> => {
    const h = hello();
    if (h.agent) return { skipped: true, detail: `already generated: ${h.agent}` };
    if (memory.agent) return { skipped: true, detail: "generated earlier in this run" };
    const made = await deps.post<{ agent?: string }>("/api/onboarding/agent", {});
    memory.agent = true;
    generated = true;
    return { detail: made?.agent ? `generated ${made.agent}` : "generated" };
  };

  const approveAgent = async (): Promise<Outcome> => {
    if (memory.agentApproved) return { skipped: true, detail: "signed earlier in this run" };
    if (!generated) {
      let h = hello();
      if (h.agent && h.agent_approved === null) h = await settle((x) => x.agent_approved !== null, settleMs);
      if (h.agent_approved === true) return { skipped: true, detail: "already approved on chain" };
    }
    await approveWithWallet(deps, "approveAgent", signer, network);
    memory.agentApproved = true;
    return { detail: "signed in the wallet and sent" };
  };

  const approveFee = async (): Promise<Outcome> => {
    let h = hello();
    if (!h.builder.active) return { skipped: true, detail: "not needed in this build" };
    if (memory.feeApproved) return { skipped: true, detail: "signed earlier in this run" };
    if (h.builder.approved_tenths === null) h = await settle((x) => x.builder.approved_tenths !== null, settleMs);
    if (feeApproved(h.builder)) return { skipped: true, detail: "already approved" };
    await approveWithWallet(deps, "approveBuilderFee", signer, network);
    memory.feeApproved = true;
    return { detail: "signed in the wallet and sent" };
  };

  const confirmed = (h: OnboardingHello) => h.agent_approved === true && feeApproved(h.builder);

  const confirm = async (): Promise<Outcome> => {
    const h = await settle(confirmed, waitMs);
    if (!confirmed(h)) {
      throw new Error(
        `Hyperliquid has not shown the approvals within ${Math.round(waitMs / 1000)} s (agent: ${agentText(h.agent_approved)}; builder fee: ${feeText(h.builder)}). They were signed and sent: press Retry to check again.`,
      );
    }
    return { detail: h.builder.active ? "agent and builder fee approved" : "agent approved" };
  };

  const sequence: [StepId, () => Promise<Outcome>][] = [
    ["connect", connect],
    ["account", account],
    ["agent", agent],
    ["approveAgent", approveAgent],
    ["approveFee", approveFee],
    ["confirm", confirm],
  ];
  for (const [id, body] of sequence) {
    if (deps.stopped?.()) return { ok: false, step: id, message: "Stopped." };
    show(id, { status: "running", detail: null, error: null });
    try {
      hello();
      const outcome = await body();
      show(id, { status: outcome.skipped ? "skipped" : "done", detail: outcome.detail ?? null });
      if (id === deps.stopAfter) return { ok: true };
    } catch (error) {
      const message = explainError(error);
      show(id, { status: "failed", error: message });
      return { ok: false, step: id, message };
    }
  }
  return { ok: true };
}
