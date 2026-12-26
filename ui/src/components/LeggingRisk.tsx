// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// What the Edge Radar, the Pairs tab and the carry form say, plainly, about what they are for: slow funding and basis collection over
// hours and days, not a race against bots that sit next to the validators. And the one risk a two-legged entry has that a single order
// does not: Legging Risk, shown as a small amber badge beside the button that starts the pair or the carry.

import { cx } from "../format";

/** The one honest sentence of the radar and the pair forms. */
export const SLOW_MONEY_NOTE = "For slow funding and basis collection over hours and days, not for a race against bots co-located with the validators. A passive first leg carries Legging Risk on fast moves.";

/** What the badge says on hover. */
export const LEGGING_RISK_TITLE =
  "Legging Risk: the two legs never fill at the same instant. The passive first leg can fill, and the price can move, before its hedge is on: on a fast move the pair ends up one-legged or at a worse spread. The hedge slippage cap limits how far the hedge may chase; it does not remove the risk.";

/** The badge alone: amber (a caution, not an error), small, with its explanation on hover. */
export function LeggingRiskBadge(props: { className?: string }) {
  return (
    <span className={cx("chip shrink-0 cursor-help border-amber/50 bg-amber/10 py-0 text-amber", props.className)} title={LEGGING_RISK_TITLE} data-legging-risk>
      Legging Risk
    </span>
  );
}

/** The row above the start button of a pair or a carry: the badge and one short line of what it means for this kind of entry. */
export function LeggingRisk(props: { carry: boolean }) {
  return (
    <div className="flex items-center gap-2" data-legging-row>
      <LeggingRiskBadge />
      <span className="min-w-0 text-read leading-snug text-fg-faint">{props.carry ? "The spot can fill before its perp hedge is on." : "Leg A can fill before its hedge on leg B is on."}</span>
    </div>
  );
}
