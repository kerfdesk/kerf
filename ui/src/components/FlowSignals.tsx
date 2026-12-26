// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The order flow readouts: the weighted book imbalance as a bar centred on zero and VPIN as a gauge,
// for the chart's legend (the order book card's strip is BookSignals), and the ABS badge of an absorbed row. The numbers
// are the core's (`state.micro`); what they mean and how they are laid out is src/microflow.ts.

import { cx } from "../format";
import { obiBar, vpinGauge, VPIN_EXTREME, VPIN_HIGH, type AbsorptionBadge } from "../microflow";
import { useStore } from "../store";
import type { Micro } from "../types";

/** The signals of `coin`: null while the desk reads another market, or has not had its first book. */
export function useMicro(coin: string): Micro | null {
  return useStore((s) => {
    const micro = s.state?.micro;
    return micro && micro.coin === coin ? micro : null;
  });
}

/** OBI: a track with its zero in the middle, filled toward the heavier side (green for the bids, red for the asks). */
export function ObiMeter(props: { obi: number | null | undefined; width?: number; className?: string }) {
  const bar = obiBar(props.obi);
  return (
    <span className={cx("relative inline-block h-1.5 shrink-0 overflow-hidden rounded-full bg-ink-700", props.className)} style={{ width: props.width ?? 64 }} data-obi-track aria-hidden="true">
      <span
        data-obi-fill={bar.side}
        className={cx("absolute inset-y-0", bar.side === "bid" ? "bg-bid/80" : bar.side === "ask" ? "bg-ask/80" : "bg-fg-faint")}
        style={{ left: `${bar.left}%`, width: `${bar.width}%` }}
      />
      <span className="absolute inset-y-0 left-1/2 w-px bg-ink-600" />
    </span>
  );
}

/** VPIN: a track filled to its value, with the guard's default thresholds (0.6 and 0.8) marked on it; amber from the first one. */
export function VpinMeter(props: { micro: Micro | null | undefined; width?: number; className?: string }) {
  const gauge = vpinGauge(props.micro);
  return (
    <span className={cx("relative inline-block h-1.5 shrink-0 overflow-hidden rounded-full bg-ink-700", props.className)} style={{ width: props.width ?? 44 }} data-vpin-track aria-hidden="true">
      <span data-vpin-fill={gauge.tone} className={cx("absolute inset-y-0 left-0", gauge.tone === "extreme" ? "bg-amber" : gauge.tone === "high" ? "bg-amber/70" : "bg-fg-dim/70")} style={{ width: `${gauge.fill}%` }} />
      <span className="absolute inset-y-0 w-px bg-ink-600" style={{ left: `${VPIN_HIGH * 100}%` }} />
      <span className="absolute inset-y-0 w-px bg-ink-600" style={{ left: `${VPIN_EXTREME * 100}%` }} />
    </span>
  );
}

/**
 * "ABS" on the row of an absorbed price: the side that held (bid: support, ask: resistance) is the border and the tint, fading with age. The word is in the
 * text colour: the side's colour on its own tint was 2.89 to 1 in the KERF theme at 10 px.
 */
export function AbsorptionTag(props: { badge: AbsorptionBadge }) {
  const { badge } = props;
  return (
    <span
      data-absorption={badge.side}
      className={cx("ml-auto mr-1 shrink-0 border px-[2px] text-caption font-bold leading-[10px]", badge.side === "bid" ? "border-bid/60 bg-bid/15 text-fg" : "border-ask/60 bg-ask/15 text-fg")}
      style={{ opacity: badge.strength }}
      title={badge.title}
    >
      ABS
    </span>
  );
}
