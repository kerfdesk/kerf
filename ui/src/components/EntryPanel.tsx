// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Breakout entry: a trigger that sends one capped order when the price crosses a level, and its
// card in the list of working tasks. A local trigger rests nowhere before the cross: the desk
// watches the mark (the book mid of a spot pair) and the order goes out only from a running desk,
// so a closed desk can never open a position with nobody there to protect it. An exchange trigger
// is a stop-entry resting on Hyperliquid that fires there, with or without this desk.

import { placementOfEntry } from "../placement";
import { PlacementBadge } from "./PlacementBadge";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { isSpot, marketName, NOT_ON_SPOT, spotAvailable, spotPctSize, spotSellProblem, spotTokens, type SpotFree } from "../carry";
import { CONFIRM_MS, CONFIRM_READINGS, DEFAULT_CAP_BPS, DEFAULT_ENTRY_FORM, DEFAULT_REST_S, EXCHANGE_TRIGGER_NOTICE, crossOf, directionText, entryArmedText, entryBlocked, entryChip, entryHint, entryProblems, entryRequest, stopDraftOf, entrySummary, isExchangeEntry, isNatural, isOpenEntry, levelAt, levelOf, orderText, triggerName, triggerOf, type Cross, type EntryForm as Form } from "../entry";
import { explain } from "../errors";
import { cx, fmtDuration, fmtPct, fmtSizeUsd, fmtSpan, fmtTickPx, fmtUsd, pxText } from "../format";
import { breakevenPreview, breakevenWhen, protectConfig, protectLabel } from "../protect";
import { formLike, isText, stopChecks } from "../formLike";
import { keepForm } from "../kept";
import { onSizesAnew, post, useStore } from "../store";
import { useSubmitLock } from "../tiltStore";
import { toast } from "../toast";
import type { EntryPreview, EntrySnapshot, EntryState, EntryTrigger, Market } from "../types";
import { AutoBeFields } from "./ProtectFields";
import { SizePct } from "./sizing";
import { stopProblem } from "../stopDraft";
import { draftServed } from "../stopServed";
import { ExchangeStopFields, StopBadge, stopConfig, stopSummary } from "./stops";
import { ActionButton, Disclosure, ErrorLine, EventFeed, Field, FoldedNotes, NumberInput, PriceInput, Segmented, SizingSwitch, Toggle } from "./ui";
import { TicketAction } from "./ticket/TicketAction";
import { capFirst } from "./ticket/rules";
import { SideSwitch } from "./ticket/TicketControls";
import { sizeServed, useOwnWay, useTicketUsd } from "./ticket/ticketSize";
import { foldedNotes, useCardOpen } from "../taskCards";

// The form lives here, not in the component: it is kept while another tab is shown.
let form: Form = DEFAULT_ENTRY_FORM;
const listeners = new Set<() => void>();

function setForm(patch: Partial<Form>) {
  form = { ...form, ...patch };
  // at once, so a typed character is in the field within the same event
  listeners.forEach((listener) => listener());
}

// after a reload of the tab the form is the one that was there: its level and its stop say which market they are of
keepForm<Form>("form.entry", {
  get: () => form,
  put: setForm,
  subscribe: (listener) => listeners.add(listener),
  valid: formLike(DEFAULT_ENTRY_FORM, {
    cross: [null, "up", "down"],
    sizing: ["usd", "risk"],
    trigger: ["local", "exchange"],
    style: ["ioc", "limit"],
    stopFor: isText,
    ...stopChecks(),
    "protect.mode": ["auto_be", "trail"],
    "protect.triggerUnit": ["pct", "bps"],
    "protect.start": ["now", "pct", "px"],
    "protect.unit": ["pct", "bps", "usd"],
  }),
  first: () => ({ ...DEFAULT_ENTRY_FORM, stopFor: "" }),
});

// the desk went to another mode or account: the sizes typed for the one before are gone
onSizesAnew(() => setForm({ sizing: DEFAULT_ENTRY_FORM.sizing, usd: DEFAULT_ENTRY_FORM.usd, risk: DEFAULT_ENTRY_FORM.risk }));

function useForm(): Form {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => form,
  );
}

/** The trigger the form is set to, for the Ready card of the order panel. */
export function useEntryTrigger(): EntryTrigger {
  return useForm().trigger;
}

/** Asks the core to move a waiting entry to the level its line was dragged to; resolves with the level it took. */
export async function moveEntryLevel(id: number, px: number): Promise<number> {
  const answer = await post<{ level: string }>("/api/entry/move", { id, level: px });
  return Number(answer.level);
}

/** Puts a level and a side into the form (the chart's menu): the breakout direction of the side, the level typed for `coin`. */
export function setEntryLevel(coin: string, level: string, isBuy: boolean) {
  setForm({ level, levelFor: coin, isBuy, cross: null });
}

/** The core's numbers for the form as it stands (debounced, then every 2 s: the price moves), or why it refuses them. */
function useEntryPreview(body: Record<string, unknown> | null): { data: EntryPreview | null; error: string } {
  const [answer, setAnswer] = useState<{ key: string; data: EntryPreview | null; error: string }>({ key: "", data: null, error: "" });
  const key = body ? JSON.stringify(body) : "";
  useEffect(() => {
    if (!key) return;
    let alive = true;
    const run = () =>
      post<EntryPreview>("/api/entry/preview", JSON.parse(key))
        .then((data) => alive && setAnswer({ key, data, error: "" }))
        .catch((e: Error) => alive && setAnswer({ key, data: null, error: e.message }));
    const first = setTimeout(run, 150);
    const timer = setInterval(run, 2000);
    return () => {
      alive = false;
      clearTimeout(first);
      clearInterval(timer);
    };
  }, [key]);
  // an answer for other settings is not this form's
  return answer.key === key && key ? answer : { data: null, error: "" };
}

const LEVEL_STEPS = [0.25, 0.5, 1, 2];

function PreviewBox(props: { preview: { data: EntryPreview | null; error: string }; style: Form["style"]; trigger: EntryTrigger; szd: number; pxMax?: number; token: string }) {
  const p = props.preview.data;
  if (!p) {
    return (
      <div data-entry-preview="none" className="text-read leading-4 text-fg-faint">
        {props.preview.error ? <span className="text-ask">{explain(props.preview.error)}</span> : "Set the level and the size to see the capped price."}
      </div>
    );
  }
  const order = props.trigger === "exchange" ? "market" : props.style === "ioc" ? "IOC" : "limit";
  return (
    <div data-entry-preview="fresh" className="num min-h-[58px] space-y-0.5 rounded-ctl border border-ink-600 bg-ink-800 px-2 py-1.5 text-read text-fg-dim" title="KERF's numbers for this entry right now. The order is priced from the level, never from the price of the moment.">
      <div className="flex items-baseline justify-between gap-2">
        <span className="whitespace-nowrap">
          {order} {p.is_buy ? "≤" : "≥"} <span className="text-fg">{pxText(p.limit_px)}</span>
        </span>
        <span className="whitespace-nowrap font-semibold text-fg">
          {p.size} {props.token} <span className="font-normal text-fg-dim">({fmtSizeUsd(p.notional_usd)})</span>
        </span>
      </div>
      <div className="flex flex-wrap items-baseline justify-between gap-x-2">
        <span className="whitespace-nowrap">
          {p.trigger} <span className="text-fg">{fmtTickPx(p.price, props.szd, props.pxMax)}</span> · level <span className="text-fg">{fmtPct(p.distance_pct)}</span>
        </span>
        {p.loss_at_stop_usd != null && (
          <span className="whitespace-nowrap">
            loss at stop <span className="text-fg">{fmtUsd(p.loss_at_stop_usd)}</span>
          </span>
        )}
      </div>
      <div className="text-fg-faint">
        {props.trigger === "exchange"
          ? `Hyperliquid fires it on its ${p.trigger}: no confirming readings, the order is capped at ${pxText(p.limit_px)}`
          : `fires on the ${p.trigger} after ${p.confirm_readings} readings beyond the level, ${p.confirm_ms} ms apart or more`}
      </div>
    </div>
  );
}

export function EntryForm(props: { coin: string; market: Market | undefined; paper: boolean }) {
  const { coin, market } = props;
  const own = useForm();
  const [usd, setUsd] = useTicketUsd(own.usd, (value) => setForm({ usd: value }));
  const f = { ...own, usd };
  const spot = isSpot(market);
  const szd = market?.sz_decimals ?? 2;
  const pxMax = market?.px_max_decimals;
  const name = marketName(coin, market);
  const token = spot && market ? spotTokens(market).base : coin;
  // the trigger price: the exchange mark of the selected perp (4 Hz), the book mid of a spot pair
  const price = useStore((s) => {
    if (spot) return s.mids[coin] > 0 ? s.mids[coin] : undefined;
    const ctx = s.state?.selected.coin === coin ? s.state.selected.ctx : null;
    const mark = ctx?.mark ?? s.marketByCoin.get(coin)?.mark;
    return mark && mark > 0 ? mark : undefined;
  });
  const tokensFree = useStore((s) => (spot ? spotAvailable(s.state?.spot, market) : null));
  const usdcFree = useStore((s) => (spot ? (s.state?.spot?.usdc?.available ?? null) : null));
  const free = useMemo<SpotFree | null>(() => (market && tokensFree != null ? { token: spotTokens(market).base, available: tokensFree, szDecimals: szd } : null), [market, tokensFree, szd]);
  const cross = crossOf(f);
  const level = levelOf(f, coin);
  const trigger = triggerOf(f, spot);
  const onExchange = trigger === "exchange";
  // a hard Tilt Guard lock holds new entries (a spot sell only takes tokens off): the button says so
  const submitLock = useSubmitLock({ coin, isBuy: f.isBuy, spot });
  const stop = spot ? null : stopConfig(stopDraftOf(f, coin));
  const context = { coin, spot, price, stop };
  const problems = entryProblems(f, context);
  const body = entryRequest(f, context);
  const preview = useEntryPreview(body);
  const worth = f.sizing === "risk" ? (preview.data?.notional_usd ?? 0) : Number(f.usd) || 0;
  useOwnWay("entry", f.sizing === "risk" ? { usd: worth, risk: true, toDollars: () => setForm({ sizing: "usd" }) } : null);
  // no spot shorts: a sell takes at most the free balance of the token
  const sellProblem = spot && !f.isBuy && f.sizing === "usd" ? spotSellProblem(Number(f.usd), Number(level) || price, free) : null;
  const blocked = entryBlocked(f, context) ?? (sellProblem ? `Size: ${sellProblem}.` : spot ? null : stopProblem(stopDraftOf(f, coin), f.isBuy, Number(level) || null));
  const watched = triggerName(spot);

  async function arm() {
    const started = await post<EntryPreview & { id: number }>("/api/entry/start", body);
    setForm({ stopDraft: draftServed(stopDraftOf(f, coin)), stopFor: coin });
    sizeServed();
    toast(entryArmedText(started, name, f.style), "ok");
  }

  const setLevel = (value: string) => setForm({ level: value, levelFor: coin });
  const directionOption = (value: Cross) => ({
    value,
    label: value === "up" ? "▲ Cross up" : "▼ Cross down",
    title: `${f.isBuy ? "Buy" : "Sell"} when the ${watched} crosses ${value} through the level: ${directionText(f.isBuy, value)}`,
  });

  return (
    <div className="space-y-2">
      <div className="text-read text-fg-dim">
        {onExchange ? "One capped market order when the mark crosses a level. The trigger rests on Hyperliquid from the moment it is armed." : "One capped order when the price crosses a level. A local trigger: nothing rests on Hyperliquid before the cross."}
      </div>
      <SideSwitch
        isBuy={f.isBuy}
        onChange={(isBuy) => setForm({ isBuy, cross: null })}
        buy={spot ? { label: "Buy", title: "Buy the token with spot USDC." } : { label: "Buy / Long", title: "The cross buys: opens or adds to a long." }}
        sell={spot ? { label: "Sell", title: "Sell the token for USDC: at most its free balance (no shorts on spot)." } : { label: "Sell / Short", title: "The cross sells: opens or adds to a short." }}
      />
      <Field label="Trigger level" hint={price ? `${watched} ${fmtTickPx(price, szd, pxMax)}` : undefined} error={level.trim() === "" ? null : problems.level} title={`The ${watched} has to cross this price ${cross} for the entry to fire`}>
        <PriceInput id="entry-level" coin={coin} label="Breakout level" value={level} onChange={setLevel} placeholder={price ? `${cross === "up" ? "above" : "below"} ${fmtTickPx(price, szd, pxMax)}` : "price"} suffix="px" />
      </Field>
      {/* the steps go under the label when a wide font leaves them no room on its line */}
      <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
        <span className="label whitespace-nowrap">From the {spot ? "mid" : "mark"}</span>
        <span className="seg-group seg-group-sm grid-flow-col">
          {LEVEL_STEPS.map((pct) => (
            <button key={pct} type="button" disabled={!price} onClick={() => price && setLevel(levelAt(price, cross, pct, szd, pxMax))} className={cx("seg num px-1.5", !price && "cursor-not-allowed opacity-40")} title={`Put the level ${pct}% ${cross === "up" ? "above" : "below"} the ${watched}`}>
              {cross === "up" ? "+" : "-"}
              {pct}%
            </button>
          ))}
        </span>
      </div>
      <div>
        <Segmented small value={cross} onChange={(value) => setForm({ cross: value })} options={[directionOption("up"), directionOption("down")]} />
        <div className={cx("mt-1 text-read", isNatural(f.isBuy, cross) ? "text-fg-faint" : "text-amber")}>{directionText(f.isBuy, cross)}</div>
      </div>
      <div data-entry-trigger={trigger}>
        <div className="label mb-1">Trigger</div>
        <Segmented
          small
          value={trigger}
          onChange={(next) => setForm(next === "exchange" ? { trigger: next, style: "ioc" } : { trigger: next })}
          options={[
            { value: "local", label: "This desk", title: "The desk watches the mark and sends the order at the cross: nothing rests on Hyperliquid before it, and a closed desk never fires it" },
            { value: "exchange", label: "On Hyperliquid", disabled: spot, title: spot ? "Hyperliquid has no trigger orders on spot pairs: use the local trigger" : "A stop-entry resting on Hyperliquid: it fires on the exchange's own mark, also while this desk is closed" },
          ]}
        />
        {onExchange && (
          <div data-entry-notice className="mt-1 rounded-ctl border border-amber/50 bg-amber/10 px-2 py-1 text-read leading-snug text-amber">
            {preview.data?.notice ?? EXCHANGE_TRIGGER_NOTICE}
          </div>
        )}
      </div>
      <div className="flex items-center justify-between">
        <span className="label">Sizing</span>
        <SizingSwitch value={f.sizing} onChange={(sizing) => setForm({ sizing })} />
      </div>
      {f.sizing === "usd" ? (
        <>
          <Field label="Size" hint="USD at the level" error={problems.size ?? sellProblem} title="The size in dollars at the level, rounded down to the lot when the entry is armed">
            <NumberInput value={f.usd} onChange={setUsd} suffix="USD" invalid={!!(problems.size ?? sellProblem)} />
          </Field>
          <SizePct
            coin={coin}
            onUsd={(value) => setUsd(String(value))}
            local={spot ? (pct) => spotPctSize(pct, f.isBuy, usdcFree, free, price) : undefined}
            title={spot ? "Size from the spot wallet: the USDC free for a buy, the token's free balance for a sell" : undefined}
          />
        </>
      ) : (
        <Field label="Max risk" hint="Loss at the exchange stop, fees included" error={problems.size} title="KERF sizes the entry so that a fill at the capped price, stopped out at the exchange stop, loses at most this much">
          <NumberInput value={f.risk} onChange={(risk) => setForm({ risk })} suffix="$" invalid={!!problems.size} />
        </Field>
      )}
      <ExchangeStopFields draft={stopDraftOf(f, coin)} onChange={(stopDraft) => setForm({ stopDraft, stopFor: coin })} isBuy={f.isBuy} blocked={spot ? NOT_ON_SPOT : undefined} />
      <Disclosure
        id="entry-order"
        title="Order, expiry and protection"
        summary={`${onExchange ? "Market, capped" : f.style === "ioc" ? "IOC" : `Limit, rests ${f.rest.trim() || DEFAULT_REST_S}s`} · cap ${f.cap.trim() || DEFAULT_CAP_BPS} bps · ${f.expiry.trim() ? `expires in ${f.expiry} min` : "no expiry"}${f.protectOn ? ` · ${protectSummary(f.protect)}` : ""}`}
      >
        <Segmented
          small
          value={f.style}
          onChange={(style) => setForm({ style })}
          options={[
            { value: "ioc", label: "IOC", title: "Takes what the book offers up to the capped price at the cross; the rest is dropped, never chased" },
            { value: "limit", label: "Resting limit", disabled: onExchange, title: onExchange ? "An exchange trigger fires as a market order bounded by the slippage cap: a resting limit needs the local trigger" : "Takes what the book offers up to the capped price; the rest rests there until the rest time is over, then is canceled" },
          ]}
        />
        <div className="grid grid-cols-2 gap-2">
          <Field label="Slippage cap" error={problems.cap} title="How far beyond the level the order may fill: its limit price is the level plus (a buy) or minus (a sell) this, whatever the price is at the cross">
            <NumberInput value={f.cap} onChange={(cap) => setForm({ cap })} suffix="bps" placeholder={String(DEFAULT_CAP_BPS)} invalid={!!problems.cap} />
          </Field>
          {f.style === "limit" ? (
            <Field label="Rest time" error={problems.rest} title="How long the unfilled rest of the limit stays on the book after the cross; then it is canceled">
              <NumberInput value={f.rest} onChange={(rest) => setForm({ rest })} suffix="s" placeholder={String(DEFAULT_REST_S)} invalid={!!problems.rest} />
            </Field>
          ) : (
            <Field label="Expiry" error={problems.expiry} title="A waiting entry is dropped after this many minutes; empty: it waits until canceled">
              <NumberInput value={f.expiry} onChange={(expiry) => setForm({ expiry })} suffix="min" placeholder="off" invalid={!!problems.expiry} />
            </Field>
          )}
        </div>
        {f.style === "limit" && (
          <Field label="Expiry" error={problems.expiry} title="A waiting entry is dropped after this many minutes; empty: it waits until canceled">
            <NumberInput value={f.expiry} onChange={(expiry) => setForm({ expiry })} suffix="min" placeholder="off" invalid={!!problems.expiry} />
          </Field>
        )}
        <Toggle
          checked={f.protectOn && !spot}
          onChange={(protectOn) => setForm({ protectOn })}
          label="Auto-BE / trailing on the fill"
          hint={spot ? capFirst(NOT_ON_SPOT) : "Moves the entry's exchange stop once it is armed, never back"}
          title="Once the entry has filled and its exchange stop rests, the position gets the same protection as Protect in the positions table: the stop goes to breakeven, or trails the best mark"
          disabled={spot}
        />
        {f.protectOn && !spot && (
          <>
            <Segmented
              small
              value={f.protect.mode}
              onChange={(mode) => setForm({ protect: { ...f.protect, mode } })}
              options={[
                { value: "auto_be", label: "Auto-BE", title: "one move: the stop goes to breakeven (the entry and the round-trip fees) once the position is in profit by the trigger, or its first take-profit fills" },
                { value: "trail", label: "Step Trailing", title: "the stop follows the best mark at a set distance, in steps" },
              ]}
            />
            {f.protect.mode === "auto_be" ? (
              <>
                <AutoBeFields draft={f.protect} onChange={(patch) => setForm({ protect: { ...f.protect, ...patch } })} noTakeProfit={stop !== null && !stop.tp_pct && !stop.tp_px && !stop.tp_ladder?.length} />
                {!problems.protect && (
                  <div className="num text-read text-fg-dim" data-protect-preview>
                    {breakevenPreview(f.protect, { entry: null, isLong: f.isBuy, feeBps: market ? market.taker_bps : null, szDecimals: szd, pxMaxDecimals: pxMax })} {breakevenWhen(f.protect)}
                  </div>
                )}
              </>
            ) : (
              <div className="grid grid-cols-3 gap-2">
                <Field label="Activate" title="profit, in % of the entry, at which trailing starts">
                  <NumberInput value={f.protect.activate} onChange={(activate) => setForm({ protect: { ...f.protect, activate } })} suffix="+%" />
                </Field>
                <Field label="Trail" title="distance of the stop from the best mark">
                  <NumberInput value={f.protect.trail} onChange={(trail) => setForm({ protect: { ...f.protect, trail } })} suffix="%" />
                </Field>
                <Field label="Step" title="smallest improvement worth moving the stop for">
                  <NumberInput value={f.protect.minStep} onChange={(minStep) => setForm({ protect: { ...f.protect, minStep } })} suffix="bps" />
                </Field>
              </div>
            )}
            {problems.protect && <div className="text-read text-ask">{problems.protect}</div>}
          </>
        )}
      </Disclosure>
      <PreviewBox preview={preview} style={f.style} trigger={trigger} szd={szd} pxMax={pxMax} token={token} />
      <TicketAction
        side={f.isBuy ? "buy" : "sell"}
        paper={props.paper}
        fees={{ coin, usd: preview.data?.notional_usd ?? null, method: "taker" }}
        form={body}
        inlineError
        keepNote
        locked={submitLock !== null}
        lockReason={submitLock?.reason}
        reason={blocked || null}
        title={onExchange ? "Sends the trigger to Hyperliquid now: it fires there on the exchange's mark with one market order capped from the level" : `Arms the entry on this desk: at the cross it sends one ${f.style === "ioc" ? "IOC" : "limit"} capped from the level`}
        before={`${onExchange ? "Exchange trigger, fires with the desk closed; its stop is attached only while this desk runs" : "Local trigger, fires only while this desk runs"}${stop ? ` · Exchange stop: ${stopSummary(f.stopDraft)}` : ""} · `}
        onClick={arm}
      >
        {submitLock ? submitLock.label : `Arm breakout · ${f.isBuy ? "Buy" : "Sell"}${worth > 0 ? ` ${fmtSizeUsd(worth)}` : ""} ${name}`}
      </TicketAction>
    </div>
  );
}

// status in graphite and white, red when the entry ended without doing what it was armed for
const STATE_TONE: Record<EntryState, string> = {
  waiting: "border-line text-fg",
  armed: "border-ink-600 text-fg-strong",
  fired: "border-amber/50 text-amber",
  resting: "border-ink-600 text-fg-strong",
  closing: "border-amber/50 text-amber",
  filled: "border-ink-600 text-fg-strong",
  unfilled: "border-line text-fg-dim",
  canceled: "border-line text-fg-dim",
  expired: "border-line text-fg-dim",
  missed: "border-ask/60 text-ask",
  failed: "border-ask/60 text-ask",
  interrupted: "border-ask/60 text-ask",
};

// the protection in a few words for the section's summary line: an Auto-BE says when it fires
function protectSummary(draft: Form["protect"]): string {
  if (draft.mode === "trail") return "Trailing";
  const config = protectConfig(draft);
  return typeof config === "string" ? "Auto-BE" : protectLabel(config);
}

const BAD: readonly EntryState[] = ["missed", "failed", "interrupted"];

export function EntryCard(props: { entry: EntrySnapshot; paper: boolean; now: number }) {
  const { entry } = props;
  const [error, setError] = useState("");
  const open = isOpenEntry(entry);
  // compact until the person opens it (../taskCards.ts): the header says the level and the state
  const [expanded, toggle] = useCardOpen(open);
  const szd = useStore((s) => s.marketByCoin.get(entry.coin)?.sz_decimals) ?? 2;
  const pxMax = useStore((s) => s.marketByCoin.get(entry.coin)?.px_max_decimals);
  const hint = entryHint(entry);
  const exchange = isExchangeEntry(entry);
  const filled = Number(entry.filled_sz) > 0;
  const age = (entry.finished_ms ?? props.now) - entry.created_ms;
  return (
    <div data-entry-card={entry.id} className={cx("panel task-card shrink-0", open && "border-ink-600")}>
      <div className="panel-hd flex-wrap gap-y-1 py-1.5">
        <span className="panel-title">Breakout</span>
        {exchange && (
          <span className="chip border-ink-600 text-fg" title={EXCHANGE_TRIGGER_NOTICE}>
            exchange trigger
          </span>
        )}
        <span className={cx("chip", entry.is_buy ? "border-bid/60 text-bid" : "border-ask/60 text-ask")}>{entry.is_buy ? "buy" : "sell"}</span>
        <span className="num whitespace-nowrap text-value font-semibold text-fg-strong" title={entry.name !== entry.coin ? entry.coin : undefined}>
          {entry.name}
        </span>
        <span className="num whitespace-nowrap text-read text-fg" title={`the ${entry.trigger} has to cross ${pxText(entry.level)} ${entry.cross}`}>
          {entry.cross === "up" ? "▲" : "▼"} {pxText(entry.level)}
        </span>
        <span className={cx("chip min-w-[76px] justify-center whitespace-nowrap", STATE_TONE[entry.state])} title={entry.reason || hint || undefined}>
          {(entry.state === "waiting" || entry.state === "armed") && !entry.held && <span className="pulse h-1.5 w-1.5 rounded-full bg-fg" />}
          {entryChip(entry)}
        </span>
        {(filled || entry.bracket) && <StopBadge engineId={entry.id} szd={szd} />}
        <PlacementBadge info={placementOfEntry(entry)} />
        {/* one unit, so a narrow card wraps it whole onto a second line */}
        <span className="ml-auto flex items-center gap-2">
          <span className="num whitespace-nowrap text-read text-fg-faint">
            #{entry.id} · {fmtDuration(age)}
          </span>
          <button className="btn btn-ghost w-7 shrink-0 px-0" onClick={toggle} title={expanded ? "Collapse" : "Expand"} aria-expanded={expanded}>
            {expanded ? "−" : "+"}
          </button>
          {open ? (
            <ActionButton className="btn-ask" onError={setError} onClick={() => post("/api/entry/cancel", { id: entry.id })} title={entry.state === "waiting" ? (exchange ? "Drop the entry before its trigger is sent" : "Drop the entry: nothing of it is on the exchange") : entry.state === "armed" ? "Cancel the trigger resting on Hyperliquid" : "Cancel what of the order still rests; what filled keeps its exchange stop"}>
              Cancel
            </ActionButton>
          ) : (
            <ActionButton className="btn-ghost" onError={setError} onClick={() => post("/api/dismiss", { id: entry.id })} title="Remove the finished entry from the list">
              Dismiss
            </ActionButton>
          )}
        </span>
      </div>
      {!expanded && <FoldedNotes notes={foldedNotes({ reason: entry.reason, failed: BAD.includes(entry.state), error })} />}
      {expanded && (
        <div className="task-grid grid grid-cols-[minmax(0,5fr)_minmax(0,6fr)] gap-3 p-3">
          <div className="space-y-2">
            <div className="num text-read text-fg" title={entrySummary(entry)}>
              {entry.is_buy ? "BUY" : "SELL"} {entry.total_sz} when the {entry.trigger} crosses {entry.cross} {pxText(entry.level)}
            </div>
            <div className="num grid grid-cols-2 gap-x-3 gap-y-0.5 text-read text-fg-dim">
              <span className="truncate" title={orderText(entry)}>
                order <span className="text-fg">{exchange ? "market" : entry.style === "ioc" ? "IOC" : "limit"}</span> {entry.is_buy ? "≤" : "≥"} <span className="text-fg">{pxText(entry.limit_px)}</span> · {entry.cap_bps} bps
              </span>
              <span>
                {entry.trigger} <span className="text-fg">{fmtTickPx(entry.last_px, szd, pxMax)}</span>
              </span>
              <span>
                filled{" "}
                <span className="text-fg">
                  {entry.filled_sz} / {entry.total_sz}
                </span>
                {entry.avg_px && (
                  <>
                    {" "}
                    @ <span className="text-fg">{pxText(entry.avg_px)}</span>
                  </>
                )}
              </span>
              <span>
                {entry.state === "waiting" || entry.state === "armed" ? (
                  entry.expires_ms ? (
                    <>
                      expires in <span className="text-fg">{fmtSpan(Math.max(0, entry.expires_ms - props.now))}</span>
                    </>
                  ) : (
                    "no expiry"
                  )
                ) : entry.rest_until_ms ? (
                  <>
                    rests <span className="text-fg">{fmtDuration(Math.max(0, entry.rest_until_ms - props.now))}</span> more
                  </>
                ) : entry.style === "limit" ? (
                  `rest time ${fmtSpan(entry.rest_ms)}`
                ) : (
                  "IOC: the rest is not chased"
                )}
              </span>
              {entry.risk_usd != null && (
                <span>
                  max risk <span className="text-fg">{fmtUsd(entry.risk_usd)}</span>
                </span>
              )}
              {exchange ? (
                <span title={EXCHANGE_TRIGGER_NOTICE}>
                  trigger <span className="text-fg">{entry.on_exchange ? "rests on Hyperliquid" : entry.state === "armed" ? "on its way to Hyperliquid" : "not sent yet"}</span>
                </span>
              ) : (
                <span title={`a cross needs ${entry.confirm[1]} readings beyond the level in a row, ${CONFIRM_MS} ms apart or more`}>
                  confirm <span className="text-fg">{entry.state === "waiting" ? `${entry.confirm[0]}/${entry.confirm[1]}` : `${entry.confirm[1] || CONFIRM_READINGS} readings`}</span>
                </span>
              )}
              {entry.protect && (
                <span>
                  protect <span className="text-fg">{protectLabel(entry.protect)}</span>
                </span>
              )}
            </div>
            {hint && (
              <div data-entry-notice={entry.state === "armed" ? "armed" : undefined} className="text-read text-amber">
                {hint}
              </div>
            )}
            {entry.reason && <div className={cx("whitespace-pre-line text-read", BAD.includes(entry.state) ? "text-ask" : "text-fg-dim")}>{explain(entry.reason)}</div>}
            {entry.partial && <div className="text-read text-fg-dim">partly filled: the exchange stop covers {entry.filled_sz}, what found nothing within the cap is not chased</div>}
            <ErrorLine message={error} />
          </div>
          <div className="rounded-ctl border border-line bg-ink-900">
            <div className="label border-b border-line px-2 py-1">Entry feed</div>
            <EventFeed events={entry.events} paper={props.paper} className="h-[150px]" />
          </div>
        </div>
      )}
    </div>
  );
}

/** The entries for the list of working tasks, newest first; a stable empty list on an older core. */
export function useEntries(): EntrySnapshot[] {
  return useStore((s) => s.state?.entries) ?? NONE;
}

const NONE: EntrySnapshot[] = [];
