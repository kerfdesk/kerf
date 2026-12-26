// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The overlay buttons' choice as the page holds it: one text in this browser (like the flow views), read by every
// chart and by the toolbar, changed from the toolbar, the `L` key and the popovers. Charts do not re-render for it:
// the chart's own code listens (`subscribe`) and draws the next frame.

import { useMemo } from "react";
import { DEFAULT_OVERLAYS, formatOverlays, parseOverlays, toggled, withOverlay, type OverlayId, type OverlaySettings } from "./chartOverlays.ts";
import { createPref } from "./prefs.ts";

export const overlayPref = createPref<string>("kerf.chart.overlays", "", (value): value is string => typeof value === "string");

let cachedText = "\u0000";
let cached: OverlaySettings = DEFAULT_OVERLAYS;

/** The settings now; the same object while the stored text does not change. */
export function overlaysNow(): OverlaySettings {
  const text = overlayPref.get();
  if (text !== cachedText) {
    cachedText = text;
    cached = parseOverlays(text);
  }
  return cached;
}

export function useOverlays(): OverlaySettings {
  const text = overlayPref.use();
  return useMemo(() => parseOverlays(text), [text]);
}

function save(next: OverlaySettings) {
  overlayPref.set(formatOverlays(next));
}

export function setOverlay<K extends OverlayId>(id: K, patch: Partial<OverlaySettings[K]>): void {
  save(withOverlay(overlaysNow(), id, patch));
}

export function toggleOverlay(id: OverlayId, on?: boolean): void {
  save(toggled(overlaysNow(), id, on));
}

/** Calls `listener` after each change (for a chart that draws outside React); returns the way to stop. */
export function subscribeOverlays(listener: () => void): () => void {
  return overlayPref.subscribe(listener);
}
