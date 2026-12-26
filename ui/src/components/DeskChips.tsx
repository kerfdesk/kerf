// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// What the top bar and the order book card say about the desks, the strategies and the reference feeds: chips that stand in the bar only while
// there is something to say (Desk Health lists the same things as rows). The recorder has its row there too and comes into the bar only when
// it needs attention (header/health.ts).

import { nameOf } from "../carry";
import { backgroundLive, deskCount, desksChip } from "../desks";
import { currentDesk } from "../deskShell";
import { cx } from "../format";
import { setLabs } from "../labs";
import { openBottomTab } from "../openPanel";
import { quoteLine, REF_BADGE, REF_BADGE_REST, REF_BADGE_SHORT, REF_BADGE_TITLE, referenceOn } from "../recording";
import { strategiesChip } from "../scriptStrategy";
import { sideCell, strategiesCell, useStrategyFeed } from "../scriptStore";
import { useStore } from "../store";
import { CHIP_TONE } from "./header/HealthChips";

/**
 * "2 DESKS": there while more than one desk runs in this process, one per account. A click opens
 * the DESKS tab. A desk in the background that trades LIVE makes it stand out: real orders are
 * going out from a desk that is not the one on screen.
 */
export function DesksChip() {
  const count = useStore((s) => deskCount(s.desks));
  const live = useStore((s) => backgroundLive(s.desks));
  const title = useStore((s) => desksChip(s.desks)?.title ?? "");
  if (count < 2) return null;
  return (
    <button
      type="button"
      className={cx("chip chip-act shrink-0 whitespace-nowrap", live ? CHIP_TONE.warn : CHIP_TONE.info)}
      title={title}
      data-chip
      data-desks-chip
      data-live={live ? "1" : "0"}
      onClick={() => openBottomTab("desks")}
    >
      {live && <span className="h-1.5 w-1.5 rounded-full bg-amber" />}
      {count} Desks
    </button>
  );
}

/** Persistent while the read-only market feeds are on; nothing at all without them. */
export function ReferenceBadge() {
  const on = useStore((s) => referenceOn(s.hello?.zero_trust, s.state?.reference));
  if (!on) return null;
  return (
    <div className={cx("chip chip-act shrink-0 cursor-default whitespace-nowrap", CHIP_TONE.info)} title={REF_BADGE_TITLE} data-chip data-ref-feeds aria-label={REF_BADGE}>
      <span className="fit-long-1">{REF_BADGE_SHORT}</span>
      <span className="fit-short-1">Ref on</span>
      <span className="hdr-to-1600 fit-gone-1">{REF_BADGE_REST}</span>
    </div>
  );
}

/** The selected market's quotes on the reference venues, under the order book card's title: a stale one is greyed. */
export function ReferenceQuotes() {
  const view = useStore((s) => s.state?.reference);
  const selected = useStore((s) => s.state?.selected.coin ?? "");
  const marketByCoin = useStore((s) => s.marketByCoin);
  if (!view || !view.allowed) return null;
  const market = nameOf(view.coin ?? selected, marketByCoin);
  return (
    <div className="space-y-px" data-ref-quotes>
      <div className="flex items-baseline justify-between gap-2">
        <span className="label" title="Public quotes of the same market on other venues. Read-only: nothing is ordered there.">
          Reference
        </span>
        <span className="min-w-0 truncate text-caption uppercase tracking-wider text-fg-faint" title={`HL vs Ref: ${market}'s mid on Hyperliquid over the venue's mid, in bps`} data-ref-basis-label>
          HL vs Ref (bps)
        </span>
      </div>
      {view.quotes.length === 0 && (
        <div className="truncate text-read text-fg-faint" title={view.none_reason ?? `No Binance or Coinbase symbol is mapped to ${market}`}>
          no reference market for {market}
          {view.none_reason ? ` (${view.none_reason})` : ""}
        </div>
      )}
      {view.quotes.map((quote) => {
        const line = quoteLine(quote, market);
        return (
          <div key={`${quote.venue}:${quote.symbol}`} className={cx("num flex items-baseline gap-2 whitespace-nowrap text-read", line.stale ? "text-fg-faint opacity-60" : "text-fg")} title={line.title} data-ref-quote={quote.venue} data-stale={line.stale ? "1" : "0"}>
            <span className="w-[54px] shrink-0 truncate font-sans">{line.venue}</span>
            <span className="min-w-0 flex-1 truncate text-fg-faint">{line.symbol}</span>
            <span className="shrink-0 text-right">{line.mid}</span>
            <span className="w-[62px] shrink-0 text-right">{line.basis}</span>
          </div>
        );
      })}
      {view.error && (
        <div className="truncate text-read text-amber" title={view.error}>
          {view.error}
        </div>
      )}
    </div>
  );
}

/**
 * "2 STRATEGIES": there while a script runs as a strategy on the desk. A click opens the SCRIPTS tab
 * on the strategies. Amber while the desk is LIVE: those strategies place real orders. It also keeps
 * the list of strategies fresh (see `useStrategyFeed`).
 */
export function StrategiesChip() {
  useStrategyFeed();
  const items = strategiesCell.use().items;
  const live = useStore((s) => s.hello?.exec_mode === "live");
  const chip = strategiesChip(items, live);
  if (!chip) return null;
  return (
    <button
      type="button"
      className={cx("chip chip-act shrink-0 whitespace-nowrap", chip.tone === "live" ? CHIP_TONE.warn : CHIP_TONE.info)}
      title={chip.title}
      data-chip
      data-strategies-chip
      data-live={chip.tone === "live" ? "1" : "0"}
      onClick={() => {
        // the strategies are KERF Script's: a strategy that runs while the Labs switch is off brings the module back with this click
        if (currentDesk().shell !== "modes") setLabs(true);
        sideCell.set("strategies");
        openBottomTab("scripts");
      }}
    >
      <span className={cx("pulse h-1.5 w-1.5 rounded-full", chip.tone === "live" ? "bg-amber" : "bg-fg-dim")} />
      <span className="fit-long-1">{chip.label}</span>
      <span className="fit-short-1">{chip.label.replace(/ strateg(y|ies)$/i, " strat")}</span>
    </button>
  );
}
