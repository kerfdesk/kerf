// The DOM view of the order book card: a vertical price ladder on the market's tick grid. Each row
// is one price: the book's bid and ask size, what is yours resting there, and the volume traded
// there since this page began recording the market's tape. Click places or copies a price exactly
// like the BOOK view; your own limit order can be dragged to another row. The row under the pointer is lit, with the
// depth from the touch to it in the line above the rows; with 1-click armed it also says which side and what size a
// click on it would send. An order of yours is an edge and a tag on its row, and the one a Smart Maker or a Chase Exit
// is moving says CHASING.

import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import type { ChasingMark } from "../chasing";
import { bookMid, buildLadder, clickAffordance, clickSide, depthTo, ladderGrid, ladderRowCount, nextCenter, ownByPrice, rowAt, shiftCenter, type LadderRow, type OwnAtPrice } from "../dom";
import { ladderRowPx, useDensity } from "../density";
import { cx, fmtCompact, fmtFixed, fmtUsd, sizeDecimals } from "../format";
import { readPref, writePref } from "../prefs";
import { barOpacity } from "../magnets";
import { absorptionAtPrice } from "../microflow";
import { useStore } from "../store";
import type { MicroAbsorption, Order } from "../types";
import { volumeNote } from "../volume";
import { zoneAtPrice, zoneLines, zonesFor } from "../xray";
import { AbsorptionTag } from "./FlowSignals";
import { BookGapNote } from "./BookGapNote";
import { useHeight } from "./ui";

const DOM_AUTO_KEY = "kerf.domAuto";
// the first column has room for the CHASING tag of an order a task is moving, and its size
const COLUMNS = "grid-cols-[minmax(62px,100px)_minmax(0,1fr)_64px_minmax(0,1fr)_minmax(0,1fr)]";

const NO_CHASING: ReadonlyMap<number, ChasingMark> = new Map();

const NO_ABSORPTIONS: readonly MicroAbsorption[] = [];

interface Drag {
  oid: number;
  fromPx: number;
  startY: number;
  /** the row under the pointer, once it has moved */
  toRow: number | null;
}

export function DomLadder(props: {
  coin: string;
  szd: number;
  pxMax?: number;
  /** the resting orders of this market */
  mine: Order[] | undefined;
  /** a price to build the grid on while the book has no two sides */
  fallbackPx: number;
  oneClick: boolean;
  /** the size of a 1-click order, USD: what a row says a click on it would send */
  oneClickUsd?: number;
  /** the orders the working Smart Makers and Chase Exits have on this market, by price (src/chasing.ts) */
  chasing?: ReadonlyMap<number, ChasingMark>;
  stale: string | undefined;
  /** drawn over the rows while the data is stale */
  veil: ReactNode;
  onPick: (px: string, element: HTMLElement) => void;
  onOneClick: (px: string, isBuy: boolean, element: HTMLElement) => void;
  onCancelLevel: (px: string) => void;
  /** a limit order of yours was dropped on another row */
  onMove: (oid: number, px: number, from: string, to: string) => void;
  /** a line for the card's note next to the switch */
  onNote: (text: string, error?: boolean) => void;
  /** the button that pops the ladder out, beside the first column's label */
  popButton?: ReactNode;
}) {
  const { coin, szd, pxMax } = props;
  const book = useStore((s) => s.book);
  const volume = useStore((s) => s.volume);
  // the liquidation zones X-Ray read for this market: a row inside one carries a thin bar on the ladder's edge
  const zones = useStore((s) => zonesFor(s.xray, props.coin));
  // the absorptions at the touch the desk saw on this market: the row of an absorbed price carries a badge
  const absorptionLog = useStore((s) => s.absorptions);
  const now = useStore((s) => s.state?.now ?? 0);
  const absorptions = absorptionLog.coin === props.coin ? absorptionLog.list : NO_ABSORPTIONS;
  const live = book && book.coin === coin ? book : null;
  const own = useMemo(() => ownByPrice(props.mine), [props.mine]);
  const [auto, setAutoState] = useState(() => readPref(DOM_AUTO_KEY, "on") !== "off");
  const [center, setCenter] = useState<{ coin: string; px: number } | null>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  // the place on the screen of the row under the pointer: its depth is read out above the rows, and it stays the row under
  // the pointer when the ladder moves (a price would stay behind)
  const [hover, setHover] = useState<number | null>(null);
  const chasing = props.chasing ?? NO_CHASING;
  const [listRef, listHeight] = useHeight<HTMLDivElement>();
  const rows = useRef<HTMLDivElement | null>(null);
  // one stable callback: a new one each frame would rebuild the height observer thirty times a second
  const setRows = useCallback(
    (element: HTMLDivElement | null) => {
      rows.current = element;
      listRef(element);
    },
    [listRef],
  );
  const setAuto = (on: boolean) => {
    setAutoState(on);
    writePref(DOM_AUTO_KEY, on ? "on" : "off");
  };

  // the rows are as tall as the density says (--row-ladder), and the page counts and hit-tests with the same height
  useDensity();
  const rowPx = ladderRowPx();
  const count = ladderRowCount(listHeight, rowPx);
  const mid = bookMid(live);
  const gridPx = mid ?? props.fallbackPx;
  const grid = ladderGrid(gridPx, szd, pxMax);
  const current = center && center.coin === coin ? center.px : null;
  // a ladder under the pointer does not slide away: auto-centering waits while an order is dragged
  const next = nextCenter(current, mid, grid, (count - 1) / 2, auto && drag === null);
  useEffect(() => {
    if (next !== null && next !== current) setCenter({ coin, px: next });
  }, [next, current, coin]);
  const centerPx = next ?? gridPx;
  const ready = live !== null && centerPx > 0;
  const ladder = useMemo(
    () => (ready ? buildLadder({ book: live, centerPx, count, szDecimals: szd, pxMax, volume: volume.coin === coin ? volume : null, own }) : null),
    [ready, live, centerPx, count, szd, pxMax, volume, coin, own],
  );

  // the order being dragged was filled or canceled meanwhile: nothing is left to drop
  useEffect(() => {
    if (drag && ![...own.values()].some((at) => at.moveOid === drag.oid)) setDrag(null);
  }, [drag, own]);
  // another market: nothing carries over
  useEffect(() => {
    setDrag(null);
    setHover(null);
  }, [coin]);

  if (!ladder) {
    return <div className="flex h-full items-center justify-center text-read text-fg-faint">Waiting for the order book...</div>;
  }

  const fmtPx = (px: number) => px.toFixed(ladder.decimals);
  const szDec = sizeDecimals(ladder.maxSize, szd);
  const volDec = sizeDecimals(ladder.maxVolume, szd);

  const recenter = () => {
    if (mid !== null) setCenter({ coin, px: nextCenter(null, mid, grid, 0, false) ?? centerPx });
  };

  const onClickRow = (row: LadderRow, element: HTMLElement) => {
    const px = fmtPx(row.px);
    if (!props.oneClick) {
      props.onPick(px, element);
      return;
    }
    const side = clickSide(row.px, ladder.bestBid, ladder.bestAsk);
    if (side === null) {
      props.onNote("this price is the middle of the spread: click above it to sell or below it to buy", true);
      return;
    }
    props.onOneClick(px, side === "buy", element);
  };

  const beginDrag = (event: ReactPointerEvent<HTMLElement>, row: LadderRow, at: OwnAtPrice) => {
    if (event.button !== 0 || at.moveOid === null) return;
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);
    setDrag({ oid: at.moveOid, fromPx: row.px, startY: event.clientY, toRow: null });
  };
  const moveDrag = (event: ReactPointerEvent<HTMLElement>) => {
    if (!drag || !rows.current) return;
    const toRow = rowAt(event.clientY, rows.current.getBoundingClientRect().top, ladder.rows.length, ladderRowPx());
    if (toRow !== drag.toRow) setDrag({ ...drag, toRow });
  };
  const endDrag = (event: ReactPointerEvent<HTMLElement>) => {
    if (!drag) return;
    event.currentTarget.releasePointerCapture?.(event.pointerId);
    const target = drag.toRow !== null ? ladder.rows[drag.toRow] : null;
    setDrag(null);
    if (target && target.px !== drag.fromPx) props.onMove(drag.oid, target.px, fmtPx(drag.fromPx), fmtPx(target.px));
  };

  const dropPx = drag && drag.toRow !== null ? ladder.rows[drag.toRow]?.px : undefined;
  // the row under the pointer: the book from the touch to it, and what a click there would do
  const hoverPx = hover !== null && !drag ? (ladder.rows[hover]?.px ?? null) : null;
  const depth = hoverPx !== null ? depthTo(live, hoverPx) : null;
  const volumeText = volumeNote(volume.coin === coin ? volume : null);
  return (
    <div className="flex h-full flex-col" data-dom-ladder>
      <div className="flex h-[22px] shrink-0 items-center gap-1 px-2">
        <button type="button" className="btn btn-sm px-0.5 text-read" onClick={recenter} disabled={mid === null} title="Center the ladder on the middle of the spread">
          Center
        </button>
        <span className="seg-group seg-group-sm grid-flow-col">
          <button
            type="button"
            aria-pressed={auto}
            className={cx("seg px-1", auto && "seg-on")}
            onClick={() => setAuto(!auto)}
            title={auto ? "Auto-center is on: the ladder follows the mid once it leaves the middle third of the rows. Click to keep the ladder where it is." : "Auto-center is off: the ladder stays where it is (the wheel moves it). Click to follow the mid."}
          >
            Auto
          </button>
        </span>
        {/* a side with no levels: said once, in this line (the rows below carry a price each, quoted or not) */}
        <BookGapNote inline bids={live?.bids.length ?? 0} asks={live?.asks.length ?? 0} />
        {/* one line, three tenants: a drag's note, the depth to the row under the pointer, else the volume's note (which stays in the page for a screen reader while the readout shows) */}
        {hoverPx !== null && (
          <span className="num min-w-0 flex-1 truncate text-right text-read text-fg-dim" data-hover-readout={fmtPx(hoverPx)} title="The row under the pointer: the size and the notional resting from the touch to this price, this price included">
            <span className="font-semibold text-fg-strong">{fmtPx(hoverPx)}</span>
            {depth ? (
              <>
                {" "}
                · Σ <span className={depth.side === "bid" ? "text-bid" : "text-ask"}>{fmtFixed(depth.sz, szDec)}</span> · <span className="text-fg">${fmtCompact(depth.usd)}</span>
                {!depth.complete && "+"}
              </>
            ) : (
              <span className="text-fg-faint"> · inside the spread</span>
            )}
          </span>
        )}
        <span
          className={hoverPx !== null ? "sr-only" : cx("min-w-0 flex-1 truncate font-sans text-read tabular-nums", drag ? "text-fg-strong" : "text-fg-faint")}
          title={drag ? undefined : `${volumeText}\nThe volume column counts only the trades this page received from the tape stream since it began recording this market: it is not read from candles and does not include earlier trades.`}
          data-volume-note
        >
          {drag ? (dropPx !== undefined ? `move ${fmtPx(drag.fromPx)} → ${fmtPx(dropPx)}` : "drop on a price to move the order") : volumeText}
        </span>
      </div>
      <div className={cx("grid h-[18px] shrink-0 items-center px-2", COLUMNS)}>
        <span className="flex items-center gap-1">
          <span className="label">Mine</span>
          {props.popButton}
        </span>
        <span className="label text-right">Bid</span>
        <span className="label text-center">Price</span>
        <span className="label text-left">Ask</span>
        <span className="label text-right">Volume</span>
      </div>
      <div className="relative min-h-0 flex-1">
        {props.stale && props.veil}
        <div
          ref={setRows}
          className="h-full overflow-hidden"
          onMouseLeave={() => setHover(null)}
          onWheel={(event) => {
            if (!live || event.deltaY === 0) return;
            setAuto(false);
            setCenter({ coin, px: shiftCenter(centerPx, event.deltaY > 0 ? -3 : 3, grid) });
          }}
        >
          {ladder.rows.map((row, slot) => {
            const px = fmtPx(row.px);
            const side = clickSide(row.px, ladder.bestBid, ladder.bestAsk);
            const total = row.buy + row.sell;
            const dropping = drag !== null && drag.toRow === slot;
            const zone = zones.length > 0 ? zoneAtPrice(zones, row.px, ladder.tick) : null;
            const zoneTip = zone ? zoneLines(zone, fmtPx).join("\n") : "";
            const absorbed = absorptions.length > 0 ? absorptionAtPrice(absorptions, row.px, ladder.tick, now, fmtPx) : null;
            // the order a Smart Maker or a Chase Exit rests here: its tag follows it from row to row as it is re-quoted
            const chased = row.own ? (chasing.get(row.px) ?? null) : null;
            const affordance = props.oneClick && !row.own ? clickAffordance(side, props.oneClickUsd ?? 0) : null;
            return (
              <div
                key={slot}
                data-ladder-row={px}
                data-public
                data-row-side={side ?? "mid"}
                style={{ height: "var(--row-ladder)" }}
                className={cx(
                  "group relative grid shrink-0 items-center px-2",
                  // locked, a click only copies the price, and the pointer says so
                  props.oneClick ? "cursor-pointer" : "cursor-copy",
                  COLUMNS,
                  row.best === "bid" && "bg-bid/[0.07]",
                  row.best === "ask" && "bg-ask/[0.07]",
                  row.inSpread && "bg-ink-900",
                  // yours: an edge in the side's colour and a tint along the whole row
                  row.own && (row.own.isBuy ? "bg-bid/[0.12] shadow-[inset_3px_0_0_rgb(var(--k-bid))]" : "bg-ask/[0.12] shadow-[inset_3px_0_0_rgb(var(--k-ask))]"),
                  dropping ? "bg-ink-700 outline outline-1 -outline-offset-1 outline-fg-dim" : props.oneClick ? (side === "buy" ? "hover:bg-bid/25" : side === "sell" ? "hover:bg-ask/25" : "hover:bg-ink-700") : "hover:bg-ink-700",
                )}
                title={
                  (props.oneClick
                    ? side === null
                      ? `${px}: the middle of the spread`
                      : `left click: post-only ${side === "buy" ? "BUY" : "SELL"} at ${px} · right click: cancel yours at ${px}`
                    : "1-click is off: a click copies this price (or sends it to the active price field). No order is sent.") + (zone ? `\n${zoneTip}` : "") + (absorbed ? `\n${absorbed.title}` : "")
                }
                onMouseMove={() => setHover(slot)}
                onClick={(event) => onClickRow(row, event.currentTarget)}
                onContextMenu={(event) => {
                  if (!props.oneClick) return;
                  event.preventDefault();
                  props.onCancelLevel(px);
                }}
              >
                {zone && <span data-magnet-zone={zone.side} className={cx("absolute inset-y-0 right-0 w-1", zone.side === "long" ? "bg-ask" : "bg-bid")} style={{ opacity: barOpacity(zone, zones) }} title={zoneTip} />}
                <span className="relative flex min-w-0 items-center overflow-hidden">
                  {row.own && (
                    <span
                      data-own-chip={px}
                      data-chasing={chased ? chased.side : undefined}
                      className={cx(
                        "inline-flex min-w-0 select-none items-center gap-0.5 border px-0.5 text-caption font-bold leading-3",
                        row.own.isBuy ? "border-bid/70 bg-bid/20 text-bid" : "border-ask/70 bg-ask/20 text-ask",
                        chased && "chasing-tag",
                        row.own.moveOid !== null && "cursor-grab touch-none active:cursor-grabbing",
                      )}
                      title={`${chased ? `${chased.label}: ${chased.exit ? "Chase Exit" : "Smart Maker"} #${chased.id} is moving this order with the best ${chased.side} (re-quoted ${chased.requotes}x so far)\n` : ""}${row.own.count} order${row.own.count === 1 ? "" : "s"} of yours at ${px}: ${row.own.isBuy ? "buy" : "sell"} ${fmtUsd(row.own.usd)}${
                        row.own.moveOid !== null ? `\ndrag to another price to move ${row.own.count === 1 ? "it" : `order #${row.own.moveOid}`}` : "\nnot movable here: an engine of the desk manages it"
                      }`}
                      onPointerDown={(event) => beginDrag(event, row, row.own!)}
                      onPointerMove={moveDrag}
                      onPointerUp={endDrag}
                      onPointerCancel={() => setDrag(null)}
                      onClick={(event) => event.stopPropagation()}
                    >
                      {/* the tag, then the size: short of room the size gives way (with an ellipsis), never the tag */}
                      <span className="truncate">
                        {chased ? (
                          <>
                            {chased.label} <span className="font-normal">${fmtCompact(row.own.usd)}</span>
                          </>
                        ) : (
                          `${row.own.isBuy ? "BUY" : "SELL"} $${fmtCompact(row.own.usd)}`
                        )}
                      </span>
                    </span>
                  )}
                  {/* armed: the row under the pointer says which side a click sends, and how much */}
                  {affordance && (
                    <span data-click-affordance={side ?? ""} className={cx("hidden whitespace-nowrap text-read font-bold leading-3 group-hover:inline", side === "buy" ? "text-bid" : "text-ask")}>
                      {affordance}
                    </span>
                  )}
                  {absorbed && <AbsorptionTag badge={absorbed} />}
                </span>
                <span className="relative h-full">
                  {row.bid > 0 && <span className="dom-depth-bid absolute inset-y-[2px] right-0" style={{ width: `${Math.min(100, (row.bid / ladder.maxSize) * 100)}%` }} />}
                  <span className="num relative block text-right text-read leading-[19px] text-fg">{row.bid > 0 ? fmtFixed(row.bid, szDec) : ""}</span>
                </span>
                <span className={cx("num relative text-center text-read group-hover:font-bold", row.best === "bid" ? "font-bold text-bid" : row.best === "ask" ? "font-bold text-ask" : row.inSpread ? "text-fg-faint group-hover:text-fg-strong" : "text-fg-dim group-hover:text-fg-strong")}>{px}</span>
                <span className="relative h-full">
                  {row.ask > 0 && <span className="dom-depth-ask absolute inset-y-[2px] left-0" style={{ width: `${Math.min(100, (row.ask / ladder.maxSize) * 100)}%` }} />}
                  <span className="num relative block text-left text-read leading-[19px] text-fg">{row.ask > 0 ? fmtFixed(row.ask, szDec) : ""}</span>
                </span>
                <span
                  className="relative h-full"
                  title={total > 0 ? `traded here since the recording began: ${fmtFixed(row.buy, szDec)} bought by aggressive buyers, ${fmtFixed(row.sell, szDec)} sold into bids` : undefined}
                >
                  {total > 0 && (
                    <span className="absolute inset-y-[2px] right-0 flex" style={{ width: `${Math.min(100, (total / ladder.maxVolume) * 100)}%` }}>
                      <span className="dom-vol-buy h-full" style={{ flex: row.buy }} />
                      <span className="dom-vol-sell h-full" style={{ flex: row.sell }} />
                    </span>
                  )}
                  <span className="num relative block text-right text-read leading-[19px] text-fg">{total > 0 ? fmtFixed(total, volDec) : ""}</span>
                </span>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
