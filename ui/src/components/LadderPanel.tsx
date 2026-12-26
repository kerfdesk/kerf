// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Wick-Catcher / Scaled Ladder: a post-only (or plain limit) grid placed in one request, pulled in
// one request, with an optional reduce-only take-profit on every fill. The two ends of what is
// still on the book are lines on the candle chart: dragging one re-grids the unfilled levels.

import { stopWord } from "../stopWord.ts";
import { placementOfTask } from "../placement";
import { PlacementBadge } from "./PlacementBadge";
import { useEffect, useRef, useState } from "react";
import { formLike, isCount, isOn, isOneOf, isText, stopChecks } from "../formLike";
import { keptValue, startAnew, useKept } from "../kept";
import { explain } from "../errors";
import { cx, fmtAvgPx, fmtBps, fmtDuration, fmtFixed, fmtSignedUsd, fmtSizeUsd, fmtTickPx, fmtUsd, pxText } from "../format";
import { chainText, endNote, ladderBounds, ladderMoveBody, MAX_ORDERS, ORDER_CHOICES, PROFILES, type LadderRow } from "../ladder";
import { MIN_ORDER_USD } from "../order";
import { onSizesAnew, post, priceOf, useStore } from "../store";
import { useSubmitLock } from "../tiltStore";
import { toast } from "../toast";
import type { Ladder, LadderPreview, OrderState, Profile } from "../types";
import type { LevelMove } from "./CandleChart";
import { SizePct } from "./sizing";
import { DEFAULT_STOP, ExchangeStopFields, StopBadge, stopConfig } from "./stops";
import { stopProblem, withoutStopPrice } from "../stopDraft";
import { draftServed } from "../stopServed";
import { ActionButton, ErrorLine, EventFeed, Field, FoldedNotes, NumberInput, PriceInput, SizingSwitch, Toggle } from "./ui";
import { sentence } from "./ticket/rules";
import { TicketAction } from "./ticket/TicketAction";
import { useDesk } from "../deskShell";
import { AdvancedRow, SideSwitch } from "./ticket/TicketControls";
import { sizeServed, useOwnWay, useTicketUsd } from "./ticket/ticketSize";
import { foldedNotes, useCardOpen } from "../taskCards";
import { useVenues, VenueChip } from "./venues";

const STATE_TONE: Record<OrderState, string> = {
  pending: "text-fg-dim",
  resting: "text-fg",
  filled: "text-bid",
  canceled: "text-fg-faint",
  rejected: "text-ask",
};

const PHASE_TONE: Record<Ladder["phase"], string> = {
  placing: "border-line text-fg",
  working: "border-bid/50 text-bid",
  "take-profit": "border-bid/60 text-bid",
  settling: "border-amber/50 text-amber",
  failed: "border-ask/60 text-ask",
  pulled: "border-line text-fg-dim",
  done: "border-bid/60 text-bid",
};

/**
 * Asks the core to re-grid a ladder whose end was dragged on the chart: its unfilled levels are
 * pulled and what is left goes out again between the new bounds. Resolves with the price the line
 * was dropped at (the new grid has its own id once it is up).
 */
export async function moveLadderBounds(move: LevelMove, px: number, from = px): Promise<number> {
  await post<{ id: number; asked: number; moving: boolean }>("/api/ladder/move", ladderMoveBody(move, px, from));
  return px;
}

function usePreview(body: Record<string, unknown> | null) {
  // the grid says which question it answers: until the effect below has run, the one before (of another market, say) is still here
  const [answer, setAnswer] = useState<{ key: string; data: LadderPreview } | null>(null);
  const [error, setError] = useState("");
  const key = body ? JSON.stringify(body) : "";
  useEffect(() => {
    setAnswer(null);
    setError("");
    if (!key) return;
    let alive = true;
    const run = () =>
      post<LadderPreview>("/api/ladder/preview", JSON.parse(key))
        .then((result) => {
          if (alive) {
            setAnswer({ key, data: result });
            setError("");
          }
        })
        .catch((e: Error) => {
          if (alive) {
            setAnswer(null);
            setError(e.message);
          }
        });
    const first = setTimeout(run, 200);
    const timer = setInterval(run, 1500);
    return () => {
      alive = false;
      clearTimeout(first);
      clearInterval(timer);
    };
  }, [key]);
  return { preview: answer?.key === key ? answer.data : null, error };
}

// the desk went to another mode or account: the sizes typed for the one before are gone
onSizesAnew(() => startAnew("ladder.ownTotal", "ladder.riskUsd", "ladder.sizing"));

const isStop = formLike(DEFAULT_STOP, stopChecks(""));

export function LadderForm(props: { coin: string; isBuy: boolean; setIsBuy: (isBuy: boolean) => void; paper: boolean }) {
  const { coin, isBuy } = props;
  const [ownTotal, setOwnTotal] = useKept("ladder.ownTotal", "3000", isText);
  const [total, setTotal] = useTicketUsd(ownTotal, setOwnTotal);
  const lean = useDesk().shell === "modes";
  const [orders, setOrders] = useKept("ladder.orders", 6, isCount);
  const [startBps, setStartBps] = useKept("ladder.startBps", "10", isText);
  const [endBps, setEndBps] = useKept("ladder.endBps", "80", isText);
  const [startText, setStartPx] = useKept("ladder.startPx", "", isText);
  const [endText, setEndPx] = useKept("ladder.endPx", "", isText);
  const [profile, setProfile] = useKept<Profile>("ladder.profile", "exponential", isOneOf<Profile>("flat", "linear", "exponential", "front_loaded"));
  const [skew, setSkew] = useKept("ladder.skew", "3", isText);
  const [limit, setLimit] = useKept("ladder.limit", false, isOn);
  const [tpOn, setTpOn] = useKept("ladder.tpOn", true, isOn);
  const [tpBps, setTpBps] = useKept("ladder.tpBps", "25", isText);
  const [target, setTarget] = useKept<"start" | "end">("ladder.target", "start", isOneOf<"start" | "end">("start", "end"));
  const [stopKept, setStopDraft] = useKept("ladder.stopDraft", DEFAULT_STOP, isStop);
  const [sizing, setSizing] = useKept<"usd" | "risk">("ladder.sizing", "usd", isOneOf<"usd" | "risk">("usd", "risk"));
  const [riskUsd, setRiskUsd] = useKept("ladder.riskUsd", "50", isText);
  const presets = useStore((s) => s.extensions?.presets.ladders);
  const market = useStore((s) => s.marketByCoin.get(coin));
  const riskMode = sizing === "risk";
  // The prices are of the market and side they were set for (`keptFor`). The effect below empties them after the drawing, so for one frame the form of the
  // market that had just come would show and send the prices of the one before (LEDGER, 23.12).
  const [keptFor, setKeptFor] = useKept("ladder.for", "", isText);
  const theirs = keptFor === "" || keptFor === `${coin}|${isBuy}`;
  const startPx = theirs ? startText : "";
  const endPx = theirs ? endText : "";
  const stopDraft = keptFor === "" || keptFor.startsWith(`${coin}|`) ? stopKept : withoutStopPrice(stopKept);
  const stop = stopConfig(stopDraft, undefined, isBuy);

  // a new market or side: the clicked prices no longer apply. (A form drawn anew on the same ones finds them as they were left.)
  const pricesFor = useRef(keptValue<string>("ladder.for"));
  useEffect(() => {
    const at = `${coin}|${isBuy}`;
    // a page that has just come back does not know its market yet
    if (coin === "" || pricesFor.current === at) return;
    const sameCoin = pricesFor.current?.startsWith(`${coin}|`) === true;
    pricesFor.current = at;
    setKeptFor(at);
    setStartPx("");
    setEndPx("");
    setTarget("start");
    // nor does the price of a stop on another market (a distance in percent does)
    if (!sameCoin) setStopDraft(withoutStopPrice);
  }, [coin, isBuy]);

  // A grid sized by its risk is counted by the core again at the press, at the prices of that moment. What the button said as it went down goes with it
  // as the most the grid may come to; the total is looked at every 1.5 s, so the one on the button at the release may be another.
  const saw = useRef<number | undefined>(undefined);

  const stopSet = stop?.stop_pct != null || stop?.stop_px != null;
  const sizeOk = riskMode ? Number(riskUsd) > 0 && stopSet : Number(total) > 0;
  const body =
    coin && sizeOk
      ? {
          coin,
          is_buy: isBuy,
          total_usd: riskMode ? 0 : Number(total),
          risk_usd: riskMode ? Number(riskUsd) : null,
          exchange_stop: riskMode ? stop : undefined,
          orders,
          start_bps: Number(startBps) || 0,
          end_bps: Number(endBps) || 0,
          start_px: Number(startPx) > 0 ? Number(startPx) : null,
          end_px: Number(endPx) > 0 ? Number(endPx) : null,
          profile,
          skew: Number(skew) || 3,
          tp_bps: tpOn && Number(tpBps) > 0 ? Number(tpBps) : null,
          limit,
        }
      : null;
  const { preview, error: previewError } = usePreview(body);
  useOwnWay("ladder", riskMode ? { usd: preview?.risk?.total_usd ?? 0, risk: true, toDollars: () => startAnew("ladder.sizing") } : null);
  const maxUsd = preview && preview.levels.length > 0 ? Math.max(...preview.levels.map((l) => l.usd)) : 0;
  const venues = useVenues(coin, isBuy, preview?.total_usd ?? 0);
  // a hard Tilt Guard lock holds new entries: the button says so
  const submitLock = useSubmitLock({ coin, isBuy });
  // every rung must clear Hyperliquid's minimum on its own
  const totalNumber = Number(total);
  const totalProblem = riskMode
    ? !(Number(riskUsd) > 0)
      ? "enter the dollar risk"
      : !stopDraft.on || !stopSet
        ? `Max Risk sizes the grid from the exchange stop - attach ${stopWord().exchange} below`
        : null
    : !(totalNumber > 0)
      ? "enter a size"
      : totalNumber < orders * MIN_ORDER_USD
        ? `min $${orders * MIN_ORDER_USD} for ${orders} orders ($${MIN_ORDER_USD} each)`
        : null;
  const stopWrong = stopProblem(stopDraft, isBuy, priceOf(coin));
  const applyPreset = (preset: NonNullable<typeof presets>[number]) => {
    if (preset.is_buy != null) props.setIsBuy(preset.is_buy);
    setOrders(preset.orders);
    setStartBps(String(preset.start_bps));
    setEndBps(String(preset.end_bps));
    setStartPx("");
    setEndPx("");
    setProfile(preset.profile);
    if (preset.skew) setSkew(String(preset.skew));
    if (preset.tp_bps != null) {
      setTpOn(preset.tp_bps > 0);
      if (preset.tp_bps > 0) setTpBps(String(preset.tp_bps));
    }
    if (preset.risk_usd) {
      setSizing("risk");
      setRiskUsd(String(preset.risk_usd));
      setStopDraft({ ...stopDraft, on: true });
    } else if (preset.total_usd) {
      setSizing("usd");
      setTotal(String(preset.total_usd));
    }
  };

  return (
    <div className="space-y-2" data-ladder-form={coin}>
      <div className="text-read text-fg-dim" data-form-what>{limit ? "A grid of plain limit orders away from the market" : "A post-only grid away from the market"}, sent as one batch, pulled with one click.</div>
      <SideSwitch isBuy={isBuy} onChange={props.setIsBuy} buy={{ label: "Buy ladder" }} sell={{ label: "Sell ladder" }} />
      {(presets ?? []).length > 0 && (
        <div className="flex flex-wrap gap-1">
          {(presets ?? []).map((preset) => (
            <button
              key={`${preset.module}-${preset.name}`}
              type="button"
              onClick={() => applyPreset(preset)}
              className="num max-w-full truncate border border-dashed border-line px-1.5 py-0.5 text-read font-semibold text-fg-dim transition-colors hover:text-fg"
              title={`${preset.name} - extension preset (${preset.module ?? "local module"}): ${preset.orders} orders ${preset.start_bps}-${preset.end_bps} bps, ${preset.profile.replace("_", "-")}`}
            >
              ⊕ {preset.name}
            </button>
          ))}
        </div>
      )}
      <div className="flex items-center justify-between">
        <span className="label">Sizing</span>
        <SizingSwitch
          value={sizing}
          onChange={(value) => {
            setSizing(value);
            if (value === "risk" && !stopDraft.on) setStopDraft({ ...stopDraft, on: true });
          }}
        />
      </div>
      {riskMode ? (
        <Field label="Max risk" error={totalProblem && !(Number(riskUsd) > 0) ? totalProblem : null}>
          <NumberInput value={riskUsd} onChange={setRiskUsd} suffix="$" invalid={!(Number(riskUsd) > 0)} />
        </Field>
      ) : (
        <Field label="Total size" error={totalProblem}>
          <NumberInput value={total} onChange={setTotal} suffix="USD" invalid={!!totalProblem} />
        </Field>
      )}
      <Field label="Orders" hint={`2 to ${MAX_ORDERS}`}>
        <div className="seg-group seg-group-sm w-full" role="group" aria-label="Number of orders" style={{ gridTemplateColumns: `repeat(${ORDER_CHOICES.length}, minmax(0, 1fr))` }}>
          {ORDER_CHOICES.map((n) => (
            <button key={n} type="button" onClick={() => setOrders(n)} aria-pressed={orders === n} className={cx("seg num px-0 text-read", orders === n && "seg-on")}>
              {n}
            </button>
          ))}
        </div>
      </Field>
      {!riskMode && <SizePct coin={coin} onUsd={(value) => setTotal(String(value))} />}
      <div className="grid grid-cols-2 gap-x-2 gap-y-1.5">
        <Field label="Start offset">
          <NumberInput value={startBps} onChange={setStartBps} suffix="bps" />
        </Field>
        <Field label="End offset">
          <NumberInput value={endBps} onChange={setEndBps} suffix="bps" />
        </Field>
        <div className="col-span-2 -mt-0.5 flex items-baseline justify-between gap-2 text-read text-fg-faint">
          <span>{isBuy ? "Below the best bid" : "Above the best ask"}, or click two prices in the book:</span>
          {(startPx || endPx) && (
            <button type="button" className="shrink-0 text-fg-dim underline hover:text-fg" onClick={() => (setStartPx(""), setEndPx(""), setTarget("start"))}>
              clear
            </button>
          )}
        </div>
        <div className={cx("rounded-ctl", target === "start" && "outline outline-1 outline-fg-faint")}>
          <PriceInput id="ladder-start" coin={coin} label="Ladder start price" value={startPx} onChange={setStartPx} placeholder="start price" claim={target === "start"} onPick={() => setTarget("end")} />
        </div>
        <div className={cx("rounded-ctl", target === "end" && "outline outline-1 outline-fg-faint")}>
          <PriceInput id="ladder-end" coin={coin} label="Ladder end price" value={endPx} onChange={setEndPx} placeholder="end price" claim={target === "end"} onPick={() => setTarget("start")} />
        </div>
      </div>
      <ExchangeStopFields draft={stopDraft} onChange={setStopDraft} isBuy={isBuy} />
      <VenueChip coin={coin} view={venues} />
      <TicketAction
        side={isBuy ? "buy" : "sell"}
        paper={props.paper}
        fees={{ coin, usd: preview?.total_usd ?? null, method: "maker" }}
        form={[body, stop]}
        inlineError
        keepNote
        locked={submitLock !== null}
        lockReason={submitLock?.reason}
        reason={!coin ? "Pick a market first." : totalProblem ? sentence(totalProblem) : stopWrong ? stopWrong : !preview ? sentence(previewError || "Working out the grid…") : null}
        before="One signed request for the whole grid · "
        onPressed={() => {
          saw.current = preview?.risk?.total_usd;
          const over = () => {
            window.removeEventListener("pointerup", over, true);
            window.removeEventListener("pointercancel", over, true);
            // the click comes right after the release, in the same breath
            window.setTimeout(() => (saw.current = undefined), 0);
          };
          window.addEventListener("pointerup", over, true);
          window.addEventListener("pointercancel", over, true);
        }}
        onClick={async () => {
          const most = riskMode ? (saw.current ?? preview?.risk?.total_usd) : undefined;
          const started = await post<{ id: number }>("/api/ladder/start", { ...body, exchange_stop: stop, max_total_usd: most });
          setStopDraft(draftServed(stopDraft));
          sizeServed();
          toast(`Scaled Ladder #${started.id} placed · ${preview?.levels.length ?? orders} ${limit ? "limit" : "post-only"} orders on ${coin}${stop ? ` · ${stopWord().exchange} attached` : ""}`, "ok");
        }}
      >
        {submitLock ? submitLock.label : `Place ladder · ${preview?.levels.length ?? orders} orders${riskMode && preview?.risk ? ` · ${fmtSizeUsd(preview.risk.total_usd)}` : lean && preview ? ` · ${fmtSizeUsd(preview.total_usd)}` : ""}`}
      </TicketAction>
      <AdvancedRow
        id="ladder-advanced"
        summary={`${PROFILES.find((p) => p.value === profile)?.label ?? profile}${profile !== "flat" ? ` ${skew}×` : ""} · ${limit ? "Limit" : "Post-only"} · Auto-TP ${tpOn && Number(tpBps) > 0 ? `+${tpBps} bps` : "OFF"} · Sizing ${riskMode ? `max risk $${riskUsd}` : "USD"}`}
      >
        <div>
          <div className="label mb-1">Size profile</div>
          <div className="seg-group grid w-full grid-cols-2" role="group" aria-label="Size profile">
            {PROFILES.map((p) => (
              <button key={p.value} type="button" aria-pressed={profile === p.value} title={p.hint} onClick={() => setProfile(p.value)} className={cx("seg", profile === p.value && "seg-on")}>
                {p.label}
              </button>
            ))}
          </div>
          <div className="mt-1 flex items-center justify-between gap-2 text-read text-fg-faint">
            <span className="min-w-0 truncate" title={PROFILES.find((p) => p.value === profile)?.hint}>
              {PROFILES.find((p) => p.value === profile)?.hint}
            </span>
            {profile !== "flat" && (
              <span className="flex shrink-0 items-center gap-1" title="largest order ÷ smallest">
                skew
                <input className="field field-sm w-12 px-1 text-read" type="number" step="any" value={skew} onChange={(e) => setSkew(e.target.value)} />×
              </span>
            )}
          </div>
        </div>
        <div className="grid grid-cols-[1fr_92px] items-center gap-2">
          <Toggle checked={tpOn} onChange={setTpOn} label="Auto-TP on fill" hint="Reduce-only limit +X bps from each fill" />
          <NumberInput value={tpBps} onChange={setTpBps} suffix="bps" />
        </div>
        <Toggle
          checked={limit}
          onChange={setLimit}
          label="Plain limit orders"
          hint="GTC limits instead of post-only"
          title="With post-only (the default) a level the market reaches before it lands is refused. A plain limit rests like one but, if the market is already through it, fills as a taker at the taker fee."
        />
      </AdvancedRow>

      <div className="border border-line bg-ink-900">
        <div className="label flex items-baseline justify-between gap-2 border-b border-line px-2 py-1">
          <span className="whitespace-nowrap">Grid</span>
          {preview && (
            <span className="num truncate normal-case tracking-normal text-fg-dim" title={`${preview.levels.length} orders · ${fmtSizeUsd(preview.total_usd)} · fees ${fmtUsd(preview.fees_if_filled_usd, 2)} if filled`}>
              {preview.levels.length} orders · {fmtSizeUsd(preview.total_usd)} · <span className="whitespace-nowrap">fees {fmtUsd(preview.fees_if_filled_usd, 2)} if filled</span>
            </span>
          )}
        </div>
        {preview?.risk && (
          <div
            className="num border-b border-line bg-bid/[0.05] px-2 py-1 text-read text-fg-dim"
            title="Max Risk ($): with every level filled at the profile's weighted average, the loss at the exchange stop (price move + maker fees in + taker fees out) stays within the risk. Slippage beyond the stop is not included."
          >
            risk <span className="text-fg">{fmtUsd(preview.risk.risk_usd)}</span> → grid <span className="text-fg">{fmtSizeUsd(preview.risk.total_usd)}</span> · avg entry{" "}
            <span className="text-fg">{fmtAvgPx(preview.risk.avg_entry_px, market?.sz_decimals ?? 2, market?.px_max_decimals)}</span> · stop{" "}
            <span className="text-fg">{fmtTickPx(preview.risk.stop_px, market?.sz_decimals ?? 2, market?.px_max_decimals)}</span> · loss at stop{" "}
            <span className="font-semibold text-ask">{fmtUsd(preview.risk.loss_usd)}</span> <span className="text-fg-faint">(fees {fmtUsd(preview.risk.fees_usd)})</span>
          </div>
        )}
        {preview ? (
          <table className="w-full">
            <tbody>
              {preview.levels.map((level, i) => (
                <tr key={`${level.px}-${i}`}>
                  <td className="num w-5 px-2 py-[2px] text-read text-fg-faint">{i + 1}</td>
                  <td className={cx("num px-1 py-[2px] text-read", isBuy ? "text-bid" : "text-ask")}>{pxText(level.px)}</td>
                  <td className="num px-1 py-[2px] text-right text-read text-fg">{level.sz}</td>
                  <td className="relative px-1 py-[2px] text-right">
                    <div className={cx("absolute inset-y-[3px] right-1", isBuy ? "bg-bid/20" : "bg-ask/20")} style={{ width: `${(level.usd / maxUsd) * 55}%` }} />
                    <span className="num relative whitespace-nowrap text-read text-fg-dim">{fmtSizeUsd(level.usd)}</span>
                  </td>
                  <td className="num whitespace-nowrap px-2 py-[2px] text-right text-read text-fg-faint">{fmtBps(level.dist_bps, 1)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <div className="px-2 py-2 text-read text-fg-faint">{previewError || "Waiting for the order book…"}</div>
        )}
      </div>
    </div>
  );
}

export function LadderCard(props: { ladder: Ladder; paper: boolean; now: number; /** the chain a move made of this grid (absent: it was never moved) */ row?: Pick<LadderRow, "chain" | "pending"> }) {
  const { ladder } = props;
  const chain = props.row ? chainText(props.row) : null;
  const [error, setError] = useState("");
  const active = !ladder.finished_ms;
  // compact until the person opens it (../taskCards.ts): the header says how much of the grid has filled
  const [open, toggle] = useCardOpen(active);
  const entriesOpen = ladder.levels.some((l) => l.state === "resting" || l.state === "pending");
  const tpsOpen = ladder.tps.some((t) => t.state === "resting" || t.state === "pending");
  const filledPct = ladder.total_usd > 0 ? ladder.filled_usd / ladder.total_usd : 0;
  const szd = useStore((s) => s.marketByCoin.get(ladder.coin)?.sz_decimals);
  const pxMax = useStore((s) => s.marketByCoin.get(ladder.coin)?.px_max_decimals);
  const tpsByLevel = new Map<number, typeof ladder.tps>();
  ladder.tps.forEach((tp) => tpsByLevel.set(tp.level, [...(tpsByLevel.get(tp.level) ?? []), tp]));

  return (
    <div className={cx("panel task-card", active && "border-ink-600")} data-ladder-row={ladder.id} data-ladder-chain={props.row?.chain.join(",") ?? String(ladder.id)}>
      {/* wraps in a narrow column (1080p at 150 %): Pull ladder never ends up past the card's edge */}
      <div className="flex flex-wrap items-center gap-2 gap-y-1 border-b border-line px-3 py-2">
        <span className={cx("chip", ladder.is_buy ? "border-bid/60 text-bid" : "border-ask/60 text-ask")}>{ladder.is_buy ? "buy ladder" : "sell ladder"}</span>
        <span className="text-value font-bold text-fg">{ladder.coin}</span>
        <span className={cx("chip", PHASE_TONE[ladder.phase])}>
          {(ladder.phase === "working" || ladder.phase === "take-profit") && <span className="h-1.5 w-1.5 bg-bid pulse" />}
          {ladder.phase}
        </span>
        {chain && (
          <span className="chip border-line text-fg-dim" data-ladder-chain-note title="A move of the grid pulls its open entries and lays the rest out again under a new id: it is the same task, and every button here acts on the grid that is current">
            {chain}
          </span>
        )}
        <StopBadge engineId={ladder.id} szd={szd} />
        <PlacementBadge info={placementOfTask("ladder")} />
        <span className="num whitespace-nowrap text-read text-fg-dim">
          filled {ladder.filled_levels}/{ladder.levels.length} · {fmtSizeUsd(ladder.filled_usd)} of {fmtSizeUsd(ladder.total_usd)}
        </span>
        {ladder.tp_bps != null && (
          <span className="num whitespace-nowrap text-read text-fg-dim">
            {stopWord().tp} +{ladder.tp_bps} bps: {ladder.tp_resting} working · {ladder.tp_filled} hit{" "}
            <span className={ladder.realized_usd >= 0 ? "text-bid" : "text-ask"}>{fmtSignedUsd(ladder.realized_usd)}</span>
          </span>
        )}
        {/* one unit, so a narrow card wraps it whole onto a second line */}
        <span className="ml-auto flex items-center gap-2">
          <span className="num whitespace-nowrap text-read text-fg-faint">
            #{ladder.id} · {fmtDuration((ladder.finished_ms ?? props.now) - ladder.started_ms)}
          </span>
          <button className="btn btn-ghost w-7 shrink-0 px-0" onClick={toggle} title={open ? "Collapse" : "Expand"} aria-expanded={open}>
            {open ? "−" : "+"}
          </button>
          {props.row?.pending && (
            <ActionButton
              className="btn-ask"
              onError={setError}
              onClick={async () => {
                const answer = await post<{ id: number; asked?: number; move_dropped?: boolean }>("/api/ladder/cancel", { id: ladder.id });
                toast(endNote(answer, "canceled"), "info");
              }}
              title="The grid was moved and its new levels are not up yet: this cancels the move, and no new grid will start"
            >
              Cancel move
            </ActionButton>
          )}
          {entriesOpen && (
            <ActionButton
              className="btn-ask"
              onError={setError}
              onClick={async () => {
                const answer = await post<{ id: number; asked?: number; move_dropped?: boolean }>("/api/ladder/pull", { id: ladder.id });
                if (answer?.move_dropped || (answer?.asked != null && answer.asked !== answer.id)) toast(endNote(answer, "pulled"), "info");
              }}
              title="Cancel every resting level in one request; take-profits keep working"
            >
              Pull ladder
            </ActionButton>
          )}
          {tpsOpen && (
            <ActionButton
              onError={setError}
              onClick={async () => {
                const answer = await post<{ id: number; asked?: number; move_dropped?: boolean }>("/api/ladder/cancel", { id: ladder.id });
                if (answer?.move_dropped || (answer?.asked != null && answer.asked !== answer.id)) toast(endNote(answer, "canceled"), "info");
              }}
              title="Cancel the take-profits too"
            >
              Cancel TPs
            </ActionButton>
          )}
          {!active && (
            <ActionButton
              className="btn-ghost"
              onError={setError}
              onClick={async () => {
                // the earlier grids of the chain were this task too: they go with it
                for (const id of props.row?.chain ?? [ladder.id]) await post("/api/dismiss", { id }).catch(() => {});
              }}
            >
              Dismiss
            </ActionButton>
          )}
        </span>
      </div>
      <div className="h-1 bg-ink-900">
        <div className="h-full bg-fg-dim transition-all duration-300" style={{ width: `${Math.min(1, filledPct) * 100}%` }} />
      </div>
      {!open && <FoldedNotes notes={foldedNotes({ reason: ladder.reason, failed: ladder.phase === "failed", error })} />}
      {open && (
        <div className="task-grid grid grid-cols-[minmax(0,6fr)_minmax(0,5fr)] gap-3 p-3">
          <div className="space-y-2">
            <table className="w-full">
              <thead>
                <tr>
                  <th className="th">#</th>
                  <th className="th text-right">Price</th>
                  <th className="th text-right">Size</th>
                  <th className="th text-right">USD</th>
                  <th className="th text-right">Dist.</th>
                  <th className="th">Entry</th>
                  <th className="th">Take-profit</th>
                </tr>
              </thead>
              <tbody>
                {ladder.levels.map((level, i) => {
                  const tps = tpsByLevel.get(i) ?? [];
                  return (
                    <tr key={i} title={level.message ? explain(level.message) : undefined}>
                      <td className="td text-fg-faint">{i + 1}</td>
                      <td className={cx("td text-right", ladder.is_buy ? "text-bid" : "text-ask")}>{pxText(level.px)}</td>
                      <td className="td text-right">{level.sz}</td>
                      <td className="td text-right text-fg-dim">{fmtSizeUsd(level.usd)}</td>
                      <td className="td text-right text-fg-faint">{fmtFixed(level.dist_bps, 1)}</td>
                      <td className={cx("td font-semibold uppercase", STATE_TONE[level.state])}>
                        {level.state}
                        {level.state !== "filled" && Number(level.filled) > 0 && <span className="ml-1 normal-case text-bid">{level.filled}</span>}
                      </td>
                      <td className="td">
                        {tps.length === 0 ? (
                          <span className="text-fg-faint">—</span>
                        ) : (
                          tps.map((tp, k) => (
                            <span key={k} className={cx("mr-2", STATE_TONE[tp.state])} title={tp.message || `${tp.tif}, reduce-only`}>
                              {tp.sz} @ {pxText(tp.px)} {tp.state === "filled" ? "✓" : tp.state}
                            </span>
                          ))
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            <div className="num text-read text-fg-faint">
              avg fill {fmtAvgPx(ladder.avg_fill_px, szd ?? 2, pxMax)} · fees {fmtUsd(ladder.fees_usd, 3)} · profile {ladder.profile.replace("_", "-")}
            </div>
            {ladderBounds(ladder) && <div className="text-read text-fg-faint">Drag the LADDER START and END lines on the chart to move what is not filled: the open levels are pulled and laid out again between the new ends.</div>}
            {ladder.reason && <div className={cx("whitespace-pre-line text-read", ladder.phase === "failed" ? "text-ask" : "text-fg-dim")}>{explain(ladder.reason)}</div>}
            <ErrorLine message={error} />
          </div>
          <div className="border border-line bg-ink-900">
            <div className="label border-b border-line px-2 py-1">Ladder feed</div>
            <EventFeed events={ladder.events} paper={props.paper} className="h-[196px]" />
          </div>
        </div>
      )}
    </div>
  );
}

export function useLadders(): Ladder[] {
  return useStore((s) => s.state?.ladders) ?? [];
}
