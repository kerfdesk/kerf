// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// One contract listed by several HIP-3 deployers: the "Better venue" chip above a form's start
// button, the Split toggle in its tuning (both read the same answer of the core), and the
// per-venue rows of a task that works more than one of them.

import { cx, fmtSignedBps } from "../format";
import { post } from "../store";
import { toastError } from "../toast";
import type { RouterLeg, RouterPhase, RouterSnapshot, VenuesView } from "../types";
import { StopBadge } from "./stops";
import { capFirst } from "./ticket/rules";
import { Toggle, usePolled } from "./ui";

/** The venue comparison for the order a form is about to send (`null`: none yet, or not a HIP-3 market). */
export function useVenues(coin: string, isBuy: boolean, usd: number, /** compare for a market order */ taker = false): VenuesView | null {
  // whole dollars: a size computed from the price moves with every tick and would restart the wait
  const size = Math.round(usd);
  // only a "dex:SYMBOL" market has other deployers
  const body = coin.includes(":") && size > 0 ? { coin, is_buy: isBuy, usd: size, ...(taker ? { taker } : {}) } : null;
  return usePolled<VenuesView>("/api/venues", body, `${coin}|${isBuy}|${taker}`);
}

export function VenueChip(props: { coin: string; view: VenuesView | null }) {
  if (!props.coin.includes(":")) return null;
  const advice = props.view?.advice;
  // The slot keeps its height with or without advice: the answer arrives a moment after the
  // form changes, and the start button right below must not move under the pointer.
  if (!advice) return <div className="h-[38px]" aria-hidden="true" />;
  // the ISO mark belongs right after the market's name inside the core's sentence
  const at = advice.label.indexOf(advice.coin);
  const cut = at < 0 ? advice.label.length : at + advice.coin.length;
  return (
    <div
      className="flex h-[38px] items-center gap-2 rounded-ctl border border-line bg-ink-900 px-2 text-read leading-[14px] text-fg-dim"
      title={`${props.view?.taker ? "Market order" : "Passive entry"} on ${advice.coin} against this market: price ${fmtSignedBps(advice.price_bps, 1)}, fees ${fmtSignedBps(advice.fee_bps, 1)}, next funding ${fmtSignedBps(advice.funding_bps, 1)}`}
    >
      <span className="line-clamp-2 min-w-0 flex-1">
        {advice.label.slice(0, cut)}
        {advice.isolated_only && (
          <span className="ml-1 rounded-[2px] border border-ink-600 px-[3px] text-caption font-bold leading-[11px] text-fg-dim" title="isolated margin only">
            ISO
          </span>
        )}
        {advice.label.slice(cut)}
      </span>
      <button type="button" className="link-btn shrink-0" onClick={() => post("/api/select", { coin: advice.coin }).catch((e) => toastError(`Not switched to ${advice.coin}`, e))}>
        Switch
      </button>
    </div>
  );
}

const SPLIT_HINT = "splits the size across up to 3 deployers of the same contract by depth and cost; one shared budget; an exchange stop per deployer";

export function SplitToggle(props: { view: VenuesView | null; checked: boolean; onChange: (checked: boolean) => void; /** why this form cannot split right now */ blocked?: string }) {
  const view = props.view;
  // while it is on it stays on screen, so it can always be switched off
  if ((view?.valid_venues ?? 0) < 2 && !props.checked) return null;
  const note = props.blocked ? capFirst(props.blocked) : !view || view.split ? undefined : view.valid_venues < 2 ? "No other deployer can take a share right now" : "Size too small to split";
  return <Toggle checked={props.checked && !props.blocked} onChange={props.onChange} label="Split across valid deployers (SOR)" hint={note} disabled={!!props.blocked} title={props.blocked ?? SPLIT_HINT} />;
}

// Phases are status, not direction: graphite / white, amber while held, red on failure.
export const ROUTE_TONE: Record<RouterPhase, string> = {
  working: "border-ink-600 text-fg-strong",
  paused: "border-amber/50 text-amber",
  "catching up": "border-line text-fg",
  closing: "border-amber/50 text-amber",
  done: "border-ink-600 text-fg-strong",
  canceled: "border-line text-fg-dim",
  failed: "border-ask/60 text-ask",
};

function legTone(state: RouterLeg["state"]): string {
  return state === "working" ? "text-fg" : state === "closed" ? "text-fg-dim" : state === "failed" ? "text-ask" : "text-amber";
}

/** The venues of a split task: share of the size, what filled there, and what each is doing. */
export function VenueRows(props: { router: RouterSnapshot; szd?: number }) {
  const total = Number(props.router.total_sz);
  return (
    <table className="w-full">
      <thead>
        <tr>
          <th className="th">Venue</th>
          <th className="th text-right">Share</th>
          <th className="th text-right">Filled</th>
          <th className="th">State</th>
        </tr>
      </thead>
      <tbody>
        {props.router.legs.map((leg) => (
          <tr key={leg.id}>
            <td className="td text-fg">{leg.coin}</td>
            <td className="td text-right">
              {leg.share_sz} {total > 0 && <span className="text-fg-faint">{((Number(leg.share_sz) / total) * 100).toFixed(0)}%</span>}
            </td>
            <td className="td text-right">{leg.filled_sz}</td>
            <td className="td whitespace-normal">
              <span className={cx("font-semibold uppercase", legTone(leg.state))}>{leg.state}</span>
              {leg.message && <span className="ml-1.5 font-sans text-read text-fg-dim">{leg.message}</span>} <StopBadge engineId={leg.id} szd={props.szd} />
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
