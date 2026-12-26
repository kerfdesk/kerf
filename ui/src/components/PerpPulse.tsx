// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The PERP PULSE card under the market pulse chart: one row a venue (price, basis, funding, open
// interest, 24 h volume, state), then the aggregate: Hyperliquid's premium against the median, its
// funding against the others', the open interest of all of them and Hyperliquid's share. It reads
// `state.pulse`, which the desk fills from the reference feeds (public data, no key). Without
// the read-only market feeds it is one line that says how to turn it on.
//
// The card is folded to ONE line by default (v1.2.0): the chart above it keeps the room, and the line still reads the three
// numbers that matter (Hyperliquid's premium against the median, its funding against the others', the open interest of all
// of them). One click on Show opens the venues; the choice is remembered in this browser. A panel of its own (the workspace's
// Pulse panel on its Perp view) has the room and is always open.

import { createPref } from "../prefs";
import { PERP_PULSE_TIP } from "../glossary";
import { cx, symbolOf } from "../format";
import { PULSE_OFF_TEXT, READ_ONLY_NOTE, STATE_LABEL, aggregateLines, basisText, fundingText, fundingTitle, priceText, pulseMode, stateTitle, stateTone, usdText } from "../pulse";
import { useStore } from "../store";
import { openSetupAt } from "../proposalsStore";
import type { PulseVenue } from "../types";
import { DexTag } from "./DexTag";

const TONE = { ok: "text-fg-dim", warn: "text-amber", off: "text-fg-faint" } as const;

function VenueRow(props: { venue: PulseVenue; now: number }) {
  const { venue } = props;
  const tone = stateTone(venue.state);
  const quiet = venue.state !== "live" && venue.venue !== "Hyperliquid";
  const basis = venue.basis_bps;
  return (
    // a venue that is not live reads quieter through its ink, not through opacity: the faint words of the row keep their contrast
    <tr data-pulse-venue={venue.venue} data-state={venue.state} data-quiet={quiet || undefined}>
      <td className={cx("td font-sans font-semibold", quiet ? "text-fg-dim" : "text-fg")} title={`${venue.venue} ${venue.symbol} (${venue.kind})`}>
        {venue.venue}
        {venue.kind === "spot" && <span className="ml-1 font-mono text-read font-normal text-fg-faint">spot</span>}
      </td>
      <td className={cx("td text-right", quiet ? "text-fg-dim" : "text-fg")}>{priceText(venue.mid)}</td>
      <td className={cx("td text-right", basis === null ? "text-fg-faint" : basis > 0 ? "text-bid" : basis < 0 ? "text-ask" : "text-fg-dim")} title="Hyperliquid's price against this venue's, in bps: positive means Hyperliquid is richer">
        {venue.venue === "Hyperliquid" ? "ref" : basisText(basis)}
      </td>
      <td className="td text-right text-fg-dim" title={fundingTitle(venue, props.now)}>
        {fundingText(venue.funding_1h_bps)}
      </td>
      <td className="td text-right text-fg-dim">{usdText(venue.oi_usd)}</td>
      <td className="td text-right text-fg-dim">{usdText(venue.volume_24h_usd)}</td>
      <td className={cx("td", TONE[tone])} title={stateTitle(venue)} data-pulse-state>
        {STATE_LABEL[venue.state]}
      </td>
    </tr>
  );
}

/**
 * Open or folded to one line, by the person's own click, kept in this browser. Folded is what a desk starts with: the chart is what
 * the desk is for, and the line keeps the three readings. (The public demo's wow start, src/demo/wow.ts, writes the same word.)
 */
export const pulseFoldPref = createPref<"open" | "folded">("kerf.perpPulse", "folded", (value): value is "open" | "folded" => value === "open" || value === "folded");

/** The three readings the folded line keeps, in the order the card has always put them first: premium, funding, open interest. */
const COMPACT_IDS = ["premium", "funding", "oi"] as const;
const COMPACT_LABEL: Record<(typeof COMPACT_IDS)[number], string> = { premium: "vs median", funding: "funding", oi: "OI" };

export function PerpPulse(props: { /** a panel of its own: always open, no switch */ alone?: boolean }) {
  const view = useStore((s) => s.state?.pulse);
  const fold = pulseFoldPref.use();
  const now = useStore((s) => s.state?.now ?? 0);
  // the sandbox says it is one, once, in the bar's chip: the label marks simulated venues only where the desk itself is not the sandbox
  const sandbox = useStore((s) => s.hello?.sandbox === true);
  const mode = pulseMode(view);
  if (mode === "unknown" || !view) return null;
  if (!view.allowed) {
    return (
      <section className="panel shrink-0" data-perp-pulse data-pulse-mode="off">
        <div className="flex items-center gap-2 px-3 py-1.5 text-read text-fg-faint">
          <span className="panel-title" title={PERP_PULSE_TIP}>
            Perp pulse
          </span>
          <span>Compare with other venues</span>
          {/* the long sentence is the control's tooltip; the click goes where it named: Setup, Feeds & MCP, the switch of the read-only feeds */}
          <button type="button" className="link-btn" data-pulse-turn-on title={PULSE_OFF_TEXT} onClick={() => openSetupAt("feeds", "reference-feeds")}>
            Turn on
          </button>
        </div>
      </section>
    );
  }
  const open = props.alone === true || fold === "open";
  const lines = aggregateLines(view.aggregate);
  return (
    <section className="panel shrink-0" data-perp-pulse data-pulse-mode="on" data-pulse-open={open ? "yes" : "no"}>
      <div className={cx("panel-hd gap-x-3", open ? "flex-wrap gap-y-0.5 py-1" : "min-h-[26px] flex-nowrap overflow-hidden py-0.5")} data-pulse-head>
        <span className="panel-title shrink-0" title={PERP_PULSE_TIP}>
          Perp pulse · <span className="num">{view.coin ? symbolOf(view.coin) : "-"}</span> {view.coin && <DexTag coin={view.coin} />}
        </span>
        {view.simulated && !sandbox && (
          <span className="chip shrink-0 border-amber/60 bg-amber/10 text-amber" data-pulse-simulated title="This sandbox contacts no exchange: every number of Binance, Bybit, OKX and Coinbase here is simulated.">
            simulated
          </span>
        )}
        {open ? (
          <span className="min-w-0 truncate text-read text-fg-faint" title={`${READ_ONLY_NOTE} ${view.note}`}>
            {READ_ONLY_NOTE}
          </span>
        ) : (
          // the folded line: the three readings, each with its full words in the tooltip; the note is under the card's name
          <span className="flex min-w-0 flex-1 items-baseline gap-x-3 overflow-hidden" data-pulse-compact data-public title={`${READ_ONLY_NOTE} ${view.note}`}>
            {COMPACT_IDS.map((id) => {
              const line = lines.find((entry) => entry.id === id);
              return line ? (
                <span key={id} className="min-w-0 shrink-0 whitespace-nowrap text-read text-fg-faint" title={line.title} data-compact={id}>
                  {COMPACT_LABEL[id]} <span className="num text-read font-semibold text-fg">{line.value}</span>
                </span>
              ) : null;
            })}
          </span>
        )}
        {props.alone !== true && (
          <button type="button" className="btn btn-sm ml-auto shrink-0 px-1.5 text-read normal-case tracking-normal" aria-expanded={open} title={open ? "Fold the card to one line: the chart gets its room" : "Show the venues: price, basis, funding, open interest"} data-pulse-toggle onClick={() => pulseFoldPref.set(open ? "folded" : "open")}>
            {open ? "Hide" : "Show"}
          </button>
        )}
      </div>
      {open && view.none_reason && (
        <div className="border-b border-line px-3 py-1 text-read text-fg-faint" data-pulse-none>
          {view.none_reason}
        </div>
      )}
      {open && (
      <table className="w-full">
        <thead>
          <tr>
            <th className="th">Venue</th>
            <th className="th text-right">Price</th>
            <th className="th text-right" title="Hyperliquid against the venue, bps: positive means Hyperliquid is richer">
              Basis bps
            </th>
            <th className="th text-right" title="funding in bps per hour; hover a row for the yearly rate">
              Funding bps/h
            </th>
            <th className="th text-right">OI</th>
            <th className="th text-right">24h vol</th>
            <th className="th">State</th>
          </tr>
        </thead>
        <tbody>
          {view.venues.map((venue) => (
            <VenueRow key={venue.venue} venue={venue} now={now} />
          ))}
        </tbody>
      </table>
      )}
      {open && (
      <div className="flex flex-wrap items-baseline gap-x-4 gap-y-0.5 border-t border-line px-3 py-1.5" data-pulse-aggregate>
        {lines.map((line) => (
          <span key={line.id} className="whitespace-nowrap text-read text-fg-faint" title={line.title} data-aggregate={line.id}>
            {line.label} <span className="num text-read font-semibold text-fg">{line.value}</span>
          </span>
        ))}
      </div>
      )}
    </section>
  );
}
