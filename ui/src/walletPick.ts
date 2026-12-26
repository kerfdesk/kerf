// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The account taken from the browser wallet while the desk has none (the page of the system browser, and step 3 of the wizard in a browser that
// has the extension): which one the wallet gives, what Hyperliquid says of it, and whether its signature may be asked for. The person sees the
// address and what is on it before the first signature, and nothing is saved before their press. No DOM and no React in here
// (tests/v131-wallet-first.test.mjs); the address never comes from the clipboard.

import { previewWords } from "./connectWizard.ts";
import { shortAddr } from "./format.ts";
import type { Ethereum } from "./onboarding.ts";
import type { AccountPreview } from "./types";

/** What the wallet shared: the account it is on now, and how many more it lets this page see. */
export interface WalletAccounts {
  address: string;
  others: number;
}

export const NO_ACCOUNT = "The wallet returned no account. Unlock it, connect an account to this page and press the button again.";
export const NOT_AN_ADDRESS = "The wallet gave something that is not an Ethereum address. Choose an Ethereum (EVM) account in it and press the button again.";

/** The accounts of a wallet's answer; the first is the one the wallet is on. */
export function accountsOf(answer: unknown): WalletAccounts {
  const list = Array.isArray(answer) ? answer.filter((item): item is string => typeof item === "string" && item !== "") : [];
  if (list.length === 0) throw new Error(NO_ACCOUNT);
  if (!/^0x[0-9a-fA-F]{40}$/.test(list[0])) throw new Error(NOT_AN_ADDRESS);
  return { address: list[0], others: list.length - 1 };
}

export async function askAccounts(ethereum: Ethereum): Promise<WalletAccounts> {
  return accountsOf(await ethereum.request({ method: "eth_requestAccounts" }));
}

/** Whether the wallet lets this page see an account already: it then answers the press without a window of its own. Asks nothing of the person. */
export async function trustsPage(ethereum: Ethereum): Promise<boolean> {
  try {
    const answer = await ethereum.request({ method: "eth_accounts" });
    return Array.isArray(answer) && answer.length > 0;
  } catch {
    return false;
  }
}

/** Said when the press opened no window of the wallet: the account stands right over it. */
export const TRUSTED_WORDS = "Your wallet already trusts this page, so it did not ask.";

/** A wallet's error as its code (EIP-1193: 4001 is a person's no). */
const codeOf = (error: unknown): number | null => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "number" ? code : null;
};
export const saidNo = (error: unknown): boolean => codeOf(error) === 4001;

/**
 * The wallet's own list of accounts, to take another one. "chosen": the person took one; "closed": they shut the list; "none": this wallet
 * shows no list to a page, the account is switched in the extension itself.
 */
export async function chooseAnother(ethereum: Ethereum): Promise<{ what: "chosen"; accounts: WalletAccounts } | { what: "closed" } | { what: "none" }> {
  try {
    await ethereum.request({ method: "wallet_requestPermissions", params: [{ eth_accounts: {} }] });
  } catch (error) {
    return { what: saidNo(error) ? "closed" : "none" };
  }
  return { what: "chosen", accounts: await askAccounts(ethereum) };
}

/**
 * `ok`: its signature may be asked for; `empty`: Hyperliquid shows no money on it, and it refuses an approval from an address that never had a
 * deposit; `refused`: an agent, a vault or a sub-account, which signs nothing for itself; `unread`: Hyperliquid did not answer.
 */
export type PickKind = "ok" | "empty" | "refused" | "unread";

export interface PickVerdict {
  kind: PickKind;
  /** what Hyperliquid says of the address, in the words of the address field (`previewWords`) */
  text: string;
  /** what to do about it; "" when there is nothing to do */
  fix: string;
}

/**
 * What is said of the address before the first signature. The core answers alike for an address Hyperliquid has never seen and for an empty
 * account, and reads USDC only: so "no deposits" is not a no for ever, the person who knows better may go on.
 */
export function pickVerdict(answer: AccountPreview | null): PickVerdict {
  if (!answer) return { kind: "unread", text: "Hyperliquid could not be asked right now.", fix: "Check that this is the account you trade with, then go on or ask again." };
  const words = previewWords(answer);
  if (!words.usable) return { kind: "refused", text: words.text, fix: "Choose the account itself in your wallet." };
  if (answer.role.kind === "sub") return { kind: "refused", text: words.text, fix: `A sub-account signs nothing itself. Choose its master ${shortAddr(answer.role.master)} in your wallet, or paste the sub-account's address in KERF.` };
  const balance = answer.balance;
  if (balance && balance.collateral_usd <= 0 && balance.available_usd <= 0) {
    return { kind: "empty", text: words.text, fix: "Hyperliquid refuses the approval of an address that never had a deposit. Choose another account, or deposit first. Money in another coin or on a HIP-3 exchange is not counted here: then approve anyway." };
  }
  return { kind: "ok", text: words.text, fix: "" };
}
