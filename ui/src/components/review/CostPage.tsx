// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// REVIEW, Costs (look-131/simple/simple-costs): what trading cost, in four figures; one sentence on what would have made it less; where the cost went,
// line by line in plain words; by market; and folded, the hours of the day and how KERF filled the orders of the session. The words and sums are in
// src/costView.ts (tested on their own); the answers are the Leak Audit's (today, 7d, 30d) and the journal's of the same range: the page does not ask
// the execution audit (`/api/analytics/tca`), whose ranges are other words.

import { copyOut } from "../../copyOut";
import { useState } from "react";
import { saveDesk, useDesk } from "../../deskShell";
import {
  costCallout,
  costParts,
  costTiles,
  forecastRows,
  hourBarsBps,
  marketLines,
  money,
  netValue,
  scoreTiles,
  volumeText,
  HIDDEN,
  scoreSummary,
  type CostTile,
  type MarketLine,
} from "../../costView";
import { cx, fmtFixed } from "../../format";
import { rangeLabel } from "../../journal";
import {
  COST_RANGES,
  LEAK_RANGE_HINT,
  leakCardText,
  leaksCsvUrl,
  leakMoney,
  type LeakRange,
} from "../../leaks";
import { fitBars, fitHeadline, fitVerdict } from "../../queueFit";
import { shareHidesAmounts, useShare } from "../../shareMode";
import { useStore } from "../../store";
import { dayStartLabel, localMidnightUtcHour } from "../../today";
import { toast } from "../../toast";
import {
  EstimatesLine,
  ShareCard,
  useLeaks,
} from "../LeakAuditPage";
import { useQueueFit } from "../QueueFitCard";
import { useJournal } from "../Scorecard";
import { Select } from "../Select";
import {
  DataTable,
  type Column,
  inkClass,
} from "../kit";
import { openEarns } from "../HowKerfEarns";
import { Fold } from "../page/fold";
import { MenuButton } from "../page/MenuButton";
import { Empty, Figures, Notice, PagePanel } from "../page/parts";
import { reviewRangePref } from "./range";
import { Cap, ReviewControls, ReviewFrame, Seg } from "./parts";

const pct = (share: number) => `${Math.round(share * 100)}%`;

/** The tiles of costView.ts keep their dash for a figure nobody measured; the page says it in words, as Analytics does. */
const GAP = "\u2014";
function tilesInWords(tiles: CostTile[], empty: boolean): CostTile[] {
  const why = empty ? "no fill in this range" : "not measured yet";
  return tiles.map((tile) =>
    tile.value === GAP || tile.note === GAP
      ? {
        ...tile,
        value: tile.value === GAP ? "none yet" : tile.value,
        note: tile.note === GAP ? why : tile.note,
      }
      : tile,
  );
}

function ScoreCard(props: { hidden: boolean }) {
  const card = useStore((s) => s.state?.session.scorecard);
  const feeSavings = useStore((s) => s.state?.session.fee_savings_usd ?? null);
  const paper = useStore((s) => s.hello?.exec_mode !== "live");
  const { fit } = useQueueFit();
  const rows = forecastRows(fit);
  const orders = Math.max(0, ...rows.map((row) => row.orders));
  return (
    <Fold
      id="review-filled"
      title="How KERF filled your orders"
      summary={scoreSummary(card)}
      bodyClass="gap-3"
      data={{
        "data-scorecard-page": "",
        "data-queue-fit": fit ? fit.orders : "waiting",
      }}
    >
      {!card ? (
        <div className="text-read text-fg-faint">Waiting for the engine…</div>
      ) : (
        <div className="grid gap-x-6 gap-y-3 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)]">
          <div className="grid grid-cols-2 content-start gap-1.5" data-scorecard-tiles>
            {scoreTiles(card, feeSavings, props.hidden).map((tile) => (
              <div
                key={tile.id}
                className="inset min-w-0 rounded-ctl px-2.5 py-1.5"
                title={tile.title}
                data-scorecard-tile={tile.id}
              >
                <Cap>{tile.label}</Cap>
                <div
                  className={cx(
                    "mono truncate text-title font-semibold",
                    inkClass(tile.ink),
                  )}
                >
                  {tile.value}
                </div>
                <div
                  className="text-read text-fg-faint"
                  title={tile.note}
                >
                  {tile.note}
                </div>
              </div>
            ))}
          </div>
          <div data-fit-rows>
            <Cap className="mb-2">
              <span
                data-fit-headline
                title={fit ? fitHeadline(fit) : undefined}
              >
                Fill forecast vs fact ·{" "}
                {orders > 0
                  ? `${orders} order${orders === 1 ? "" : "s"}, last 30 days`
                  : "No orders yet"}
              </span>
            </Cap>
            {/* a horizon with neither a fact nor a forecast yet is not drawn: no dash in place of a share */}
            {rows.filter((row) => row.fact != null || row.forecast != null).map((row) => (
              <div
                key={row.horizon}
                className="grid h-6 grid-cols-[44px_minmax(0,1fr)_92px] items-center gap-2.5"
                data-fit-horizon={row.horizon}
                title={
                  fit
                    ? fitVerdict(fitBars(fit, row.horizon), row.horizon)
                    : undefined
                }
              >
                <span className="mono text-read text-fg-faint">
                  {row.horizon} s
                </span>
                <span className="relative h-2 rounded-full bg-ink-750">
                  {row.fact != null && (
                    <span
                      className="absolute left-0 top-0 h-2 rounded-full bv-bg-lime"
                      style={{ width: pct(row.fact) }}
                    />
                  )}
                  {row.forecast != null && (
                    <span
                      className="absolute top-[-3px] h-3.5 w-[2px] bg-fg"
                      style={{ left: pct(row.forecast) }}
                    />
                  )}
                </span>
                <span className="mono text-right text-read">
                  {row.fact != null && pct(row.fact)}
                  {row.fact != null && row.forecast != null && " "}
                  {row.forecast != null && (
                    <span className="text-fg-faint">
                      {row.fact != null ? "/ " : "forecast "}
                      {pct(row.forecast)}
                    </span>
                  )}
                </span>
              </div>
            ))}
            {orders > 0 && (
              <div className="mt-1.5 text-read text-fg-faint">
                Bar: filled in fact. Tick: what the model forecast at send.
              </div>
            )}
          </div>
          <NetValue hidden={props.hidden} paper={paper} />
        </div>
      )}
    </Fold>
  );
}

function NetValue(props: { hidden: boolean; paper: boolean }) {
  const card = useStore((s) => s.state?.session.scorecard);
  if (!card) return null;
  const net = netValue(card, props.hidden);
  return (
    <div
      className="content-start"
      title="Execution value: the fee saving before KERF's fee + book impact saved + the shield estimate. KERF fee: the builder fee paid on the fills of KERF's post-only algorithm orders (a manual or a taker order carries none)."
    >
      <div className="mono mb-1.5 flex justify-between text-read text-fg-faint">
        <span>execution value {net.value}</span>
        <span>KERF fee {net.kerf}</span>
      </div>
      <div className="flex items-baseline justify-between">
        <span className="text-value text-fg-dim">Net value after KERF fee</span>
        {net.empty ? (
          <span className="text-read text-fg-faint" data-scorecard-empty>
            No fills yet
          </span>
        ) : (
          <span
            className={cx("mono text-hero-sm font-semibold", inkClass(net.ink))}
          >
            {net.net}
          </span>
        )}
      </div>
      <div className="mt-1 text-read text-fg-faint">
        {card.fills} fill{card.fills === 1 ? "" : "s"} ·{" "}
        {props.hidden ? HIDDEN : volumeText(card.volume_usd, false)}
        {props.paper ? " · paper: simulated fills, no latency or impact" : ""}
      </div>
    </div>
  );
}

export function CostPage() {
  const desk = useDesk();
  useShare();
  const hidden = shareHidesAmounts();
  const range = reviewRangePref.use();
  const { leaks, error } = useLeaks(range, desk.dayStartH);
  // the journal of the same range: the maker share, what the fills saved against taking, and the maker share of each market
  const { answer: journalAnswer } = useJournal(range);
  const journal =
    journalAnswer && journalAnswer.range === range
      ? journalAnswer.journal
      : null;
  const sessionFills = useStore((s) => s.state?.session.fills_journal ?? 0);
  const [card, setCard] = useState(false);
  const local = localMidnightUtcHour();
  const anything =
    leaks != null &&
    (leaks.total.fills > 0 || Math.abs(leaks.total.funding_usd) >= 0.0005);
  const total = leaks?.total ?? null;
  const parts = total && leaks ? costParts(total, leaks.main, hidden) : [];
  const callout = leaks
    ? costCallout(leaks, journal?.total ?? null, hidden)
    : null;
  const markets = leaks ? marketLines(leaks, journal?.rows ?? null) : [];
  const hours = leaks ? hourBarsBps(leaks.by_hour) : null;
  const tiles = leaks
    ? tilesInWords(
      costTiles(leaks, journal?.total ?? null, hidden),
      leaks.total.fills === 0,
    )
    : [];

  const columns: Column<MarketLine>[] = [
    {
      key: "market",
      head: "Market",
      left: true,
      cell: (row) => (
        <span className="font-sans font-semibold text-fg">{row.name}</span>
      ),
    },
    {
      key: "volume",
      head: "Volume",
      cell: (row) => (
        <span title={`${row.fills} fill${row.fills === 1 ? "" : "s"}`}>
          {volumeText(row.volume, hidden)}
        </span>
      ),
    },
    {
      key: "maker",
      head: "Limit orders",
      cell: (row) =>
        row.makerPct == null ? (
          <span className="text-fg-faint">none yet</span>
        ) : (
          <span className="inline-flex items-center gap-1.5">
            <span
              className="inline-block h-1 w-9 overflow-hidden rounded-sm bg-ink-750"
              aria-hidden="true"
            >
              <span
                className="block h-1 bv-bg-lime"
                style={{ width: `${Math.round(row.makerPct)}%` }}
              />
            </span>
            {Math.round(row.makerPct)}%
          </span>
        ),
    },
    // a part not measured on a market (no taker fill to slip) counts as zero in its total, and reads so
    { key: "fees", head: "Hyperliquid's fee", cell: (row) => money(row.fees, hidden) },
    {
      key: "spread",
      head: "Spread and slippage",
      cell: (row) => (
        <span
          title={`Spread ${money(row.spread ?? 0, hidden)}, slippage ${money(row.slippage ?? 0, hidden)}`}
        >
          {money((row.spread ?? 0) + (row.slippage ?? 0), hidden)}
        </span>
      ),
    },
    {
      key: "total",
      head: "Cost",
      cell: (row) => (
        <span
          className="font-semibold"
          title={`With funding ${money(row.funding, hidden)} and the KERF fee ${money(row.kerf, hidden)}. Not counted: the price's move 30 s after limit orders filled, ${money(row.markout ?? 0, hidden)}`}
        >
          {money(row.total, hidden)}
        </span>
      ),
    },
    {
      key: "bps",
      head: "bps",
      // the dearest market, when it costs more per dollar than the range as a whole: amber and a sign (the colour is never alone)
      cell: (row) => {
        const dear =
          row === markets[0] &&
          row.bps != null &&
          total != null &&
          total.total_bps != null &&
          row.bps > total.total_bps;
        return (
          <span className={cx(dear && "bv-ink-amber")}>
            {dear ? "▲ " : ""}
            {row.bps == null ? "none yet" : row.bps.toFixed(2)}
          </span>
        );
      },
    },
  ];

  return (
    <ReviewFrame data="cost">
      <ReviewControls>
        <Seg
          label="Cost range"
          value={range}
          item="leak-range"
          options={COST_RANGES.map((value) => ({
            value,
            label: rangeLabel(value),
            title: `Fills of ${LEAK_RANGE_HINT[value]}`,
          }))}
          onChange={(value: LeakRange) => reviewRangePref.set(value)}
        />
        <button
          type="button"
          className="btn"
          aria-pressed={card}
          disabled={!anything}
          data-leak-card-toggle
          title="Share card: a card of these costs for sharing, bps of the volume only - no dollars, no address, no account"
          onClick={() => setCard(!card)}
        >
          Share
        </button>
        <MenuButton
          label="Export"
          title="Save these costs as a file on this computer"
          data={{ "data-cost-export": "" }}
          items={[
            {
              id: "costs",
              name: "Costs CSV",
              hint: hidden
                ? "Share mode hides amounts: the file has them"
                : anything
                  ? "The total, a row per market, a row per hour"
                  : "No fills in this range yet",
              title: "Save this audit as a .csv file: the total, a row per market, a row per hour. Its total_usd is what you paid, as on this page; markout_30s_usd is a hint and is not in it",
              href: leaksCsvUrl(range, desk.dayStartH),
              disabled: !anything || hidden,
            },
            {
              id: "session",
              name: "Session CSV",
              hint: sessionFills > 0 ? "The session's fills, how the price moved after each" : "No fills in this session yet",
              title: "Save the session's fills with their +5 s / +30 s markouts as a .csv file on this computer",
              href: "/api/session.csv",
              disabled: sessionFills === 0,
            },
          ]}
        />
      </ReviewControls>

      <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-1.5" data-leak-audit={range}>
        {error && (
          <Notice tone="bad" role="alert">{error}</Notice>
        )}
        {!leaks ? (
          <PagePanel title="Where the cost went" className="flex-1" flush>
            <Empty title={error ? "No answer yet" : "Reading the journal…"} />
          </PagePanel>
        ) : (
          <>
            <Figures
              label="The cost of the range"
              items={tiles.map((tile) =>
                tile.id === "kerf"
                  ? {
                    ...tile,
                    title: `${tile.title}. Press: how KERF earns`,
                    onOpen: openEarns,
                  }
                  : tile,
              )}
              data={{ "data-cost-tiles": "" }}
            />

            {(card || hidden) && anything && (
              <div className="flex flex-wrap items-end gap-3">
                <ShareCard leaks={leaks} range={range} />
                <button
                  type="button"
                  className="btn"
                  data-leak-card-copy
                  onClick={() => {
                    void copyOut(leakCardText(leaks, range), "the card's text").then((ok) => ok && toast("The card's text is on the clipboard"));
                  }}
                >
                  Copy as text
                </button>
              </div>
            )}

            {callout && (
              <Notice tone="good" data={{ "data-leak-verdict": "" }}>
                <b className="font-semibold">{callout.lead}</b>
                <span className="text-fg-dim">{callout.rest}</span>
              </Notice>
            )}

            <PagePanel
              title="Where the cost went"
              flush
              className="shrink-0"
              data={{ "data-leak-lines-card": "" }}
            >
              {!anything || !total ? (
                <Empty title="No fills in this range" data="cost-empty">
                  Each fill adds its fee, the spread, the slippage and the
                  funding here, and the lines add up to what trading cost you.
                </Empty>
              ) : (
                <>
                  <div data-leak-lines>
                    <div className="bv-cap grid h-7 grid-cols-[150px_minmax(60px,1fr)_84px_56px_minmax(210px,1.25fr)] items-center gap-3 px-3">
                      <span>Part</span>
                      <span />
                      <span className="text-right">Cost</span>
                      <span className="text-right">bps</span>
                      <span>What it is</span>
                    </div>
                      {parts.map((part) => (
                        <div
                          key={part.id}
                          className={cx(
                            "grid min-h-[34px] grid-cols-[150px_minmax(60px,1fr)_84px_56px_minmax(210px,1.25fr)] items-center gap-3 border-t px-3",
                            part.apart ? "border-line-strong" : "border-line",
                          )}
                          title={part.title}
                          data-leak-line={part.id}
                          data-main={part.main || undefined}
                          data-apart={part.apart || undefined}
                        >
                          <span
                            className={cx(
                              "truncate text-value",
                              part.apart ? "text-fg-dim" : "font-semibold text-fg",
                            )}
                          >
                            {part.label}
                          </span>
                          <span className={cx("h-1.5 overflow-hidden rounded-full", !part.apart && "bg-ink-750")}>
                            <span
                              className={cx(
                                "block h-1.5 rounded-full",
                                part.main || part.gain
                                  ? "bv-bg-lime"
                                  : "bv-bg-dim",
                              )}
                              style={{
                                width: `${Math.max(part.usd == null || part.width === 0 ? 0 : 1, Math.round(part.width * 100))}%`,
                              }}
                            />
                          </span>
                          <span
                            className={cx(
                              "mono text-right text-value",
                              part.apart ? "text-fg-dim" : part.gain ? "bv-ink-lime" : "text-fg",
                            )}
                          >
                            {part.money}
                          </span>
                          <span className="mono text-right text-value text-fg-dim">
                            {part.bps}
                          </span>
                          <span className="py-1 text-read leading-tight text-fg-faint">
                            {part.how}
                          </span>
                        </div>
                      ))}
                  </div>
                  <div className="px-3 pb-1 pt-1.5 text-read text-fg-dim" data-cost-results-note>
                    Your result in Results already counts these costs. The rest of a result is the price's own move.
                  </div>
                  <div className="px-3 pb-2">
                    <EstimatesLine range={range} startH={desk.dayStartH} />
                  </div>
                </>
              )}
            </PagePanel>

            <Fold
              id="review-by-market"
              title="By market"
              summary="dearest first"
              start
              flush
              data={{ "data-leak-market-card": "" }}
            >
              <DataTable
                label="Cost by market"
                data="leak-market"
                rows={markets}
                columns={columns}
                rowKey={(row) => row.key}
                minWidth={640}
                empty={
                  <Empty title="No market has a fill in this range">
                    Each market you trade gets a row here, the dearest first.
                  </Empty>
                }
              />
            </Fold>
            <Fold
              id="review-by-hour"
              title="By hour"
              summary={
                hours?.dearest
                  ? `dearest ${hours.dearest.key}:00 UTC, ${fmtFixed(hours.dearest.bps ?? 0, 1)} bps`
                  : "no hour of this range cost anything per dollar"
              }
              data={{ "data-leak-hours-card": "" }}
            >
                <div
                  className="relative flex h-[96px] items-end gap-[3px] border-b border-line-strong"
                  data-leak-hours
                >
                  {(hours?.bars ?? []).map((hour) => (
                    <div
                      key={hour.key}
                      className={cx(
                        "min-w-0 flex-1 rounded-t-[3px]",
                        hour.dearest
                          ? "bv-bg-amber"
                          : hour.height > 0
                            ? "bv-bg-lime opacity-60"
                            : "bg-ink-750",
                      )}
                      style={{
                        height:
                          hour.height > 0
                            ? `${Math.round(hour.height * 100)}%`
                            : "0.125rem",
                      }}
                      title={`${hour.key}:00 UTC: ${hour.fills} fill${hour.fills === 1 ? "" : "s"}${hour.bps == null ? "" : `, ${fmtFixed(hour.bps, 1)} bps`}${hidden ? "" : `, ${leakMoney(hour.usd)}`}`}
                      data-leak-hour={hour.key}
                    />
                  ))}
                </div>
                <div className="mono mt-1.5 flex justify-between text-read text-fg-faint">
                  {["00", "06", "12", "18", "23"].map((label) => (
                    <span key={label}>{label}</span>
                  ))}
                </div>
                <div className="mt-2 text-read text-fg-faint">
                  {hours?.dearest ? (
                    <>
                      <span className="bv-ink-amber">▲ </span>Dearest hour:{" "}
                      <span className="mono text-fg">
                        {hours.dearest.key}:00
                      </span>{" "}
                      at{" "}
                      <span className="mono text-fg">
                        {fmtFixed(hours.dearest.bps ?? 0, 1)} bps
                      </span>
                      , {hours.dearest.fills} fill
                      {hours.dearest.fills === 1 ? "" : "s"}.
                    </>
                  ) : (
                    "No hour of this range cost anything per dollar."
                  )}
                </div>
              <div className="mt-2 flex">
        <span
          className="mono flex items-center gap-1.5 whitespace-nowrap text-read text-fg-faint"
          title="The hour at which a day begins: for the Day of this page, in Results and in the Journal. Today in the bar counts the day of Tilt Guard (Setup, Risk & Execution)"
        >
          Day starts
          <Select
            size="sm"
            className="num min-w-[104px]"
            label="Day starts"
            value={String(desk.dayStartH)}
            options={Array.from({ length: 24 }, (_, hour) => ({
              value: String(hour),
              label: `${dayStartLabel(hour)}${hour === local && hour !== 0 ? " (local midnight)" : ""}`,
            }))}
            data={{ "day-start": "" }}
            onChange={(value) => saveDesk({ dayStartH: Number(value) })}
          />
        </span>
              </div>
            </Fold>
            <ScoreCard hidden={hidden} />
          </>
        )}
      </div>
    </ReviewFrame>
  );
}
