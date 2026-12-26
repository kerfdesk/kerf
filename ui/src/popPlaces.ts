// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The places of the pop-out windows, the part that touches the browser (v1.3.1): a window writes down where it stands and how large it is,
// and the one who opens a window asks for the place it had. What is kept and how a place is chosen is src/popMemory.ts; in the desk's own
// window (kerf.exe) the shell places the windows itself (crates/kerf/src/shell.rs) and nothing is written here.

import { featuresAt, generalName, placeOf, PLACES_KEY, readPlaces, withPlace, type ScreenRoom } from "./popMemory.ts";
import { popFeatures, popWindowName, type PopRequest } from "./popout.ts";
import { readPref, writePref } from "./prefs";

/** The screen the page is on, as the browser describes it; null where it does not. */
export function screenRoom(): ScreenRoom | null {
  if (typeof screen === "undefined") return null;
  const here = screen as Screen & { availLeft?: number; availTop?: number; isExtended?: boolean };
  if (!(here.availWidth > 0) || !(here.availHeight > 0)) return null;
  return { left: here.availLeft ?? 0, top: here.availTop ?? 0, width: here.availWidth, height: here.availHeight, extended: here.isExtended === true };
}

/**
 * The features a window of `request` is opened with: the size its panel asks for, or the size and the corner the window had when it was
 * last moved. `openNames`: the windows that are open now, so that a second window of a panel does not open exactly over the first.
 */
export function featuresFor(request: PopRequest, openNames: readonly string[] = []): string {
  const base = popFeatures(request);
  try {
    const name = popWindowName(request);
    const places = readPlaces(readPref(PLACES_KEY, ""));
    const taken = openNames.filter((other) => other !== name).flatMap((other) => (places[other] ? [places[other]] : []));
    return featuresAt(base, placeOf(places, name, generalName(name, request)), screenRoom(), taken);
  } catch {
    return base;
  }
}

/** What the window of `request` is at now, written down when it has changed. Called by the window itself (components/Popout.tsx). */
let lastWritten = "";

export function recordOwnPlace(request: PopRequest): void {
  if (typeof window === "undefined" || typeof window.screenX !== "number") return;
  // a minimised or hidden window has no place worth keeping (Windows reports a corner far off every screen for one)
  if (document.visibilityState === "hidden" || window.screenX <= -30_000 || window.screenY <= -30_000) return;
  const place = { x: window.screenX, y: window.screenY, w: window.innerWidth, h: window.innerHeight };
  const text = `${place.x},${place.y},${place.w},${place.h}`;
  if (text === lastWritten) return;
  const name = popWindowName(request);
  const next = withPlace(readPlaces(readPref(PLACES_KEY, "")), name, generalName(name, request), place);
  writePref(PLACES_KEY, JSON.stringify(next));
  lastWritten = text;
}
