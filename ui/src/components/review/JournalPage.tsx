// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// REVIEW, Journal: every order action and fill of the log, one line each in plain words (when, which market, what happened, what came of it, where the
// price stood 30 s later); the range's result is one line over it that opens by market. The right side is the life of the line chosen: decided, signed,
// sent, answered, filled, with the times the desk has for each. The words and the linking of a fill to its order are in src/journalView.ts.

import { copyOut } from "../../copyOut";
import { shortAnswer } from "../../errors";
import { useEffect, useMemo, useState } from "react";
import { currentDesk, saveDesk } from "../../deskShell";
import { deskClock, deskClockMs, deskDate, deskTimeHead, deskZoneName, useDeskZone } from "../../deskTime";
import { useExecLog, wantExecLog } from "../../execLogStore";
import { cx, fmtFixed, fmtSignedUsd, fmtUsd } from "../../format";
import {
  ENGINE_FILTERS,
  engineCounts,
  fillCost,
  happened,
  inRange,
  matchesEngine,
  matchesSearch,
  oidOf,
  builderText,
  orderLife,
  resultWords,
  sourceName,
  splitSide,
  taskOwners,
  type EngineFilter,
} from "../../journalView";
import {
  JOURNAL_RANGES,
  journalCsvUrl,
  rangeHint,
  rangeLabel,
} from "../../journal";
import {
  LOG_VIEWS,
  splitLog,
  type LogView,
} from "../../logView";
import { createPref } from "../../prefs";
import { share, shareHidesAmounts, useShare } from "../../shareMode";
import { post, useStore } from "../../store";
import { toast } from "../../toast";
import type { ExecLog, JournalRange, JournalRow } from "../../types";
import { ReceiptDialog } from "../ReceiptDialog";
import { useJournal } from "../Scorecard";
import { DataTable, inkClass, type Column, type Ink } from "../kit";
import { Select } from "../Select";
import { Fold } from "../page/fold";
import { Empty, Notice, PagePanel } from "../page/parts";
import { RANGE_WORDS, reviewRangePref } from "./range";
import { Cap, ReviewControls, ReviewFrame, Seg } from "./parts";

/** Which lines the page shows: the orders and fills, until the person asks for everything. The Activity tab of Trading keeps a choice of its own. */
const viewPref = createPref<LogView>(
  "kerf.journalView",
  "orders",
  (value): value is LogView => (LOG_VIEWS as string[]).includes(value),
);

const CHUNK = 120;

/** A figure that may carry dollars: masked in share mode. */
const MASK = "•••";

const signedUsd = (value: number, hidden: boolean) =>
  hidden
    ? MASK
    : fmtSignedUsd(value, Math.abs(value) < 1 ? 4 : 2).replace("-", "−");
const inkOf = (value: number): Ink => (value > 0.004 ? "lime" : value < -0.004 ? "red" : "dim");

/** The range as one line, and by market when it is opened. */
function RangeResult(props: { journal: { rows: JournalRow[] }; words: string; hidden: boolean }) {
  const { hidden } = props;
  const rows = [...props.journal.rows].sort((a, b) => b.net_pnl_usd - a.net_pnl_usd);
  const sum = (of: (row: JournalRow) => number | null | undefined) =>
    rows.reduce((all, row) => all + (of(row) ?? 0), 0);
  const net = sum((row) => row.net_pnl_usd);
  const trades = sum((row) => row.trades);
  const columns: Column<JournalRow>[] = [
    {
      key: "market",
      head: "Market",
      left: true,
      cell: (row) => <span className="font-sans font-semibold">{row.name}</span>,
    },
    { key: "fills", head: "Fills", cell: (row) => row.trades },
    { key: "volume", head: "Volume", cell: (row) => (hidden ? MASK : `$${compact(row.volume_usd)}`) },
    { key: "maker", head: "Limit orders", cell: (row) => (row.trades > 0 ? `${Math.round(row.maker_pct)}%` : "none yet") },
    { key: "saved", head: "Saved by limit orders", cell: (row) => (hidden ? MASK : row.saved_vs_taker_usd < -0.005 ? `cost ${fmtUsd(-row.saved_vs_taker_usd)} more` : fmtUsd(row.saved_vs_taker_usd)) },
    { key: "funding", head: "Funding", cell: (row) => signedUsd(row.funding_usd ?? 0, hidden) },
    {
      key: "net",
      head: "Result",
      cell: (row) => (
        <span className={cx("font-semibold", inkClass(inkOf(row.net_pnl_usd)))} data-journal-market={row.coin}>
          {signedUsd(row.net_pnl_usd, hidden)}
        </span>
      ),
    },
  ];
  return (
    <Fold
      id="journal-result"
      title="Result"
      summary={
        <span title="Every market of the range together: realized P&L less fees plus funding" data-journal-total>
          <span className={cx("mono font-semibold", inkClass(inkOf(net)))}>{signedUsd(net, hidden)}</span> after fees, {props.words} ·{" "}
          {trades} fill{trades === 1 ? "" : "s"} · {hidden ? MASK : `$${compact(sum((row) => row.volume_usd))}`} traded in {rows.length} market
          {rows.length === 1 ? "" : "s"}
        </span>
      }
      flush
      className="shrink-0"
      bodyClass="max-h-[240px]"
      data={{ "data-journal-markets": "" }}
    >
      <DataTable label="Result by market" data="journal-markets" rows={rows} columns={columns} rowKey={(row) => row.coin} minWidth={620} />
    </Fold>
  );
}

/** "Dec 22 " before the time of a line that is not of today, by the desk's clock. */
function dayBefore(ms: number): string {
  const date = deskDate(ms);
  if (date === deskDate(Date.now())) return "";
  return `${new Date(`${date}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })} `;
}

/** The sources as the list writes them. */
const FILTER_WORDS: Record<EngineFilter, string> = {
  all: "All sources",
  manual: "By hand",
  "smart maker": "Smart Maker",
  ladders: "Ladders",
  stops: "Stops",
  twap: "TWAP",
  bots: "Bots",
  refused: "Refused",
};

function compact(value: number): string {
  const abs = Math.abs(value);
  if (abs >= 1e6) return `${(abs / 1e6).toFixed(1)}M`;
  if (abs >= 1e3) return `${(abs / 1e3).toFixed(1)}K`;
  return abs.toFixed(0);
}

const FILES = (bytes: number) => `${(bytes / 1_048_576).toFixed(1)}`;

/**
 * A proposal's line as the table shows it: the side, the size, the market and the method. The line's own words ("proposal", its id,
 * who made it, how it stands) are in the ENGINE, ACTION and RESULT columns and in the title of the cell, so a row stays on one line.
 */
const PROPOSAL_LINE = /^proposal \S+ (BUY|SELL) (\S+) (.+?) \(([^,()]+),/;
function shortProposal(text: string): string {
  const m = PROPOSAL_LINE.exec(text);
  return m ? `${m[1]} ${m[2]} ${m[3]} · ${m[4]}` : text;
}

/** A line of the log as a sentence: what was done, the side in the colour of its role, the rest, and who did it. */
function Happened(props: { row: ExecLog; owner: string }) {
  const { row, owner } = props;
  const said = happened({ kind: row.kind, detail: shortProposal(share.text(row.detail)), paper: row.paper });
  return (
    <span
      className="inline-block max-w-[460px] whitespace-normal break-words align-bottom font-sans leading-snug"
      title={`${row.kind} · ${row.owner}\n${share.text(row.detail)}`}
      data-log-text
      data-log-kind={row.kind}
    >
      {said.did && <span className={row.kind === "trigger" || row.kind === "shield" ? "bv-ink-amber" : "text-fg"}>{said.did} </span>}
      {said.side && <span className={said.side === "buy" ? "bv-ink-lime" : "bv-ink-sky"}>{said.sideWord} </span>}
      <span className="mono text-fg">{said.rest}</span>
      <span className="text-fg-faint"> · {sourceName(owner)}</span>
    </span>
  );
}

function Life(props: { row: ExecLog; rows: readonly ExecLog[]; name: string; owner: string }) {
  const { row, rows, name, owner } = props;
  const life = useMemo(() => orderLife(row, rows), [row, rows]);
  const cost = fillCost(row);
  const [receipt, setReceipt] = useState<number | null>(null);
  const oid = oidOf(row) ?? (life.order ? oidOf(life.order) : null);
  const { side } = splitSide(row.detail);
  const title = `${name || row.coin}${side ? ` ${side}` : ""} · ${sourceName(owner)}`;
  const ids: { k: string; v: string }[] = [];
  const sent = life.order ?? row;
  if (oid) ids.push({ k: "oid", v: oid });
  if (sent.cloid) ids.push({ k: "cloid", v: sent.cloid });
  if (sent.nonce != null) ids.push({ k: "nonce", v: String(sent.nonce) });
  const builder = builderText(sent.builder);
  if (builder) ids.push({ k: "builder", v: builder });
  ids.push({ k: "engine", v: row.owner });
  if (row.seq != null) ids.push({ k: "line", v: `#${row.seq}` });
  const copy = () => {
    const raw = JSON.stringify(
      {
        ...row,
        detail: share.text(row.detail),
        result: share.text(row.result),
      },
      null,
      2,
    );
    void copyOut(raw, "the line").then((ok) => ok && toast("The line is on the clipboard"));
  };
  const showOnChart = () => {
    post("/api/select", { coin: row.coin }).catch(() => {});
    saveDesk({ mode: "trading" });
  };
  // an older line without a step's time shows the steps it has, never a dash for the rest
  const shown = life.steps.filter((step) => step.known);
  const at = (i: number) =>
    shown.length > 1 ? (i * 100) / (shown.length - 1) : 0;
  return (
    <PagePanel
      as="aside"
      title={title}
      right={
        <span className="mono text-read text-fg-faint">
          {deskClockMs(row.t_ms)}
        </span>
      }
      bodyClass="pg-scroll gap-3"
      data={{ "data-journal-life": "", "data-life-about": life.about }}
    >
      {life.about === "none" ? (
        <div className="text-value leading-snug text-fg-faint">
          This line is a {row.kind} of the desk, not an order: it has no life to
          show. What it says is in the table.
          <div className="mono mt-2 break-words text-read text-fg-dim">
            {share.text(row.detail)}
          </div>
        </div>
      ) : (
        <div data-life-steps>
          <Cap className="mb-2.5">
            Life of the order
            {life.total ? ` · ${life.total}` : ""}
          </Cap>
          <div className="relative mx-1 mb-2 h-[30px]" aria-hidden="true">
            <div className="absolute inset-x-0 top-[9px] h-[2px] bg-line-strong" />
            {shown.map((step, i) => (
              <div
                key={step.id}
                className="absolute top-1 -ml-1.5 box-border h-3 w-3 rounded-full border-2 border-bid bg-panel"
                style={{ left: `${at(i)}%` }}
              />
            ))}
          </div>
          {shown.map((step) => (
            <div
              key={step.id}
              className="bv-kv"
              title={step.note}
              data-life-step={step.id}
              data-known={step.known ? "1" : "0"}
            >
              <span className="flex items-center">
                <span
                  className={cx(
                    "bv-dot mr-2",
                    step.known ? "bv-bg-lime" : "bv-bg-dim",
                  )}
                />
                {step.label}
              </span>
              <span className={step.known ? "text-fg" : "text-fg-faint"}>
                {step.text}
              </span>
            </div>
          ))}
        </div>
      )}
      <div>
        <Cap className="mb-1.5">IDs</Cap>
        {ids.map((entry) => (
          <div key={entry.k} className="bv-kv">
            <span>{entry.k}</span>
            <span className="text-fg-dim">{entry.v}</span>
          </div>
        ))}
      </div>
      {cost.length > 0 && (
        <div data-life-cost>
          <Cap className="mb-1.5">Cost of this fill</Cap>
          {cost.map((entry) => (
            <div
              key={entry.id}
              className="mb-1.5 flex items-center gap-2.5 text-value"
              data-life-cost-row={entry.id}
            >
              <span className="w-[9em] shrink-0 leading-tight text-fg-faint">
                {entry.label}
              </span>
              <span className="bv-bar">
                <span style={{ width: `${Math.round(entry.width * 100)}%` }} />
              </span>
              <span
                className={cx(
                  "mono w-[72px] text-right",
                  entry.tone === "cost"
                    ? "bv-ink-red"
                    : entry.tone === "gain"
                      ? "bv-ink-lime"
                      : "text-fg",
                )}
              >
                {entry.text}
              </span>
            </div>
          ))}
        </div>
      )}
      <div className="mt-auto flex gap-2">
        <button
          type="button"
          className="btn flex-1"
          onClick={showOnChart}
          disabled={!row.coin}
          data-life-show
          title="Select this market on the chart and go to Trading"
        >
          Show on chart
        </button>
        <button
          type="button"
          className="btn flex-1"
          onClick={copy}
          data-life-copy
          title="Copy the line as it is in the log"
        >
          Copy raw
        </button>
        {row.est != null && (
          <button
            type="button"
            className="btn flex-1"
            onClick={() => setReceipt(row.est!)}
            data-log-receipt={row.est}
            title="The estimate this order was sent with next to what its fills cost"
          >
            Receipt
          </button>
        )}
      </div>
      {receipt != null && (
        <ReceiptDialog est={receipt} onClose={() => setReceipt(null)} />
      )}
    </PagePanel>
  );
}

export function JournalPage() {
  useDeskZone();
  useShare();
  const hidden = shareHidesAmounts();
  const range = reviewRangePref.use();
  const { answer, error } = useJournal(range);
  const journal = answer && answer.range === range ? answer.journal : null;
  const everything = useExecLog();
  const view = viewPref.use();
  const marketNames = useStore((s) => s.marketByCoin);
  const [filter, setFilter] = useState<EngineFilter>("all");
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState<number | null>(null);
  const [shown, setShown] = useState(CHUNK);
  // the page reads the whole log once, as the strip's Execution tab does
  useEffect(() => wantExecLog(), []);

  const ofView = useMemo(
    () => splitLog(inRange(everything, journal?.from_ms ?? null), view).shown,
    [everything, view, journal?.from_ms],
  );
  // a fill carries the number of its task alone ("engine#1"): the task's own lines say which tool that is
  const ownerOf = useMemo(() => taskOwners(everything), [everything]);
  const counts = useMemo(
    () => engineCounts(ofView.map((row) => ({ owner: ownerOf(row), ok: row.ok }))),
    [ofView, ownerOf],
  );
  const rows = useMemo(
    () =>
      ofView.filter(
        (row) =>
          matchesEngine({ owner: ownerOf(row), ok: row.ok }, filter) &&
          (matchesSearch(row, marketNames.get(row.coin)?.name, query) ||
            matchesSearch({ ...row, owner: ownerOf(row) }, marketNames.get(row.coin)?.name, query)),
      ),
    [ofView, filter, query, marketNames, ownerOf],
  );
  const current =
    rows.find((row) => row.seq != null && row.seq === picked) ??
    rows.find((row) => orderLife(row, everything).about !== "none") ??
    rows[0] ??
    null;
  const empty = journal != null && journal.rows.length === 0;

  const columns: Column<ExecLog>[] = [
    {
      key: "time",
      head: deskTimeHead(),
      left: true,
      cell: (row) => (
        <span className="text-fg-faint" title={`${deskClockMs(row.t_ms)} ${deskZoneName(row.t_ms)}`}>
          {dayBefore(row.t_ms)}
          {deskClock(row.t_ms)}
        </span>
      ),
    },
    {
      key: "market",
      head: "Market",
      left: true,
      cell: (row) => (
        <span className="font-sans font-semibold">
          {marketNames.get(row.coin)?.name || row.coin || ""}
        </span>
      ),
    },
    {
      key: "detail",
      head: "What happened",
      left: true,
      cell: (row) => <Happened row={row} owner={ownerOf(row)} />,
    },
    {
      key: "result",
      head: "Result",
      left: true,
      cell: (row) => (
        <span
          className={cx(
            "inline-block max-w-[300px] whitespace-normal break-words align-bottom font-sans leading-snug",
            !row.ok
              ? "bv-ink-red"
              : row.kind === "fill"
                ? "text-fg"
                : "text-fg-dim",
          )}
          title={share.text(row.result)}
          data-log-text
        >
          {!row.ok ? "✕ " : ""}
          {row.ok ? resultWords(shortAnswer(share.text(row.result))) : shortAnswer(share.text(row.result))}
        </span>
      ),
    },
    {
      key: "m30",
      head: "After 30 s",
      cell: (row) => {
        // a cell that does not apply (no fill to mark) is left empty, never a dash
        if (!row.fill) return null;
        if (row.m30_bps == null)
          return (
            <span className="text-fg-faint" title="Measured 30 s after the fill">
              measuring
            </span>
          );
        const r = Math.round(row.m30_bps * 10) / 10;
        return (
          <span
            className={
              r > 0 ? "bv-ink-lime" : r < 0 ? "bv-ink-red" : "text-fg-dim"
            }
            title={`The +30 s markout: the price moved ${fmtFixed(row.m30_bps, 2)} bps ${row.m30_bps < 0 ? "against" : "for"} you in the 30 s after this fill`}
          >
            {r === 0 ? "0.0" : `${r > 0 ? "+" : "−"}${Math.abs(r).toFixed(1)}`} bps
          </span>
        );
      },
    },
  ];

  return (
    <ReviewFrame data="journal" className="pg-fit">
      <ReviewControls>
        <Seg
          label="Journal range"
          value={range}
          item="journal-range"
          options={JOURNAL_RANGES.map((value) => ({
            value,
            label: rangeLabel(value),
            title: rangeHint(value),
          }))}
          onChange={(value: JournalRange) => reviewRangePref.set(value)}
        />
        {empty || journal == null ? (
          <button type="button" className="btn" disabled data-journal-csv title="No fills in this range yet">
            Export CSV
          </button>
        ) : (
          <a
            className="btn"
            href={journalCsvUrl(range, currentDesk().dayStartH)}
            download
            data-journal-csv
            title={`Save the fills of this range (${rangeHint(range)}) as a .csv file on this computer`}
          >
            Export CSV
          </a>
        )}
      </ReviewControls>

      {error && (
        <Notice tone="bad" role="alert">
          {error}
        </Notice>
      )}

      {journal && journal.rows.length > 0 && (
        <RangeResult journal={journal} words={RANGE_WORDS[range]} hidden={hidden} />
      )}

      <div
        className={cx(
          "grid min-h-0 flex-1 gap-1.5",
          current != null && "xl:grid-cols-[minmax(0,1fr)_380px]",
        )}
      >
        <PagePanel
          title="Orders"
          flush
          data={{
            "data-journal-log": "",
            "data-exec-log": rows.length,
          }}
          tools={(
            <Seg
              label="Lines of the log"
              value={view}
              options={LOG_VIEWS.map((value: LogView) => ({
                value,
                label: value === "orders" ? "Orders and fills" : "Everything",
                title:
                  value === "orders"
                    ? "What was sent to the exchange, what became of it and what went wrong"
                    : "Every line of the log, the desk's own notes too",
              }))}
              onChange={(value: LogView) => viewPref.set(value)}
              item="log-view"
            />
          )}
          right={(
            <span className="flex items-center gap-2" data-journal-filters>
            <Select<EngineFilter>
              size="sm"
              className="w-[150px]"
              label="Who made the line"
              value={filter}
              options={ENGINE_FILTERS.map((id) => ({
                value: id,
                label: id === "all" ? FILTER_WORDS.all : `${FILTER_WORDS[id]} (${counts[id]})`,
              }))}
              data={{ "journal-source": filter }}
              onChange={setFilter}
            />
            <label className="field-box w-[200px] gap-2 px-2 text-read text-fg-faint">
              <svg
                width="13"
                height="13"
                viewBox="0 0 14 14"
                aria-hidden="true"
                className="shrink-0"
              >
                <circle
                  cx="6"
                  cy="6"
                  r="4.5"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  fill="none"
                />
                <path
                  d="M9.5 9.5L13 13"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                />
              </svg>
              <input
                className="mono h-[24px] min-w-0 flex-1 bg-transparent text-read text-fg outline-none placeholder:text-fg-faint"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="Find an order"
                aria-label="Search the journal"
                title="By market, order number, source or any word of the line"
                data-journal-search
              />
            </label>
            </span>
          )}
        >
          {current == null ? (
            <Empty
              title={
                everything.length === 0 ? "No activity yet" : "No line matches"
              }
              data="journal-empty"
            >
              {everything.length === 0
                ? "Every order, fill and cancel appears here with its timing. A fill adds its markout: how the price moved 5 s and 30 s after."
                : "Nothing in this range, view and filter. Widen the range, show everything, or clear the search."}
            </Empty>
          ) : (
            <div className="pg-scroll bv-scroll min-h-0 flex-1">
              <DataTable
                label="Orders and fills"
                data="journal-log"
                rows={rows.slice(0, shown)}
                columns={columns}
                rowKey={(row) =>
                  row.seq != null
                    ? `#${row.seq}`
                    : `${row.t_ms}|${row.owner}|${row.kind}|${row.detail}`
                }
                selected={current.seq != null ? `#${current.seq}` : null}
                onSelect={(row) => setPicked(row.seq ?? null)}
                minWidth={640}
              />
              {rows.length > shown && (
                <div
                  className="flex items-center justify-center gap-2 border-t border-line px-3 py-2 text-read text-fg-faint"
                  data-log-more
                >
                  {shown} of {rows.length} lines
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => setShown(shown + CHUNK)}
                  >
                    Show {Math.min(CHUNK, rows.length - shown)} more
                  </button>
                </div>
              )}
            </div>
          )}
          <div
            className="flex shrink-0 justify-between gap-3 border-t border-line px-3 py-1.5 text-read text-fg-faint"
            data-journal-storage
            title={
              journal
                ? `${journal.file.records.toLocaleString("en-US")} records · one rotated file is kept next to it`
                : undefined
            }
          >
            <span className="min-w-0 truncate">
              The journal is on this machine, nothing leaves the desk
            </span>
            <span className="mono shrink-0">
              {journal
                ? `${FILES(journal.file.bytes)} of ${FILES(journal.file.limit_bytes)} MB`
                : "reading…"}
            </span>
          </div>
        </PagePanel>
        {current != null && (
          <Life
            row={current}
            rows={everything}
            owner={ownerOf(current)}
            name={marketNames.get(current.coin)?.name ?? ""}
          />
        )}
      </div>
    </ReviewFrame>
  );
}
