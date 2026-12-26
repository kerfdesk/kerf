// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// What the BE button remembers about a position, and for how long. Two things are kept, each under the position's own identity
// (`beKey`: market + side + entry, see src/protect.ts) and dropped the moment that position closes, flips or changes its entry, so the
// tooltip of a new long never carries the words of the short that was closed on the same market:
//   - the core's preview of an older core (GET /api/positions/breakeven?coin=), asked when the pointer comes to a BE button and kept
//     for a few seconds. A core of v1.2.0 sends the same figures with every position (`position.be`) and the page asks nothing.
//   - the refusal of the last click on BE, so the tooltip can say why the stop did not move.
// The route sends nothing. A core that has no such route, or refuses it, leaves the tooltip as it was: nothing here ever throws or
// shows an error.

import { useSyncExternalStore } from "react";
import { beKey } from "./protect.ts";
import { parsePreview, previewFresh, type BreakevenPreview } from "./quickClose.ts";
import { get, getSnapshot, subscribeStore } from "./store";
import type { Position } from "./types";

/** What identifies a position for the BE button: the market, the side and the entry. */
type Identity = Pick<Position, "coin" | "szi" | "entry_px">;

interface Held {
  at: number;
  preview: BreakevenPreview | null;
  asking: boolean;
}

const held = new Map<string, Held>();
const refusals = new Map<string, string>();
const listeners = new Set<() => void>();
const tell = () => listeners.forEach((listener) => listener());

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

/** Drops what belongs to a position that is not open any more (closed, reversed, or an entry that moved). */
function prune(): void {
  const state = getSnapshot().state;
  if (!state) return;
  const live = new Set(state.positions.filter((p) => Number(p.szi) !== 0).map(beKey));
  for (const key of [...held.keys()]) if (!live.has(key)) held.delete(key);
  let dropped = false;
  for (const key of [...refusals.keys()]) {
    if (live.has(key)) continue;
    refusals.delete(key);
    dropped = true;
  }
  if (dropped) tell();
}

subscribeStore(prune);

/** Asks the core for the preview of the position's breakeven stop, unless one is on its way or fresh. Only a core without `position.be` needs it. */
export function askBreakevenPreview(position: Identity): void {
  const key = beKey(position);
  const had = held.get(key);
  if (had && (had.asking || previewFresh(had.at, Date.now()))) return;
  held.set(key, { at: had?.at ?? 0, preview: had?.preview ?? null, asking: true });
  get<unknown>(`/api/positions/breakeven?coin=${encodeURIComponent(position.coin)}`)
    .then(parsePreview, () => null)
    .then((preview) => {
      // the position closed or changed while the answer was on its way: whatever it says is of no use now
      if (!held.has(key)) return;
      held.set(key, { at: Date.now(), preview, asking: false });
      tell();
    });
}

/** The last preview of this position's breakeven stop, null while there is none (or the core has no such route). */
export function useBreakevenPreview(position: Identity): BreakevenPreview | null {
  const key = beKey(position);
  return useSyncExternalStore(subscribe, () => held.get(key)?.preview ?? null);
}

/** Remembers why the last click on BE of this position was refused (`null` forgets it: the click went through). */
export function rememberBeRefusal(position: Identity, message: string | null): void {
  const key = beKey(position);
  if (message === null) {
    if (refusals.delete(key)) tell();
    return;
  }
  refusals.set(key, message);
  tell();
}

/** Why the last click on BE of this position was refused, null when it was not (or the position is another one by now). */
export function useBeRefusal(position: Identity): string | null {
  const key = beKey(position);
  return useSyncExternalStore(subscribe, () => refusals.get(key) ?? null);
}
