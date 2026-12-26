// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The words of the HIP-3 line of the ticket (src/components/ticket/Hip3Line.tsx). No React.

import type { Hip3View } from "./types";

type Tone = "amber" | "dim";

const BASE: Record<Hip3View["oracle"]["base"], string> = {
  reading: "reading the oracle",
  open: "base market open",
  quiet: "oracle quiet",
  closed: "base market closed?",
};

/** A spread this many times the usual one is called wide (WIDE_SPREAD of the core). */
const WIDE = 3;

export function hip3Summary(view: Hip3View): { base: string; baseTone: Tone; spread: string; spreadTone: Tone } {
  const now = view.spread_bps;
  const usual = view.usual_spread;
  const wide = now != null && usual != null && usual.bps > 0 && now >= usual.bps * WIDE;
  return {
    base: BASE[view.oracle.base],
    baseTone: view.oracle.base === "closed" ? "amber" : "dim",
    spread: now == null ? "" : `spread ${now.toFixed(1)} bps${usual ? ` (usual ${usual.bps.toFixed(1)})` : ""}`,
    spreadTone: wide ? "amber" : "dim",
  };
}

/** The facts under the line, name and text. */
export function hip3Facts(view: Hip3View): [string, string][] {
  const { oracle, usual_spread: usual } = view;
  const gap = oracle.gap_bps == null ? "" : `, mark ${Math.abs(oracle.gap_bps).toFixed(1)} bps ${oracle.gap_bps >= 0 ? "above" : "below"}`;
  return [
    ["Oracle", oracle.base === "reading" ? `reading, 2 minutes needed${gap}` : `moved in ${oracle.moved} of ${oracle.steps} readings${gap}`],
    ["Usual spread", usual ? `${usual.bps.toFixed(1)} bps, the median of ${usual.hours} h this desk watched it` : "not known yet: the desk needs 5 minutes of this market"],
    ["Fees", `taker ${view.taker_bps.toFixed(2)} · maker ${view.maker_bps.toFixed(2)} bps${view.growth_mode ? " (growth mode)" : ""}`],
  ];
}

export function capOf(view: Hip3View): { oi: number; cap: number; used: number } | null {
  if (view.oi_usd == null || !(view.oi_cap_usd != null && view.oi_cap_usd > 0)) return null;
  return { oi: view.oi_usd, cap: view.oi_cap_usd, used: view.oi_usd / view.oi_cap_usd };
}
