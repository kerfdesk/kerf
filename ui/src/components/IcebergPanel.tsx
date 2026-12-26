// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Iceberg: one large order shown in slices. One visible slice rests at the chosen price; the next
// goes out only once the exchange has the last one's final word, so what filled never exceeds the
// total. The form and the card of a running iceberg.

import { placementOfTask } from "../placement";
import { PlacementBadge } from "./PlacementBadge";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { isSpot, marketName, NOT_ON_SPOT, spotTokens } from "../carry";
import { explain } from "../errors";
import { cx, fmtDuration, fmtFixed, fmtSizeUsd, fmtTickPx, pxText } from "../format";
import { crossNote, DEFAULT_ICEBERG_FORM, DISPLAY_SHARES, MAX_VARIANCE_PCT, displayShare, icebergBlocked, icebergChip, icebergOf, icebergProblems, icebergRequest, icebergStartedText, icebergSummary, isOpenIceberg, pxOf, sliceCount, varianceOf, type IcebergForm as Form } from "../iceberg";
import { useDesk } from "../deskShell";
import { sizeForUsd } from "../order";
import { floorToLot } from "../replayPaper";
import { formLike } from "../formLike";
import { keepForm } from "../kept";
import { onSizesAnew, post, setMakerForm, useStore } from "../store";
import { useSubmitLock } from "../tiltStore";
import { startToast } from "../toast";
import type { IcebergSnapshot, IcebergState, Market } from "../types";
import { ActionButton, ErrorLine, EventFeed, Field, FoldedNotes, NumberInput, PriceInput, Segmented, Toggle } from "./ui";
import { TicketAction } from "./ticket/TicketAction";
import { capFirst } from "./ticket/rules";
import { sizeServed } from "./ticket/ticketSize";
import { SideSwitch } from "./ticket/TicketControls";
import { foldedNotes, useCardOpen } from "../taskCards";

// The form lives here, not in the component: it is kept while another tab is shown.
let form: Form = DEFAULT_ICEBERG_FORM;
const listeners = new Set<() => void>();

function setForm(patch: Partial<Form>) {
  form = { ...form, ...patch };
  // at once, so a typed character is in the field within the same event
  listeners.forEach((listener) => listener());
}

// after a reload of the tab the form is the one that was there: its price and its sizes say which market they are of
keepForm<Form>("form.iceberg", { get: () => form, put: setForm, subscribe: (listener) => listeners.add(listener), valid: formLike(DEFAULT_ICEBERG_FORM, { tif: ["alo", "gtc"] }), first: () => DEFAULT_ICEBERG_FORM });

// the desk went to another mode or account: the sizes typed for the one before are gone
onSizesAnew(() => setForm({ total: DEFAULT_ICEBERG_FORM.total, display: DEFAULT_ICEBERG_FORM.display }));

function useForm(): Form {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => form,
  );
}

/** The side the Iceberg form is on: the ticket's READY line says the same side as the form and its action. */
export function useIcebergSide(): boolean {
  return useForm().isBuy;
}

export function IcebergForm(props: { coin: string; market: Market | undefined; paper: boolean }) {
  const { coin, market } = props;
  const f = icebergOf(useForm(), coin);
  const spot = isSpot(market);
  const szd = market?.sz_decimals ?? 2;
  const pxMax = market?.px_max_decimals;
  const name = marketName(coin, market);
  const token = spot && market ? spotTokens(market).base : coin;
  const mid = useStore((s) => {
    const value = s.mids[coin];
    if (value > 0) return value;
    const known = s.marketByCoin.get(coin);
    return known && known.mark > 0 ? known.mark : undefined;
  });
  const context = useMemo(() => ({ coin, spot, price: mid, szDecimals: szd }), [coin, spot, mid, szd]);
  // the new desk has one size for every tab: this form is in coins, so the ticket's dollars are counted at the mid when they or the market change
  // (not with the price: a total does not walk under a person's eyes), and a total typed here is the ticket's size from then on
  const lean = useDesk().shell === "modes";
  const usd = useStore((s) => s.makerForm.usd);
  const from = `${coin}|${usd}`;
  const counted = lean && f.totalFor !== from && mid !== undefined && Number(usd) > 0 ? sizeForUsd(Number(usd), mid, szd) : null;
  useEffect(() => {
    if (counted !== null) setForm({ total: counted > 0 ? String(counted) : "", totalFor: from });
  }, [counted, from]);
  const typeTotal = (value: string) => {
    const worth = lean && mid !== undefined && Number(value) > 0 ? String(Math.round(Number(value) * mid * 100) / 100) : usd;
    setForm({ total: value, totalFor: lean ? `${coin}|${worth}` : coin });
    if (worth !== usd) setMakerForm({ usd: worth });
  };
  const px = pxOf(f, coin);
  const problems = icebergProblems(f, context);
  const blocked = icebergBlocked(f, context);
  const total = Number(f.total) > 0 ? Number(f.total) : 0;
  const display = Number(f.display) > 0 ? Number(f.display) : 0;
  const pxNumber = Number(px) > 0 ? Number(px) : 0;
  const variance = varianceOf(f.variance);
  const slices = sliceCount(total, display);
  const note = crossNote(f.isBuy, f.tif, pxNumber, mid);
  // a hard Tilt Guard lock holds new entries (an iceberg that is reduce-only, or a spot sell, only takes exposure off): the button says so
  const submitLock = useSubmitLock({ coin, isBuy: f.isBuy, reduceOnly: f.reduceOnly && !spot, spot, size: total > 0 ? total : null });
  const body = icebergRequest(f, context);

  async function start() {
    if (!body) return;
    const started = await post<{ id: number; px: string; total_sz: string; display_sz: string }>("/api/iceberg/start", body);
    sizeServed();
    startToast(icebergStartedText(started, name, f.isBuy, f.tif));
  }

  return (
    <div className="space-y-2">
      <div className="text-read text-fg-dim" data-form-what>One large order shown in slices: a single visible slice rests at the price, the next one goes out when it is done.</div>
      <SideSwitch
        isBuy={f.isBuy}
        onChange={(isBuy) => setForm({ isBuy })}
        buy={spot ? { label: "Buy", title: "Buy the token with spot USDC." } : undefined}
        sell={spot ? { label: "Sell", title: "Sell the token for USDC: at most its free balance (no shorts on spot)." } : undefined}
      />
      <Field label="Price" hint={mid ? `mid ${fmtTickPx(mid, szd, pxMax)}` : undefined} error={px.trim() === "" ? null : problems.px} title="Every slice rests at this price, put on the market's tick grid (a buy rounds down, a sell up)">
        <PriceInput id="iceberg-px" coin={coin} label="Iceberg price" value={px} onChange={(value) => setForm({ px: value, pxFor: coin })} placeholder={mid ? fmtTickPx(mid, szd, pxMax) : "price"} suffix="px" />
      </Field>
      <div className="grid grid-cols-2 gap-2">
        <Field label="Total" hint={total > 0 && pxNumber > 0 ? fmtSizeUsd(total * pxNumber) : undefined} error={f.total.trim() === "" ? null : problems.total} title="The whole size, in coins. What filled never exceeds it.">
          <NumberInput value={f.total} onChange={typeTotal} suffix={token} invalid={f.total.trim() !== "" && !!problems.total} />
        </Field>
        <Field label="Visible" hint={slices > 0 ? `${slices} slice${slices === 1 ? "" : "s"}` : undefined} error={f.display.trim() === "" ? null : problems.display} title="The size on the book at a time, in coins">
          <NumberInput value={f.display} onChange={(value) => setForm({ display: value, displayFor: coin })} suffix={token} invalid={f.display.trim() !== "" && !!problems.display} />
        </Field>
      </div>
      <div className="flex items-center justify-between gap-2">
        <span className="label whitespace-nowrap">Visible share</span>
        <span className="seg-group seg-group-sm grid-flow-col">
          {DISPLAY_SHARES.map((pct) => (
            <button
              key={pct}
              type="button"
              disabled={!(total > 0)}
              onClick={() => setForm({ display: String(displayShare(total, pct, szd)), displayFor: coin })}
              className={cx("seg num px-1.5", !(total > 0) && "cursor-not-allowed opacity-40")}
              title={`Show ${pct}% of the total at a time`}
            >
              {pct}%
            </button>
          ))}
        </span>
      </div>
      <Field label="Size variation" hint={Number.isNaN(variance) ? undefined : variance ? `+-${variance}%` : "none"} error={problems.variance} title={`Each slice is the visible size varied by up to this many percent, so the slices show no pattern (0 to ${MAX_VARIANCE_PCT}%)`}>
        <NumberInput value={f.variance} onChange={(value) => setForm({ variance: value })} suffix="%" placeholder="off" invalid={!!problems.variance} />
      </Field>
      <Segmented
        small
        value={f.tif}
        onChange={(tif) => setForm({ tif })}
        options={[
          { value: "alo", label: "Post-only", title: "A slice that would cross the book is refused, and tried again until it rests: always a maker" },
          { value: "gtc", label: "Plain limit", title: "A slice at or through the market fills as a taker; the rest rests" },
        ]}
      />
      <Toggle
        checked={f.reduceOnly && !spot}
        onChange={(reduceOnly) => setForm({ reduceOnly })}
        label="Reduce only"
        hint={spot ? capFirst(NOT_ON_SPOT) : "Only shrinks a position"}
        title={spot ? NOT_ON_SPOT : "The slices can only reduce the position of this market"}
        disabled={spot}
      />
      {note && <div className="text-read text-amber">{note}</div>}
      <TicketAction
        side={f.isBuy ? "buy" : "sell"}
        paper={props.paper}
        fees={{ coin, usd: total * pxNumber || null, method: "maker", reduceOnly: f.reduceOnly }}
        form={body}
        inlineError
        keepNote
        locked={submitLock !== null}
        lockReason={submitLock?.reason}
        reason={blocked || null}
        title="Starts the iceberg on this desk: its slices go out from here"
        before="CANCEL ALL, FLATTEN ALL and Stop All stop it; after a restart it comes back stopped · "
        onClick={start}
      >
        {submitLock ? submitLock.label : `Start iceberg · ${f.isBuy ? "Buy" : "Sell"}${total > 0 ? ` ${fmtFixed(floorToLot(total, szd), szd)}` : ""} ${name}`}
      </TicketAction>
    </div>
  );
}

// status in graphite and white, red when the iceberg ended without doing what it was started for
const STATE_TONE: Record<IcebergState, string> = {
  working: "border-ink-600 text-fg-strong",
  crossed: "border-amber/50 text-amber",
  stopping: "border-amber/50 text-amber",
  filled: "border-ink-600 text-fg-strong",
  canceled: "border-line text-fg-dim",
  failed: "border-ask/60 text-ask",
};

export function IcebergCard(props: { iceberg: IcebergSnapshot; paper: boolean; now: number }) {
  const { iceberg } = props;
  const [error, setError] = useState("");
  const open = isOpenIceberg(iceberg);
  // compact until the person opens it (../taskCards.ts): the header says what has filled and the state
  const [expanded, toggle] = useCardOpen(open);
  const market = useStore((s) => s.marketByCoin.get(iceberg.coin));
  const name = marketName(iceberg.coin, market);
  const token = market && isSpot(market) ? spotTokens(market).base : iceberg.coin;
  const age = (iceberg.finished_ms ?? props.now) - iceberg.started_ms;
  const shown = iceberg.variance_pct > 0 ? `${iceberg.display_sz} +-${iceberg.variance_pct}%` : iceberg.display_sz;
  return (
    <div data-iceberg-card={iceberg.id} className={cx("panel task-card shrink-0", open && "border-ink-600")}>
      <div className="panel-hd flex-wrap gap-y-1 py-1.5">
        <span className="panel-title">Iceberg</span>
        <span className={cx("chip", iceberg.is_buy ? "border-bid/60 text-bid" : "border-ask/60 text-ask")}>{iceberg.is_buy ? "buy" : "sell"}</span>
        <span className="num whitespace-nowrap text-value font-semibold text-fg-strong" title={name !== iceberg.coin ? iceberg.coin : undefined}>
          {name}
        </span>
        <span className="num whitespace-nowrap text-read text-fg" title={icebergSummary(iceberg, token)}>
          {iceberg.filled_sz} / {iceberg.total_sz}
        </span>
        <span className={cx("chip min-w-[76px] justify-center whitespace-nowrap", STATE_TONE[iceberg.state])} title={iceberg.reason || undefined}>
          {iceberg.state === "working" && <span className="pulse h-1.5 w-1.5 rounded-full bg-fg" />}
          {icebergChip(iceberg)}
        </span>
        <PlacementBadge info={placementOfTask("iceberg")} />
        {/* one unit, so a narrow card wraps it whole onto a second line */}
        <span className="ml-auto flex items-center gap-2">
          <span className="num whitespace-nowrap text-read text-fg-faint">
            #{iceberg.id} · {fmtDuration(age)}
          </span>
          <button className="btn btn-ghost w-7 shrink-0 px-0" onClick={toggle} title={expanded ? "Collapse" : "Expand"} aria-expanded={expanded}>
            {expanded ? "−" : "+"}
          </button>
          {open && iceberg.state !== "stopping" && (
            <ActionButton className="btn-ask" onError={setError} onClick={() => post("/api/iceberg/cancel", { id: iceberg.id })} title="Cancel the slice on the book and stop: what filled stays filled">
              Cancel
            </ActionButton>
          )}
        </span>
      </div>
      <div className="h-1 bg-ink-900">
        <div className={cx("h-full transition-all duration-300", iceberg.state === "failed" ? "bg-ask" : "bg-fg-dim")} style={{ width: `${Math.min(1, Math.max(0, iceberg.progress)) * 100}%` }} />
      </div>
      {!expanded && <FoldedNotes notes={foldedNotes({ reason: iceberg.reason, failed: iceberg.state === "failed", error })} />}
      {expanded && (
        <div className="task-grid grid grid-cols-[minmax(0,5fr)_minmax(0,6fr)] gap-3 p-3">
          <div className="space-y-2">
            <div className="num text-read text-fg" title={icebergSummary(iceberg, token)}>
              {iceberg.is_buy ? "BUY" : "SELL"} {iceberg.total_sz} {token} at {pxText(iceberg.px)}
            </div>
            <div className="num grid grid-cols-2 gap-x-3 gap-y-0.5 text-read text-fg-dim">
              <span>
                progress <span className="text-fg">{(iceberg.progress * 100).toFixed(1)}%</span>
              </span>
              <span>
                slices done <span className="text-fg">{iceberg.slices_done}</span>
              </span>
              <span title="the slice resting on the book now">
                visible now <span className="text-fg">{iceberg.visible_sz ?? "-"}</span>
              </span>
              <span title="the visible size and its variation">
                slice <span className="text-fg">{shown}</span>
              </span>
              <span>
                order <span className="text-fg">{iceberg.tif}</span>
                {iceberg.reduce_only && <span className="text-fg"> · reduce-only</span>}
              </span>
            </div>
            {iceberg.state === "crossed" && <div className="text-read text-amber">the market is at the price of a post-only slice: it is tried again every second until it rests</div>}
            {iceberg.reason && <div className={cx("whitespace-pre-line text-read", iceberg.state === "failed" ? "text-ask" : "text-fg-dim")}>{explain(iceberg.reason)}</div>}
            <ErrorLine message={error} />
          </div>
          <div className="rounded-ctl border border-line bg-ink-900">
            <div className="label border-b border-line px-2 py-1">Iceberg feed</div>
            <EventFeed events={iceberg.events} paper={props.paper} className="h-[150px]" />
          </div>
        </div>
      )}
    </div>
  );
}

const NONE: IcebergSnapshot[] = [];

/** The icebergs for the working list, newest first; a stable empty list on an older core. */
export function useIcebergs(): IcebergSnapshot[] {
  return useStore((s) => s.state?.icebergs) ?? NONE;
}
