// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Share mode: the desk made safe to screenshot or stream. While it is on, every address, balance, equity, margin, profit and loss and every
// size of the person's own is written as dots of ONE fixed width (`•••`: never a blurred copy, never a length that gives the magnitude away),
// and the account's names and the paths of this computer are hidden. Prices, the book, the tape, the chart and the names of markets stay.
//
// The rules are in one place, and the page cannot forget them because they sit where a value becomes text:
//   - the formatters of src/format.ts (`fmtUsd`, `fmtSignedUsd`, `fmtPnlUsd`, `fmtSizeUsd`, `fmtSavings`, `shortAddr`) ask this module, so a
//     figure written through them is the dots while share mode is on, whoever writes it;
//   - a size or a figure that does not go through them (a size in coins, a quantity of a table) says `share.amount(text)`;
//   - free text that came from the engine (a toast, a line of the execution log) goes through `share.text(text)`;
//   - and the page's own DOM and canvases are swept for addresses and for the terms of the account (src/shareScrub.ts) as a last net: a
//     place that was missed still shows no address, no path and no account name.
//
// Share mode is state of this page and of its pop-out windows (they tell each other on a BroadcastChannel): it changes nothing the core does,
// it is not remembered (every start is off; `?share=1` in the address starts a page with it on, which is how a pop-out is opened from a desk
// that has it on), and CANCEL ALL, FLATTEN ALL and placing an order work exactly as before.
//
// Two levels: identity (addresses, names, paths: always hidden while on) and amounts (balances, P&L, sizes: hidden by default, and a
// person who wants to show their result and hide who they are can switch them back on). The level of amounts is not remembered either.
//
// One setting is kept apart: the names the agents gave themselves (an MCP client, the source of a proposal). They are hidden like an account's name
// unless the person says "Show agent names in share mode" (off by default, remembered like the corner label). An agent's name is whatever the agent
// chose, so it is never shown as it came: control characters out, an address or a key inside it written as dots, cut to 32 characters
// (`sanitizeAgentName`). Accounts, wallets and paths are not touched by the setting: a name that is also one of those stays hidden.
//
// No DOM at the top level of this module (tests load it with plain Node): `location` and `BroadcastChannel` are reached inside functions.

import { createCell } from "./prefs.ts";
import { maskAmounts } from "./diagnostics.ts";

/** What a hidden value is written as. One width for every value: a figure must not give its size away by the length of its dots. */
export const MASK = "•••";
/** What a hidden address is written as: still recognisable as one, never any of its characters. */
export const MASK_ADDRESS = "0x•••";

export interface ShareState {
  /** share mode is on */
  on: boolean;
  /** while on, balances, P&L and sizes are hidden too (the default); off: only identity is hidden */
  amounts: boolean;
  /** the small "KERF - kerfdesk.app" label in a corner of the page while share mode is on (a setting; off by default) */
  corner: boolean;
  /** the names the agents gave themselves stay on screen (a setting; off by default: they are hidden like an account's name) */
  agents: boolean;
}

const CORNER_KEY = "kerf.share.corner";
const AGENTS_KEY = "kerf.share.agents";

function readCorner(): boolean {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem(CORNER_KEY) === "on";
  } catch {
    return false;
  }
}

function readAgents(): boolean {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem(AGENTS_KEY) === "on";
  } catch {
    return false;
  }
}

/** What an address says about share mode: `share=1` (on, everything hidden), `share=identity` (on, amounts shown), anything else off. */
export function shareFromSearch(search: string): Pick<ShareState, "on" | "amounts"> {
  const value = new URLSearchParams(search).get("share");
  if (value === "1") return { on: true, amounts: true };
  if (value === "identity") return { on: true, amounts: false };
  return { on: false, amounts: true };
}

/** The `share` parameter of an address for a page that opens now: what a pop-out opened from this page must start with. */
export function shareQuery(state: Pick<ShareState, "on" | "amounts">): string {
  return state.on ? (state.amounts ? "1" : "identity") : "";
}

/** `corner=1` in an address shows the KERF label for this page only (the setting itself is kept in the page's storage, `kerf.share.corner` = `on`). */
export const cornerFromSearch = (search: string): boolean => new URLSearchParams(search).get("corner") === "1";

/** `agents=1` in an address shows the agents' names for this page (a pop-out opened from a page that shows them); the setting itself is `kerf.share.agents` = `on`. */
export const agentsFromSearch = (search: string): boolean => new URLSearchParams(search).get("agents") === "1";

const start = (): ShareState => {
  const search = typeof location === "undefined" ? "" : location.search;
  return { ...shareFromSearch(search), corner: readCorner() || cornerFromSearch(search), agents: readAgents() || agentsFromSearch(search) };
};

export const shareCell = createCell<ShareState>(start());

const same = (a: ShareState, b: ShareState) => a.on === b.on && a.amounts === b.amounts && a.corner === b.corner && a.agents === b.agents;

// the other windows of the desk

type ShareMessage = { kind: "state"; on: boolean; amounts: boolean; /** an older window sends none */ agents?: boolean } | { kind: "hello" };

let channel: BroadcastChannel | null | undefined;

function link(): BroadcastChannel | null {
  if (channel !== undefined) return channel;
  try {
    channel = typeof BroadcastChannel === "undefined" || typeof location === "undefined" ? null : new BroadcastChannel(`kerf-share-${location.port || "default"}`);
  } catch {
    channel = null;
  }
  if (channel) {
    channel.onmessage = (event: MessageEvent) => {
      const data = event.data as Partial<ShareMessage> | null;
      if (!data || typeof data !== "object") return;
      const now = shareCell.get();
      if (data.kind === "hello") {
        // a window that has just opened asks: only a window that has share mode on answers, so a new window never turns it off
        if (now.on) send({ kind: "state", on: true, amounts: now.amounts, agents: now.agents });
      } else if (data.kind === "state" && typeof data.on === "boolean" && typeof data.amounts === "boolean") {
        const next = { ...now, on: data.on, amounts: data.amounts, agents: typeof data.agents === "boolean" ? data.agents : now.agents };
        if (!same(now, next)) shareCell.set(next);
      }
    };
  }
  return channel;
}

function send(message: ShareMessage) {
  try {
    link()?.postMessage(message);
  } catch {
    // the other windows catch up the next time share mode moves
  }
}

/** Opens the channel to the other windows of the desk and asks for their state. Called once by the page. */
export function startShareSync(): () => void {
  const open = link();
  send({ kind: "hello" });
  return () => {
    // the channel stays for the page's life; a window that closes lets it go with it
    void open;
  };
}

// changing it

/** Sets share mode (a part of it, or all) in this window and tells the others. */
export function setShare(patch: Partial<ShareState>): void {
  const now = shareCell.get();
  const next = { ...now, ...patch };
  if (same(now, next)) return;
  if (next.corner !== now.corner) {
    try {
      localStorage.setItem(CORNER_KEY, next.corner ? "on" : "off");
    } catch {
      // kept for this page only
    }
  }
  if (next.agents !== now.agents) {
    try {
      localStorage.setItem(AGENTS_KEY, next.agents ? "on" : "off");
    } catch {
      // kept for this page only
    }
  }
  shareCell.set(next);
  if (next.on !== now.on || next.amounts !== now.amounts || next.agents !== now.agents) send({ kind: "state", on: next.on, amounts: next.amounts, agents: next.agents });
}

export function toggleShare(): void {
  const now = shareCell.get();
  // turning it on always starts at the strict level: a relaxed level of an earlier session is never kept
  setShare(now.on ? { on: false } : { on: true, amounts: true });
}

export const useShare = (): ShareState => shareCell.use();

// reading it

export const shareOn = (): boolean => shareCell.get().on;
/** Share mode is on and the amounts are hidden too. */
export const shareHidesAmounts = (): boolean => {
  const state = shareCell.get();
  return state.on && state.amounts;
};

// the terms of the account: the names and paths that no pattern finds

let terms: string[] = [];
/** all the terms in one expression (an agent's name is one of them): what hides everything while the agents' names are hidden */
let termsRegex: RegExp | null = null;
/** the terms that are not an agent's name, and the agents' names: what the person's accounts and files are told from what an agent called itself */
let hardTerms: string[] = [];
let hardRegex: RegExp | null = null;
let agentList: string[] = [];
/** the agents' names that may be shown: the ones that are not also a term of the person's (an agent that calls itself by an account's name stays hidden) */
let agentRegex: RegExp | null = null;
/**
 * The terms that carry an address inside them (an agent that called itself `scout-0x7a3f...`, a name cut in the middle of one): the address net would take
 * a piece of such a term out of the text and the term would no longer be found, so these are looked for first. Every term, and the person's alone.
 */
let addressRegex: RegExp | null = null;
let addressHardRegex: RegExp | null = null;
/** The terms each part of the page knows of (the core's hello and lists, the agents' scorecard), kept apart so that one part's update leaves the others' terms. */
const termSources = new Map<string, string[]>();
const termListeners = new Set<() => void>();
/** The parts of the page whose terms are the names agents gave themselves: the scorecard, the MCP clients, the sources of the proposals. The rest are the person's. */
export const AGENT_SOURCES: ReadonlySet<string> = new Set(["agents", "mcp", "proposals"]);

const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The strings that stand for who the person is wherever they appear: the names of their accounts and of the agents they connected, the paths of
 * this computer. A term shorter than three characters is left out (it would hide ordinary words); the rest is matched whole, in any letter
 * case, longest first. `source` names the part of the page that knows them: it replaces its own terms and leaves the others'.
 */
export function setIdentityTerms(list: readonly (string | null | undefined)[], source = "core"): void {
  const mine = [...new Set(list.filter((term): term is string => typeof term === "string").map((term) => term.trim()).filter((term) => Array.from(term).length >= 3))];
  termSources.set(source, mine);
  const longestFirst = (words: Iterable<string>) => [...new Set(words)].sort((a, b) => b.length - a.length);
  const all = longestFirst([...termSources.values()].flat());
  const hard = longestFirst([...termSources].filter(([name]) => !AGENT_SOURCES.has(name)).flatMap(([, words]) => words));
  const agents = longestFirst([...termSources].filter(([name]) => AGENT_SOURCES.has(name)).flatMap(([, words]) => words));
  const unchanged = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((term, i) => term === b[i]);
  if (unchanged(all, terms) && unchanged(hard, hardTerms) && unchanged(agents, agentList)) return;
  // whole: an account called "main" is hidden as a word, not inside "mainnet" (19.12: the header said "LIVE · •••net"). The edge is
  // asked for only on a side of the term that is a letter or a digit: a path that ends in a separator is still found before a file name
  const whole = (word: string) => `${/^\w/.test(word) ? "\\b" : ""}${escapeRegex(word)}${/\w$/.test(word) ? "\\b" : ""}`;
  const regexOf = (words: readonly string[]) => (words.length === 0 ? null : new RegExp(words.map(whole).join("|"), "gi"));
  terms = all;
  hardTerms = hard;
  agentList = agents;
  termsRegex = regexOf(all);
  hardRegex = regexOf(hard);
  const withAddress = (words: readonly string[]) => regexOf(words.filter((term) => hasAddress(term)));
  addressRegex = withAddress(all);
  addressHardRegex = withAddress(hard);
  const own = new Set(hard.map((term) => term.toLowerCase()));
  agentRegex = regexOf(agents.filter((term) => !own.has(term.toLowerCase())));
  termListeners.forEach((listener) => listener());
}

export const identityTerms = (): readonly string[] => terms;
/** The names the agents gave themselves that the page knows of (a subset of `identityTerms`). */
export const agentTerms = (): readonly string[] => agentList;

/** `listener` is called when the terms change; returns the way to stop. */
export function onIdentityTerms(listener: () => void): () => void {
  termListeners.add(listener);
  return () => termListeners.delete(listener);
}

// what is an address, and what is a path

/**
 * An address in full, a hash, a key without its 0x, and an address shortened the way the page prints one (`0x12ab...34cd`, `0x12ab..34cd`,
 * `0x12ab…34cd`). `0x` and four hex digits is enough to be one here: a shorter run is a number.
 */
const ADDRESS_RE = /0[xX][0-9a-fA-F]{4,}(?:\s?(?:\.{2,3}|…|…)\s?[0-9a-fA-F]{2,})?|\b[0-9a-fA-F]{40,}\b/g;
/** A path of a computer: a drive letter, a UNC share, a home folder, or the places a desk keeps its files. */
const PATH_RE = /(^|[^A-Za-z0-9:])((?:[A-Za-z]:[\\/]|\\\\[^\s\\/]+[\\/]|~[\\/]|\/(?:Users|home|root|var|opt|etc|tmp|mnt|private|Volumes)\/)[^\s"'<>|*?]*)/g;

export const hasAddress = (text: string): boolean => {
  ADDRESS_RE.lastIndex = 0;
  return ADDRESS_RE.test(text);
};

/** What the agents' names are cut to: the characters of a name that is shown (an ellipsis stands for the rest). */
export const AGENT_NAME_MAX = 32;
/** A run of letters, digits and the marks of a token or a base64 secret that long is a key or a token, not a name, when it has both a letter and a digit in it. */
const KEY_RUN_RE = /[A-Za-z0-9+/_=-]{24,}/g;
const CONTROL_RE = new RegExp("[\\u0000-\\u001f\\u007f-\\u009f\\u200b-\\u200f\\u2028-\\u202e\\u2066-\\u2069\\ufeff]", "g");

/**
 * An agent's name as it may be shown while share mode shows agents' names. The name is whatever the agent chose to call itself, so it is untrusted text:
 * control and direction characters out, white space made single, an address or a hash (`0x` and four hex digits, a run of 40 hex digits) written as
 * `0x•••`, a path of this computer and a run of 24 characters or more that reads as a key or a token written as dots, and the whole cut to
 * `AGENT_NAME_MAX` characters with an ellipsis. Running it on its own output changes nothing.
 */
export function sanitizeAgentName(name: string): string {
  let out = name.replace(CONTROL_RE, "").replace(/\s+/g, " ").trim();
  out = out.replace(ADDRESS_RE, MASK_ADDRESS);
  out = out.replace(PATH_RE, (_all, before: string) => `${before}${MASK}`);
  out = out.replace(KEY_RUN_RE, (run) => (/[0-9]/.test(run) && /[A-Za-z]/.test(run) ? MASK : run));
  const letters = Array.from(out);
  return letters.length > AGENT_NAME_MAX ? `${letters.slice(0, AGENT_NAME_MAX - 1).join("")}…` : out;
}

/** `text` with every address, hash and path written as dots, and every term of the account. Identity only: amounts are not looked at. */
export function hideIdentity(text: string): string {
  if (text.length < 3) return text;
  let out = text;
  const agents = shareCell.get().agents;
  // the agents' names are shown, each one cleaned where it stands (an address in it is dots before the address net looks, and it is cut): a name that is
  // also an account's or a wallet's is not among them, and the person's own terms are dots after the nets for addresses and paths, as they always were
  if (agents && agentRegex) out = out.replace(agentRegex, (name) => sanitizeAgentName(name));
  const early = agents ? addressHardRegex : addressRegex;
  if (early) out = out.replace(early, MASK);
  if (out.includes("0x") || out.includes("0X") || /[0-9a-fA-F]{40}/.test(out)) out = out.replace(ADDRESS_RE, MASK_ADDRESS);
  if (/[\\/~]/.test(out)) out = out.replace(PATH_RE, (_all, before: string) => `${before}${MASK}`);
  const regex = agents ? hardRegex : termsRegex;
  if (regex) out = out.replace(regex, MASK);
  return out;
}

// dollars: the default is hiding

/**
 * A dollar amount: `$`, digits, an optional fraction and unit, with the sign in front. Every one is hidden by the net while amounts are hidden,
 * wherever it is written (a sentence of a dialog, a tooltip, a line of a table), except in a region that holds a market's own figures: the
 * book, the tape, the market list, a wallet that somebody else holds. A region says so with `data-public` (the net looks for the attribute and
 * for nothing else), so a new place that writes dollars is hidden until somebody decides that it is the market's.
 */
const DOLLARS_RE = /[-+−]?\$\s?\d[\d,]*(?:\.\d+)?[KMBkmb]?/g;

// (`data-public="prices"`: a price list. The tests know every text of one, and a sum that is not in the list is somebody's: tests/v123-share-prices.mjs)
export const PUBLIC_REGION = "[data-public]";
/** What stands in a public region and is the person's all the same: the marker of their own order in the book and in the ladder. */
export const OWN_REGION = "[data-own-chip]";

let sizeRegex: RegExp | null = null;

/**
 * The symbols of the markets (HYPE, ETH, USDC): a number written in front of one is a quantity of it, a size (`15.59 HYPE`, `0.5 ETH`, `2,000 USDC`).
 * `hideCoinSizes` writes it as dots and keeps the symbol. A symbol is two to twelve letters and digits.
 */
export function setCoinSymbols(list: readonly string[]): void {
  const symbols = [...new Set(list.filter((symbol) => /^[A-Za-z0-9]{2,12}$/.test(symbol)))].sort((a, b) => b.length - a.length);
  sizeRegex = symbols.length === 0 ? null : new RegExp(`(^|[^A-Za-z0-9_.])([-+−]?\\d[\\d,]*(?:\\.\\d+)?[KMB]?)(\\s?)(${symbols.join("|")})(?![A-Za-z0-9])`, "g");
}

/** `text` with every quantity of a market's coin written as dots ("BUY 15.59 HYPE" is "BUY ••• HYPE"). */
export function hideCoinSizes(text: string): string {
  return sizeRegex && /\d/.test(text) ? text.replace(sizeRegex, (_all, before: string, _size: string, space: string, symbol: string) => `${before}${MASK}${space}${symbol}`) : text;
}

/** What a chart draws of the market's own figures, which a canvas cannot say by a region: a wall of the book, a whale's liquidation. Any other dollars drawn on a chart are the person's. */
export const PUBLIC_CANVAS_TEXT: readonly RegExp[] = [/^wall \$/, /\bLiq \$/];

/**
 * The dollars of a price list and of an exchange's rule are nobody's own: Hyperliquid's least order, the volumes the fees go by, the measure of KERF's rate.
 * Told by their words, never by the figure alone: "$25M" somewhere else may be a balance.
 */
const PUBLIC_DOLLARS = String.raw`\$0 from KERF\b|\$10 minimum\b|\bmin(?:imum)?(?: order)?(?: is| of)? \$10(?![\d,.]*\d|[KMBkmb])|\b(?:first|under|less from) \$(?:25|100)M\b|\$(?:25|100)M and over\b|\bper \$10,000 filled\b`;
const PUBLIC_DOLLARS_RE = new RegExp(`(${PUBLIC_DOLLARS})`, "i");

export function hideDollars(text: string): string {
  if (!text.includes("$")) return text;
  return text
    .split(PUBLIC_DOLLARS_RE)
    .map((part, i) => (i % 2 === 1 ? part : part.replace(DOLLARS_RE, MASK)))
    .join("");
}

/**
 * What a number stands for is read from its place, not its look. A price after an `@` and an id of an order or a task (`#1005`, `oid 1002`) are no amounts of the
 * person's: they stay. So do a rate in bps, how long ago something was, and the year and the number of a licence. Everything else of a text that reads as an amount (the scan of the bug report, `maskAmounts`) and every dollar amount is dots.
 */
const KEEP_RE = new RegExp(String.raw`(@\s?[\d,]+(?:\.\d+)?|#\d+|\b(?:oid|cloid|id)\s?[=:]?\s?\d+|[+-]?\d[\d,]*(?:\.\d+)?\s?bps\b|\d+(?:\.\d+)?\s?m?s ago\b|\(c\) \d{4}\b|\bLicense \d\.\d\b|${PUBLIC_DOLLARS})`, "i");

export function maskNumbers(text: string): string {
  return text
    .split(KEEP_RE)
    .map((part, i) => (i % 2 === 1 ? part : maskAmounts(hideDollars(part), MASK)))
    .join("");
}

/** The name of a field of an answer or of a record that holds money or a size of the account (`size_usd`, `equity`, `upnl`, `notional`, `szi`). */
const AMOUNT_KEY = /(usd|size|sz\b|szi|equity|balance|pnl|notional|margin|amount|qty|quantity|fee|volume|collateral|value|withdrawable)/i;
export const isAmountKey = (key: string): boolean => AMOUNT_KEY.test(key);
/** The name of a field that holds an id (`oid`, `id`, `proposal_id`): a number in it is a number of the desk's own and stays. */
const ID_KEY = /(^|[_-])(oid|cloid|id|seq|nonce)$/i;

/** The units of a number field that are not money or a size: share mode leaves those fields as they are (a distance in bps, a duration, a percent). */
const NOT_AN_AMOUNT_UNITS: ReadonlySet<string> = new Set(["bps", "%", "+%", "% eq", "s", "min", "x", "×", "bars", "/h"]);
/** A number field with this unit holds money, a size or the price of an order (a field with no unit is a setting and is left). */
export const isAmountUnit = (unit: string | undefined): boolean => unit !== undefined && unit !== "" && !NOT_AN_AMOUNT_UNITS.has(unit);

// the API of the call sites

export const share = {
  /** share mode is on */
  on: shareOn,
  /** share mode is on and hides amounts */
  amounts: shareHidesAmounts,
  /** A balance, a P&L, a size: the dots while amounts are hidden, else the text itself. */
  amount: (text: string): string => (shareHidesAmounts() ? MASK : text),
  /** An address, a hash: the dots while share mode is on. Text with addresses in it keeps its words. */
  address: (text: string): string => (shareOn() ? (hasAddress(text) ? text.replace(ADDRESS_RE, MASK_ADDRESS) : text.length > 0 && text !== "—" ? MASK_ADDRESS : text) : text),
  /** A name of the account, a path: the dots while share mode is on. */
  identity: (text: string): string => (shareOn() ? hideIdentity(text) : text),
  /**
   * Free text that came from the engine (a toast, a line of the log, an error): identity hidden, and, with amounts hidden, every number that reads as one
   * (the same scan as the bug report's, `maskAmounts`, with the dots in place of its `#`). The number after an `@` is a price and stays ("BUY ••• @ 64.119"), and so is an id (`#1005`, `oid 1002`).
   */
  text: (text: string): string => {
    if (!shareOn()) return text;
    const named = hideIdentity(text);
    return shareHidesAmounts() ? maskNumbers(named) : named;
  },
  /** One value of a record or an answer, by the name of its field: a field that holds money or a size is dots, any other is text. */
  field: (key: string, text: string): string => (ID_KEY.test(key) && !hasAddress(text) ? text : shareHidesAmounts() && isAmountKey(key) && /\d/.test(text) ? MASK : share.text(text)),
  /** A secret (a token, a webhook secret): never shown while share mode is on, whatever the person pressed. */
  secret: (text: string): string => (shareOn() && text !== "" ? "••••••••" : text),
  /** The name of an account, of a wallet somebody else watches: the dots while share mode is on. */
  name: (text: string): string => (shareOn() && text !== "" ? MASK : text),
  /** The name of an agent: the dots while share mode is on, or, with "Show agent names" on, the name cleaned (no address or key in it, at most 32 characters). */
  agent: (text: string): string => (shareOn() && text !== "" ? (shareCell.get().agents ? sanitizeAgentName(hideIdentity(text)) : MASK) : text),
};

/** An address with the share parameter of this page's state added, for a pop-out opened from this page. */
export function withShareParam(url: string): string {
  const state = shareCell.get();
  const value = shareQuery(state);
  if (!value) return url;
  return `${url}${url.includes("?") ? "&" : "?"}share=${value}${state.corner ? "&corner=1" : ""}${state.agents ? "&agents=1" : ""}`;
}

/** The same as the members of `share`, for a module where `share` is a name of its own (a close's share of a position). */
export const hideAmount = share.amount;

/**
 * The label of a level of the account's own on the chart (a resting order, a ladder step, a chased order, the P&L a past fill closed): the name of the level and
 * its size or dollars. Share mode with the amounts hidden writes every one of them the same way, `NAME · •••`: the name and the kind of the level stay, the
 * size is one part of dots, and no label is dots alone. A level that carries no size (ENTRY LONG, SL, TP1 50%, a ladder's START and END, an alert) is its name,
 * and the price of every own level stays on the price axis: the line stands at its price on a public axis, so the number tells nothing the line does not.
 * Off (or the amounts shown) a label is `NAME size`, or the size alone where `bare` (a thin ladder step, a fill's P&L) as the chart always drew it.
 */
export function ownLabel(name: string, size?: string, bare = false): string {
  if (size === undefined || size === "") return name;
  if (shareHidesAmounts()) return `${name} · ${MASK}`;
  return bare ? size : `${name} ${size}`;
}
export const hideText = share.text;
export const hideName = share.name;
