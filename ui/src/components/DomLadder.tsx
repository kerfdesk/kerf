// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The DOM view of the order book card: a vertical price ladder on the market's tick grid. Each row
// is one price: the book's bid and ask size, what is yours resting there, and the volume traded
// there since this page began recording the market's tape. Click places or copies a price exactly
// like the BOOK view; your own limit order can be dragged to another row. The row under the pointer is lit, with the
// depth from the touch to it in the line above the rows; with 1-click armed it also says which side and what size a
// click on it would send. An order of yours is an edge and a tag on its row, and the one a Smart Maker or a Chase Exit
// is moving says CHASING.

import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type CSSProperties,
} from "react";
import type { ChasingMark } from "../chasing";
import {
  bookMid,
  buildLadder,
  clickAffordance,
  clickSide,
  depthTo,
  ladderGrid,
  ladderRowCount,
  nextCenter,
  ownByPrice,
  rowAt,
  rowOrderPx,
  shiftCenter,
  type LadderRow,
  type OwnAtPrice,
} from "../dom";
import { ladderRowPx, useDensity } from "../density";
import { columnSizes, cx, fmtCompact, fmtFixed, fmtSz, fmtUsd, priceEm, priceHead, sizeDecimals, pxText } from "../format";
import { useDesk } from "../deskShell";
import { readPref, writePref } from "../prefs";
import { barOpacity } from "../magnets";
import { absorptionAtPrice } from "../microflow";
import { useStore } from "../store";
import { SLIDE_MAX_ROWS, barEase, slideFrom, useBookRefresh, useCalmMotion, useOnBeat, useShownBook } from "../bookCalm";
import type { MicroAbsorption, Order } from "../types";
import { volumeNote } from "../volume";
import { zoneAtPrice, zoneLines, zonesFor } from "../xray";
import { AbsorptionTag } from "./FlowSignals";
import { BookGapNote } from "./BookGapNote";
import { useHeight } from "./ui";

const DOM_AUTO_KEY = "kerf.domAuto";
// the first column has room for the CHASING tag of an order a task is moving, and its size
// in a narrow panel (its width in letters of its text) the sizes come first: your own order's tag is short, and the volume is its bar, with the figure in the hint
// the price is as wide as its number (`--dom-px`, set on the ladder): 1,234,567 and 0.00001234 have their room, and the sizes the rest
const COLUMNS = "grid-cols-[minmax(62px,100px)_minmax(0,1fr)_max(64px,var(--dom-px))_minmax(0,1fr)_minmax(0,1fr)]";
const LEAN_COLUMNS =
  "grid-cols-[minmax(62px,1fr)_minmax(0,1fr)_var(--dom-px)_minmax(0,1fr)_minmax(0,1fr)] [@container_(max-width:21em)]:grid-cols-[34px_minmax(0,1fr)_var(--dom-px)_minmax(0,1fr)_minmax(0,0.4fr)]";
const VOLUME_WORDS = "[@container_(max-width:21em)]:hidden";

const NO_CHASING: ReadonlyMap<number, ChasingMark> = new Map();

const NO_ABSORPTIONS: readonly MicroAbsorption[] = [];

interface Drag {
  /** the market of the order: a ladder that has gone to another one has no price to drop it on */
  coin: string;
  oid: number;
  /** the pointer that holds the order */
  pointer: number;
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
  const lean = useDesk().shell === "modes";
  const quote = useStore((s) => s.marketByCoin.get(coin)?.quote);
  // the book as drawn: four frames a second in Calm, every update in Live (src/bookCalm.ts)
  const book = useShownBook();
  const calm = useCalmMotion();
  // your orders and their tags are drawn with the book's frames (src/bookCalm.ts useOnBeat)
  const refresh = useBookRefresh() === "calm";
  const mineNow = useOnBeat(props.mine, book, refresh);
  const chasingNow = useOnBeat(props.chasing, book, refresh);
  // the traded volume by price comes with every print of the tape, the zones, the absorptions and the clock with their own messages: in Calm
  // they are drawn with the book's frames too (src/bookCalm.ts useOnBeat), so the ladder keeps four frames a second
  const volume = useOnBeat(
    useStore((s) => s.volume),
    book,
    refresh,
  );
  // the liquidation zones X-Ray read for this market: a row inside one carries a thin bar on the ladder's edge
  const zones = useOnBeat(
    useStore((s) => zonesFor(s.xray, props.coin)),
    book,
    refresh,
  );
  // the absorptions at the touch the desk saw on this market: the row of an absorbed price carries a badge
  const absorptionLog = useOnBeat(
    useStore((s) => s.absorptions),
    book,
    refresh,
  );
  const now = useOnBeat(
    useStore((s) => s.state?.now ?? 0),
    book,
    refresh,
  );
  const absorptions =
    absorptionLog.coin === props.coin ? absorptionLog.list : NO_ABSORPTIONS;
  const live = book && book.coin === coin ? book : null;
  const own = useMemo(() => ownByPrice(mineNow), [mineNow]);
  const [auto, setAutoState] = useState(
    () => readPref(DOM_AUTO_KEY, "on") !== "off",
  );
  const [center, setCenter] = useState<{ coin: string; px: number } | null>(
    null,
  );
  // (cleared by the effect below after the drawing; until then a drag of another market is not one of this ladder's)
  const [dragged, setDrag] = useState<Drag | null>(null);
  const drag = dragged?.coin === coin ? dragged : null;
  // the place on the screen of the row under the pointer: its depth is read out above the rows, and it stays the row under
  // the pointer when the ladder moves (a price would stay behind)
  const [hover, setHover] = useState<number | null>(null);
  const chasing = chasingNow ?? NO_CHASING;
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
  // a ladder under the pointer does not slide away: auto-centering waits while an order is dragged, and while a button is down on it: the press and
  // its click are on one price. It goes on after the click (the click comes right after the release, and a frame between them would move the row).
  const [pressed, setPressed] = useState(false);
  useEffect(() => {
    if (!pressed) return;
    let timer = 0;
    const release = () => {
      timer = window.setTimeout(() => setPressed(false), 0);
    };
    window.addEventListener("pointerup", release, true);
    window.addEventListener("pointercancel", release, true);
    window.addEventListener("blur", release);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("pointerup", release, true);
      window.removeEventListener("pointercancel", release, true);
      window.removeEventListener("blur", release);
    };
  }, [pressed]);
  const next = nextCenter(
    current,
    mid,
    grid,
    (count - 1) / 2,
    auto && drag === null && !pressed,
  );
  useEffect(() => {
    if (next !== null && next !== current) setCenter({ coin, px: next });
  }, [next, current, coin]);
  const centerPx = next ?? gridPx;
  const ready = live !== null && centerPx > 0;
  const ladder = useMemo(
    () =>
      ready
        ? buildLadder({
            book: live,
            centerPx,
            count,
            szDecimals: szd,
            pxMax,
            volume: volume.coin === coin ? volume : null,
            own,
          })
        : null,
    [ready, live, centerPx, count, szd, pxMax, volume, coin, own],
  );

  // the order being dragged was filled or canceled meanwhile: nothing is left to drop
  useEffect(() => {
    if (drag && ![...own.values()].some((at) => at.moveOid === drag.oid))
      setDrag(null);
  }, [drag, own]);
  // another market: nothing carries over
  useEffect(() => {
    setDrag(null);
    setHover(null);
  }, [coin]);

  // A drag lives on the window, not on the chip it began on. The wheel moves the ladder under a held order: the order's row is then drawn
  // three rows away, with a new chip, and the chip that held the pointer is gone. Its pointerup never came, so the drag stayed for good:
  // its note in the head, and the ladder no longer following the market, which waits for a drag to end (LEDGER 75). Now the release is
  // heard wherever it lands, and the order goes to the price under the pointer then: the wheel during a drag brings a far price in reach.
  const dragNow = useRef({ drag, ladder, onMove: props.onMove });
  dragNow.current = { drag, ladder, onMove: props.onMove };
  const dragging = drag !== null;
  useEffect(() => {
    if (!dragging) return;
    const move = (event: PointerEvent) => {
      const { drag: held, ladder: shown } = dragNow.current;
      // a second finger on a touch screen is not the pointer that holds the order
      if (event.pointerId !== held?.pointer) return;
      if (!held || !shown || !rows.current) return;
      const toRow = rowAt(event.clientY, rows.current.getBoundingClientRect().top, shown.rows.length, ladderRowPx());
      if (toRow !== held.toRow) setDrag({ ...held, toRow });
    };
    const release = (event: PointerEvent) => {
      const { drag: held, ladder: shown, onMove } = dragNow.current;
      if (event.pointerId !== held?.pointer) return;
      setDrag(null);
      // the click that follows this release is the drag's own end, not a press on the row it ended over
      const swallow = (event: MouseEvent) => event.stopPropagation();
      window.addEventListener("click", swallow, true);
      window.setTimeout(() => window.removeEventListener("click", swallow, true), 0);
      if (!held || !shown) return;
      const target = held.toRow !== null ? shown.rows[held.toRow] : null;
      if (target && target.px !== held.fromPx) onMove(held.oid, target.px, held.fromPx.toFixed(shown.decimals), target.px.toFixed(shown.decimals));
    };
    const cancel = () => setDrag(null);
    const cancelled = (event: PointerEvent) => event.pointerId === dragNow.current.drag?.pointer && setDrag(null);
    window.addEventListener("pointermove", move, true);
    window.addEventListener("pointerup", release, true);
    window.addEventListener("pointercancel", cancelled, true);
    window.addEventListener("blur", cancel);
    return () => {
      window.removeEventListener("pointermove", move, true);
      window.removeEventListener("pointerup", release, true);
      window.removeEventListener("pointercancel", cancelled, true);
      window.removeEventListener("blur", cancel);
    };
  }, [dragging]);

  // the ladder moved its center one to three rows since the frame before (Calm): the rows are drawn where they were and slide into place;
  // the depth bars ease while the rows keep their prices, and are drawn at once in a frame whose rows moved
  const drawnCenter = useRef<{ coin: string; px: number } | null>(null);
  const tick = ladder?.tick ?? 0;
  const lastCenter = drawnCenter.current && drawnCenter.current.coin === coin ? drawnCenter.current.px : null;
  const movedRows = lastCenter !== null && tick > 0 ? Math.round((centerPx - lastCenter) / tick) : 0;
  if (ladder) drawnCenter.current = { coin, px: centerPx };
  const slideBox = useRef<HTMLDivElement | null>(null);
  // highest price first: a center that rose puts each price lower on the ladder, so the rows start above their places
  const slidePx = calm && Math.abs(movedRows) <= SLIDE_MAX_ROWS ? -movedRows * rowPx : 0;
  // the width of a column of sizes (a bar spans it), for the easing of the bars: read after each frame
  const columnWidth = useRef(0);
  useLayoutEffect(() => {
    slideFrom(slideBox.current, slidePx);
    columnWidth.current = slideBox.current?.querySelector("[data-depth-bar]")?.parentElement?.clientWidth ?? 0;
  });
  const easeOn = calm && lastCenter !== null && movedRows === 0;
  const bars = useRef<{ coin: string; slots: Map<number, [number, number]> } | null>(null);
  const lastBars = bars.current && bars.current.coin === coin ? bars.current.slots : null;
  const nextBars = new Map<number, [number, number]>();
  if (ladder) bars.current = { coin, slots: nextBars };

  if (!ladder) {
    return (
      <div className="flex h-full items-center justify-center text-read text-fg-faint">
        Waiting for the order book…
      </div>
    );
  }

  const fmtPx = (px: number) => px.toFixed(ladder.decimals);
  // the price as it is read, with separators like the book's (`fmtPx` is the number that is sent and copied)
  const shown = (px: number) => fmtFixed(px, ladder.decimals);
  const pxWidth = `${priceEm(shown(ladder.rows[0]?.px ?? 0)).toFixed(2)}em`;
  const columns = lean ? LEAN_COLUMNS : COLUMNS;
  const szDec = sizeDecimals(ladder.maxSize, szd);
  const sizeText = columnSizes(ladder.maxSize, szd, 1e6);
  const volumeSize = columnSizes(ladder.maxVolume, szd, 1e6);

  const recenter = () => {
    if (mid !== null)
      setCenter({
        coin,
        px: nextCenter(null, mid, grid, 0, false) ?? centerPx,
      });
  };

  // what a click on a row sends: the row's price, or the nearest one the exchange takes where the row is past a change of the number of digits
  const sentPx = (px: number, isBuy: boolean) => {
    const sent = rowOrderPx(px, isBuy, szd, pxMax);
    return sent === px ? fmtPx(px) : pxText(sent);
  };
  const onClickRow = (row: LadderRow, element: HTMLElement) => {
    const px = fmtPx(row.px);
    if (!props.oneClick) {
      props.onPick(px, element);
      return;
    }
    const side = clickSide(row.px, ladder.bestBid, ladder.bestAsk);
    if (side === null) {
      props.onNote(
        "this price is the middle of the spread: click above it to sell or below it to buy",
        true,
      );
      return;
    }
    props.onOneClick(sentPx(row.px, side === "buy"), side === "buy", element);
  };

  const beginDrag = (
    event: ReactPointerEvent<HTMLElement>,
    row: LadderRow,
    at: OwnAtPrice,
  ) => {
    if (event.button !== 0 || at.moveOid === null) return;
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);
    setDrag({
      coin,
      oid: at.moveOid,
      pointer: event.pointerId,
      fromPx: row.px,
      startY: event.clientY,
      toRow: null,
    });
  };

  const dropPx =
    drag && drag.toRow !== null ? ladder.rows[drag.toRow]?.px : undefined;
  // the row under the pointer: the book from the touch to it, and what a click there would do
  const hoverPx =
    hover !== null && !drag ? (ladder.rows[hover]?.px ?? null) : null;
  const depth = hoverPx !== null ? depthTo(live, hoverPx) : null;
  const volumeText = volumeNote(volume.coin === coin ? volume : null);
  return (
    <div className="flex h-full flex-col text-read" style={{ "--dom-px": pxWidth, ...(lean ? { containerType: "inline-size" } : {}) } as CSSProperties} data-dom-ladder>
      <div className="flex min-h-[26px] shrink-0 items-center gap-1 px-1.5">
        <button
          type="button"
          className="btn btn-sm shrink-0 px-1.5 text-read"
          onClick={recenter}
          disabled={mid === null}
          title="Center the ladder on the middle of the spread"
        >
          Center
        </button>
        <span className="seg-group seg-group-sm grid-flow-col">
          <button
            type="button"
            aria-pressed={auto}
            className={cx("seg px-1", auto && "seg-on")}
            onClick={() => setAuto(!auto)}
            title={
              auto
                ? "Auto-center is on: the ladder follows the mid once it leaves the middle third of the rows. Click to keep the ladder where it is."
                : "Auto-center is off: the ladder stays where it is (the wheel moves it). Click to follow the mid."
            }
          >
            Auto
          </button>
        </span>
        {/* a side with no levels: said once, in this line (the rows below carry a price each, quoted or not) */}
        <BookGapNote
          inline
          bids={live?.bids.length ?? 0}
          asks={live?.asks.length ?? 0}
        />
        {/* one line, three tenants: a drag's note, the depth to the row under the pointer, else the volume's note (which stays in the page for a screen reader while the readout shows) */}
        {hoverPx !== null && (
          // In a narrow ladder (a 1024 px window, or text 15 at 1440) the line had no room for "60,255 · Σ 127.024 · $7.7M" and its end was cut:
          // the dollars, the one figure the readout is for. The price goes first when there is no room (it is the row under the pointer,
          // written in the row itself): the two parts wrap, the line shows the last of them, and the sum is whole.
          <span
            className="num flex h-[1lh] min-w-0 flex-1 flex-wrap-reverse content-end justify-end overflow-hidden text-read text-fg-dim"
            data-hover-readout={fmtPx(hoverPx)}
            title="The row under the pointer: the size and the notional resting from the touch to this price, this price included"
          >
            <span className="whitespace-pre font-semibold text-fg-strong" data-readout-px>
              {shown(hoverPx)}
              <span className={cx("font-normal", depth ? "text-fg-dim" : "text-fg-faint")}> · </span>
            </span>
            {depth ? (
              <span className="min-w-0 max-w-full truncate [word-spacing:-0.12em]" data-readout-depth>
                Σ{" "}
                <span
                  className={
                    depth.side === "bid" ? "text-bid" : "text-side-sell"
                  }
                >
                  {depth.sz >= 1e6 ? fmtCompact(depth.sz) : fmtSz(depth.sz, szDec)}
                </span>{" "}
                · <span className="text-fg">${fmtCompact(depth.usd)}</span>
                {!depth.complete && "+"}
              </span>
            ) : (
              <span className="min-w-0 max-w-full truncate text-fg-faint" data-readout-depth>
                inside the spread
              </span>
            )}
          </span>
        )}
        <span
          className={
            hoverPx !== null
              ? "sr-only"
              : cx(
                  "min-w-0 flex-1 font-sans text-read tabular-nums",
                  drag ? "truncate text-fg-strong" : "h-[1lh] overflow-hidden text-fg-faint",
                )
          }
          title={
            drag
              ? undefined
              : `${volumeText}\nThe volume column counts only the trades this page received from the tape stream since it began recording this market: it is not read from candles and does not include earlier trades.`
          }
          data-volume-note
        >
          {drag
            ? dropPx !== undefined
              ? `move ${shown(drag.fromPx)} → ${shown(dropPx)}`
              : "drop on a price to move the order"
            : (
              // each part is whole or not there: what has no room beside Center and Auto goes to a second line, and the row shows the first (the tooltip has all of it)
              <>
                <span className="inline-block w-px" aria-hidden="true" />
                <wbr />
                {volumeText.split(/ (?=· )/).map((part, i) => (
                  <Fragment key={i}>
                    {i > 0 && " "}
                    <span className="whitespace-nowrap">{part}</span>
                  </Fragment>
                ))}
              </>
            )}
        </span>
      </div>
      <div className={cx("grid h-[18px] shrink-0 items-center px-2", columns)}>
        <span className="flex items-center gap-1">
          <span className="label">Mine</span>
          {props.popButton}
        </span>
        <span className="label text-right">Bid</span>
        {/* in a narrow panel the currency is in the hint alone: with it the three heads stood as one word, "BidPrice, $Ask" */}
        <span className="label whitespace-nowrap text-center" title={lean ? priceHead("Price", quote) : undefined}>
          Price{lean && <span className={VOLUME_WORDS}>{priceHead("Price", quote).slice("Price".length)}</span>}
        </span>
        <span className="label text-left">Ask</span>
        <span className={cx("label text-right", VOLUME_WORDS)}>Volume</span>
      </div>
      <div className="relative min-h-0 flex-1">
        {props.stale && props.veil}
        <div
          ref={setRows}
          onPointerDownCapture={() => setPressed(true)}
          className="h-full overflow-hidden"
          onMouseLeave={() => setHover(null)}
          onWheel={(event) => {
            if (!live || event.deltaY === 0) return;
            setAuto(false);
            setCenter({
              coin,
              px: shiftCenter(centerPx, event.deltaY > 0 ? -3 : 3, grid),
            });
          }}
        >
          <div ref={slideBox} data-ladder-rows>
          {ladder.rows.map((row, slot) => {
            const px = fmtPx(row.px);
            const side = clickSide(row.px, ladder.bestBid, ladder.bestAsk);
            const total = row.buy + row.sell;
            const bidShare = row.bid > 0 ? Math.min(1, row.bid / ladder.maxSize) : 0;
            const askShare = row.ask > 0 ? Math.min(1, row.ask / ladder.maxSize) : 0;
            const wasBars = lastBars?.get(slot);
            nextBars.set(slot, [bidShare, askShare]);
            const dropping = drag !== null && drag.toRow === slot;
            const zone =
              zones.length > 0 ? zoneAtPrice(zones, row.px, ladder.tick) : null;
            const zoneTip = zone ? zoneLines(zone, fmtPx).join("\n") : "";
            const absorbed =
              absorptions.length > 0
                ? absorptionAtPrice(
                    absorptions,
                    row.px,
                    ladder.tick,
                    now,
                    fmtPx,
                  )
                : null;
            // the order a Smart Maker or a Chase Exit rests here: its tag follows it from row to row as it is re-quoted
            const chased = row.own ? (chasing.get(row.px) ?? null) : null;
            const affordance =
              props.oneClick && !row.own
                ? clickAffordance(side, props.oneClickUsd ?? 0)
                : null;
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
                  columns,
                  row.best === "bid" && "bg-bid/[0.07]",
                  row.best === "ask" && "bg-side-sell/[0.07]",
                  row.inSpread && "bg-ink-900",
                  // yours: an edge in the side's colour and a tint along the whole row
                  row.own &&
                    (row.own.isBuy
                      ? "bg-bid/[0.12] shadow-[inset_3px_0_0_rgb(var(--k-bid))]"
                      : "bg-side-sell/[0.12] shadow-[inset_3px_0_0_rgb(var(--k-side-sell))]"),
                  dropping
                    ? "bg-ink-700 outline outline-1 -outline-offset-1 outline-fg-dim"
                    : props.oneClick
                      ? side === "buy"
                        ? "hover:bg-bid/25"
                        : side === "sell"
                          ? "hover:bg-side-sell/25"
                          : "hover:bg-ink-700"
                      : "hover:bg-ink-700",
                )}
                title={
                  (props.oneClick
                    ? side === null
                      ? `${px}: the middle of the spread`
                      : `left click: post-only ${side === "buy" ? "BUY" : "SELL"} at ${sentPx(row.px, side === "buy")}${sentPx(row.px, side === "buy") === px ? "" : ` (the nearest price the exchange takes: ${px} has too many digits)`} · right click: cancel yours at ${px}`
                    : "1-click is off: a click copies this price (or sends it to the active price field). No order is sent.") +
                  (zone ? `\n${zoneTip}` : "") +
                  (absorbed ? `\n${absorbed.title}` : "")
                }
                onMouseMove={() => setHover(slot)}
                onClick={(event) => onClickRow(row, event.currentTarget)}
                onContextMenu={(event) => {
                  if (!props.oneClick) return;
                  event.preventDefault();
                  props.onCancelLevel(px);
                }}
              >
                {zone && (
                  <span
                    data-magnet-zone={zone.side}
                    className={cx(
                      "absolute inset-y-0 right-0 w-1",
                      zone.side === "long" ? "bg-ask" : "bg-bid",
                    )}
                    style={{ opacity: barOpacity(zone, zones) }}
                    title={zoneTip}
                  />
                )}
                <span className="relative flex min-w-0 items-center overflow-hidden">
                  {row.own && (
                    <span
                      data-own-chip={px}
                      data-chasing={chased ? chased.side : undefined}
                      className={cx(
                        "inline-flex min-w-0 select-none items-center gap-0.5 border px-0.5 text-caption font-bold leading-3",
                        row.own.isBuy
                          ? "border-bid/70 bg-bid/20 text-bid"
                          : "border-side-sell/70 bg-side-sell/20 text-side-sell",
                        chased && "chasing-tag",
                        row.own.moveOid !== null &&
                          "cursor-grab touch-none active:cursor-grabbing",
                      )}
                      title={`${chased ? `${chased.label}: ${chased.exit ? "Chase Exit" : "Smart Maker"} #${chased.id} is moving this order with the best ${chased.side} (re-quoted ${chased.requotes}x so far)\n` : ""}${row.own.count} order${row.own.count === 1 ? "" : "s"} of yours at ${px}: ${row.own.isBuy ? "buy" : "sell"} ${fmtUsd(row.own.usd)}${
                        row.own.moveOid !== null
                          ? `\ndrag to another price to move ${row.own.count === 1 ? "it" : `order #${row.own.moveOid}`}`
                          : "\nnot movable here: an engine of the desk manages it"
                      }`}
                      onPointerDown={(event) => beginDrag(event, row, row.own!)}
                      onClick={(event) => event.stopPropagation()}
                    >
                      {/* the tag, then the size: short of room the size gives way (with an ellipsis), never the tag */}
                      <span className="truncate">
                        {chased ? (
                          <>
                            {chased.label}{" "}
                            <span className="font-normal">
                              ${fmtCompact(row.own.usd)}
                            </span>
                          </>
                        ) : (
                          `${row.own.isBuy ? "BUY" : "SELL"} $${fmtCompact(row.own.usd)}`
                        )}
                      </span>
                    </span>
                  )}
                  {/* armed: the row under the pointer says which side a click sends, and how much */}
                  {affordance && (
                    <span
                      data-click-affordance={side ?? ""}
                      className={cx(
                        "hidden whitespace-nowrap text-read font-bold leading-3 group-hover:inline",
                        side === "buy" ? "text-bid" : "text-side-sell",
                      )}
                    >
                      {affordance}
                    </span>
                  )}
                  {absorbed && <AbsorptionTag badge={absorbed} />}
                </span>
                <span className="relative h-full">
                  {/* always drawn (at 0 it has no width): a bar that eases needs the same element from frame to frame */}
                  <span
                    className="dom-depth-bid absolute inset-y-[2px] right-0 w-full"
                    data-depth-bar
                    style={{
                      transform: `scaleX(${bidShare})`,
                      transformOrigin: "right",
                      transition: barEase(easeOn, wasBars?.[0], bidShare, columnWidth.current),
                    }}
                  />
                  <span className="num relative block text-right text-read leading-[19px] text-fg">
                    {row.bid > 0 ? sizeText(row.bid) : ""}
                  </span>
                </span>
                <span
                  className={cx(
                    "num relative text-center text-read group-hover:font-bold",
                    row.best === "bid"
                      ? "font-bold text-bid"
                      : row.best === "ask"
                        ? "font-bold text-side-sell"
                        : row.inSpread
                          ? "text-fg-faint group-hover:text-fg-strong"
                          : "text-fg-dim group-hover:text-fg-strong",
                  )}
                >
                  {shown(row.px)}
                </span>
                <span className="relative h-full">
                  <span
                    className="dom-depth-ask absolute inset-y-[2px] left-0 w-full"
                    data-depth-bar
                    style={{
                      transform: `scaleX(${askShare})`,
                      transformOrigin: "left",
                      transition: barEase(easeOn, wasBars?.[1], askShare, columnWidth.current),
                    }}
                  />
                  <span className="num relative block text-left text-read leading-[19px] text-fg">
                    {row.ask > 0 ? sizeText(row.ask) : ""}
                  </span>
                </span>
                <span
                  className="relative h-full"
                  title={
                    total > 0
                      ? `traded here since the recording began: ${fmtFixed(row.buy, szDec)} bought by aggressive buyers, ${fmtFixed(row.sell, szDec)} sold into bids`
                      : undefined
                  }
                >
                  {total > 0 && (
                    <span
                      className="absolute inset-y-[2px] right-0 flex"
                      style={{
                        width: `${Math.min(100, (total / ladder.maxVolume) * 100)}%`,
                      }}
                    >
                      <span
                        className="dom-vol-buy h-full"
                        style={{ flex: row.buy }}
                      />
                      <span
                        className="dom-vol-sell h-full"
                        style={{ flex: row.sell }}
                      />
                    </span>
                  )}
                  <span className={cx("num relative block text-right text-read leading-[19px] text-fg", VOLUME_WORDS)}>
                    {total > 0 ? volumeSize(total) : ""}
                  </span>
                </span>
              </div>
            );
          })}
          </div>
        </div>
      </div>
    </div>
  );
}
