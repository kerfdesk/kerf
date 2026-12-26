// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// REVIEW, Replay: play a recorded market again and see how your order would have filled. On the left the recordings and Record; on the right the market,
// the side, the size and Run, with the rest of the settings folded under More settings (the line says what they are set to), then the result: four
// figures, the tape of each latency, and the details folded. The work is the L2 Replay Lab's (src/replayLabStore.ts, src/replayLab.ts). What it says of
// itself is said where the result is: a replay of recorded L2, not L3 FIFO matching.

import { useEffect, type ReactNode } from "react";
import { downloadText } from "../../download";
import { cx } from "../../format";
import {
  FILL_FOOTNOTE,
  HONESTY,
  KIND_TITLE,
  STALE_BADGE,
  csvName,
  curveShape,
  fillsCsv,
  costVsTaker,
  fmtBps,
  fmtBytes,
  fmtCount,
  fmtLength,
  fmtPct,
  fmtPnl,
  fmtUsd,
  fmtWait,
  folderShare,
  isStale,
  kindWord,
  markoutBars,
  modelNote,
  parseReplayForm,
  spreadOver,
  recordingLabel,
  recordingWarning,
  runWithLine,
  runWithTitle,
  sizeFilledTitle,
  staleTitle,
  type FeeTierName,
  type QueueModel,
  type RecordingInfo,
  type ReplayInputs,
  type ReplayReport,
  type ReplayResult,
  type ReplaySide,
  type ReplayStrategy,
  type RunSettings,
} from "../../replayLab";
import {
  COMPARE_WORDS,
  cancelReplay,
  chosenRecording,
  deleteRecording,
  labCell,
  loadFolder,
  openRecordingsFolder,
  refreshStatus,
  replayCell,
  runReplay,
  selectRecording,
  setForm,
  showResult,
  startRecording,
  stopRecording,
} from "../../replayLabStore";
import { deskMinute, deskStamp, deskTimeHead, deskTimeTip, deskZoneName, useDeskZone } from "../../deskTime";
import { useStore } from "../../store";
import { toast } from "../../toast";
import type { Ink } from "../kit";
import { MODEL_NOTE_TITLE } from "../ReplayLab";
import { ActionButton, ConfirmButton, ErrorLine, Toggle } from "../ui";
import { Empty, Figures, Notice, PagePanel, State } from "../page/parts";
import { Fold, MoreSettings } from "../page/fold";
import { Select } from "../Select";
import { Cap, ReviewFrame, Seg } from "./parts";

const FILL_ROWS = 8;
/** The dots of a lane: a replay of hours has more fills than a lane can tell apart. */
const LANE_DOTS = 400;

function fail(message: string) {
  if (message) toast(message, "error", "Replay");
}

const inkOf = (value: number | null | undefined, floor = 0): Ink | undefined =>
  value === null || value === undefined || Math.abs(value) <= floor
    ? undefined
    : value > 0
      ? "lime"
      : "red";
const toneClass = (value: number | null | undefined, floor = 0) =>
  value === null || value === undefined || Math.abs(value) <= floor
    ? "text-fg-dim"
    : value > 0
      ? "text-bid"
      : "text-ask";

/** A field of the form: its caption over a box, its unit inside the box at the right. */
function Field(props: {
  label: string;
  title: string;
  value: string;
  onChange: (value: string) => void;
  suffix?: string;
  invalid?: boolean;
  disabled?: boolean;
  id: string;
  type?: "number" | "text";
}) {
  return (
    <label
      className={cx("block min-w-0", props.disabled && "opacity-50")}
      title={props.title}
    >
      <Cap className="mb-1">{props.label}</Cap>
      <div className="relative">
        <input
          className={cx(
            "field",
            props.suffix && "pr-12",
            props.invalid && "border-ask",
          )}
          type={props.type ?? "number"}
          inputMode="decimal"
          step="any"
          value={props.value}
          disabled={props.disabled}
          aria-invalid={props.invalid || undefined}
          data-l2-field={props.id}
          onChange={(event) => props.onChange(event.target.value)}
        />
        {props.suffix && (
          <span className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-read text-fg-faint">
            {props.suffix}
          </span>
        )}
      </div>
    </label>
  );
}

// ---- the recorder ----

function Recorder() {
  const lab = labCell.use();
  const coin = useStore((s) => s.state?.selected.coin ?? "");
  const name = useStore((s) =>
    coin ? s.marketByCoin.get(coin)?.name : undefined,
  );
  const status = lab.status;
  const on = status?.on === true;
  const folder = lab.folder;
  // one lime button on the page: the recorder's until there is a recording to replay
  const kept = (folder?.recordings.length ?? 0) > 0;
  const market = on ? (status?.coin ?? coin) : coin;
  const share =
    on && status && status.max_ms > 0
      ? Math.min(1, status.elapsed_ms / status.max_ms)
      : 0;
  return (
    <PagePanel
      title="Record a market"
      className="shrink-0"
      data={{ "data-l2-record": "" }}
      right={
        <>
          {on && status && (
            <span
              className="mono bv-ink-red flex items-center gap-1.5 text-read"
              title="recorded of the most it records"
              data-l2-rec
            >
              <span className="bv-dot bv-bg-red bv-pulse" aria-hidden="true" />
              Rec {fmtLength(status.elapsed_ms)} / {fmtLength(status.max_ms)}
            </span>
          )}
          {status?.finishing && (
            <span className="text-read text-fg-faint">finishing the file…</span>
          )}
        </>
      }
    >
      <div className="grid grid-cols-[1fr_1fr_auto] items-end gap-2">
        <label
          className="block min-w-0"
          title="the market the desk follows: the one on the chart. Change it in Trading."
        >
          <Cap className="mb-1">Market</Cap>
          <div
            className="field flex items-center truncate"
            data-l2-market
          >
            {market ? name || market : "none selected"}
          </div>
        </label>
        <Field
          id="minutes"
          label="Minutes"
          title={`how long to record, 1 to ${folder?.max_minutes ?? 240} minutes: the recording ends by itself then`}
          value={lab.minutes}
          onChange={(minutes) => labCell.set({ ...labCell.get(), minutes })}
          suffix={`≤ ${folder?.max_minutes ?? 240}`}
          disabled={on}
        />
        {on ? (
          <ActionButton
            className="btn"
            onClick={stopRecording}
            onError={fail}
            title="End the recording now: what was recorded is kept"
          >
            Stop
          </ActionButton>
        ) : (
          <ActionButton
            className={cx("btn", !kept && "btn-lime")}
            onClick={startRecording}
            onError={fail}
            busyLabel="Starting…"
            title="Record every update of this market's order book and every trade into a file next to the desk's config"
          >
            Record
          </ActionButton>
        )}
      </div>
      {on && status && (
        <>
          <div
            className="mt-3 h-1 overflow-hidden rounded bg-ink-750"
            aria-hidden="true"
          >
            <div
              className="bv-bg-red h-1"
              style={{ width: `${Math.round(share * 100)}%` }}
            />
          </div>
          <div
            className="mono mt-1.5 flex justify-between gap-2 text-read text-fg-faint"
            data-l2-live
          >
            <span title="records of the book and of the tape">
              {fmtCount(status.books)} books · {fmtCount(status.trades)} trades
              {status.reference > 0
                ? ` · ${fmtCount(status.reference)} quotes`
                : ""}
            </span>
            <span title="the file so far, and the most one recording may be">
              {fmtBytes(status.bytes)} · cap {fmtBytes(status.max_bytes)}
              {status.dropped > 0 && (
                <span
                  className="bv-ink-amber"
                  title="records the recorder could not keep (its queue was full): the file says where it has holes"
                >
                  {" "}
                  · ! {fmtCount(status.dropped)} dropped
                </span>
              )}
            </span>
          </div>
        </>
      )}
      {!on && status?.last && !status.finishing && (
        <div className="mt-2 text-read text-fg-faint">{status.last}</div>
      )}
      {status?.error && (
        <div className="mt-2">
          <ErrorLine message={status.error} />
        </div>
      )}
      {folder && (
        <div
          className="mt-2.5 text-read leading-snug text-fg-faint"
          data-l2-caps
          title={`Every book update and trade, not one a second. Ends by itself at the minutes set (up to ${folder.max_minutes}) or ${fmtBytes(folder.max_recording_bytes)}; the folder may hold ${fmtBytes(folder.folder_cap_bytes)}.`}
        >
          Keeps every change of the order book and every trade.
          {!folder.reference_feeds &&
            " Binance quotes only while Reference Feeds are on (Setup)."}
        </div>
      )}
    </PagePanel>
  );
}

// ---- the recordings ----

function RecordingRow(props: { info: RecordingInfo; chosen: boolean }) {
  const { info } = props;
  const warning = recordingWarning(info);
  const pick = () => selectRecording(info.name);
  return (
    <div
      role="option"
      tabIndex={0}
      aria-selected={props.chosen}
      className="bv-row flex items-center gap-3 border-b border-line px-3 py-1.5"
      title={`${info.name}: replay this recording`}
      data-l2-recording={info.name}
      data-chosen={props.chosen || undefined}
      onClick={pick}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          pick();
        }
      }}
    >
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-2">
          <span className="min-w-0 truncate text-value font-semibold text-fg">
            {info.market || info.name}
          </span>
          <span className="mono shrink-0 text-read text-fg-dim">
            {info.market ? deskStamp(info.start_ms) : ""}
          </span>
          <span className="mono shrink-0 text-read text-fg-faint">
            {info.active ? "recording" : fmtLength(info.duration_ms)}
          </span>
          {info.sample && (
            <span
              className="shrink-0 text-read text-fg-dim"
              title="Half an hour of the real book that comes with KERF, to try Replay on. It takes no room in your folder."
              data-l2-sample
            >
              Sample
            </span>
          )}
        </div>
        <div
          className="mono truncate text-read text-fg-faint"
          title={recordingLabel(info)}
        >
          {fmtCount(info.books)} books · {fmtCount(info.trades)} trades
          {info.reference > 0
            ? ` · ${fmtCount(info.reference)} quotes`
            : ""} · {info.network}
          {info.dropped > 0 && (
            <span className="bv-ink-amber">
              {" "}
              · ! {fmtCount(info.dropped)} dropped
            </span>
          )}
        </div>
        {warning && !info.active && (
          <div
            className="bv-ink-amber mt-0.5 truncate text-read"
            title={warning}
          >
            ! {warning}
          </div>
        )}
      </div>
      <span className="mono shrink-0 text-read text-fg-dim">
        {fmtBytes(info.bytes)}
      </span>
    </div>
  );
}

function Recordings() {
  const lab = labCell.use();
  const folder = lab.folder;
  const chosen = chosenRecording(lab);
  const chosenInfo = folder?.recordings.find((r) => r.name === chosen) ?? null;
  return (
    <PagePanel
      title="Recordings"
      flush
      className="flex-1"
      data={{ "data-l2-recordings": "" }}
      right={
        folder && (
          <span
            className="mono text-read text-fg-faint"
            title={`${fmtBytes(folder.folder_bytes)} of the ${fmtBytes(folder.folder_cap_bytes)} the folder may hold: a new recording is refused, never an old one deleted`}
          >
            {fmtBytes(folder.folder_bytes)} of{" "}
            {fmtBytes(folder.folder_cap_bytes)}
            {folderShare(folder) >= 0.9 ? " (nearly full)" : ""}
          </span>
        )
      }
    >
      {lab.folderError && (
        <div className="p-3">
          <ErrorLine message={lab.folderError} />
        </div>
      )}
      {folder && folder.recordings.length === 0 && (
        <div className="flex flex-1" data-l2-no-recordings>
          <Empty title="No recording loaded">
            Press Record above, or run{" "}
            <span className="mono">kerf record --coin BTC --minutes 30</span> in
            a terminal.
          </Empty>
        </div>
      )}
      {folder && folder.recordings.length > 0 && (
        <div
          role="listbox"
          aria-label="Recordings"
          className="bv-scroll min-h-[60px] flex-1 overflow-y-auto"
        >
          {folder.recordings.map((info) => (
            <RecordingRow
              key={info.name}
              info={info}
              chosen={chosen === info.name}
            />
          ))}
        </div>
      )}
      <div className="flex shrink-0 gap-2 border-t border-line p-3">
        <button
          type="button"
          className="btn flex-1"
          title={
            folder
              ? `Show ${folder.dir} in the file manager`
              : "Show the folder of recordings"
          }
          onClick={() =>
            void openRecordingsFolder().catch((e: Error) => fail(e.message))
          }
        >
          Open folder
        </button>
        <ConfirmButton
          className="btn flex-1"
          confirmLabel="Sure?"
          disabled={!chosenInfo || chosenInfo.active || chosenInfo.sample}
          title={
            !chosenInfo
              ? "Choose a recording to delete"
              : chosenInfo.active
                ? "still being written: stop it first"
                : chosenInfo.sample
                  ? "This sample comes with KERF and is not in your folder"
                  : `Delete ${chosenInfo.name} (its file is removed)`
          }
          onConfirm={() => deleteRecording(chosenInfo!.name)}
          onError={fail}
        >
          Delete
        </ConfirmButton>
      </div>
    </PagePanel>
  );
}

// ---- the form ----

const MODEL_WORDS: Record<QueueModel, string> = {
  proportional: "in proportion",
  pessimistic: "worst case",
  optimistic: "best case",
};

function ReplayForm() {
  const lab = labCell.use();
  const replay = replayCell.use();
  const form = lab.form;
  const problem = parseReplayForm(form);
  const bad = (word: string) => !problem.ok && problem.error.includes(word);
  const chosen = chosenRecording(lab);
  const info = lab.folder?.recordings.find((r) => r.name === chosen) ?? null;
  const joining = form.strategy === "join";
  const blocked = !chosen
    ? "Nothing to replay: record a market first."
    : !problem.ok
      ? problem.error
      : null;
  const job = replay.job;
  const running = replay.busy || job?.state === "running";
  const recordings = lab.folder?.recordings ?? [];
  const now = [
    form.strategy === "join" ? "Join best" : "Smart Maker",
    joining ? null : `Offset ${form.offset.trim() || "0"} ticks`,
    lab.compare ? null : `Latency ${form.latency.trim() || "0"} ms`,
    `Queue ${MODEL_WORDS[form.model]}`,
    `Fee ${form.tier}`,
    joining ? null : `Anti-snipe ${form.shield ? "on" : "off"}`,
    `Compare ${lab.compare ? `${COMPARE_WORDS} ms` : "off"}`,
  ].filter((word): word is string => word !== null);
  return (
    <PagePanel
      className="shrink-0"
      data={{ "data-l2-form": "" }}
      title="Your order"
      sub={
        info
          ? `${fmtCount(info.books)} books · ${fmtCount(info.trades)} trades · ${info.network}`
          : "record a market first"
      }
    >
      <div className="mb-3 grid grid-cols-2 items-end gap-2.5 lg:grid-cols-[1.4fr_1fr_0.8fr_auto]">
        <div className="min-w-0">
          <Cap className="mb-1">Market, recorded at ({deskZoneName()})</Cap>
          <Select
            className="w-full"
            label="Recorded market"
            title={chosen ?? "Nothing is recorded yet"}
            value={chosen ?? ""}
            placeholder="none recorded"
            disabled={recordings.length === 0}
            options={recordings.map((entry) => ({
              value: entry.name,
              label: `${entry.market || entry.name} ${deskStamp(entry.start_ms)}`,
            }))}
            data={{ "l2-replay-market": "" }}
            onChange={selectRecording}
          />
        </div>
        <div className="min-w-0">
          <Cap className="mb-1">Side</Cap>
          <Seg<ReplaySide>
            label="Side"
            className="seg-even w-full"
            value={form.side}
            onChange={(side) => setForm({ side })}
            options={[
              { value: "buy", label: "Buy" },
              { value: "sell", label: "Sell" },
              {
                value: "both",
                label: "Both",
                title: "one order each side: a symmetric maker",
              },
            ]}
          />
        </div>
        <Field
          id="size"
          label="Size"
          title="the size of one order in USD; when it is filled the next one starts, so a tape gives many fills"
          value={form.size}
          onChange={(size) => setForm({ size })}
          suffix="$"
          invalid={bad("size")}
        />
        {running ? (
          <span className="flex min-w-[220px] items-center gap-2.5">
            <span className="mono text-read text-fg-dim" data-l2-progress>
              replaying {job ? `${Math.round(job.progress * 100)}%` : "…"}
            </span>
            <span className="bv-bar" aria-hidden="true">
              <span
                style={{ width: `${Math.round((job?.progress ?? 0) * 100)}%` }}
              />
            </span>
            <ActionButton
              className="btn"
              onClick={cancelReplay}
              onError={fail}
            >
              Cancel
            </ActionButton>
          </span>
        ) : (
          <ActionButton
            className="btn btn-lime"
            blocked={blocked}
            onClick={runReplay}
            onError={fail}
            title="Replay these settings on the chosen recording: on a worker, nothing is sent anywhere"
          >
            Run replay
          </ActionButton>
        )}
      </div>
      {!problem.ok && chosen && (
        <div className="mt-2 text-read text-ask-soft" role="status">
          {problem.error}
        </div>
      )}
      <MoreSettings id="replay-more" now={now} data={{ "data-l2-more": "" }}>
        <div className="grid grid-cols-[1.3fr_0.9fr_0.9fr] items-end gap-2.5">
        <div className="min-w-0">
          <Cap className="mb-1">Engine</Cap>
          <Seg<ReplayStrategy>
            label="Engine"
            className="seg-even w-full"
            value={form.strategy}
            onChange={(strategy) => setForm({ strategy })}
            options={[
              {
                value: "smart_maker",
                label: "Smart Maker",
                title: "the desk's own Smart Maker, with the settings below",
              },
              {
                value: "join",
                label: "Join best",
                title:
                  "the reference: a plain post-only order at the best bid / ask, moved when it moves",
              },
            ]}
          />
        </div>
        <Field
          id="offset"
          label="Offset"
          title={
            joining
              ? "the reference always joins the best price"
              : "ticks behind the best price: 0 joins it, negative steps in front of the queue"
          }
          value={form.offset}
          onChange={(offset) => setForm({ offset })}
          suffix="ticks"
          invalid={bad("offset")}
          disabled={joining}
        />
        <Field
          id="latency"
          label="Latency"
          title="one way, from the decision to the exchange; answers and fills come back as late. A cancel can lose the race to a fill"
          value={form.latency}
          onChange={(latency) => setForm({ latency })}
          suffix="ms"
          invalid={bad("latency")}
        />
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2">
        <span className="shrink-0">
          <Toggle
            checked={form.shield && !joining}
            disabled={joining}
            onChange={(shield) => setForm({ shield })}
            label="Anti-snipe shield"
            size="setup"
            title={
              joining
                ? "the reference has no shield"
                : "the Smart Maker's shield steps back when the book turns against the order"
            }
          />
        </span>
        <span className="shrink-0">
          <Toggle
            checked={lab.compare}
            onChange={(compare) => labCell.set({ ...labCell.get(), compare })}
            label={`Compare ${COMPARE_WORDS} ms`}
            size="setup"
            title="run the same tape three times, at a latency of 0, 50 and 200 ms, and show them side by side"
          />
        </span>
        <span
          className="flex items-center gap-2"
          title="where size that leaves a level without a trade is taken from: ahead of your order, behind it, or in proportion (the default; the optimistic one is for comparison only)"
        >
          <Cap>Queue</Cap>
          <Seg<QueueModel>
            label="Queue"
            className="seg-even"
            value={form.model}
            onChange={(model) => setForm({ model })}
            options={[
              {
                value: "proportional",
                label: "Prop.",
                title:
                  "cancellations are split between the size ahead of you and behind you in proportion",
              },
              {
                value: "pessimistic",
                label: "Pess.",
                title:
                  "cancellations are all behind you: your place never improves",
              },
              {
                value: "optimistic",
                label: "Opt.",
                title:
                  "cancellations are all ahead of you: your place improves as much as it can (for comparison, not for a decision)",
              },
            ]}
          />
        </span>
        <span
          className="flex items-center gap-2"
          title="the account's volume tier sets KERF's builder fee: 0.5, 0.2 or 0.1 bps"
        >
          <Cap>Fee</Cap>
          <Seg<FeeTierName>
            label="Fee"
            className="seg-even"
            value={form.tier}
            onChange={(tier) => setForm({ tier })}
            options={[
              {
                value: "standard",
                label: "Std",
                title: "under $25M of 14-day volume: 0.5 bps",
              },
              {
                value: "pro",
                label: "Pro",
                title:
                  "$25M and over: 0.2 bps (none with KERF's referral code)",
              },
              {
                value: "desk",
                label: "Desk",
                title:
                  "$100M and over: 0.1 bps (none with KERF's referral code)",
              },
            ]}
          />
        </span>
        </div>
      </MoreSettings>
      {replay.error && (
        <div className="mt-3">
          <ErrorLine message={replay.error} />
        </div>
      )}
      {replay.job?.state === "cancelled" && (
        <div className="mt-3 text-read text-fg-faint">
          The replay was cancelled.
        </div>
      )}
    </PagePanel>
  );
}

// ---- the result ----


/** The tape: a lane for each latency that ran, a dot for each fill at its time on the recording. */
function Tape(props: { results: ReplayResult[]; shown: number }) {
  const first = props.results[0].report;
  const span = Math.max(1, first.to_ms - first.from_ms);
  const minutes = Math.max(1, Math.round(span / 60_000));
  const truncated = props.results.some(
    ({ report }) => report.fills.length < report.fills_total,
  );
  return (
    <PagePanel
      title={`The tape, ${minutes === 1 ? "1 minute" : `${minutes} minutes`}, ${deskZoneName(first.from_ms)}`}
      className="shrink-0"
      data={{ "data-replay-tape": "" }}
      right={
        <span className="mono flex items-center gap-1.5 text-read text-fg-faint">
          <span className="bv-dot bv-bg-lime" aria-hidden="true" /> filled
        </span>
      }
    >
      {props.results.map(({ report }, i) => {
        const o = report.orders;
        const dots = spreadOver(report.fills, LANE_DOTS);
        return (
          <div
            key={report.params.latency_ms}
            className={cx(
              "flex h-[34px] items-center gap-3",
              i === props.shown && props.results.length > 1 && "text-fg",
            )}
            data-replay-lane={report.params.latency_ms}
          >
            <div className="mono w-[70px] shrink-0 text-read text-fg-dim">
              {report.params.latency_ms} ms
            </div>
            <div className="relative h-[34px] flex-1">
              <div
                className="absolute inset-x-0 top-1/2 h-px bg-line"
                aria-hidden="true"
              />
              {dots.map((fill, k) => (
                <div
                  key={k}
                  className="absolute top-1/2 h-2 w-2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-bid shadow-[0_0_8px_rgba(var(--k-bid),0.4)]"
                  style={{
                    left: `${Math.max(0, Math.min(100, ((fill.t_ms - first.from_ms) / span) * 100))}%`,
                  }}
                  title={`${fill.side} ${fmtUsd(fill.usd, 0)} at ${Number(fill.px.toPrecision(7))} · waited ${fmtWait(fill.wait_ms)} · ${kindWord(fill.kind)}`}
                  data-replay-dot
                />
              ))}
            </div>
            <div
              className="mono w-[120px] shrink-0 text-right text-read text-fg-faint"
              title={`${o.filled} of the ${o.posted} orders posted were filled; net ${fmtPnl(report.pnl.net_usd)}`}
            >
              {o.filled} of {o.posted} · {fmtPnl(report.pnl.net_usd)}
            </div>
          </div>
        );
      })}
      <div
        className="mono mt-1 flex justify-between text-read text-fg-faint"
        style={{ margin: "4px 132px 0 82px" }}
      >
        {[0, 1, 2, 3, 4].map((k) => (
          <span key={k}>{deskMinute(first.from_ms + (span * k) / 4)}</span>
        ))}
      </div>
      {truncated && (
        <div className="mt-1 text-read text-fg-faint">
          The lanes show the fills the report carries; the CSV below has the
          same.
        </div>
      )}
    </PagePanel>
  );
}

function Latencies(props: { results: ReplayResult[]; shown: number }) {
  return (
    <PagePanel
      title="Latency compared"
      sub="one way"
      flush
      className="shrink-0"
      data={{ "data-replay-compare": "" }}
    >
      <div className="bv-scroll overflow-x-auto">
        <table
          className="bv-table"
          style={{ minWidth: 0 }}
          aria-label="Latency compared (one way)"
        >
          <thead>
            <tr>
              <th className="l">Latency</th>
              <th>Filled</th>
              <th>Median wait</th>
              <th title="what the fills cost against taking the same size at the best price of the same moment, fees included">
                Cost vs taker
              </th>
              <th>Markout 30 s</th>
              <th className="l">Note</th>
            </tr>
          </thead>
          <tbody>
            {props.results.map(({ report }, i) => {
              const o = report.orders;
              return (
                <tr
                  key={report.params.latency_ms}
                  className="bv-row"
                  aria-selected={i === props.shown}
                  onClick={() => showResult(i)}
                  data-compare-row={report.params.latency_ms}
                >
                  <td className="l">
                    {report.params.latency_ms} ms
                    {i === props.shown ? (
                      <span className="text-fg-faint"> · shown</span>
                    ) : (
                      ""
                    )}
                  </td>
                  <td>
                    {o.filled} / {o.posted}
                  </td>
                  <td>{fmtWait(report.queue.median_wait_ms)}</td>
                  <td
                    className={toneClass(
                      report.pnl.cost_vs_taker_bps == null
                        ? null
                        : -report.pnl.cost_vs_taker_bps,
                      0.05,
                    )}
                  >
                    {
                      costVsTaker(
                        report.pnl.cost_vs_taker_bps,
                        Math.max(o.filled, report.fills_total),
                      ).value
                    }
                  </td>
                  <td className={toneClass(report.markout_30s.bps, 0.05)}>
                    {fmtBps(report.markout_30s.bps)}
                  </td>
                  <td
                    className="l !font-sans text-fg-faint"
                    title="cancels and modifies that found their order already filled"
                  >
                    {o.lost_cancel_races} cancel races lost · {o.requotes}{" "}
                    requotes
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </PagePanel>
  );
}

function Curve(props: { report: ReplayReport }) {
  const shape = curveShape(props.report.curve, 320, 70);
  if (!shape)
    return (
      <div className="text-read text-fg-faint">The curve needs two points.</div>
    );
  return (
    <svg
      viewBox="0 0 320 70"
      className="h-[70px] w-full rounded-ctl border border-line bg-ink-900"
      role="img"
      aria-label={`Net result over the recording, ending at ${fmtPnl(shape.last)}`}
      data-replay-curve
      preserveAspectRatio="none"
    >
      {shape.zeroY !== null && (
        <line
          x1="0"
          x2="320"
          y1={shape.zeroY}
          y2={shape.zeroY}
          className="stroke-line"
          strokeDasharray="3 3"
        />
      )}
      <path
        d={shape.path}
        fill="none"
        className={shape.last >= 0 ? "stroke-bid" : "stroke-ask"}
        strokeWidth="1.4"
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  );
}

function Markout(props: { report: ReplayReport }) {
  const bars = markoutBars(props.report);
  // the model the result was run with, from its own report: not the queue control, which may have been changed since
  const note = modelNote(props.report.params.cancel_model);
  return (
    <div
      className="space-y-1"
      data-replay-markout
      title="how the mid moved after each fill, weighted by size: right of the middle the price moved your way, left it moved against you (adverse selection)"
    >
      {bars.map((bar) => (
        <div
          key={bar.key}
          className="grid grid-cols-[40px_1fr_auto] items-center gap-2 text-read"
          data-markout={bar.key}
        >
          <span className="bv-cap">{bar.label}</span>
          <span className="relative h-2 rounded-sm bg-ink-750">
            <span
              className="absolute inset-y-0 left-1/2 w-px bg-line-strong"
              aria-hidden="true"
            />
            {bar.bps !== null && (
              <span
                className={cx(
                  "absolute inset-y-0.5 rounded-sm",
                  bar.fraction >= 0 ? "bg-bid/70" : "bg-ask/70",
                )}
                style={
                  bar.fraction >= 0
                    ? { left: "50%", width: `${Math.abs(bar.fraction) * 50}%` }
                    : { right: "50%", width: `${Math.abs(bar.fraction) * 50}%` }
                }
              />
            )}
          </span>
          <span className={cx("mono", toneClass(bar.bps, 0.05))}>
            {fmtBps(bar.bps)} · {fmtPnl(bar.usd)}
          </span>
        </div>
      ))}
      <div
        className="text-read leading-snug text-fg-faint"
        data-testid="l2lab-markout-note"
        data-queue-model={note.tag}
        title={note.title}
      >
        {note.text}
      </div>
    </div>
  );
}

function FillTable(props: { report: ReplayReport; latency: number }) {
  const { report } = props;
  if (report.fills.length === 0)
    return <Empty title="No fill in this run" />;
  const rows = report.fills.slice(0, FILL_ROWS);
  return (
    <div data-replay-fills>
      <div className="bv-scroll overflow-x-auto">
        <table
          className="bv-table"
          style={{ minWidth: 0 }}
          aria-label="Fills of the shown run"
        >
          <thead>
            <tr>
              <th className="l" title={deskTimeTip()}>{deskTimeHead()}</th>
              <th className="l">Side</th>
              <th>Price</th>
              <th>Wait</th>
              <th>How</th>
              <th
                title="the mid's move 5 s after the fill, in bps (what the queue model makes of it is said in the note under the markout bars)"
              >
                +5 s
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((fill, i) => (
              <tr key={i}>
                <td className="l text-fg-dim">
                  {deskStamp(fill.t_ms)}
                </td>
                <td
                  className={cx(
                    "l",
                    fill.side === "buy" ? "text-bid" : "text-side-sell",
                  )}
                >
                  {fill.side}
                </td>
                <td className="text-fg-dim">
                  {Number(fill.px.toPrecision(7))}
                </td>
                <td className="text-fg-dim">{fmtWait(fill.wait_ms)}</td>
                <td
                  className="text-fg-faint"
                  title={KIND_TITLE[fill.kind]}
                >
                  {kindWord(fill.kind)}
                </td>
                <td
                  className={cx(toneClass(fill.m5_bps, 0.05))}
                >
                  {fill.m5_bps === null ? "-" : fill.m5_bps.toFixed(1)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {report.fills_total > rows.length && (
        <div className="px-3 py-2 text-read text-fg-faint">
          {fmtCount(report.fills_total - rows.length)} more: the CSV has{" "}
          {report.fills.length < report.fills_total
            ? `the first ${fmtCount(report.fills.length)}`
            : "every fill"}
        </div>
      )}
    </div>
  );
}

/** One figure of the run in numbers: its name, its value, and what it counts in its tooltip. */
function Metric(props: {
  id: string;
  label: string;
  value: ReactNode;
  ink?: string;
  title?: string;
}) {
  return (
    <div className="bv-kv" title={props.title} data-l2-metric={props.id}>
      <span data-l2-metric-title>{props.label}</span>
      <span className={cx("num", props.ink ?? "text-fg")}>{props.value}</span>
    </div>
  );
}

function ResultView(props: {
  results: ReplayResult[];
  shown: number;
  run: RunSettings | null;
  stale: string | null;
}) {
  const { results, shown, run, stale } = props;
  const { report, source } = results[shown];
  const p = report.params;
  const o = report.orders;
  const vsTaker = costVsTaker(
    report.pnl.cost_vs_taker_bps,
    Math.max(o.filled, report.fills_total),
  );
  const sideWord = p.side === "both" ? "both sides" : p.side;
  const m30 = report.markout_30s;
  return (
    <div
      className="flex min-w-0 flex-col gap-1.5"
      data-replay-result
      data-replay-stale={stale ? "" : undefined}
    >
      {stale && (
        <div
          role="status"
          title={stale}
          data-testid="l2lab-stale"
          className="w-fit px-1.5"
        >
          <State tone="wait">{STALE_BADGE}</State>
        </div>
      )}
      <div className="flex flex-col gap-0.5 px-1.5">
          <div
            className="mono truncate text-read text-fg-faint"
            title={source.name}
            data-replay-subject
          >
            {source.market} · {fmtLength(report.to_ms - report.from_ms)} ·{" "}
            {p.strategy === "join" ? "join best" : "Smart Maker"} · {sideWord} ·{" "}
            {fmtUsd(p.size_usd, 0)} · {p.latency_ms} ms
          </div>
          {source.problem && (
            <Notice>
              {source.problem}: the replay covers what could be read.
            </Notice>
          )}
        </div>
      <Figures
        label="The result of the run"
        data={{ "data-replay-tiles": "" }}
        items={[
          {
            label: "Orders filled",
            value: `${o.filled} / ${o.posted}`,
            ink: "lime",
            note: `${fmtPct(o.fill_rate_orders)} of orders`,
            title: `${o.filled} of the ${o.posted} orders posted were filled: ${fmtPct(o.fill_rate_orders)}`,
            id: "filled",
          },
          {
            label: "Usual wait",
            value: report.queue.median_wait_ms == null
              ? "0 fills"
              : fmtWait(report.queue.median_wait_ms),
            note: report.queue.p90_wait_ms != null
              ? `p90 ${fmtWait(report.queue.p90_wait_ms)}`
              : "from resting to the fill",
            title: `The median wait: from the order resting to its fill; net P&L of the run ${fmtPnl(report.pnl.net_usd)} after fees`,
            id: "wait",
          },
          {
            label: "Against market orders",
            value: vsTaker.value,
            ink: vsTaker.ink,
            note: vsTaker.note,
            title: "The cost against a taker: what the fills cost against taking the same size at the best price of the same moment, the exchange's and KERF's fees included, in bps of that taker notional",
            id: "cost",
          },
          {
            label: "After 30 s",
            value: fmtBps(m30.bps),
            ink: inkOf(m30.bps, 0.05),
            note: m30.measured > 0
              ? `${fmtCount(m30.measured)} fills measured`
              : "no fill measured",
            title: "The markout: how the mid moved 30 s after each fill, weighted by size: a minus is adverse selection",
            id: "markout",
          },
        ]}
      />
      <Tape results={results} shown={shown} />
      {results.length > 1 && <Latencies results={results} shown={shown} />}
      <Fold
        id="replay-after"
        title="After each fill"
        summary={`${m30.measured > 0 ? `the price moved ${fmtBps(m30.bps)} in 30 s` : "no fill measured after 30 s"}, net ${fmtPnl(report.pnl.net_usd)}`}
        className="shrink-0"
        bodyClass="gap-3"
      >
          <Curve report={report} />
          <Markout report={report} />
          <div className="mono text-read text-fg-faint" data-replay-queue>
            {report.queue.queue_fills} through the queue ·{" "}
            {report.queue.through_fills} price traded through ·{" "}
            {report.queue.book_through_fills} book moved · median wait{" "}
            {fmtWait(report.queue.median_wait_ms)}
            {` · ${o.shield_retreats} shield retreats`}
          </div>
      </Fold>
      <Fold
        id="replay-fills"
        title="Fills"
        summary={`${fmtCount(report.fills_total)} in the run shown`}
        className="shrink-0"
        flush
      >
        <FillTable report={report} latency={p.latency_ms} />
        {report.fills.length > 0 && (
          <div className="border-t border-line p-3">
              <button
                type="button"
                className="btn btn-sm"
                title="The per-fill table as a CSV file (times in UTC)"
                onClick={() =>
                  downloadText(
                    csvName(report, p.latency_ms),
                    fillsCsv(report),
                    "text/csv",
                  )
                }
              >
                Download CSV
              </button>
          </div>
        )}
      </Fold>
      <Fold
        id="replay-numbers"
        title="The run in numbers"
        summary={`${sideWord} · ${p.latency_ms} ms · ${report.fees.tier} fees · ${o.requotes} requotes`}
        className="shrink-0"
        data={{ "data-replay-metrics": "" }}
      >
        <div className="grid grid-cols-3 gap-x-[22px]">
          <Metric
            id="fills"
            label="Fills"
            value={fmtCount(report.fills_total)}
            title={`${o.filled} of the ${o.posted} orders posted were filled: ${fmtPct(o.fill_rate_orders)}`}
          />
          <Metric
            id="orders"
            label="Orders filled"
            value={fmtPct(o.fill_rate_orders)}
            title="orders with a fill, of the orders the exchange accepted (every re-price makes a new one)"
          />
          <Metric
            id="size"
            label="Size filled"
            value={fmtPct(o.fill_rate_size)}
            title={sizeFilledTitle(o.filled_usd, o.target_usd)}
          />
          <Metric
            id="net"
            label="Net P&L"
            value={fmtPnl(report.pnl.net_usd)}
            ink={toneClass(report.pnl.net_usd)}
            title="the position marked at the last mid, after the exchange's maker fee and KERF's fee"
          />
          <Metric
            id="fees"
            label="Fees"
            value={fmtUsd(report.fees.total_usd, 3)}
            title={`maker ${report.fees.maker_bps.toFixed(2)} bps + KERF ${report.fees.builder_bps.toFixed(2)} bps (${report.fees.tier} tier)`}
          />
          <Metric
            id="drawdown"
            label="Max drawdown"
            value={fmtUsd(report.pnl.max_drawdown_usd)}
            title="the deepest fall of the net result from its best point"
          />
          <Metric
            id="shield"
            label="Shield stepped back"
            value={p.strategy === "join" ? "no shield" : `${fmtCount(o.shield_retreats)} times`}
            title={`times the Anti-Snipe Shield stepped the order back as the book turned against it; it was ${p.anti_snipe ? "on" : "off"}`}
          />
          <Metric
            id="requotes"
            label="Requotes"
            value={fmtCount(o.requotes)}
            title="orders moved to follow the best price"
          />
          <Metric
            id="rejects"
            label="Post-only rejects"
            value={fmtCount(o.post_only_rejects)}
            title="orders refused because they would have crossed on arrival"
          />
          <Metric
            id="races"
            label="Lost cancel races"
            value={fmtCount(o.lost_cancel_races)}
            ink={o.lost_cancel_races > 0 ? "text-ask" : undefined}
            title="a cancel or a modify that reached the exchange after the order had been filled"
          />
        </div>
        <div className="mt-3 flex flex-col gap-1">
      <div
        className="text-read leading-snug text-fg-faint"
        data-testid="l2lab-fill-note"
        title={sizeFilledTitle(o.filled_usd, o.target_usd)}
      >
        {FILL_FOOTNOTE}
      </div>
          {run && (
            <div
              className="mono break-words text-read text-fg-dim"
              title={runWithTitle(run)}
              data-testid="l2lab-runwith"
            >
              {runWithLine(run)}
            </div>
          )}
        </div>
      </Fold>
      {report.notes.map((note, i) => (
        <Notice key={i}>{note}</Notice>
      ))}
      <div className="px-1.5 text-read leading-snug text-fg-faint">
        {HONESTY}
      </div>
    </div>
  );
}

function Result() {
  const replay = replayCell.use();
  const lab = labCell.use();
  const job = replay.job;
  if (!job || job.state !== "done" || job.results.length === 0) {
    return (
      <PagePanel
        title="Result"
        flush
        className="flex-1"
        data={{ "data-replay-empty": "" }}
      >
        <Empty title="No result yet">
          Choose a recording, set the order and press Run replay: the same market
          plays again on this computer.
        </Empty>
      </PagePanel>
    );
  }
  const shown = Math.min(replay.shown, job.results.length - 1);
  // the result belongs to the settings it was run with (kept in the store); the form and the picker only say whether they still match
  const now: ReplayInputs = {
    recording: chosenRecording(lab),
    form: lab.form,
    compare: lab.compare,
  };
  const run = replay.run;
  const stale = run && isStale(run, now) ? staleTitle(run, now) : null;
  return (
    <ResultView
      key={job.id}
      results={job.results}
      shown={shown}
      run={run}
      stale={stale}
    />
  );
}

// ---- the page ----

export function ReplayLabDesk() {
  useDeskZone();
  const lab = labCell.use();
  const on = lab.status?.on === true || lab.status?.finishing === true;
  // while a recording runs its counters are asked for every second
  useEffect(() => {
    if (!on) return;
    const timer = setInterval(() => void refreshStatus(), 1000);
    return () => clearInterval(timer);
  }, [on]);
  // read again each time the page opens: `kerf record` in a terminal, or a file put in the folder, adds one while the desk runs
  useEffect(() => void loadFolder(), []);
  return (
      <ReviewFrame data="replay" className="pg-fit">
        <div className="shrink-0 px-1.5 text-read text-fg-dim" title={MODEL_NOTE_TITLE} data-testid="l2lab-model-note">
          Play a recorded market again and see how your order would have filled.
          <span className="text-fg-faint"> An estimate from the recorded book: nothing is sent anywhere.</span>
        </div>
        <div
          className="grid min-h-0 flex-1 grid-cols-[300px_minmax(0,1fr)] gap-1.5 lg:grid-cols-[380px_minmax(0,1fr)]"
          data-replay-lab-desk
        >
          <div className="flex min-h-0 flex-col gap-1.5">
            <Recorder />
            <Recordings />
          </div>
          <div className="bv-scroll flex min-h-0 min-w-0 flex-col gap-1.5 overflow-auto">
            <ReplayForm />
            <Result />
          </div>
        </div>
      </ReviewFrame>
  );
}
