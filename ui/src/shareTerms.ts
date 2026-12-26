// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The terms share mode hides wherever they are written (src/shareMode.ts `setIdentityTerms`), read from what the page holds: the names of the
// accounts and the paths of this computer. No DOM and no store in here (the snapshot is handed in), so it is tested on its own.

import { CLIENT_MAX, cleanText } from "./proposals.ts";
import { setIdentityTerms } from "./shareMode.ts";
import type { Snapshot } from "./store";

/** The folder of a path: what a config path adds to the terms (the user name sits in it). */
function dirOf(path: string): string {
  const cut = Math.max(path.lastIndexOf("\\"), path.lastIndexOf("/"));
  return cut > 0 ? path.slice(0, cut) : "";
}

/** A path of a file and the folder it is in: what the theme's file adds to the terms. */
export function pathTerms(path: unknown): string[] {
  // a bare file name ("kerf-theme.toml") is no path of this computer and is the desk's own word: only a path with a folder in it is a term
  return typeof path === "string" && /[\\/]/.test(path) ? [path, dirOf(path)].filter((term) => term !== "") : [];
}

const text = (value: unknown): string[] => (typeof value === "string" && value.trim() !== "" ? [value] : []);

/**
 * The names written beside an address in a feed of the person's own accounts (a desk, a follower of the copy, the leader): an object that has an
 * `address` and a `name` or a `label`. Bounded in depth and in how many entries of a list are looked at.
 */
function namesBesideAddresses(value: unknown, out: string[], depth = 0): void {
  if (depth > 6 || value === null || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value.slice(0, 200)) namesBesideAddresses(item, out, depth + 1);
    return;
  }
  const record = value as Record<string, unknown>;
  if (typeof record.address === "string") out.push(...text(record.name), ...text(record.label));
  for (const key of Object.keys(record)) namesBesideAddresses(record[key], out, depth + 1);
}

const answered = new Set<string>();
const ANSWERS_WITH_NAMES = /^\/api\/(accounts|desks|copy)(\/|$)/;

/**
 * The names of the person's accounts that an answer of the core carries (the sub-accounts found, the overview of the saved accounts, the copy's
 * followers) join the terms share mode hides. Only the routes of the person's own accounts: a wallet that somebody else holds is not theirs.
 */
export function rememberNames(path: string, data: unknown): void {
  if (!ANSWERS_WITH_NAMES.test(path)) return;
  const found: string[] = [];
  namesBesideAddresses(data, found);
  let grew = false;
  for (const name of found) {
    if (name.length >= 3 && answered.size < 200 && !answered.has(name)) {
      answered.add(name);
      grew = true;
    }
  }
  if (grew) setIdentityTerms([...answered], "answers");
}

/** The symbols of the markets the desk lists: the base of a perp (`xyz:NVDA` is NVDA) and the dex before it, both coins of a spot pair, the dollars. */
export function symbolsOf(markets: readonly { coin: string; name?: string }[] | null | undefined): string[] {
  const out = new Set<string>(["USD", "USDC", "USDT", "USDH"]);
  for (const market of markets ?? []) {
    const coin = typeof market.coin === "string" ? market.coin : "";
    const colon = coin.indexOf(":");
    if (coin !== "" && !coin.startsWith("@")) out.add(colon >= 0 ? coin.slice(colon + 1) : coin);
    // the dex stands between a size and its symbol: "2 xyz:NVDA"
    if (colon > 0) out.add(coin.slice(0, colon));
    for (const part of (market.name ?? "").split("/")) if (part.trim() !== "") out.add(part.trim());
  }
  return [...out];
}

/** The terms of the account, from what the core said: the names of the accounts and of the desks, the paths. A shape the page does not know is left out. The agents' names are `agentTermsOf`. */
export function termsOf(snapshot: Pick<Snapshot, "hello" | "state" | "desks"> & Partial<Pick<Snapshot, "xray">> | null | undefined): string[] {
  if (!snapshot) return [];
  const out: string[] = [];
  const hello = snapshot.hello;
  if (hello) {
    out.push(...text(hello.config_path), ...text(dirOf(hello.config_path ?? "")), ...text(hello.agent_key_store));
    for (const account of Array.isArray(hello.accounts) ? hello.accounts : []) out.push(...text(account?.name));
  }
  const recording = snapshot.state?.recording;
  if (recording) out.push(...text(recording.dir));
  for (const desk of snapshot.desks?.desks ?? []) out.push(...text(desk?.name));
  namesBesideAddresses(snapshot.desks?.copy, out);
  // the names the person gave the wallets they watch (X-Ray's watch list)
  for (const entry of snapshot.xray?.config?.watch ?? []) out.push(...text(entry?.label));
  return out;
}

/** What of a queue of proposals the names are read from: the orders' rows and, apart from them, the themes' and layouts' (the desk's push and the route's answer have the same shape). */
interface Queue {
  pending?: readonly { label?: unknown; client?: unknown }[];
  finished?: readonly { label?: unknown; client?: unknown }[];
  looks?: unknown;
}

/**
 * The names the agents gave themselves that the proposals carry (the label and the client of each, pending and finished). They are terms of their own, apart from the
 * person's: share mode hides them like an account's name, or, with "Show agent names" on, shows them cleaned (src/shareMode.ts `sanitizeAgentName`).
 */
export function agentTermsOf(snapshot: Pick<Snapshot, "state"> | null | undefined): string[] {
  return namesOfQueue(snapshot?.state?.proposals);
}

/** The names of one queue of proposals, as `agentTermsOf` reads them (a push of the desk, or the longer answer of the proposals route). */
export function namesOfQueue(proposals: Queue | null | undefined): string[] {
  const out: string[] = [];
  // the themes and layouts they proposed carry the same two names
  const looks = proposals?.looks as { pending?: { label?: unknown; client?: unknown }[]; finished?: { label?: unknown; client?: unknown }[] } | undefined;
  for (const p of [...(proposals?.pending ?? []), ...(proposals?.finished ?? []), ...(looks?.pending ?? []), ...(looks?.finished ?? [])]) {
    for (const name of [...text(p?.label), ...text(p?.client)]) {
      // the name as the core sent it, and as the card writes it (cleaned and cut: src/proposals.ts `sourceName`): the card's words are what the page has to find
      out.push(name, cleanText(name, CLIENT_MAX), cleanText(name, CLIENT_MAX + 8));
    }
  }
  return out;
}

// The desk pushes the newest 20 decided proposals; the PROPOSALS tab lists up to 300 (the route's answer) and the Execution Log keeps a line for each long after. A name that
// left the push is still on the page, so the names are kept for as long as share mode is on (bounded: the oldest go first).
const kept = new Set<string>();
const KEPT_MAX = 1500;

/** The names of this queue added to the ones share mode was shown before it; returns all of them. */
export function rememberAgentNames(proposals: Queue | null | undefined): string[] {
  for (const name of namesOfQueue(proposals)) {
    if (kept.has(name)) continue;
    if (kept.size >= KEPT_MAX) kept.delete(kept.values().next().value as string);
    kept.add(name);
  }
  return [...kept];
}

/** Share mode went off: nothing is held of the agents' names. */
export function forgetAgentNames(): void {
  kept.clear();
}
