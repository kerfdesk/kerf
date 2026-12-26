// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Names for public Hyperliquid addresses (vaults, well-known accounts) and the user's own tags, so the X-Ray tape and
// the chart say "HLP" where they would say 0x1234...abcd. The built-in list ships inside the page (./whaleBookData.ts,
// fetched once at build time: no request is made for it at run time); the user's tags are kept with the page's
// preferences, in the section `whale-tags`, and follow the user to every window of the desk.
//
// Stage A contract: the exported signatures below are fixed; more may be added.

import { useSyncExternalStore } from "react";
import { prefsStore } from "./prefsStore.ts";
import { WHALE_BOOK_DATA, WHALE_BOOK_FETCHED } from "./whaleBookData.ts";

export interface WhaleName {
  /** short label for a row or a chart tag, e.g. "HLP" */
  label: string;
  /** what it is: "vault", "fund", "trader", "protocol", or "mine" for the user's own tag */
  kind: "vault" | "fund" | "trader" | "protocol" | "mine";
}

export const WHALE_TAGS_SECTION = "whale-tags";
/** The longest label of a tag, in characters: it has to fit a row of the tape. */
export const MAX_TAG_CHARS = 32;
/** How many tags the user may keep (the settings section holds 64 KB). */
export const MAX_TAGS = 500;

const ADDRESS = /^0x[0-9a-f]{40}$/;

/** The address as the lists key it: lowercase, whole; null for anything that is not an address. */
export function normalizeAddress(address: string): string | null {
  const key = address.trim().toLowerCase();
  return ADDRESS.test(key) ? key : null;
}

/** 0x1234...abcd */
export function shortAddress(address: string): string {
  return address.length > 12 ? `${address.slice(0, 6)}...${address.slice(-4)}` : address;
}

// ---- the built-in list ----

let builtin: Map<string, WhaleName> | null = null;

function builtinList(): Map<string, WhaleName> {
  if (!builtin) {
    builtin = new Map();
    for (const [address, label, kind] of WHALE_BOOK_DATA) builtin.set(address, { label, kind });
  }
  return builtin;
}

/** How many names are built in, and the day the list was fetched. */
export function builtinInfo(): { count: number; fetched: string } {
  return { count: builtinList().size, fetched: WHALE_BOOK_FETCHED };
}

/** The built-in name of an address, ignoring the user's tags; null when it has none. */
export function builtinName(address: string): WhaleName | null {
  const key = normalizeAddress(address);
  return key ? (builtinList().get(key) ?? null) : null;
}

// ---- the user's own tags ----

/** A label as it is kept: one line, single spaces, no longer than a row can show. */
export function cleanLabel(label: string): string {
  return label.replace(/\s+/g, " ").trim().slice(0, MAX_TAG_CHARS).trim();
}

/** The tags of a settings section, read leniently: anything that is not a whole address with a text label is left out. */
export function parseTags(section: unknown): Record<string, string> {
  if (typeof section !== "object" || section === null) return {};
  const own = section as { v?: unknown; tags?: unknown };
  if (own.v !== 1 || typeof own.tags !== "object" || own.tags === null || Array.isArray(own.tags)) return {};
  const out: Record<string, string> = {};
  for (const [address, label] of Object.entries(own.tags as Record<string, unknown>)) {
    const key = normalizeAddress(address);
    const text = typeof label === "string" ? cleanLabel(label) : "";
    if (key && text !== "") out[key] = text;
  }
  return out;
}

let cache: { version: number; tags: Record<string, string>; key: string } | null = null;

function current(): { tags: Record<string, string>; key: string } {
  const version = prefsStore.version();
  if (!cache || cache.version !== version) {
    const tags = parseTags(prefsStore.get(WHALE_TAGS_SECTION));
    const key = JSON.stringify(tags);
    // the same tags again (another section changed): the very same object, so a hook does not draw twice
    cache = { version, tags: cache && cache.key === key ? cache.tags : tags, key };
  }
  return cache;
}

/** Every tag the user made, by lowercase address. */
export function whaleTags(): Readonly<Record<string, string>> {
  return current().tags;
}

/** The name of an address: the user's tag first, then the built-in list; null when unknown. */
export function whaleName(address: string): WhaleName | null {
  const key = normalizeAddress(address);
  if (!key) return null;
  const mine = current().tags[key];
  if (mine !== undefined) return { label: mine, kind: "mine" };
  return builtinList().get(key) ?? null;
}

/** What a row shows for an address: its label, or the shortened address. */
export function whaleLabel(address: string): string {
  return whaleName(address)?.label ?? shortAddress(address);
}

/** Sets (or, with an empty label, removes) the user's own tag of an address. */
export function setWhaleTag(address: string, label: string): void {
  const key = normalizeAddress(address);
  if (!key) return;
  const tags = current().tags;
  const text = cleanLabel(label);
  // nothing to change: nothing is saved
  if (text === "" ? !(key in tags) : tags[key] === text) return;
  const next = { ...tags };
  if (text === "") delete next[key];
  else if (key in next || Object.keys(next).length < MAX_TAGS) next[key] = text;
  else return;
  prefsStore.save(WHALE_TAGS_SECTION, { v: 1, tags: next });
}

/** Calls `listener` whenever a tag changes; returns the unsubscribe. */
export function subscribeWhaleTags(listener: () => void): () => void {
  let seen = current().key;
  return prefsStore.subscribe(() => {
    const now = current().key;
    if (now === seen) return;
    seen = now;
    listener();
  });
}

/** The tags, for a component: it renders again when one changes. Read whaleLabel / whaleName during that render. */
export function useWhaleTags(): Readonly<Record<string, string>> {
  return useSyncExternalStore(subscribeWhaleTags, whaleTags);
}
