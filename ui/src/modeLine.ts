// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// What the desk says about its mode: PAPER or LIVE, on which network, why it is in PAPER, whether LIVE can be
// switched on from here and what stands in its way. The core says it in `hello` and in the answers of the
// routes that bind an account or switch one (`mode`, `mode_reason`, `live_ready`, `live_blockers`); an older
// core says only `exec_mode` and `live_blockers`. No DOM in here, so the words are tested on their own
// (tests/mode-line.test.mjs).

import { createCell } from "./prefs.ts";
import type { Network } from "./types";

/** The fields of `hello` and of the answers of the session and account routes this module reads. */
export interface ModeSource {
  mode?: "live" | "paper";
  exec_mode?: "live" | "paper";
  mode_reason?: string | null;
  live_ready?: boolean;
  live_blockers?: string[];
  network?: Network;
}

export interface ModeFacts {
  mode: "live" | "paper";
  /** why the desk is in PAPER, in the core's words (null while it is LIVE, or when an older core did not say) */
  reason: string | null;
  /** an account and a usable agent key are in place and LIVE is allowed here */
  ready: boolean;
  blockers: string[];
}

/** The facts of a source; null while there is no source. `mode` wins over `exec_mode`, and an older core is ready when nothing blocks it. */
export function modeFacts(source: ModeSource | null | undefined): ModeFacts | null {
  if (!source) return null;
  const mode = source.mode ?? source.exec_mode;
  if (mode !== "live" && mode !== "paper") return null;
  const blockers = Array.isArray(source.live_blockers) ? source.live_blockers.filter((item): item is string => typeof item === "string") : [];
  return {
    mode,
    reason: mode === "live" ? null : (source.mode_reason ?? null),
    ready: typeof source.live_ready === "boolean" ? source.live_ready : blockers.length === 0,
    blockers,
  };
}

/** The words of the mode wherever it is a status (Setup's badge, a pop-out's chip): `Live · mainnet`, `Live · testnet` or `Paper`, the way the top bar's switch writes it. `simulated`: the sandbox's LIVE, which sends nothing anywhere, says so. */
export function chipText(mode: "live" | "paper", network: Network | null | undefined, simulated = false): string {
  if (mode === "paper") return "Paper";
  if (simulated) return "Live · simulated";
  return `Live · ${network ?? "mainnet"}`;
}

/** The line the onboarding flow and the accounts panel say after an account was bound or switched: `PAPER - <reason>`, or the LIVE line. */
export function modeLine(facts: ModeFacts, network: Network | null | undefined): string {
  if (facts.mode === "live") return `Live on ${network ?? "mainnet"} - real orders, signed by your agent wallet`;
  return facts.reason ? `Paper - ${facts.reason}` : "Paper - simulated fills on real market data, nothing is sent to the exchange";
}

/** The label of the button that goes LIVE. */
export function goLiveLabel(network: Network | null | undefined): string {
  return `Go live (${network ?? "mainnet"})`;
}

export interface Blocker {
  text: string;
  /** what to do about it */
  todo: string;
}

/** What to do about the mainnet lock: the way through the page (no file to edit, no restart). */
export const UNLOCK_TODO = "Unlock mainnet Live in Setup, step 3.";

/** A blocker of LIVE with what to do for it, from the words the core uses; any other gets the way to Setup. The steps are those of Setup's Account & Mode tab. */
export function blockerTodo(text: string): Blocker {
  const t = text.toLowerCase();
  let todo = "Open Setup and follow its three steps.";
  if (/allow_mainnet_live|mainnet live trading is locked/.test(t)) todo = UNLOCK_TODO;
  else if (/sandbox/.test(t)) todo = "Bind an address in Setup, step 1: the sandbox simulates the rest and sends nothing to an exchange.";
  else if (/newer kerf|config schema/.test(t)) todo = "Update KERF: this kerf.toml was written by a newer version.";
  else if (/account/.test(t) && /(no|not|missing|set|save|bound)/.test(t)) todo = "Connect a wallet or enter its public address: Setup, step 1 (Wallet).";
  else if (/agent/.test(t)) todo = "Approve the trade-only agent in your wallet: Setup, step 2 (Trade-only agent).";
  else if (/builder|fee/.test(t)) todo = "Approve the builder fee in your wallet: Setup, step 2 (Trade-only agent).";
  else if (/mainnet/.test(t)) todo = UNLOCK_TODO;
  else if (/network/.test(t)) todo = "Switch the header's network to the one the desk was started on.";
  return { text, todo };
}

/** What the palette needs for "Go LIVE": null while the desk is LIVE already or has not said. */
export function goLiveOf(hello: (ModeSource & { network: Network }) | null | undefined): { ready: boolean; why: string | null; network: string } | null {
  const facts = modeFacts(hello);
  if (!hello || !facts || facts.mode === "live") return null;
  return { ready: facts.ready, why: facts.ready ? null : (facts.blockers[0] ?? facts.reason ?? "Live is not available yet"), network: hello.network };
}

/** The answer of the last route that said something about the mode, and the `hello` the page had when it came: it is newer than that `hello` until another one arrives. */
interface Noted {
  source: ModeSource;
  after: unknown;
}

let noted: Noted | null = null;
const listeners = new Set<() => void>();

/** Keeps what an answer said of the mode (`/api/onboarding/account`, `/api/accounts/select` and the others), so the page says it at once. */
export function noteModeAnswer(answer: unknown, helloNow: unknown): void {
  if (typeof answer !== "object" || answer === null) return;
  const source = answer as ModeSource;
  if (!modeFacts(source) && typeof source.live_ready !== "boolean") return;
  noted = { source, after: helloNow };
  listeners.forEach((listener) => listener());
}

/** The mode the page should say: the last answer while no newer `hello` came, else `hello` itself. */
export function currentMode(hello: (ModeSource & { network: Network }) | null | undefined): { facts: ModeFacts | null; network: Network | null } {
  const network = hello?.network ?? null;
  if (noted && noted.after === hello) {
    // the answer's words over the hello's: what the answer does not say stays as the hello had it
    const facts = modeFacts({ ...hello, ...noted.source, mode: noted.source.mode ?? noted.source.exec_mode ?? hello?.mode ?? hello?.exec_mode });
    if (facts) return { facts, network };
  }
  return { facts: modeFacts(hello), network };
}

export function subscribeModeNotes(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function modeNoteVersion(): unknown {
  return noted;
}

/** "Go LIVE" from the palette: the header asks in its own dialog. */
export const goLiveRequest = createCell(0);

export function requestGoLive(): void {
  goLiveRequest.set(goLiveRequest.get() + 1);
}
