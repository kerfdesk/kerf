// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Traded volume per price of the selected market, for the DOM ladder. It is built only from the
// prints this page was sent by the tape stream, from the moment it began recording that market:
// never from candles, never from what happened before the first print it heard. No DOM and no
// React in here, so it is tested on its own (tests/dom.test.mjs).

// with its extension, so node --test loads this module as it is
import { fmtClock } from "./format.ts";
import type { TapePrint } from "./types";

/** Prices kept; past this the ones farthest from the latest print are dropped. */
export const VOLUME_MAX_LEVELS = 4000;

/** Size traded at one price, split by who was the aggressor (coins). */
export interface VolumeLevel {
  buy: number;
  sell: number;
}

export interface VolumeProfile {
  coin: string;
  /** time of the oldest print recorded, ms; null while there is none */
  since: number | null;
  /** prints recorded */
  prints: number;
  /** by price: the number of the print's price string */
  levels: Map<number, VolumeLevel>;
}

export function emptyVolume(coin = ""): VolumeProfile {
  return { coin, since: null, prints: 0, levels: new Map() };
}

/** A new tape: the recording starts over with the prints the core sent with it. */
export function volumeInit(coin: string, prints: TapePrint[] | undefined): VolumeProfile {
  return volumeAppend(emptyVolume(coin), coin, prints);
}

/**
 * The prints of a `tape` message go into the recording of their market; a message for another
 * market starts a new recording. Without prints the profile is returned as it is.
 */
export function volumeAppend(profile: VolumeProfile, coin: string, prints: TapePrint[] | undefined): VolumeProfile {
  if (profile.coin !== coin) return volumeInit(coin, prints);
  if (!prints || prints.length === 0) return profile;
  let since = profile.since;
  let count = profile.prints;
  let last = 0;
  for (const print of prints) {
    const px = Number(print[1]);
    const sz = Number(print[2]);
    if (!(px > 0) || !(sz > 0) || !Number.isFinite(px) || !Number.isFinite(sz)) continue;
    let level = profile.levels.get(px);
    if (!level) {
      level = { buy: 0, sell: 0 };
      profile.levels.set(px, level);
    }
    if (print[3] === "B") level.buy += sz;
    else level.sell += sz;
    since = since === null ? print[0] : Math.min(since, print[0]);
    count += 1;
    last = px;
  }
  if (count === profile.prints) return profile;
  if (profile.levels.size > VOLUME_MAX_LEVELS) prune(profile.levels, last);
  // a new object over the same levels: a render that keys on the profile sees the change
  return { coin, since, prints: count, levels: profile.levels };
}

// drops the prices farthest from `around` until a tenth of the room is free again
function prune(levels: Map<number, VolumeLevel>, around: number) {
  const keep = Math.floor(VOLUME_MAX_LEVELS * 0.9);
  const far = [...levels.keys()].sort((a, b) => Math.abs(b - around) - Math.abs(a - around));
  for (const px of far.slice(0, Math.max(0, levels.size - keep))) levels.delete(px);
}

/** Size traded at a price, split by aggressor; zeros when nothing printed there. */
export function volumeAt(profile: VolumeProfile | null | undefined, px: number): VolumeLevel {
  return profile?.levels.get(px) ?? { buy: 0, sell: 0 };
}

/** What the ladder says about where its volume comes from: when the recording began and how many prints are in it. */
export function volumeNote(profile: Pick<VolumeProfile, "since" | "prints"> | null | undefined): string {
  if (!profile || profile.since === null || profile.prints === 0) return "no trades received yet";
  return `volume since ${fmtClock(profile.since)} · ${profile.prints} trade${profile.prints === 1 ? "" : "s"}`;
}
