// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The controls of a Bar Replay on a chart of the dock: the switch that starts it, the row that
// plays it (start, play and pause, one bar on, back to the start, speed, bars loaded, exit), and the
// frame that carries the REPLAY badge and the keys. The account that trades the replayed bars is in
// ReplayPaper.tsx; the state is in src/replaySession.ts.

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { ChartLevel } from "../chart";
import { cx } from "../format";
import { atEnd, fmtUtcStamp, localHint, parseUtcStamp, REPLAY_BARS, REPLAY_SPEEDS, replayKey } from "../replay";
import { armPick, backToStart, endReplayOf, enterReplay, exitReplay, pauseReplay, replayLevels, reloadReplay, setBarCount, setReplaySource, setSpeed, setStartText, startAtTime, stepOne, togglePlay, useReplay, type ReplaySession } from "../replaySession";
import { ImportPanel } from "./ImportPanel";
import type { CandleInterval } from "../types";

/** A neutral segmented switch (graphite, like the dock's own). */
export function Choice<T extends string>(props: { value: T; options: { value: T; label: string; title?: string }[]; onChange: (value: T) => void; label?: string }) {
  return (
    <span className="seg-group seg-group-sm grid-flow-col" role="group" aria-label={props.label}>
      {props.options.map((option) => (
        <button key={option.value} type="button" title={option.title} aria-pressed={props.value === option.value} className={cx("seg px-1.5", props.value === option.value && "seg-on")} onClick={() => props.onChange(option.value)}>
          {option.label}
        </button>
      ))}
    </span>
  );
}

const TOGGLE_TITLE = "Replay: play this market's history bar by bar and trade it on a paper account of its own. Nothing is sent to the exchange. It ends when the chart's market or timeframe changes.";

/** The switch of a chart's replay: on the dock's tools row (one chart) or on each chart's header. */
export function ReplayToggle(props: { slot: number; coin: string; interval: CandleInterval }) {
  const session = useReplay(props.slot);
  const on = session != null;
  return (
    <span className="seg-group seg-group-sm grid-flow-col">
      <button
        type="button"
        aria-pressed={on}
        disabled={!on && !props.coin}
        title={on ? "Exit the replay: the chart goes back to the live market" : TOGGLE_TITLE}
        className={cx("seg px-1.5", on && "seg-on")}
        data-replay-toggle={props.slot}
        onClick={() => (on ? exitReplay(props.slot) : enterReplay(props.slot, props.coin, props.interval))}
      >
        Replay
      </button>
    </span>
  );
}

/**
 * The replay of chart `slot` while it is for the market and timeframe the chart shows; a replay of
 * another market or timeframe ends (the chart has moved on, the bars on it are not its own).
 */
export function useReplaySlot(slot: number | undefined, coin: string, interval: CandleInterval): ReplaySession | null {
  const session = useReplay(slot);
  const stale = session != null && (session.coin !== coin || session.interval !== interval);
  useEffect(() => {
    if (slot != null && stale) endReplayOf(slot, "the chart's market or timeframe changed");
  }, [slot, stale]);
  return session && !stale ? session : null;
}

/** The lines the replaying chart draws, the same array while nothing in them changed. */
export function useReplayLevels(session: ReplaySession | null): ChartLevel[] {
  const previous = useRef<{ key: string; levels: ChartLevel[] }>({ key: "", levels: [] });
  return useMemo(() => {
    const levels = session ? replayLevels(session) : [];
    const key = levels.map((l) => `${l.tone}:${l.px}:${l.label}${l.move ? `:${l.move.kind}:${l.move.oid}:${l.move.entry ?? ""}:${l.move.szi ?? ""}` : ""}`).join("|");
    if (key === previous.current.key) return previous.current.levels;
    previous.current = { key, levels };
    return levels;
  }, [session]);
}

/** What the chart says while it has no candles: the bars are on their way, or could not be had. */
export function replayChartNote(session: ReplaySession): string | undefined {
  if (session.status === "loading") return session.source === "file" ? `reading the bars of ${session.name}…` : `loading ${session.count} bars of ${session.name} from Hyperliquid…`;
  if (session.status === "error") return session.error;
  return undefined;
}

/** The chart of a replay: keys and the badge. It takes the focus when it is clicked, and the desk's order hotkeys stand back while it has it. */
export function ReplayFrame(props: { session: ReplaySession | null; children: ReactNode }) {
  const { session } = props;
  const [focused, setFocused] = useState(false);
  const frame = useRef<HTMLDivElement | null>(null);
  if (!session) return <div className="relative">{props.children}</div>;
  const data = session.data;
  const run = session.run;
  const stamp = data && run ? fmtUtcStamp(data.bars[run.cursor].t) : "";
  const picking = session.pick?.kind === "bar";
  return (
    <div
      ref={frame}
      tabIndex={0}
      role="group"
      className={cx("relative outline-none", focused && "ring-1 ring-ink-600")}
      data-replay-chart={session.slot}
      // the desk's order hotkeys read this mark as a dialog: with the replay in focus none of them fires a live order
      data-overlay={focused || undefined}
      aria-label="Replay chart: Space plays and pauses, the right arrow goes one bar on"
      onMouseDownCapture={() => frame.current?.focus({ preventScroll: true })}
      onFocus={() => setFocused(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocused(false);
      }}
      onKeyDown={(event) => {
        const key = replayKey({ key: event.key, ctrlKey: event.ctrlKey, metaKey: event.metaKey, altKey: event.altKey, shiftKey: event.shiftKey, targetTag: (event.target as HTMLElement).tagName });
        if (!key) return;
        event.preventDefault();
        event.stopPropagation();
        if (key === "toggle") togglePlay(session.slot);
        else stepOne(session.slot);
      }}
    >
      {props.children}
      <div className="num pointer-events-none absolute right-[72px] top-0.5 z-[3] flex items-center gap-1.5 rounded-[2px] border border-amber/60 bg-ink-850/90 px-1.5 text-read font-semibold leading-[16px] text-amber" data-replay-badge>
        <span className="uppercase tracking-[0.1em]">Replay</span>
        {stamp && <span>{stamp} UTC</span>}
        {picking && <span className="uppercase">· pick a start bar</span>}
      </div>
    </div>
  );
}

const stepButton = "btn btn-sm px-1.5";

/** The row that plays a replay. */
export function ReplayBar(props: { session: ReplaySession }) {
  const { session } = props;
  const { slot } = session;
  const data = session.data;
  const run = session.run;
  const ready = session.status === "ready" && data != null && run != null;
  const last = ready && atEnd(data, run);
  // a replay does not play on while no one can see it (another tab, another layout)
  useEffect(() => () => pauseReplay(slot), [slot]);
  // Esc lets go of a choice waiting for a click on the chart
  const picking = session.pick != null;
  useEffect(() => {
    if (!picking) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      armPick(slot, null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [picking, slot]);
  const typed = parseUtcStamp(session.startText);
  const hint = typed != null ? localHint(typed) : run && data ? localHint(data.bars[run.cursor].t) : "";
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-2 pb-1 text-read" data-replay-bar={slot}>
      <span className="chip border-amber/60 bg-amber/10 text-amber" title="This chart shows the market's history up to the cursor. Orders go to the Replay Paper account, never to the exchange.">
        Replay
      </span>
      <span className="flex items-center gap-1.5">
        <span className="label">Bars</span>
        <Choice label="Bars loaded" value={String(session.count)} onChange={(value) => setBarCount(slot, Number(value))} options={REPLAY_BARS.map((n) => ({ value: String(n), label: String(n), title: `load the last ${n} bars (the cursor keeps its moment where the new bars cover it, the paper account starts over)` }))} />
      </span>
      <ImportPanel inline source={session.source} onSource={(source) => setReplaySource(slot, source, session.dataset)} dataset={session.dataset} onDataset={(id) => setReplaySource(slot, "file", id)} busy={session.status === "loading"} marketLabel={session.name} />
      {session.status === "loading" && <span className="text-fg-faint">{session.source === "file" ? "reading the bars of the file…" : "loading the bars from Hyperliquid…"}</span>}
      {session.status === "error" && (
        <span className="flex items-center gap-1.5">
          <span className="text-ask" data-replay-error>
            {session.error}
          </span>
          <button type="button" className={stepButton} onClick={() => reloadReplay(slot)}>
            Retry
          </button>
        </span>
      )}
      {ready && (
        <>
          <span className="flex flex-wrap items-center gap-1.5">
            <span className="label">Start</span>
            <button type="button" aria-pressed={session.pick?.kind === "bar"} className={cx(stepButton, session.pick?.kind === "bar" && "btn-strong")} title="Then click a bar on the chart: the replay starts from it (Esc or a right-click lets go)" onClick={() => armPick(slot, { kind: "bar" })}>
              Pick bar
            </button>
            <input
              className="field field-sm w-[132px] px-1.5 text-read"
              aria-label="Replay start, UTC"
              placeholder="2026-11-28 14:30"
              value={session.startText}
              onChange={(event) => setStartText(slot, event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") startAtTime(slot);
              }}
            />
            <span className="label" title="The time is read as UTC, the exchange's own clock.">
              UTC
            </span>
            <button type="button" className={stepButton} onClick={() => startAtTime(slot)} title="Start from the bar this time falls in">
              Go
            </button>
            {hint && <span className="text-fg-faint">{hint}</span>}
          </span>
          <span className="flex items-center gap-1.5">
            <button type="button" className={cx(stepButton, "btn-strong min-w-[52px]")} disabled={last || session.pick != null} onClick={() => togglePlay(slot)} title="Play the bars one after the other (Space while the chart has the focus)">
              {session.playing ? "Pause" : "Play"}
            </button>
            <button type="button" className={stepButton} disabled={last} onClick={() => stepOne(slot)} title="One bar on (the right arrow while the chart has the focus)">
              +1 bar
            </button>
            <button type="button" className={stepButton} onClick={() => backToStart(slot)} title="The cursor goes back to the start and the paper account starts over">
              Back to start
            </button>
          </span>
          <span className="flex items-center gap-1.5">
            <span className="label">Speed</span>
            <Choice label="Bars a second" value={String(session.speed)} onChange={(value) => setSpeed(slot, Number(value))} options={REPLAY_SPEEDS.map((n) => ({ value: String(n), label: `${n}x`, title: `${n} ${n === 1 ? "bar" : "bars"} a second` }))} />
          </span>
          <span className="num whitespace-nowrap text-fg-faint" data-replay-cursor>
            bar {run.cursor + 1} of {data.bars.length}
            {last ? " · end of the history" : ""}
          </span>
        </>
      )}
      <button type="button" className="btn btn-sm ml-auto px-1.5" onClick={() => exitReplay(slot)} title="Back to the live market">
        Exit replay
      </button>
      {session.startError && (
        <span className="basis-full text-ask" data-replay-start-error>
          {session.startError}
        </span>
      )}
      {session.pick && (
        <span className="basis-full text-amber" data-replay-pick-hint>
          {session.pick.kind === "bar" ? "Click the bar to start from: the whole history is shown meanwhile. Esc or a right-click lets go." : "Click the chart at the price for the field. Esc or a right-click lets go."}
        </span>
      )}
    </div>
  );
}
