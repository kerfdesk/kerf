import { useEffect, useState } from "react";
import { cx } from "../format";

/** Hyperliquid settles funding every hour, on the hour (UTC); HIP-3 markets use the same schedule. */
const FUNDING_INTERVAL_MS = 3_600_000;
const HOURS_PER_YEAR = 24 * 365;

function msToNextFunding(now: number = Date.now()): number {
  return FUNDING_INTERVAL_MS - (now % FUNDING_INTERVAL_MS);
}

/** Net funding a pair collects per year on the leg-A notional, % (long A / short B receives B's, pays A's). */
export function pairNetFundingApr(longSpread: boolean, beta: number, fundingA: number, fundingB: number): number {
  const hourly = longSpread ? beta * fundingB - fundingA : fundingA - beta * fundingB;
  return hourly * HOURS_PER_YEAR * 100;
}

/**
 * Hours of holding at the current net funding that pay back the round trip of both legs (entry and exit,
 * builder fee included). `null` when funding does not pay the pair.
 */
function paybackHours(netAprPct: number | null | undefined, roundTripFeesUsd: number, legUsd: number): number | null {
  if (netAprPct == null || !isFinite(netAprPct) || netAprPct <= 0 || !(legUsd > 0) || !(roundTripFeesUsd >= 0)) return null;
  const perHour = (legUsd * netAprPct) / 100 / HOURS_PER_YEAR;
  return perHour > 0 ? roundTripFeesUsd / perHour : null;
}

/** Fees of a pair round trip in bps of the leg-A notional: leg A in and out, leg B (the hedge) in and out. */
export function pairRoundTripBps(a: { maker_bps: number; taker_bps: number; builder_bps: number }, b: { taker_bps: number; builder_bps: number }, beta: number, makerClose: boolean): number {
  const aIn = Math.max(a.maker_bps, 0) + a.builder_bps;
  const aOut = (makerClose ? Math.max(a.maker_bps, 0) : a.taker_bps) + a.builder_bps;
  const bLeg = b.taker_bps + b.builder_bps;
  return aIn + aOut + beta * 2 * bLeg;
}

function fmtHours(hours: number): string {
  if (hours < 1) return `${(hours * 60).toFixed(0)} min`;
  if (hours < 100) return `${hours.toFixed(1)}h`;
  return `${(hours / 24).toFixed(0)} days`;
}

export function FundingPayback(props: { aprPct: number | null | undefined; legUsd: number; feesBps: number; className?: string }) {
  const fees = (props.legUsd * props.feesBps) / 10_000;
  const hours = paybackHours(props.aprPct, fees, props.legUsd);
  if (hours == null) return null;
  return (
    <div
      className={cx("num text-read text-fg-dim", props.className)}
      title={`Round trip of both legs (entry + exit, builder fee included): $${fees.toFixed(2)} = ${props.feesBps.toFixed(2)} bps of the leg size. At a net funding of +${(props.aprPct ?? 0).toFixed(1)}% a year the position earns $${((props.legUsd * (props.aprPct ?? 0)) / 100 / HOURS_PER_YEAR).toFixed(3)} an hour.`}
    >
      Fees paid back in <span className="num font-semibold text-fg-strong">{fmtHours(hours)}</span> of funding
    </div>
  );
}

// countdown on its own 1 s clock, so nothing else re-renders
export function NextFunding(props: { className?: string }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  const left = msToNextFunding(now);
  const minutes = Math.floor(left / 60_000);
  const seconds = Math.floor((left % 60_000) / 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    <span className={cx("num whitespace-nowrap text-read text-fg-dim", props.className)} title="Hyperliquid pays funding every hour, on the hour (UTC) - HIP-3 markets too. Payment = position x oracle price x the hourly rate.">
      Next funding <span className={cx("inline-block min-w-[5ch] tabular-nums", minutes < 1 ? "text-amber" : "text-fg")}>{`${pad(minutes)}:${pad(seconds)}`}</span>
    </span>
  );
}
