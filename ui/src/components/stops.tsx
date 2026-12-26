// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Exchange-side stops: the "Attach Exchange Stop" fields of the Smart Maker and Ladder forms and
// the badge on a task card. The stop is a reduce-only stop-market trigger order resting on
// Hyperliquid itself, so it keeps protecting the position when KERF is closed.

import { stopWord } from "../stopWord.ts";
import { pressRow } from "../wholeNumber";
import { STOP_PCT_BELOW, tpProblem } from "../stopDraft.ts";
import { cx, fmtTickPx, pxAlone, pxText } from "../format";
import { post, useStore } from "../store";
import { toastError } from "../toast";
import { DEFAULT_LADDER, ladderDetail, ladderProblem, ladderRungs, ladderState, ladderSummary, MAX_RUNGS, nextRow, type RungDraft } from "../tpLadder";
import type { ExchangeStop, ExchangeStopConfig, TpRung } from "../types";
import { NumberInput, Toggle } from "./ui";
import { capFirst } from "./ticket/rules";

export const EXCHANGE_STOP_TOOLTIP = "In Live it rests on Hyperliquid's servers and protects your position even if KERF closes or the internet drops. In Paper it is simulated and works while KERF runs.";

export interface StopDraft {
  on: boolean;
  mode: "pct" | "px";
  stop: string;
  tp: string;
  /** one take-profit for the whole position (`tp`), or a ladder of rungs (`ladder`) */
  tpMode?: "pct" | "ladder";
  ladder?: RungDraft[];
}

export const DEFAULT_STOP: StopDraft = { on: false, mode: "pct", stop: "2", tp: "" };

/** The rungs of a draft in ladder mode: as checked, or as typed when they do not pass (the core then says why). */
function draftRungs(draft: StopDraft, isLong: boolean): TpRung[] {
  const rows = draft.ladder ?? [...DEFAULT_LADDER];
  const rungs = ladderRungs(rows, isLong);
  if (typeof rungs !== "string") return rungs;
  return rows.filter((row) => row.distance.trim() !== "" || row.share.trim() !== "").map((row) => ({ pct: Number(row.distance) || 0, share_pct: Number(row.share) || 0 }));
}

/**
 * What the form sends as `exchange_stop` (null = no stop). `riskStopPct`: Max-risk sizing owns the
 * stop. `isLong`: the side of the position, for the checks of a ladder's rungs.
 */
export function stopConfig(draft: StopDraft, riskStopPct?: number, isLong = true): ExchangeStopConfig | null {
  if (!draft.on) return null;
  const ladder = draft.tpMode === "ladder" ? draftRungs(draft, isLong) : [];
  const take: ExchangeStopConfig = ladder.length > 0 ? { tp_ladder: ladder } : { tp_pct: draft.tpMode !== "ladder" && Number(draft.tp) > 0 ? Number(draft.tp) : undefined };
  if (riskStopPct != null && riskStopPct > 0) return { stop_pct: riskStopPct, ...take };
  const value = Number(draft.stop);
  if (!(value > 0)) return { ...take }; // the core answers "set a stop distance (%) or a stop price"
  return draft.mode === "pct" ? { stop_pct: value, ...take } : { stop_px: value, ...take };
}

/** "Exchange stop 2%" in a toast ("Exchange SL 2%" on the classic desk): the summary already starts with the word ("Stop 2%", "SL @ 44,275"), so it is not said twice. */
export function exchangeStopText(summary: string): string {
  return `${stopWord().exchange} ${summary.replace(/^(SL|Stop)\b\s*/, "")}`;
}

export function stopSummary(draft: StopDraft, riskStopPct?: number): string {
  if (!draft.on) return "off";
  const stop = riskStopPct != null ? `${riskStopPct}%` : draft.mode === "pct" ? `${draft.stop}%` : `@ ${pxText(draft.stop)}`;
  if (draft.tpMode === "ladder") {
    const rungs = ladderRungs(draft.ladder ?? [...DEFAULT_LADDER], true);
    const ladder = typeof rungs === "string" ? "" : ladderSummary(rungs);
    return `${stopWord().sl} ${stop}${ladder ? ` · ${ladder}` : ""}`;
  }
  return `${stopWord().sl} ${stop}${Number(draft.tp) > 0 ? ` · ${stopWord().tp} ${draft.tp}%` : ""}`;
}

/** The ladder rows of the stop fields: a distance and a share per rung, rows added and removed. */
export function LadderRows(props: { rows: RungDraft[]; onChange: (rows: RungDraft[]) => void; isLong: boolean; size?: number; price?: number; szd?: number; compact?: boolean }) {
  const { rows } = props;
  const rungs = ladderRungs(rows, props.isLong);
  // the sizes the core will cut, once the size of the position and a price are known
  const known = props.size != null && props.size > 0 && props.price != null && props.price > 0 && props.szd != null;
  const sized = typeof rungs !== "string" && known ? ladderProblem(rungs, props.isLong, props.price ?? 0, props.size ?? 0, props.szd ?? 0) : null;
  const problem = typeof rungs === "string" ? rungs : sized;
  const used = rows.reduce((sum, row) => sum + (Number(row.share) > 0 ? Number(row.share) : 0), 0);
  const edit = (i: number, patch: Partial<RungDraft>) => props.onChange(rows.map((row, j) => (j === i ? { ...row, ...patch } : row)));
  return (
    <div className={cx("space-y-1", !props.compact && "col-span-2")} data-tp-ladder>
      {rows.map((row, i) => (
        <div key={i} className="grid grid-cols-[14px_minmax(0,1fr)_minmax(0,1fr)_16px] items-center gap-1.5">
          <span className="num text-read text-fg-faint">{i + 1}</span>
          <div title={`rung ${i + 1}: distance of its take-profit from the average entry, in % toward profit`}>
            <NumberInput value={row.distance} onChange={(distance) => edit(i, { distance })} suffix="+%" placeholder="dist" invalid={typeof rungs === "string" && rungs.startsWith(`rung ${i + 1}:`)} />
          </div>
          <div title={`rung ${i + 1}: share of the position it closes; what no rung closes stays under the stop`}>
            <NumberInput value={row.share} onChange={(share) => edit(i, { share })} suffix="% pos" placeholder="share" />
          </div>
          <button type="button" className="text-fg-dim hover:text-ask" title={`Remove rung ${i + 1}`} onClick={() => props.onChange(rows.filter((_, j) => j !== i))}>
            ×
          </button>
        </div>
      ))}
      <div className="flex items-center justify-between gap-2">
        <button type="button" className="btn btn-sm shrink-0 px-1.5 text-read" disabled={rows.length >= MAX_RUNGS} title={rows.length >= MAX_RUNGS ? `at most ${MAX_RUNGS} rungs` : "Add a rung further out"} onClick={() => props.onChange([...rows, nextRow(rows)])}>
          + rung
        </button>
        {problem ? (
          <span className="min-w-0 truncate text-read text-ask" title={problem}>
            {problem}
          </span>
        ) : (
          <span className="num min-w-0 truncate text-read text-fg-faint" title="share of the position the rungs close; the rest stays under the stop">
            {Math.round(used * 100) / 100}% closed by rungs
          </span>
        )}
      </div>
    </div>
  );
}

export function ExchangeStopFields(props: {
  draft: StopDraft;
  onChange: (draft: StopDraft) => void;
  isBuy: boolean;
  /** why a stop cannot be attached right now */
  blocked?: string;
  /** Max-risk sizing is on: the exchange stop uses its stop distance */
  riskStopPct?: number;
  /** the size the task will build and the price it starts at: the ladder warns of a rung too small to rest */
  size?: number;
  price?: number;
  szd?: number;
}) {
  const { draft } = props;
  const ladder = draft.tpMode === "ladder";
  const rows = draft.ladder ?? [...DEFAULT_LADDER];
  const set = (patch: Partial<StopDraft>) => props.onChange({ ...draft, ...patch });
  const on = draft.on && !props.blocked;
  return (
    <div className={cx("rounded-ctl border px-2 py-1.5", on ? "border-ink-600 bg-ink-800" : "border-line bg-ink-900")} title={props.blocked ?? EXCHANGE_STOP_TOOLTIP}>
      <Toggle
        checked={on}
        onChange={(value) => !props.blocked && set({ on: value })}
        label="Attach Exchange Stop"
        // one line in the narrowest form; the whole of it is the switch's tooltip
        hint={props.blocked ? capFirst(props.blocked) : `Stop-market on Hyperliquid, ${props.isBuy ? "below" : "above"} your entry`}
        title={props.blocked ?? `Attach Exchange Stop: a reduce-only stop-market on Hyperliquid, ${props.isBuy ? "below" : "above"} your average entry, from the first fill. ${EXCHANGE_STOP_TOOLTIP}`}
        disabled={!!props.blocked}
      />
      {on && (
        <div className="mt-1.5 grid grid-cols-2 gap-2">
          {props.riskStopPct != null ? (
            <div>
              <div className="label mb-1">Stop</div>
              <div className="num border border-line bg-ink-950 px-2 py-1.5 text-value text-fg" title="Max-risk sizing assumes this stop, so the exchange stop enforces it">
                {props.riskStopPct}% <span className="text-read text-fg-faint">= max risk</span>
              </div>
            </div>
          ) : (
            <div onMouseDown={pressRow}>
              <div className="mb-1 flex items-center justify-between">
                <span className="label">Stop</span>
                <span className="flex border border-line text-caption font-bold uppercase">
                  {(["pct", "px"] as const).map((mode) => (
                    <button
                      key={mode}
                      type="button"
                      onClick={() => set({ mode, stop: mode === draft.mode ? draft.stop : mode === "pct" ? "2" : "" })}
                      className={cx("px-1.5 leading-4", draft.mode === mode ? "bg-ink-700 text-fg-strong" : "bg-ink-900 text-fg-faint hover:text-fg")}
                    >
                      {mode === "pct" ? "%" : "price"}
                    </button>
                  ))}
                </span>
              </div>
              <NumberInput value={draft.stop} onChange={(stop) => set({ stop })} suffix={draft.mode === "pct" ? "%" : "px"} placeholder={draft.mode === "pct" ? "2" : "stop price"} invalid={draft.mode === "pct" && Number(draft.stop) >= STOP_PCT_BELOW} />
            </div>
          )}
          <div onMouseDown={pressRow}>
            <div className="mb-1 flex items-center justify-between">
              {/* short, so the two inputs of the row stay level in the narrowest form */}
              <span className="label" title="Take profit">
                {stopWord().tp}
              </span>
              <span className="flex border border-line text-caption font-bold uppercase">
                {(["pct", "ladder"] as const).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    aria-pressed={(draft.tpMode ?? "pct") === mode}
                    title={mode === "pct" ? "one take-profit that closes the whole position" : `up to ${MAX_RUNGS} take-profits, each closing a share of the position at its own distance from the entry`}
                    onClick={() => set(mode === "ladder" ? { tpMode: mode, ladder: rows } : { tpMode: mode })}
                    className={cx("px-1.5 leading-4", (draft.tpMode ?? "pct") === mode ? "bg-ink-700 text-fg-strong" : "bg-ink-900 text-fg-faint hover:text-fg")}
                  >
                    {mode === "pct" ? "%" : "ladder"}
                  </button>
                ))}
              </span>
            </div>
            {ladder ? (
              <div className="num truncate border border-line bg-ink-950 px-2 py-1.5 text-value text-fg" title="each rung is its own reduce-only take-profit on Hyperliquid; the stop shrinks after each one fills">
                {rows.length} rung{rows.length === 1 ? "" : "s"}
              </div>
            ) : (
              <NumberInput value={draft.tp} onChange={(tp) => set({ tp })} suffix="%" placeholder="off" invalid={tpProblem(draft.tp, props.isBuy) !== null} />
            )}
          </div>
          {ladder && <LadderRows rows={rows} onChange={(next) => set({ ladder: next })} isLong={props.isBuy} size={props.size} price={props.price} szd={props.szd} />}
        </div>
      )}
    </div>
  );
}

const STATUS_TEXT: Record<ExchangeStop["status"], string> = {
  waiting: "EXCHANGE SL · waits for the first fill",
  arming: "EXCHANGE SL · arming",
  armed: "EXCHANGE SL ARMED",
  resizing: "EXCHANGE SL ARMED · resizing",
  rejected: "EXCHANGE SL REJECTED",
  flat: "EXCHANGE SL · position closed",
  disarmed: "EXCHANGE SL · removed",
};

/** The stop attached to a task (by engine id), as a chip with its trigger and a remove button. */
export function StopBadge(props: { engineId: number; szd?: number }) {
  const stop = useStore((s) => s.state?.stops.find((b) => b.engine_id === props.engineId));
  const orders = useStore((s) => s.state?.orders);
  if (!stop) return null;
  const armed = stop.status === "armed" || stop.status === "resizing";
  const slOrder = (orders ?? []).find((o) => o.owner === `stop#${stop.engine_id}` && o.tpsl === "sl");
  const tone =
    stop.status === "rejected"
      ? "border-ask/60 bg-ask/10 text-ask"
      : armed
        ? "border-ink-600 bg-ink-700 text-fg-strong"
        : stop.status === "arming"
          ? "border-line text-fg"
          : "border-line text-fg-dim";
  const px = (value: string | undefined) => (value ? pxAlone(fmtTickPx(Number(value), props.szd ?? 2)) : "");
  return (
    <span className={cx("chip whitespace-nowrap", tone)} title={`${EXCHANGE_STOP_TOOLTIP}${stop.sl?.message ? `\n${stop.sl.message}` : ""}`}>
      {armed && <span className="h-1.5 w-1.5 rounded-full bg-fg-strong" />}
      {stop.status === "arming" && <span className="h-1.5 w-1.5 bg-fg pulse" />}
      {STATUS_TEXT[stop.status].replace("EXCHANGE SL", stopWord().badge)}
      {armed && stop.sl && <span className="num normal-case">@ {px(stop.sl.trigger_px)}</span>}
      {armed && stop.tp && (stop.tp.state === "armed" || stop.tp.state === "placing") && <span className="num normal-case text-bid">{stopWord().tp} {px(stop.tp.trigger_px)}</span>}
      {armed && (stop.tp_ladder?.length ?? 0) > 0 && (
        <span className="num normal-case text-bid" title={ladderDetail(stop.tp_ladder)}>
          {ladderState(stop.tp_ladder)}
        </span>
      )}
      {slOrder && (
        <button
          type="button"
          className="ml-0.5 text-fg-dim hover:text-ask"
          title="Remove the exchange stop (cancels the trigger orders on Hyperliquid)"
          onClick={() => post("/api/orders/cancel", { coin: slOrder.coin, oid: slOrder.oid }).catch((e) => toastError("Exchange stop not removed", e))}
        >
          ×
        </button>
      )}
    </span>
  );
}
