// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The L2 Replay Lab in SCRIPTS / BACKTEST: record the real book and tape of a market, then replay
// the desk's own limit-order settings on that tape - queue position, latency, fees - and read what
// they would have got. Closed by default: nothing of it is on the default screen.

import { useEffect, useRef } from "react";
import { downloadText } from "../download";
import { cx } from "../format";
import {
  FILL_FOOTNOTE,
  HONESTY,
  KIND_TITLE,
  STALE_BADGE,
  compareRows,
  csvName,
  curveShape,
  fillsCsv,
  fmtBps,
  fmtBytes,
  fmtCount,
  fmtLength,
  fmtPct,
  fmtPnl,
  fmtStamp,
  fmtUsd,
  fmtWait,
  folderShare,
  isStale,
  kindWord,
  markoutBars,
  modelNote,
  parseReplayForm,
  recordLine,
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
} from "../replayLab";
import { cancelReplay, chosenRecording, deleteRecording, labCell, loadFolder, openRecordingsFolder, refreshStatus, replayCell, runReplay, selectRecording, setForm, setOpen, showResult, startRecording, stopRecording, COMPARE_WORDS } from "../replayLabStore";
import { useStore } from "../store";
import { toast } from "../toast";
import { MiniSeg } from "./ChartDock";
import { ActionButton, ConfirmButton, EmptyState, ErrorLine, Toggle } from "./ui";
import { Arrow } from "./Rows";

const FILL_ROWS = 8;

// The honest caveat of the lab, in two places: the header and the markout bars. What the replay knows is the book's size at each
// price level and the public trades, not the orders one by one (L3), so the place in a queue is an estimate, not FIFO matching.
// The note under the markout bars is the one of the queue model the RESULT was run with (replayLab.ts `modelNote`): only the pure
// fill-through queue (Pess.) may call the adverse selection shown an upper bound; Prop. and Opt. say it may be higher than shown.
const MODEL_NOTE = "L2 approximation - not L3 FIFO matching";
export const MODEL_NOTE_TITLE =
  "The replay has the recorded book (the size at each price level) and the public trades, not the orders one by one (L3). Your place in a queue is estimated from the size shown, so this is an L2 approximation, not FIFO matching of real orders. Pess. is the pure fill-through model (its adverse selection is an upper bound); Prop. and Opt. estimate the queue position and the real adverse selection may be higher than shown. Opt. is for comparison only.";

function fail(message: string) {
  if (message) toast(message, "error", "Replay");
}

function Num(props: { label: string; title: string; value: string; onChange: (value: string) => void; suffix?: string; invalid?: boolean; disabled?: boolean; id: string }) {
  return (
    <label className={cx("block", props.disabled && "opacity-50")} title={props.title}>
      <span className="label">{props.label}</span>
      <div className="relative">
        <input
          className={cx("field field-sm px-1.5 text-read", props.suffix && "pr-8", props.invalid && "field-bad")}
          type="number"
          inputMode="decimal"
          step="any"
          value={props.value}
          disabled={props.disabled}
          aria-invalid={props.invalid || undefined}
          data-l2-field={props.id}
          onChange={(event) => props.onChange(event.target.value)}
        />
        {props.suffix && <span className="pointer-events-none absolute right-1.5 top-1/2 -translate-y-1/2 text-caption uppercase tracking-wider text-fg-faint">{props.suffix}</span>}
      </div>
    </label>
  );
}

// ---- recording ----

function RecordBlock() {
  const lab = labCell.use();
  const coin = useStore((s) => s.state?.selected.coin ?? "");
  const status = lab.status;
  const on = status?.on === true;
  const folder = lab.folder;
  return (
    <div className="space-y-1" data-l2-record>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="label">Record</span>
        <span className="num truncate text-read text-fg" title="the market the desk follows: the one on the chart" data-l2-market>
          {on ? status?.coin : coin || "-"}
        </span>
        {!on && (
          <label className="flex items-center gap-1" title={`how long to record, 1 to ${folder?.max_minutes ?? 240} minutes: the recording ends by itself then`}>
            <input
              className="field field-sm w-14 px-1.5 text-read"
              type="number"
              inputMode="numeric"
              value={lab.minutes}
              data-l2-field="minutes"
              aria-label="Minutes to record"
              onChange={(event) => labCell.set({ ...labCell.get(), minutes: event.target.value })}
            />
            <span className="text-caption uppercase tracking-wider text-fg-faint">min</span>
          </label>
        )}
        {on ? (
          <ActionButton className="btn btn-sm px-2 text-read" onClick={stopRecording} onError={fail} title="End the recording now: what was recorded is kept">
            Stop
          </ActionButton>
        ) : (
          <ActionButton className="btn-sm btn-strong px-2 text-read" onClick={startRecording} onError={fail} busyLabel="Starting…" title="Record every update of this market's order book and every trade into a file next to the desk's config">
            Record L2
          </ActionButton>
        )}
        {status?.finishing && <span className="text-read text-fg-faint">finishing the file…</span>}
      </div>
      {on && status && (
        <div className="num flex flex-wrap gap-x-3 text-read text-fg-dim" data-l2-live>
          <span className="text-fg" title="recorded of the most it records">
            {recordLine(status)}
          </span>
          <span>{fmtCount(status.books)} books</span>
          <span>{fmtCount(status.trades)} trades</span>
          {status.reference > 0 && <span>{fmtCount(status.reference)} quotes</span>}
          <span>{fmtBytes(status.bytes)}</span>
          <span className={cx(status.dropped > 0 && "text-amber")} title="records the recorder could not keep (its queue was full): the file says where it has holes">
            {fmtCount(status.dropped)} dropped
          </span>
        </div>
      )}
      {!on && status?.last && !status.finishing && <div className="text-read text-fg-faint">{status.last}</div>}
      {status?.error && <ErrorLine message={status.error} />}
      {folder && (
        <div className="text-read text-fg-faint" data-l2-caps>
          Every book update and trade, not one a second. Ends by itself at the minutes set (up to {folder.max_minutes}) or {fmtBytes(folder.max_recording_bytes)}; the folder may hold {fmtBytes(folder.folder_cap_bytes)}.
          {!folder.reference_feeds && " Binance quotes are recorded only while Reference Feeds are on (Setup)."}
        </div>
      )}
    </div>
  );
}

// ---- the recordings ----

function RecordingRow(props: { info: RecordingInfo; chosen: boolean }) {
  const { info } = props;
  const warning = recordingWarning(info);
  return (
    <div className={cx("border-t border-line/60 px-1.5 py-1 first:border-t-0", props.chosen && "bg-elevated shadow-[inset_2px_0_0_rgb(var(--k-accent))]")} data-l2-recording={info.name} data-chosen={props.chosen || undefined}>
      <div className="flex items-center gap-1.5">
        <button type="button" className="flex min-w-0 flex-1 items-center gap-1.5 text-left" aria-pressed={props.chosen} title={`${info.name}: replay this recording`} onClick={() => selectRecording(info.name)}>
          <span className={cx("h-1.5 w-1.5 shrink-0 rounded-full border border-fg-faint", props.chosen && "bg-fg")} aria-hidden="true" />
          <span className="num truncate text-read text-fg">{recordingLabel(info)}</span>
          <span className="num shrink-0 text-read text-fg-dim">{info.active ? "recording" : fmtLength(info.duration_ms)}</span>
          <span className="num shrink-0 text-read text-fg-faint">{fmtBytes(info.bytes)}</span>
        </button>
        {info.sample ? (
          <span className="shrink-0 px-1.5 text-read text-fg-dim" title="Half an hour of the real book that comes with KERF, to try Replay on. It takes no room in your folder." data-l2-sample>
            Sample
          </span>
        ) : (
          <ConfirmButton
            className="btn-sm shrink-0 px-1.5 text-read"
            confirmLabel="Sure?"
            disabled={info.active}
            title={info.active ? "still being written: stop it first" : `Delete ${info.name} (its file is removed)`}
            onConfirm={() => deleteRecording(info.name)}
            onError={fail}
          >
            Delete
          </ConfirmButton>
        )}
      </div>
      <div className="num pl-3 text-read text-fg-faint">
        {fmtCount(info.books)} books · {fmtCount(info.trades)} trades{info.reference > 0 ? ` · ${fmtCount(info.reference)} quotes` : ""} · {info.network}
        {info.dropped > 0 && <span className="text-amber"> · {fmtCount(info.dropped)} dropped</span>}
      </div>
      {warning && !info.active && (
        <div className="pl-3 text-read text-amber" title={warning}>
          {warning}
        </div>
      )}
    </div>
  );
}

function RecordingsList() {
  const lab = labCell.use();
  const folder = lab.folder;
  const chosen = chosenRecording(lab);
  return (
    <div className="space-y-1" data-l2-recordings>
      <div className="flex items-center gap-2">
        <span className="label">Recordings</span>
        {folder && (
          <span className="num truncate text-read text-fg-faint" title={`${fmtBytes(folder.folder_bytes)} of the ${fmtBytes(folder.folder_cap_bytes)} the folder may hold: a new recording is refused, never an old one deleted`}>
            {fmtBytes(folder.folder_bytes)} of {fmtBytes(folder.folder_cap_bytes)}
            {folderShare(folder) >= 0.9 ? " (nearly full)" : ""}
          </span>
        )}
        <button type="button" className="btn btn-sm ml-auto px-1.5 text-read" title={folder ? `Show ${folder.dir} in the file manager` : "Show the folder of recordings"} onClick={() => void openRecordingsFolder().catch((e: Error) => fail(e.message))}>
          Open folder
        </button>
      </div>
      {lab.folderError && <ErrorLine message={lab.folderError} />}
      {folder && folder.recordings.length === 0 && (
        <div className="rounded-ctl border border-line" data-l2-no-recordings>
          <EmptyState
            className="!h-auto !min-h-0 py-3"
            name="l2-recordings"
            title="No recording loaded"
            hint={
              <>
                Press Record L2 above, or run <span className="num">kerf record --coin BTC --minutes 30</span> in a terminal.
              </>
            }
          />
        </div>
      )}
      {folder && folder.recordings.length > 0 && (
        <div className="max-h-[132px] overflow-y-auto rounded-ctl border border-line">
          {folder.recordings.map((info) => (
            <RecordingRow key={info.name} info={info} chosen={chosen === info.name} />
          ))}
        </div>
      )}
    </div>
  );
}

// ---- the form ----

function ReplayFormBlock() {
  const lab = labCell.use();
  const replay = replayCell.use();
  const form = lab.form;
  const problem = parseReplayForm(form);
  const bad = (word: string) => !problem.ok && problem.error.includes(word);
  const chosen = chosenRecording(lab);
  const joining = form.strategy === "join";
  const blocked = !chosen ? "Nothing to replay: record a market first." : !problem.ok ? problem.error : null;
  const job = replay.job;
  const running = replay.busy || job?.state === "running";
  return (
    <div className="space-y-1.5" data-l2-form>
      <span className="label">Replay</span>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <MiniSeg<ReplayStrategy>
          value={form.strategy}
          onChange={(strategy) => setForm({ strategy })}
          options={[
            { value: "smart_maker", label: "Smart Maker", title: "the desk's own Smart Maker, with the settings below" },
            { value: "join", label: "Join best", title: "the reference: a plain post-only order at the best bid / ask, moved when it moves" },
          ]}
        />
        <MiniSeg<ReplaySide>
          value={form.side}
          onChange={(side) => setForm({ side })}
          options={[
            { value: "buy", label: "Buy" },
            { value: "sell", label: "Sell" },
            { value: "both", label: "Both", title: "one order each side: a symmetric maker" },
          ]}
        />
      </div>
      <div className="grid grid-cols-3 gap-x-2">
        <Num id="size" label="Size" title="the size of one order in USD; when it is filled the next one starts, so a tape gives many fills" value={form.size} onChange={(size) => setForm({ size })} suffix="$" invalid={bad("size")} />
        <Num id="offset" label="Offset" title={joining ? "the reference always joins the best price" : "ticks behind the best price: 0 joins it, negative steps in front of the queue"} value={form.offset} onChange={(offset) => setForm({ offset })} suffix="ticks" invalid={bad("offset")} disabled={joining} />
        <Num id="latency" label="Latency" title="one way, from the decision to the exchange; answers and fills come back as late. A cancel can lose the race to a fill" value={form.latency} onChange={(latency) => setForm({ latency })} suffix="ms" invalid={bad("latency")} />
      </div>
      <div className="grid grid-cols-2 items-start gap-x-3 gap-y-1">
        <Toggle checked={form.shield && !joining} disabled={joining} onChange={(shield) => setForm({ shield })} label="Anti-snipe shield" size="setup" title={joining ? "the reference has no shield" : "the Smart Maker's shield steps back when the book turns against the order"} />
        <Toggle checked={lab.compare} onChange={(compare) => labCell.set({ ...labCell.get(), compare })} label={`Compare ${COMPARE_WORDS} ms`} size="setup" title="run the same tape three times, at a latency of 0, 50 and 200 ms, and show them side by side" />
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1" data-l2-more>
        <span className="flex items-center gap-1.5" title="where size that leaves a level without a trade is taken from: ahead of your order, behind it, or in proportion (the default; the optimistic one is for comparison only)">
          <span className="label">Queue</span>
          <MiniSeg<QueueModel>
            value={form.model}
            onChange={(model) => setForm({ model })}
            options={[
              { value: "proportional", label: "Prop.", title: "cancellations are split between the size ahead of you and behind you in proportion" },
              { value: "pessimistic", label: "Pess.", title: "cancellations are all behind you: your place never improves" },
              { value: "optimistic", label: "Opt.", title: "cancellations are all ahead of you: your place improves as much as it can (for comparison, not for a decision)" },
            ]}
          />
        </span>
        <span className="flex items-center gap-1.5" title="the account's volume tier sets KERF's builder fee: 0.5, 0.2 or 0.1 bps">
          <span className="label">Fee</span>
          <MiniSeg<FeeTierName>
            value={form.tier}
            onChange={(tier) => setForm({ tier })}
            options={[
              { value: "standard", label: "Std", title: "under $25M of 14-day volume: 0.5 bps" },
              { value: "pro", label: "Pro", title: "$25M and over: 0.2 bps (none with KERF's referral code)" },
              { value: "desk", label: "Desk", title: "$100M and over: 0.1 bps (none with KERF's referral code)" },
            ]}
          />
        </span>
      </div>
      <div className="flex items-center gap-2">
        {running ? (
          <>
            <span className="num text-read text-fg-dim" data-l2-progress>
              replaying {job ? `${Math.round(job.progress * 100)}%` : "…"}
            </span>
            <span className="h-1 flex-1 overflow-hidden rounded-full bg-ink-800" aria-hidden="true">
              <span className="block h-full bg-fg-dim" style={{ width: `${Math.round((job?.progress ?? 0) * 100)}%` }} />
            </span>
            <ActionButton className="btn btn-sm px-2 text-read" onClick={cancelReplay} onError={fail}>
              Cancel
            </ActionButton>
          </>
        ) : (
          <ActionButton className="btn-sm btn-strong px-2 text-read" blocked={blocked} onClick={runReplay} onError={fail} title="Replay these settings on the chosen recording: on a worker, nothing is sent anywhere">
            Run replay
          </ActionButton>
        )}
        {!running && chosen && <span className="num min-w-0 truncate text-read text-fg-faint">on {chosen}</span>}
      </div>
      {replay.error && <ErrorLine message={replay.error} />}
      {replay.job?.state === "cancelled" && <div className="text-read text-fg-faint">The replay was cancelled.</div>}
    </div>
  );
}

// ---- the result ----

function Cell(props: { id: string; label: string; value: string; tone?: "bid" | "ask"; title?: string }) {
  return (
    // the hairline between two cells is each cell's own outline: a row that is not full leaves no lighter block behind
    <div className="bg-ink-900 px-2 py-1.5 outline outline-1 outline-line" title={props.title} data-l2-metric={props.id}>
      <div className="whitespace-nowrap text-read text-fg-faint" data-l2-metric-title>
        {props.label}
      </div>
      <div className={cx("num truncate text-read", props.tone === "bid" ? "text-bid" : props.tone === "ask" ? "text-ask" : "text-fg-strong")}>{props.value}</div>
    </div>
  );
}

const tone = (value: number | null | undefined): "bid" | "ask" | undefined => (value === null || value === undefined || value === 0 ? undefined : value > 0 ? "bid" : "ask");

function Curve(props: { report: ReplayReport }) {
  const shape = curveShape(props.report.curve, 320, 70);
  if (!shape) return <div className="text-read text-fg-faint">The curve needs two points.</div>;
  return (
    <svg viewBox="0 0 320 70" className="h-[70px] w-full rounded-ctl border border-line bg-ink-900" role="img" aria-label={`Net result over the recording, ending at ${fmtPnl(shape.last)}`} data-replay-curve preserveAspectRatio="none">
      {shape.zeroY !== null && <line x1="0" x2="320" y1={shape.zeroY} y2={shape.zeroY} className="stroke-line" strokeDasharray="3 3" />}
      <path d={shape.path} fill="none" className={shape.last >= 0 ? "stroke-bid" : "stroke-ask"} strokeWidth="1.4" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

function Markout(props: { report: ReplayReport }) {
  const bars = markoutBars(props.report);
  // the model the result was run with, from its own report: not the queue control, which may have been changed since
  const note = modelNote(props.report.params.cancel_model);
  return (
    <div className="space-y-0.5" data-replay-markout title="how the mid moved after each fill, weighted by size: right of the middle the price moved your way, left it moved against you (adverse selection)">
      {bars.map((bar) => (
        <div key={bar.key} className="grid grid-cols-[34px_1fr_auto] items-center gap-1.5 text-read" data-markout={bar.key}>
          <span className="label">{bar.label}</span>
          <span className="relative h-2 rounded-sm bg-ink-900">
            <span className="absolute inset-y-0 left-1/2 w-px bg-line" aria-hidden="true" />
            {bar.bps !== null && (
              <span
                className={cx("absolute inset-y-0.5 rounded-sm", bar.fraction >= 0 ? "bg-bid/70" : "bg-ask/70")}
                style={bar.fraction >= 0 ? { left: "50%", width: `${Math.abs(bar.fraction) * 50}%` } : { right: "50%", width: `${Math.abs(bar.fraction) * 50}%` }}
              />
            )}
          </span>
          <span className={cx("num", tone(bar.bps) === "bid" ? "text-bid" : tone(bar.bps) === "ask" ? "text-ask" : "text-fg-dim")}>
            {fmtBps(bar.bps)} · {fmtPnl(bar.usd)}
          </span>
        </div>
      ))}
      <div className="text-read text-fg-faint" data-testid="l2lab-markout-note" data-queue-model={note.tag} title={note.title}>
        {note.text}
      </div>
    </div>
  );
}

function FillTable(props: { report: ReplayReport; latency: number }) {
  const { report } = props;
  if (report.fills.length === 0) return null;
  const rows = report.fills.slice(0, FILL_ROWS);
  return (
    <div data-replay-fills>
      <div className="flex items-center justify-between pb-0.5">
        <span className="label">Fills ({fmtCount(report.fills_total)})</span>
        <button type="button" className="btn btn-sm px-1.5 text-read" title="The per-fill table as a CSV file (times in UTC)" onClick={() => downloadText(csvName(report, props.latency), fillsCsv(report), "text/csv")}>
          Download CSV
        </button>
      </div>
      <table className="num w-full text-read">
        <thead className="text-fg-faint">
          <tr>
            <th className="text-left font-normal">time</th>
            <th className="text-left font-normal">side</th>
            <th className="text-right font-normal">px</th>
            <th className="text-right font-normal">wait</th>
            <th className="text-right font-normal">how</th>
            <th className="text-right font-normal" title="the mid's move 5 s after the fill, in bps (what the queue model makes of it is said in the note under the markout bars)">
              +5 s
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((fill, i) => (
            <tr key={i} className="border-t border-line/60">
              <td className="text-fg-dim">{fmtStamp(fill.t_ms)}</td>
              <td className={fill.side === "buy" ? "text-bid" : "text-ask"}>{fill.side}</td>
              <td className="text-right text-fg-dim">{Number(fill.px.toPrecision(7))}</td>
              <td className="text-right text-fg-dim">{fmtWait(fill.wait_ms)}</td>
              <td className="text-right text-fg-faint" title={KIND_TITLE[fill.kind]}>
                {kindWord(fill.kind)}
              </td>
              <td className={cx("text-right", tone(fill.m5_bps) === "bid" ? "text-bid" : tone(fill.m5_bps) === "ask" ? "text-ask" : "text-fg-dim")}>{fill.m5_bps === null ? "-" : fill.m5_bps.toFixed(1)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {report.fills_total > rows.length && <div className="pt-0.5 text-read text-fg-faint">{fmtCount(report.fills_total - rows.length)} more: the CSV has {report.fills.length < report.fills_total ? `the first ${fmtCount(report.fills.length)}` : "every fill"}</div>}
    </div>
  );
}

function Compare(props: { results: ReplayResult[]; shown: number }) {
  const rows = compareRows(props.results);
  return (
    <div data-replay-compare>
      <div className="label pb-0.5">Latency compared (one way)</div>
      <table className="num w-full text-read">
        <thead className="text-fg-faint">
          <tr>
            <th className="text-left font-normal">latency</th>
            <th className="text-right font-normal">fills</th>
            <th className="text-right font-normal" title="size filled: a share of the size of the orders started (see the note under the numbers)">size</th>
            <th className="text-right font-normal">net</th>
            <th className="text-right font-normal" title="the mid's move 5 s after the fills, in bps (what the queue model makes of it is said in the note under the markout bars)">
              +5 s
            </th>
            <th className="text-right font-normal">lost</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row, i) => (
            <tr key={row.latency_ms} className={cx("cursor-pointer border-t border-line/60", i === props.shown && "bg-ink-750")} onClick={() => showResult(i)} data-compare-row={row.latency_ms}>
              <td className="text-fg">{row.latency_ms} ms</td>
              <td className="text-right text-fg-dim">{fmtCount(row.fills)}</td>
              <td className="text-right text-fg-dim">{fmtPct(row.fill_rate_size)}</td>
              <td className={cx("text-right", tone(row.net_usd) === "bid" ? "text-bid" : tone(row.net_usd) === "ask" ? "text-ask" : "text-fg-dim")}>{fmtPnl(row.net_usd)}</td>
              <td className={cx("text-right", tone(row.markout_5s_bps) === "bid" ? "text-bid" : tone(row.markout_5s_bps) === "ask" ? "text-ask" : "text-fg-dim")}>{fmtBps(row.markout_5s_bps).replace(" bps", "")}</td>
              <td className="text-right text-fg-dim" title="cancels and modifies that found their order already filled">
                {row.lost_cancel_races}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function ResultCard() {
  const replay = replayCell.use();
  const lab = labCell.use();
  const job = replay.job;
  if (!job || job.state !== "done" || job.results.length === 0) return null;
  const result = job.results[Math.min(replay.shown, job.results.length - 1)];
  const { report, source } = result;
  const p = report.params;
  const o = report.orders;
  const sideWord = p.side === "both" ? "both sides" : p.side;
  // the result belongs to the settings it was run with (kept in the store); the form and the picker only say whether they still match
  const now: ReplayInputs = { recording: chosenRecording(lab), form: lab.form, compare: lab.compare };
  const run = replay.run;
  const stale = run && isStale(run, now) ? staleTitle(run, now) : null;
  return <ResultBody key={job.id} jobId={job.id} subject={source} report={report} results={job.results} shown={Math.min(replay.shown, job.results.length - 1)} p={p} o={o} sideWord={sideWord} run={run} stale={stale} />;
}

/** The result of a replay. When a replay has just finished the card is scrolled into view, so the form and its numbers are not a scroll apart. */
function ResultBody(props: { jobId: number; subject: ReplayResult["source"]; report: ReplayReport; results: ReplayResult[]; shown: number; p: ReplayReport["params"]; o: ReplayReport["orders"]; sideWord: string; run: RunSettings | null; stale: string | null }) {
  const { report, subject: source, p, o, sideWord, run, stale } = props;
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // "nearest": a card that is on screen already does not move; one below the fold comes up just far enough
    root.current?.scrollIntoView?.({ block: "nearest" });
  }, [props.jobId]);
  const job = { results: props.results };
  const replay = { shown: props.shown };
  const writing = labCell.use().folder?.recordings.some((info) => info.name === source.name && info.active) === true;
  return (
    <div ref={root} className="space-y-2" data-replay-result data-replay-stale={stale ? "" : undefined}>
      {stale && (
        <div className="rounded-ctl border border-amber/60 bg-amber/10 px-2 py-1 text-read font-medium text-amber" role="status" title={stale} data-testid="l2lab-stale">
          {STALE_BADGE}
        </div>
      )}
      {run && (
        <div className="num break-words text-read text-fg-dim" title={runWithTitle(run)} data-testid="l2lab-runwith">
          {runWithLine(run)}
        </div>
      )}
      <div className="num truncate text-read text-fg-faint" title={source.name} data-replay-subject>
        {source.market} · {fmtLength(report.to_ms - report.from_ms)} · {p.strategy === "join" ? "join best" : "Smart Maker"} · {sideWord} · {fmtUsd(p.size_usd, 0)} · {p.latency_ms} ms
      </div>
      {source.problem &&
        (writing ? (
          <div className="text-read text-fg-dim">Still recording: the replay covers what is written so far.</div>
        ) : (
          <div className="text-read text-amber">{source.problem}: the replay covers what could be read.</div>
        ))}
      {job.results.length > 1 && <Compare results={job.results} shown={Math.min(replay.shown, job.results.length - 1)} />}
      <div className="grid grid-cols-[repeat(auto-fit,minmax(9.5rem,1fr))] gap-px overflow-hidden rounded-ctl inset" data-replay-metrics>
        <Cell id="fills" label="Fills" value={`${fmtCount(report.fills_total)}`} title={`${o.filled} of the ${o.posted} orders posted were filled: ${fmtPct(o.fill_rate_orders)}`} />
        <Cell id="orders" label="Orders filled" value={fmtPct(o.fill_rate_orders)} title="orders with a fill, of the orders the exchange accepted (every re-price makes a new one)" />
        <Cell id="size" label="Size filled" value={fmtPct(o.fill_rate_size)} title={sizeFilledTitle(o.filled_usd, o.target_usd)} />
        <Cell id="net" label="Net P&L" value={fmtPnl(report.pnl.net_usd)} tone={tone(report.pnl.net_usd)} title="the position marked at the last mid, after the exchange's maker fee and KERF's fee" />
        <Cell id="fees" label="Fees" value={fmtUsd(report.fees.total_usd, 3)} title={`maker ${report.fees.maker_bps.toFixed(2)} bps + KERF ${report.fees.builder_bps.toFixed(2)} bps (${report.fees.tier} tier)`} />
        <Cell id="drawdown" label="Max drawdown" value={fmtUsd(report.pnl.max_drawdown_usd)} title="the deepest fall of the net result from its best point" />
        <Cell id="requotes" label="Requotes" value={fmtCount(o.requotes)} title="orders moved to follow the best price" />
        <Cell id="rejects" label="Post-only rejects" value={fmtCount(o.post_only_rejects)} title="orders refused because they would have crossed on arrival" />
        <Cell id="races" label="Lost cancel races" value={fmtCount(o.lost_cancel_races)} tone={o.lost_cancel_races > 0 ? "ask" : undefined} title="a cancel or a modify that reached the exchange after the order had been filled" />
      </div>
      <div className="text-read text-fg-faint" data-testid="l2lab-fill-note" title={sizeFilledTitle(o.filled_usd, o.target_usd)}>
        {FILL_FOOTNOTE}
      </div>
      <Curve report={report} />
      <Markout report={report} />
      <div className="num text-read text-fg-faint" data-replay-queue>
        {report.queue.queue_fills} through the queue · {report.queue.through_fills} price traded through · {report.queue.book_through_fills} book moved · median wait {fmtWait(report.queue.median_wait_ms)}
        {` · ${o.shield_retreats} shield retreats`}
      </div>
      <FillTable report={report} latency={p.latency_ms} />
      {report.notes.map((note, i) => (
        <div key={i} className="text-read text-amber">
          {note}
        </div>
      ))}
      <div className="text-read text-fg-faint">{HONESTY}</div>
    </div>
  );
}

// ---- the block ----

/**
 * `standalone`: the lab is the whole tab (the Experimental / Labs switch is off, so SCRIPTS shows nothing but the Replay Lab): it is open and has
 * no fold to close. Inside the Backtest column of KERF Script it is closed until it is opened.
 */
export function ReplayLab(props: { standalone?: boolean }) {
  const kept = labCell.use();
  // standalone: the lab is always open
  const lab = props.standalone ? { ...kept, open: true } : kept;
  const on = lab.status?.on === true || lab.status?.finishing === true;
  // while a recording runs its counters are asked for every second
  useEffect(() => {
    if (!lab.open || !on) return;
    const timer = setInterval(() => void refreshStatus(), 1000);
    return () => clearInterval(timer);
  }, [lab.open, on]);
  useEffect(() => {
    // read again each time it opens: `kerf record` in a terminal, or a file put in the folder, adds one while the desk runs
    if (lab.open) void loadFolder();
  }, [lab.open]);
  return (
    <section className="rounded-card border border-line-strong bg-elevated desk-fold" data-replay-lab data-replay-lab-standalone={props.standalone ? "" : undefined}>
      {props.standalone ? (
        <div className="flex w-full items-center gap-1.5 px-2 py-1 text-left" data-replay-lab-head>
          <span className="w-3 shrink-0" aria-hidden="true" />
          <span className="text-read font-semibold text-fg-strong">Replay</span>
          <span className="ml-auto min-w-0 truncate text-read text-fg-faint">record the book, replay your settings</span>
        </div>
      ) : (
        <button type="button" aria-expanded={lab.open} className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left hover:bg-ink-750" onClick={() => setOpen(!lab.open)} data-plain-press="the row is the button, its Details at the right is drawn" data-replay-lab-toggle title="Record the real order book and trades of a market, then replay your limit-order settings on that tape">
          <span className="text-read font-semibold text-fg-strong">Replay</span>
          <span className="ml-auto min-w-0 truncate text-read text-fg-faint">record the book, replay your settings</span>
          <span className="btn btn-sm shrink-0" aria-hidden>
            Details
            <Arrow open={lab.open} />
          </span>
        </button>
      )}
      <div className="px-2 pb-1 pl-[1.625rem] text-read text-fg-faint" data-testid="l2lab-model-note" title={MODEL_NOTE_TITLE}>
        {MODEL_NOTE}
      </div>
      {lab.open && (
        <div className="space-y-3 border-t border-line p-2" data-replay-lab-body>
          <RecordBlock />
          <RecordingsList />
          <ReplayFormBlock />
          <ResultCard />
        </div>
      )}
    </section>
  );
}

/** The SCRIPTS tab while the Experimental / Labs switch is off: the L2 Replay Lab alone, on a page of its own. */
export function ReplayLabPage() {
  return (
    <div className="h-full min-h-0 overflow-y-auto p-2" data-replay-lab-page>
      <div className="mx-auto max-w-[920px]">
        <ReplayLab standalone />
      </div>
    </div>
  );
}
