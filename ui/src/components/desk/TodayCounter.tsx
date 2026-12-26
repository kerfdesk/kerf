// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The day's costs for the hint of Today in the desk's bar (v1.3): "fees $1.24" and "saved $0.62" (against the taker rate). The core keeps the figure (its
// fills of the last two days by the hour); the page asks for the day that begins at the desk's hour, again after every fill and every quarter of a minute.

import { useEffect, useState } from "react";
import { get, useStore } from "../../store";
import { analyticsUrl } from "../../analytics";
import type { TodayCosts } from "../../today";
import type { Analytics } from "../../types";

const EVERY_MS = 15_000;

/** The day's costs for a day that begins at `startH` o'clock UTC; null until the core has answered (and on a core of 1.2). */
export function useTodayCosts(startH: number): TodayCosts | null {
  const fills = useStore((s) => s.state?.session.fills ?? 0);
  const [today, setToday] = useState<TodayCosts | null>(null);
  useEffect(() => {
    let alive = true;
    const ask = () =>
      get<TodayCosts>(`/api/cost/today?start_h=${startH}`)
        .then((data) => alive && setToday(data))
        .catch(() => undefined);
    ask();
    const timer = setInterval(ask, EVERY_MS);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [startH, fills]);
  return today;
}

/** What the hint of Today takes from Review. */
export interface TodayReview {
  /** closed trades, as Review, Results counts them */
  closed: number;
  funding_usd: number;
}

/**
 * The day as Review, Results counts it, so the hint and the page never say two numbers of trades (a newcomer read "0 closed trades" here and "1"
 * there: Tilt Guard counts a position closed to the end, Review every trade that closed a part). Asked when the hint is about to be read, not on a
 * timer: the core reads the journal for it.
 */
export function useTodayReview(startH: number): { today: TodayReview | null; ask: () => void } {
  const [today, setToday] = useState<TodayReview | null>(null);
  const ask = () => {
    get<Analytics>(analyticsUrl("today", startH))
      .then(({ metrics }) => setToday({ closed: metrics.wins + metrics.losses, funding_usd: metrics.funding_usd }))
      .catch(() => undefined);
  };
  return { today, ask };
}
