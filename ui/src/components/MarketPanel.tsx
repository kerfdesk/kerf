// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

import { copyOut } from "../copyOut";
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { useMenuPlace } from "../placeMenu";
import { createPortal } from "react-dom";
import { createPref } from "../prefs";
import { rememberLevels, type BookMemory } from "../book";
import { CALM_PULSE_GAP_MS, barEase, sideShift, slideFrom, useBookRefresh, useCalmMotion, useOnBeat, useShownBook, useShownBookOf } from "../bookCalm";
import { chasingByPrice, chasingMarks, type ChasingMark } from "../chasing";
import { clickAffordance, depthTo, oneClickChip, oneClickWords } from "../dom";
import { isSpot, marketName, spotTokens } from "../carry";
import { saveDesk, useDesk } from "../deskShell";
import { useDeskZone } from "../deskTime";
import {
  MARKET_TAB_KEY,
  cockpitPref,
  domViewPref,
  favoritesOnlyPref,
  marketTabPref,
  tapeGroupingPref,
  whaleMinUsdPref,
} from "../deskPrefs";
import {
  domExtra,
  domExtraPx,
  keepsQuickSize,
  showsFlowStrip,
} from "../cockpit";
import { useLinkedCoin } from "../linkStore";
import { DexTag } from "./DexTag";
import { LinkChip } from "./LinkChip";
import type { DomView, MarketTab } from "../layouts";
import { cx, fmtBps, fmtClock, fmtCompact, fmtFixed, fmtPct, fmtSignedBps, fmtSignedUsd, fmtSizeUsd, fmtTick, fmtTickPx, fmtUsd, pnlTone, priceHead, pxDecimals, columnSizes, symbolOf, pxText } from "../format";
import { share } from "../shareMode";
import { ONE_CLICK_NOTE, canceledAt, oneClickPlaced } from "../notices";
import { MIN_ORDER_USD } from "../order";
import { barOpacity } from "../magnets";
import {
  flash,
  getSnapshot,
  post,
  sendPrice,
  usePriceTargetLabel,
  useStore,
} from "../store";
import { holdingsUnread } from "../unifiedAccount";
import { lockNow, useEntryLock } from "../tiltStore";
import {
  LARGE_FLOOR_USD,
  LARGE_MEDIAN_MULT,
  autoLargeFrom,
  columnDecimals,
  cvdSplit,
  fmtDelta,
  fmtPrintUsd,
  tapeRowCount,
  tapeUnits,
  unitRows,
  unitsAtLeast,
  userLargeUsd,
  type TapeRow,
} from "../tape";
import { tapeRowPx, useDensity } from "../density";
import { missingDexLines, startNote } from "../marketsNote";
import { RepeatedPress } from "../errors";
import { sendOneClick } from "../oneClick";
import { ONE_CLICK_USD_KEY, armOneClick } from "../oneClickArm";
import { orderToast, toast, toastError } from "../toast";
import type {
  BookLevel,
  CvdWindow,
  LeverageView,
  Market,
  MarketsRefreshAnswer,
  Order,
  Position,
  State,
  TapePrint,
  XrayMagnet,
} from "../types";
import { useTicketOnScreen } from "../ticketPresence";
import { usdShort, whaleFilterUsd } from "../whale";
import { zoneAtPrice, zoneLines, zonesFor } from "../xray";
import { absorptionAtPrice } from "../microflow";
import type { MicroAbsorption } from "../types";
import { ReferenceQuotes } from "./DeskChips";
import { DomLadder } from "./DomLadder";
import { LeverageButton } from "./LeverageButton";
import { useProMetrics } from "../pro";
import { BookSignals } from "./BookSignals";
import { HeadButton, HeadTool, headTool } from "./trading/headKit";
import { useTextSize } from "../workspacePrefs";
import { HelpDot } from "./HelpDot";
import { PanelHeadContent } from "./workspace/PanelHead";
import { AbsorptionTag } from "./FlowSignals";
import { BookGapNote } from "./BookGapNote";
import { MarketText } from "./MarketText";
import { PopButton } from "./PopButton";
import { CloseOne, CloseOneIdle } from "./PositionActions";

import { XrayArea } from "./XrayPanel";
import { ISO_ADL_HINT } from "./RadarPanel";
import { useFold } from "./fold";
import { WhaleFilter } from "./WhaleFilter";
import { WholeInput } from "../wholeNumber";
import { EmptyState, useAmountField, useHeight, useWidth } from "./ui";
import { revealScrollTop } from "../workspaceLayout";
import {
  LEVERAGE_TIP,
  MARK_ORACLE_TIP,
  SPREAD_TIP,
  tickLotTip,
} from "../glossary";
import { useOpenFocus } from "./popFocus";

/**
 * The position's place in the card, on a perp: its line and the row of close buttons under it. It is there with and
 * without a position, so the book under it never moves when one opens or closes.
 */
const POSITION_LINE_PX = 16;
const CLOSE_ROW_PX = 24;
/** The second line of the 1-click strip (the note of what a click does, and what the last one did). */
const ONE_CLICK_NOTE_PX = 16;

/**
 * Book levels per side: as many as fit while the market list above keeps room for about six
 * rows (1080p at 150 %: 4 levels; at 100 %: 10). The height is measured in CSS pixels, page
 * zoom included.
 */
function useDomLevels(reserved = 0): number {
  const compute = () => {
    const zoom =
      parseFloat(getComputedStyle(document.documentElement).zoom || "1") || 1;
    const height = window.innerHeight / zoom;
    return Math.max(
      4,
      Math.min(10, Math.floor((height - 544 - reserved) / 38)),
    );
  };
  const [levels, setLevels] = useState(compute);
  useEffect(() => {
    const onResize = () => setLevels(compute());
    onResize();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reserved]);
  return levels;
}

// favorites (the star): pinned on top of the market list, remembered in this browser

const WATCH_KEY = "kerf.watchlist";

function readWatchlist(): string[] {
  try {
    const value = JSON.parse(localStorage.getItem(WATCH_KEY) ?? "[]");
    return Array.isArray(value)
      ? value.filter((v): v is string => typeof v === "string").slice(0, 200)
      : [];
  } catch {
    return [];
  }
}

let watchlist: string[] = readWatchlist();
const watchListeners = new Set<() => void>();

export function useWatchlist(): string[] {
  return useSyncExternalStore(
    (listener) => {
      watchListeners.add(listener);
      return () => watchListeners.delete(listener);
    },
    () => watchlist,
  );
}

/** Stars or unstars a market by its coin (the wire name, "@107" for a spot pair); `label` is what the toast shows. */
export function toggleWatch(coin: string, label = coin) {
  const starred = watchlist.includes(coin);
  watchlist = starred
    ? watchlist.filter((c) => c !== coin)
    : [...watchlist, coin];
  try {
    localStorage.setItem(WATCH_KEY, JSON.stringify(watchlist));
  } catch {
    // kept for this page only
  }
  watchListeners.forEach((listener) => listener());
  toast(
    starred
      ? `${label} removed from favorites`
      : `${label} ★ added to favorites`,
    "ok",
  );
}

function Star(props: { on: boolean; coin: string; label: string }) {
  return (
    <button
      type="button"
      className={cx(
        "target-sm -my-1 flex w-[var(--ctl-h-sm)] items-center justify-center rounded-[3px] text-read leading-none",
        props.on
          ? "text-fg-strong"
          : "text-fg-faint opacity-0 hover:text-fg group-hover:opacity-100 focus-visible:opacity-100",
      )}
      title={
        props.on ? "Remove from favorites" : "Add to favorites (pinned on top)"
      }
      aria-label={
        props.on
          ? `Remove ${props.label} from favorites`
          : `Add ${props.label} to favorites`
      }
      aria-pressed={props.on}
      onClick={(event) => {
        event.stopPropagation();
        toggleWatch(props.coin, props.label);
      }}
    >
      {props.on ? "★" : "☆"}
    </button>
  );
}

function MarketRow(props: {
  market: Market;
  mid: number | undefined;
  selected: boolean;
  starred: boolean;
  dense: boolean;
}) {
  const { market, mid } = props;
  const price = mid ?? market.mark;
  const change = market.prev_day > 0 ? (price / market.prev_day - 1) * 100 : 0;
  const select = () =>
    post("/api/select", { coin: market.coin }).catch(() => {});
  // a spot pair shows as its name with the quote dimmed (HYPE/USDC), never as "@107"; no leverage
  const spot = isSpot(market);
  const tokens = spot ? spotTokens(market) : null;
  const name = marketName(market.coin, market);
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={select}
      onKeyDown={(event) =>
        (event.key === "Enter" || event.key === " ") &&
        (event.preventDefault(), select())
      }
      data-market-row={market.coin}
      data-active={props.selected ? "" : undefined}
      className={cx(
        // fixed price and change columns: a price that gains a digit never moves its neighbours
        "group grid w-full cursor-pointer grid-cols-[16px_minmax(0,1fr)_76px_58px] items-center gap-1.5 border-l-2 pl-1 pr-2 text-left transition-colors duration-fast",
        props.dense ? "py-[3px]" : "py-[5px]",
        // the open market: the accent bar and the elevated surface
        props.selected
          ? "border-accent bg-elevated"
          : "border-transparent hover:bg-ink-800",
      )}
    >
      <Star on={props.starred} coin={market.coin} label={name} />
      <span className="min-w-0">
        <span className="flex items-center gap-1.5">
          <span
            className={cx(
              "num truncate text-read font-semibold",
              props.selected ? "text-fg-strong" : "text-fg",
            )}
            data-market-name
            title={spot ? `${name} (spot ${market.coin})` : undefined}
          >
            {tokens ? (
              <>
                {tokens.base}
                {tokens.quote && (
                  <span className="font-normal text-fg-faint">
                    /{tokens.quote}
                  </span>
                )}
              </>
            ) : (
              symbolOf(market.coin)
            )}
          </span>
          {market.hip3 && (
            <span className="text-caption font-medium uppercase tracking-wider text-fg-faint">
              {market.dex}
            </span>
          )}
          {market.growth_mode && (
            <span
              className="rounded-[2px] border border-ink-600 px-[3px] text-caption font-bold leading-[11px] text-fg-dim"
              title={`Growth mode: taker ${fmtFixed(market.taker_bps, 2)} bps / maker ${fmtFixed(market.maker_bps, 2)} bps`}
            >
              G
            </span>
          )}
        </span>
        <span className="num block text-read text-fg-faint">
          ${fmtCompact(market.volume)}
          {!spot && ` · ${market.max_leverage}x`}
        </span>
      </span>
      <span
        className={cx(
          "num truncate text-right text-read",
          props.selected ? "text-fg-strong" : "text-fg",
        )}
      >
        {fmtTickPx(price, market.sz_decimals, market.px_max_decimals)}
      </span>
      <span
        className={cx(
          "num text-right text-read",
          change >= 0 ? "text-bid" : "text-ask",
        )}
      >
        {fmtPct(change, 2)}
      </span>
    </div>
  );
}

const MemoRow = memo(MarketRow);

/** A market list in a panel shorter than this (px, header included) is drawn close: a smaller header and search row, rows a little tighter, so a few markets stay in view. */
const SHORT_LIST_PX = 260;

function tabOf(market: Market): MarketTab {
  return isSpot(market) ? "spot" : market.hip3 ? "hip3" : "crypto";
}

/** At most three names, then how many more: "A, B, C +2 more". */
function nameList(names: readonly string[]): string {
  const shown = names.slice(0, 3).join(", ");
  return names.length > 3 ? `${shown} +${names.length - 3} more` : shown;
}

/** What a read of the listings found, in one short line (the answer of `POST /api/markets/refresh`). */
export function marketsRefreshNote(
  answer: Partial<MarketsRefreshAnswer>,
): string {
  const added = Array.isArray(answer.added) ? answer.added : [];
  const removed = Array.isArray(answer.removed) ? answer.removed : [];
  const found =
    added.length === 0
      ? `Markets are up to date${typeof answer.markets === "number" ? ` (${answer.markets})` : ""}.`
      : `${added.length} new market${added.length === 1 ? "" : "s"}: ${nameList(added)}.`;
  return removed.length === 0
    ? found
    : `${found} No longer listed: ${nameList(removed)} (stays until restart).`;
}

/** How long the note of a read stays under the search field. */
const REFRESH_NOTE_MS = 6000;

/** The circular arrows of the refresh control; they turn while the read runs. */
function RefreshIcon(props: { spinning: boolean }) {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={props.spinning ? "animate-spin" : undefined}
    >
      <path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9" />
      <path d="M13.5 2.5v3.2h-3.2" />
    </svg>
  );
}

export function MarketList(props: {
  /** the tab row of the narrow left column (BOOK DOM TAPE X-RAY MARKETS), drawn as the first row of the panel */
  tabs?: ReactNode;
  /** inside a popover that has its own border */
  bare?: boolean;
}) {
  const markets = useStore((s) => s.markets);
  const mids = useStore((s) => s.mids);
  const selected = useStore((s) => s.state?.selected.coin ?? "");
  const hello = useStore((s) => s.hello);
  // a list that is not whole says so (the start no longer waits for every dex): one sentence over the rows, a line per missing dex in the HIP-3 class
  const listNote = startNote(hello?.markets_note);
  const missingDexes = missingDexLines(
    hello?.dexs_missing,
    hello?.markets_note,
  );
  const openMarket = useStore((s) =>
    s.marketByCoin.get(s.state?.selected.coin ?? ""),
  );
  const starred = useWatchlist();
  // the segment and the favorites switch are the page's own arrangement (src/deskPrefs.ts): a layout sets them
  const tab = marketTabPref.use();
  const setTab = marketTabPref.set;
  // the first look of a desk that never chose a segment: the one the open market is in (HYPE is a Crypto perp, the list must not open on HIP-3)
  const followed = useRef(false);
  useEffect(() => {
    if (followed.current || !openMarket) return;
    followed.current = true;
    if (readPref(MARKET_TAB_KEY, "") !== "") return;
    const own = tabOf(openMarket);
    if (own !== marketTabPref.get()) marketTabPref.soft(own);
  }, [openMarket]);
  const onlyStarred = favoritesOnlyPref.use() === "on";
  const setOnlyStarred = (on: boolean) =>
    favoritesOnlyPref.set(on ? "on" : "off");
  const [query, setQuery] = useState("");
  // typing looks in every class (BTC is a Crypto market, the list may be on HIP-3); a class pressed after typing narrows the search to it until the text changes
  const [narrowed, setNarrowed] = useState(false);
  const searchAll = query.trim() !== "" && !narrowed;
  // Refresh markets: the core reads every dex's listings now, past its ten-minute cache; its answer is one line under the search field for a few seconds
  const [reading, setReading] = useState(false);
  // taken in the press itself (a render may not have drawn `reading` yet when a second press arrives), so one press reads the listings once
  const reads = useRef(false);
  const [note, setNote] = useState<{ text: string; warn: boolean } | null>(
    null,
  );
  useEffect(() => {
    if (!note) return;
    const timer = setTimeout(
      () => setNote(null),
      note.warn ? REFRESH_NOTE_MS + 2000 : REFRESH_NOTE_MS,
    );
    return () => clearTimeout(timer);
  }, [note]);
  const refresh = () => {
    if (reads.current || reading) return;
    reads.current = true;
    setReading(true);
    setNote(null);
    post<MarketsRefreshAnswer>("/api/markets/refresh")
      .then(
        (answer) => setNote({ text: marketsRefreshNote(answer), warn: false }),
        // the core refuses in words (a read already running, no exchange, no room in the request budget): they are shown as they are
        (error: Error) =>
          setNote({
            text: error.message.split("\n")[0] || "The markets were not read.",
            warn: true,
          }),
      )
      .finally(() => {
        reads.current = false;
        setReading(false);
      });
  };

  const counts = useMemo(() => {
    const count: Record<MarketTab, number> = { hip3: 0, crypto: 0, spot: 0 };
    for (const m of markets) count[tabOf(m)] += 1;
    return count;
  }, [markets]);
  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    const stars = new Set(starred);
    return (
      markets
        .filter((m) =>
          onlyStarred ? stars.has(m.coin) : searchAll || tabOf(m) === tab,
        )
        // a spot pair is found by its name too ("hype" finds HYPE/USDC, the coin "@107")
        .filter(
          (m) =>
            !q ||
            m.coin.toLowerCase().includes(q) ||
            (m.name ?? "").toLowerCase().includes(q),
        )
        // favorites first, then by volume
        .sort(
          (a, b) =>
            Number(stars.has(b.coin)) - Number(stars.has(a.coin)) ||
            b.volume - a.volume,
        )
        .slice(0, 120)
    );
  }, [markets, tab, query, starred, onlyStarred, searchAll]);
  const stars = useMemo(() => new Set(starred), [starred]);
  const [boxRef, boxHeight] = useHeight<HTMLElement>();
  const short = boxHeight > 0 && boxHeight < SHORT_LIST_PX;

  // the open market is brought into the list's window (a minimal scroll, never a focus change): when the list opens, when the market or the segment
  // changes, and when the window is resized. A list the person scrolled by hand is left where it is until the market or the segment changes again.
  const listRef = useRef<HTMLDivElement>(null);
  const reveal = useRef({ view: "", user: false, set: 0 });
  const hasOpen = rows.some((market) => market.coin === selected);
  const bringOpenIntoView = () => {
    const list = listRef.current;
    const row = list?.querySelector<HTMLElement>(
      "[data-market-row][data-active]",
    );
    if (!list || !row || list.clientHeight === 0) return;
    const at = row.getBoundingClientRect();
    const top = at.top - list.getBoundingClientRect().top + list.scrollTop;
    const next = revealScrollTop(
      {
        height: list.clientHeight,
        scrollTop: list.scrollTop,
        scrollHeight: list.scrollHeight,
      },
      { top, height: at.height },
    );
    if (next !== list.scrollTop) list.scrollTop = next;
    reveal.current.set = list.scrollTop;
  };
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const view = `${tab}|${onlyStarred}`;
    const state = reveal.current;
    // another segment starts at the top; the same segment keeps the place the person scrolled to unless the market is a new one
    if (state.view !== view && !hasOpen) {
      list.scrollTop = 0;
      state.set = 0;
    }
    state.view = view;
    state.user = false;
    if (hasOpen) bringOpenIntoView();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected, tab, onlyStarred, hasOpen]);
  useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const observer = new ResizeObserver(() => {
      if (!reveal.current.user) bringOpenIntoView();
    });
    observer.observe(list);
    return () => observer.disconnect();
  }, []);
  const segment = (value: MarketTab, label: string, title: string) => (
    <button
      type="button"
      aria-pressed={!onlyStarred && !searchAll && tab === value}
      data-market-class={value}
      className={cx(
        "seg flex items-center justify-center gap-1 px-1 text-center",
        !onlyStarred && !searchAll && tab === value && "seg-on",
      )}
      onClick={() => (setTab(value), setOnlyStarred(false), setNarrowed(true))}
      title={title}
    >
      {label}{" "}
      <span
        className={cx(
          "num font-normal",
          !onlyStarred && !searchAll && tab === value
            ? "text-fg-dim"
            : "text-fg-faint",
        )}
      >
        {counts[value]}
      </span>
    </button>
  );

  // the class of the markets: three equal segments, the open one lit
  const classes = (
    <span
      className={cx("seg-group seg-group-sm seg-even", !short && "w-full")}
      role="group"
      aria-label="Market class"
      data-market-classes
    >
      {segment(
        "hip3",
        "HIP-3",
        "HIP-3 builder-deployed perps: stocks, indices, commodities, FX",
      )}
      {segment("crypto", "Crypto", "Validator-operated crypto perps")}
      {segment(
        "spot",
        "Spot",
        "HIP-1 spot tokens against USDC: no leverage, no shorts",
      )}
    </span>
  );
  // the listings are cached for ten minutes: this reads them again now, so a market listed a minute ago shows without a restart
  const refreshButton = (
    <button
      type="button"
      data-markets-refresh
      className={cx(
        "btn btn-sm btn-ghost shrink-0 gap-1 px-1.5 text-read normal-case tracking-normal",
        reading ? "text-fg" : "text-fg-dim",
      )}
      disabled={reading}
      aria-busy={reading}
      aria-label="Refresh markets"
      title={
        reading
          ? "Reading the listings from Hyperliquid…"
          : "Refresh markets: read the listings from Hyperliquid now"
      }
      onClick={refresh}
    >
      <RefreshIcon spinning={reading} />
      {reading && !short && <span data-markets-reading>Reading…</span>}
    </button>
  );

  return (
    <section
      ref={boxRef}
      className={cx(
        "panel flex min-h-0 flex-1 flex-col",
        props.bare && "border-0",
      )}
      data-market-list-box={short ? "short" : ""}
    >
      {props.tabs && <div className="panel-hd">{props.tabs}</div>}
      {/* a short panel (a few rows of room) keeps the head to one line: the classes sit in it and the refresh control beside the search field */}
      <div className="panel-hd" style={short ? { minHeight: 26 } : undefined}>
        <span
          className="panel-title"
          title={`${markets.length} markets loaded`}
        >
          Markets
        </span>
        <span
          className={cx("num text-read text-fg-faint", short && "hidden")}
          data-markets-count
        >
          {markets.length}
          {/* in a workspace panel the title is in the panel's own bar and this head starts with the count: it says what it counts */}
          <span className="markets-count-word"> markets</span>
        </span>
        <span className="flex-1" />
        {short ? classes : refreshButton}
      </div>
      {!short && (
        <div className="shrink-0 border-b border-line px-2 pb-2 pt-2">
          {classes}
        </div>
      )}
      <div
        className={cx(
          "flex gap-1.5",
          short ? "p-1" : "px-2 pb-2 pt-2",
          !note && "border-b border-line",
        )}
      >
        <input
          className="field field-sm"
          placeholder="Search market"
          value={query}
          onChange={(e) => (setQuery(e.target.value), setNarrowed(false))}
          aria-label="Search market"
        />
        <button
          type="button"
          className={cx(
            "btn btn-sm shrink-0 px-2 text-read",
            onlyStarred && "btn-strong",
          )}
          aria-pressed={onlyStarred}
          onClick={() => setOnlyStarred(!onlyStarred)}
          title={
            onlyStarred
              ? "Showing favorites only. Click for every market."
              : `Favorites only (${starred.length}). Star a market with ☆ on its row.`
          }
        >
          ★{" "}
          <span className="num text-read font-normal text-fg-dim">
            {starred.length}
          </span>
        </button>
        {short && refreshButton}
      </div>
      {note && (
        <div
          role="status"
          data-markets-refresh-note={note.warn ? "warn" : "ok"}
          title={note.text}
          className={cx(
            "shrink-0 truncate border-b border-line px-2 pb-1.5 text-read",
            note.warn ? "text-amber" : "text-fg-dim",
          )}
        >
          {note.text}
        </div>
      )}
      {listNote && rows.length > 0 && (
        <div
          role="status"
          data-markets-note
          title={listNote}
          className="shrink-0 break-words border-b border-line px-2 pb-1.5 text-read text-fg-dim"
        >
          {listNote}
        </div>
      )}
      <div className="relative min-h-0 flex-1">
        <div
          ref={listRef}
          className="h-full overflow-y-auto pb-3"
          data-market-list
          data-public
          onScroll={(event) => {
            // a scroll that is not the one the list made itself is the person's
            if (
              Math.abs(event.currentTarget.scrollTop - reveal.current.set) > 1
            )
              reveal.current.user = true;
          }}
        >
          {tab === "hip3" &&
            !onlyStarred &&
            !searchAll &&
            missingDexes.length > 0 &&
            rows.length > 0 && (
              <div
                role="status"
                data-markets-dexes-missing
                className="space-y-0.5 border-b border-line px-2 py-1.5 text-read text-amber"
              >
                {missingDexes.map((line, i) => (
                  <div
                    key={line}
                    data-dex-missing={hello?.dexs_missing?.[i]}
                    className="truncate"
                    title={line}
                  >
                    {line}
                  </div>
                ))}
              </div>
            )}
          {rows.map((market) => (
            <MemoRow
              key={market.coin}
              market={market}
              mid={mids[market.coin]}
              selected={market.coin === selected}
              starred={stars.has(market.coin)}
              dense={short}
            />
          ))}
          {rows.length === 0 &&
            (markets.length === 0 ? (
              <EmptyState
                name="markets"
                title={
                  hello?.universe_error
                    ? "The markets did not load"
                    : "Loading markets…"
                }
                hint={
                  <>
                    {hello?.universe_error ??
                      "They appear here as soon as Hyperliquid answers."}
                    {listNote && !hello?.universe_error && (
                      <span className="mt-1 block" data-markets-note>
                        {listNote}
                      </span>
                    )}
                  </>
                }
              />
            ) : onlyStarred ? (
              <EmptyState
                name="markets"
                title="No favorites yet"
                hint="Star a market with ☆ on its row."
              />
            ) : query.trim() !== "" ? (
              <EmptyState
                name="markets"
                title={`No market matches "${query.trim()}"`}
                hint={
                  searchAll
                    ? "Check the spelling."
                    : "Check the spelling, or look in another class."
                }
                action={
                  <button
                    type="button"
                    className="btn"
                    data-markets-clear-search
                    onClick={() => (setQuery(""), setNarrowed(false))}
                  >
                    Clear search
                  </button>
                }
              />
            ) : tab === "hip3" && counts.hip3 === 0 ? (
              missingDexes.length > 0 ? (
                <EmptyState
                  name="markets"
                  title="The HIP-3 markets are still loading"
                  hint={
                    <span
                      data-markets-dexes-missing
                      className="block space-y-0.5"
                    >
                      {missingDexes.map((line, i) => (
                        <span
                          key={line}
                          data-dex-missing={hello?.dexs_missing?.[i]}
                          className="block"
                        >
                          {line}
                        </span>
                      ))}
                    </span>
                  }
                />
              ) : (
                <EmptyState
                  name="markets"
                  title="No HIP-3 markets on this network"
                  hint="Switch the network, or pick another class."
                />
              )
            ) : tab === "spot" && counts.spot === 0 ? (
              <EmptyState
                name="markets"
                title="No spot markets on this network"
                hint="Switch the network, or pick another class."
              />
            ) : (
              <EmptyState
                name="markets"
                title="No markets in this class"
                hint="Pick another class."
              />
            ))}
        </div>
        <div className="pointer-events-none absolute inset-x-0 bottom-0 h-3 rounded-b-[5px] bg-gradient-to-t from-ink-850 to-transparent" />
      </div>
    </section>
  );
}

// the leverage / margin mode button lives in a file of its own: the order ticket shows the same control
export { LeverageButton };

/**
 * The market's leverage in the order book's head. ORDER ENTRY holds the desk's one leverage control: while a ticket is on screen this
 * is the same words as plain text (no caret, not a button) and the tooltip says where to change it. Where there is no ticket (a workspace
 * without ORDER ENTRY, a main tab other than the ticket's, a pop-out window) the real control stays.
 */
function BookLeverage(props: {
  coin: string;
  view: LeverageView | undefined;
  live: boolean;
}) {
  const ticket = useTicketOnScreen();
  if (!ticket)
    return (
      <LeverageButton coin={props.coin} view={props.view} live={props.live} answers />
    );
  if (!props.view || !props.coin) return null;
  return (
    <span
      className="num shrink-0 whitespace-nowrap px-1 text-read font-semibold text-fg-dim"
      data-leverage-readout
      title={LEVERAGE_TIP}
    >
      {props.view.value}x · {props.view.cross ? "Cross" : "Isolated"}
    </span>
  );
}

// ---- the left column of a narrow window (innerWidth <= 1366): ONE panel with the tabs BOOK | DOM | TAPE | X-RAY | MARKETS. The selected view gets the whole
// height of the column (the market list and the order book card no longer share it, which left the ladder two rows a side), and the market is one click
// away from every view: the current market and a few pinned ones are chips in the panel's head, the current one opens the whole list.

/** The width up to which the left column is one panel with tabs (the screens of 1366 px and narrower: 1280x720, 1366x768). */
export const NARROW_LEFT_PX = 1366;

/** Whether the window is that narrow, kept up to date as it is resized. */
export function useNarrowWindow(limit = NARROW_LEFT_PX): boolean {
  const [narrow, setNarrow] = useState(
    () => typeof window !== "undefined" && window.innerWidth <= limit,
  );
  useEffect(() => {
    const onResize = () => setNarrow(window.innerWidth <= limit);
    onResize();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [limit]);
  return narrow;
}

/** What the narrow column shows: one of the card's views, or the market list. Kept in this browser. */
export const leftColumnPref = createPref<"view" | "markets">(
  "kerf.leftColumn",
  "view",
  (value): value is "view" | "markets" =>
    value === "view" || value === "markets",
);

const LEFT_VIEWS: readonly { view: DomView; label: string; title: string }[] = [
  {
    view: "book",
    label: "Book",
    title: "Order book: depth, your orders and stops, click a price, 1-click",
  },
  {
    view: "dom",
    label: "DOM",
    title:
      "DOM ladder: the tick grid around the mid with bid and ask size, your orders (drag one to another price) and the volume traded at each price since this page began recording",
  },
  {
    view: "tape",
    label: "Tape",
    title:
      "Tape: the last trades, newest on top, with the buy / sell split of the last 1 and 5 minutes",
  },
  {
    view: "xray",
    label: "X-Ray",
    title:
      "X-Ray: the large taker orders with the account behind each and what it did with its position, Mirror and Fade, watched wallets and vaults",
  },
];

/** The tabs of the narrow column: BOOK | DOM | TAPE | X-RAY | MARKETS. `view` is the card's view on show, or null while the list is. */
function LeftTabs(props: {
  view: DomView | null;
  onView: (view: DomView) => void;
  onMarkets: () => void;
}) {
  return (
    <span
      className="seg-group seg-group-sm seg-even w-full min-w-0"
      role="group"
      aria-label="Left column"
      data-left-tabs
    >
      {LEFT_VIEWS.map((item) => (
        <button
          key={item.view}
          type="button"
          aria-pressed={props.view === item.view}
          data-left-tab={item.view}
          title={item.title}
          className={cx("seg px-1", props.view === item.view && "seg-on")}
          onClick={() => props.onView(item.view)}
        >
          {item.label}
        </button>
      ))}
      <button
        type="button"
        aria-pressed={props.view === null}
        data-left-tab="markets"
        title="The market list: HIP-3, crypto and spot, favorites, search"
        className={cx("seg px-1", props.view === null && "seg-on")}
        onClick={props.onMarkets}
      >
        Markets
      </button>
    </span>
  );
}

/** The markets a chip row offers besides the open one: the favorites first, then the biggest crypto perps by volume. */
function pinnedMarkets(
  markets: readonly Market[],
  starred: readonly string[],
  open: string,
): Market[] {
  const byCoin = new Map(markets.map((market) => [market.coin, market]));
  const picked: Market[] = [];
  for (const coin of starred) {
    const market = byCoin.get(coin);
    if (market && coin !== open) picked.push(market);
  }
  const rest = markets
    .filter(
      (market) =>
        !picked.includes(market) &&
        market.coin !== open &&
        !isSpot(market) &&
        !market.hip3,
    )
    .sort((a, b) => b.volume - a.volume);
  return [...picked, ...rest].slice(0, 8);
}

/**
 * The market switch of the narrow column and of a panel whose Markets are a tab behind it: the open market as a chip that opens the whole list (the same
 * list as the Markets tab: segments, search, favorites) and, in the room that is left, the pinned markets, one click each. The market changes the way
 * the list does it, by `POST /api/select`; the list closes when the market has changed.
 */
function MarketChips(props: { className?: string }) {
  const markets = useStore((s) => s.markets);
  const selected = useStore((s) => s.state?.selected.coin ?? "");
  const openMarket = useStore((s) =>
    s.marketByCoin.get(s.state?.selected.coin ?? ""),
  );
  const starred = useWatchlist();
  const [boxRef, width] = useWidth<HTMLDivElement>(0);
  const [open, setOpen] = useState(false);
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const popover = useRef<HTMLDivElement>(null);
  const name = selected ? marketName(selected, openMarket) : "Market";
  // the open market's chip takes what its name takes; every pinned chip about 46 px
  const room = Math.max(
    0,
    Math.min(
      6,
      Math.floor((width - 24 - Math.min(96, 30 + name.length * 7)) / 46),
    ),
  );
  const pinned = useMemo(
    () => pinnedMarkets(markets, starred, selected).slice(0, room),
    [markets, starred, selected, room],
  );
  const close = useCallback(() => setOpen(false), []);
  // the keyboard goes to the search of the list when it opens and back to the chip when it closes (popFocus.ts)
  useOpenFocus(open, popover, anchor, { first: "input" });
  // the list is under the chip, inside the window; it goes when the market has changed, on Esc and on a press outside it
  useEffect(() => close(), [selected, close]);
  const at = useMenuPlace(open, anchor, popover);
  useEffect(() => {
    if (!open) return;
    const outside = (event: MouseEvent) => {
      const target = event.target as Node;
      if (!popover.current?.contains(target) && !anchor?.contains(target))
        close();
    };
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      close();
    };
    window.addEventListener("mousedown", outside, true);
    window.addEventListener("keydown", key, true);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("mousedown", outside, true);
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("resize", close);
    };
  }, [open, anchor, close]);
  return (
    <div
      ref={boxRef}
      className={cx("flex min-w-0 items-center gap-1", props.className)}
      data-market-chips
    >
      {/* the open market takes the room that is left (a long name is cut in its middle, the whole name is the tooltip); the pinned chips and the controls next to the row keep theirs */}
      <button
        ref={setAnchor}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        data-market-switch
        title={`The open market: ${name}. Click for the whole market list: HIP-3, crypto and spot, favorites, search`}
        className={cx(
          "btn btn-sm min-w-0 gap-1 px-1.5 text-read normal-case tracking-normal",
          open && "btn-strong",
        )}
        onClick={() => setOpen((was) => !was)}
      >
        <span
          className="num flex min-w-0 font-semibold text-fg-strong"
          data-market-switch-name
        >
          <MarketText
            name={name}
            title={`The open market: ${name}. Click for the whole market list: HIP-3, crypto and spot, favorites, search`}
          />
        </span>
        <span aria-hidden className="shrink-0 text-fg-faint">
          ▾
        </span>
      </button>
      <span
        className="flex shrink-0 items-center gap-1 overflow-hidden"
        data-market-pinned
      >
        {pinned.map((market) => (
          <button
            key={market.coin}
            type="button"
            data-pinned-market={market.coin}
            title={`${marketName(market.coin, market)} - one click to open it`}
            className="btn btn-sm shrink-0 px-1.5 text-read normal-case tracking-normal text-fg-dim"
            onClick={() =>
              post("/api/select", { coin: market.coin }).catch((e: Error) =>
                toastError(
                  `${marketName(market.coin, market)} not selected`,
                  e,
                ),
              )
            }
          >
            {isSpot(market)
              ? (spotTokens(market)?.base ?? symbolOf(market.coin))
              : symbolOf(market.coin)}
            <DexTag coin={market.coin} className="ml-1" />
          </button>
        ))}
      </span>
      {open &&
        createPortal(
          <div
            ref={popover}
            data-overlay
            data-market-popover
            role="dialog"
            aria-label="Markets"
            className="pop-in fixed z-[60] flex h-[420px] w-[310px] flex-col overflow-hidden rounded-card border border-line-strong bg-panel shadow-[0_24px_64px_rgba(var(--k-shadow),0.65)]"
            style={{ ...at, overflowY: undefined }}
          >
            <MarketList bare />
          </div>,
          document.body,
        )}
    </div>
  );
}

interface BookRow {
  px: number;
  sz: number;
  cumulative: number;
}

/** Our resting (non-trigger) orders at one price level. */
interface OwnLevel {
  isBuy: boolean;
  usd: number;
  count: number;
}

/** How long a size-jump pulse lasts (matches .dom-flash in index.css). */
const PULSE_MS = 600;

type Marker = "ENTRY" | "SL" | "TP";

const MARKER_TONE: Record<Marker, { tag: string; bar: string }> = {
  ENTRY: { tag: "border-fg/60 text-fg", bar: "bg-fg" },
  SL: { tag: "border-ask/70 text-ask", bar: "bg-ask" },
  TP: { tag: "border-bid/70 text-bid", bar: "bg-bid" },
};

// beside an order of yours at the same price the column has room for the short tag only
/** The tags in words, for the new desk. */
const MARKER_WORD: Record<Marker, string> = { ENTRY: "Entry", SL: "Stop", TP: "Target" };
/** The three columns of the new desk's book: the price with what is yours there, the size, the total. */
const LEAN_COLS = "grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)_minmax(0,1fr)] px-3";
const MARKER_SHORT: Record<Marker, string> = { ENTRY: "E", SL: "SL", TP: "TP" };
/** How narrow a side of the book may be before a tag beside a price of so many letters is the short one: a word is never cut (`text`: the price). */
const TAG_FIT: readonly (readonly [number, string, string])[] = [
  [6, "[@container_(max-width:19.5em)]:hidden", "hidden [@container_(max-width:19.5em)]:inline"],
  [7, "[@container_(max-width:21.5em)]:hidden", "hidden [@container_(max-width:21.5em)]:inline"],
  [9, "[@container_(max-width:24em)]:hidden", "hidden [@container_(max-width:24em)]:inline"],
  [Infinity, "[@container_(max-width:26.5em)]:hidden", "hidden [@container_(max-width:26.5em)]:inline"],
];
const tagFit = (text: string) => TAG_FIT.find(([letters]) => text.length <= letters)!;
const MARKER_TITLE: Record<Marker, string> = {
  ENTRY: "the position's entry",
  SL: "the position's exchange stop",
  TP: "the position's take-profit",
};

const NO_ABSORPTIONS: readonly MicroAbsorption[] = [];

/**
 * One side of the DOM with depth heatbars: a soft bar for the cumulative TOTAL and a stronger one
 * for the level's own size. The first column shows what is ours at that price: resting orders
 * ("BUY $250 x", an edge in the side's colour along the row; "CHASING BID" for the one a Smart Maker
 * or a Chase Exit is moving) and the position's ENTRY, SL and TP. Left click sends the price to the
 * active field (or, with 1-CLICK armed, posts an order there); right click cancels ours at that price.
 * The row under the pointer is lit, and says what a click on it would send.
 */
/** A level that has left the rows, drawn while they slide (BookSide): its bar and its figures, nothing to press. */
function LeavingRow(props: { row: BookRow; bid: boolean; rowPx: number; lean?: boolean; pxDec: number; sizeText: (sz: number) => string; totalText: (sz: number) => string; maxCum: number }) {
  const { row, bid } = props;
  const price = <span className={cx("num relative text-read", bid ? "text-bid" : "text-side-sell")}>{fmtFixed(row.px, props.pxDec)}</span>;
  return (
    <div className={cx("relative grid items-center", props.lean ? LEAN_COLS : "grid-cols-[minmax(62px,100px)_1fr_1fr_1fr] px-2")} style={{ height: props.rowPx }}>
      <div
        className={cx("absolute inset-y-0 right-0 w-full", props.lean ? (bid ? "bg-bid/[0.13]" : "bg-side-sell/[0.13]") : bid ? "bg-gradient-to-l from-bid/25 to-bid/[0.06]" : "bg-gradient-to-l from-side-sell/25 to-side-sell/[0.06]")}
        style={{ transform: `scaleX(${Math.min(1, row.cumulative / props.maxCum)})`, transformOrigin: "right" }}
      />
      {!props.lean && <span />}
      {price}
      <span className="num relative text-right text-read text-fg">{props.sizeText(row.sz)}</span>
      <span className="num relative text-right text-read text-fg-dim">{props.totalText(row.cumulative)}</span>
    </div>
  );
}

function BookSide(props: {
  /** the market of the rows: a frame is compared with the last one of the same market only */
  coin: string;
  rows: BookRow[];
  side: "bid" | "ask";
  /** room for every level the book may show: a thin book leaves it empty, the card keeps its size */
  height: number;
  /** the height of a row, px */
  rowPx: number;
  own: Map<number, OwnLevel>;
  /** the orders the working Smart Makers and Chase Exits have on this market, by price */
  chasing: ReadonlyMap<number, ChasingMark>;
  markers: Map<number, Marker[]>;
  /** the liquidation zones X-Ray read for this market */
  zones: readonly XrayMagnet[];
  /** the absorptions at the touch the desk saw on this market, oldest first, and the core's clock */
  absorptions: readonly MicroAbsorption[];
  now: number;
  maxCum: number;
  maxSize: number;
  wall: number;
  pxDec: number;
  sizeText: (sz: number) => string;
  totalText: (sz: number) => string;
  oneClick: boolean;
  /** the size of a 1-click order, USD */
  oneClickUsd: number;
  /** the row under the pointer (null: none) */
  onHover: (at: { bid: boolean; slot: number } | null) => void;
  onPick: (px: string, element: HTMLElement) => void;
  onOneClick: (px: string, isBuy: boolean, element: HTMLElement) => void;
  onCancelLevel: (px: string) => void;
  /** the new desk: three columns, one bar of depth, your order beside its price */
  lean?: boolean;
  /** Calm, motion not reduced (src/bookCalm.ts): the rows slide a move of the touch of 1-3 ticks (not on the new desk), the bars ease, a row pulses once in 500 ms at most */
  calm: boolean;
}) {
  const ordered = props.side === "ask" ? [...props.rows].reverse() : props.rows;
  const bid = props.side === "bid";
  // the touch moved 1-3 ticks since the frame before: the rows are drawn where they were and slide into place (Calm); the bars of that
  // frame take their widths at once, as they move with their rows
  const drawn = useRef<{ coin: string; prices: number[]; rows: BookRow[] } | null>(null);
  const prices = props.rows.map((row) => row.px);
  const before = drawn.current && drawn.current.coin === props.coin ? drawn.current.prices : null;
  // (on the desk of 1.2.3 alone: the new desk shows whole rows only, and a sliding row stands cut under the column names and at the spread)
  const shift = props.calm && !props.lean ? sideShift(before, prices, 10 ** -props.pxDec) : 0;
  // the levels that left with that move are drawn beside the rows while they slide out of sight, as the slide would leave an empty strip in
  // their place: at the spread when the touch went away, at the far end when new levels came in. They are a picture: no press falls on them,
  // and they are hidden but for the 120 ms of the slide (slideFrom)
  const leaving = useRef<{ rows: BookRow[]; touch: boolean } | null>(null);
  if (shift !== 0 && drawn.current) {
    const was = drawn.current.rows;
    leaving.current = shift < 0 ? { rows: was.slice(0, -shift), touch: true } : { rows: was.filter((row) => !prices.includes(row.px)).slice(-shift), touch: false };
  } else if (!before || before[0] !== prices[0]) leaving.current = null;
  drawn.current = { coin: props.coin, prices, rows: props.rows };
  const list = useRef<HTMLDivElement | null>(null);
  const leavingBox = useRef<HTMLDivElement | null>(null);
  // the levels that came in at the touch push the rows away from the spread: down for the bids, up for the asks
  const slidePx = shift * props.rowPx * (bid ? -1 : 1);
  // the width of a row (the bars span it), for the easing of the bars: read after each frame
  const rowWidth = useRef(0);
  useLayoutEffect(() => {
    slideFrom(list.current, slidePx, leavingBox.current);
    rowWidth.current = list.current?.clientWidth ?? 0;
  });
  // a bar eases to its new width while its row keeps its price (and only a change of 8 px or more, src/bookPace.ts barEase); once the touch
  // moved, the slot holds another price and its bar is drawn at once
  const easeOn = props.calm && before !== null && before[0] === prices[0];
  const bars = useRef<{ coin: string; slots: Map<number, [number, number]> } | null>(null);
  const lastBars = bars.current && bars.current.coin === props.coin ? bars.current.slots : null;
  const nextBars = new Map<number, [number, number]>();
  bars.current = { coin: props.coin, slots: nextBars };
  // a level whose size jumped (by 40% of itself and 15% of the largest level on screen) pulses
  // once; only the visible levels of this market are remembered
  const seen = useRef<BookMemory | null>(null);
  const now = performance.now();
  seen.current = rememberLevels(
    seen.current,
    props.coin,
    props.rows,
    props.maxSize,
    now,
    props.calm ? CALM_PULSE_GAP_MS : 0,
  );
  const memory = seen.current.levels;
  return (
    // the asks sit on the spread row, the bids hang from it
    <div
      className={cx("flex flex-col overflow-hidden", !bid && "justify-end", props.lean && "text-read")}
      style={{ height: props.height, ...(props.lean ? { containerType: "inline-size" } : {}) }}
      onMouseLeave={() => props.onHover(null)}
    >
      {/* Rows are keyed by their slot, not their price: when the market moves a tick the rows stay put
          and only their contents change (no reordering, no layout shift); in Calm the box of the rows slides that tick. */}
      <div ref={list} className="relative flex shrink-0 flex-col" data-book-rows={props.side}>
      {leaving.current && (
        <div
          ref={leavingBox}
          aria-hidden
          className={cx("pointer-events-none invisible absolute inset-x-0", leaving.current.touch === bid ? "bottom-full" : "top-full")}
          data-book-leaving
        >
          {(bid ? leaving.current.rows : [...leaving.current.rows].reverse()).map((row, i) => (
            <LeavingRow key={i} row={row} bid={bid} rowPx={props.rowPx} lean={props.lean} pxDec={props.pxDec} sizeText={props.sizeText} totalText={props.totalText} maxCum={props.maxCum} />
          ))}
        </div>
      )}
      {ordered.map((row, slot) => {
        const isWall = row.sz >= props.wall;
        const cumShare = Math.min(1, row.cumulative / props.maxCum);
        const sizeShare = Math.min(1, row.sz / props.maxSize);
        const wasBars = lastBars?.get(slot);
        nextBars.set(slot, [cumShare, sizeShare]);
        const own = props.own.get(row.px);
        const markers = props.markers.get(row.px) ?? [];
        const px = row.px.toFixed(props.pxDec);
        const pulse = memory.get(row.px);
        const zone =
          props.zones.length > 0
            ? zoneAtPrice(props.zones, row.px, 10 ** -props.pxDec)
            : null;
        const zoneTip = zone
          ? zoneLines(zone, (value) => value.toFixed(props.pxDec)).join("\n")
          : "";
        const absorbed =
          props.absorptions.length > 0
            ? absorptionAtPrice(
                props.absorptions,
                row.px,
                10 ** -props.pxDec,
                props.now,
                (value) => value.toFixed(props.pxDec),
              )
            : null;
        // the order a Smart Maker or a Chase Exit rests here: its tag follows it from level to level as it is re-quoted
        const chased = own ? (props.chasing.get(row.px) ?? null) : null;
        const affordance =
          props.oneClick && !own && markers.length === 0
            ? clickAffordance(bid ? "buy" : "sell", props.oneClickUsd)
            : null;
        return (
          <div
            key={slot}
            data-book-row={px}
            data-public
            data-book-side={bid ? "bid" : "ask"}
            style={{ height: props.rowPx }}
            onMouseMove={() => props.onHover({ bid, slot })}
            onClick={(event) =>
              props.oneClick
                ? props.onOneClick(px, bid, event.currentTarget)
                : props.onPick(px, event.currentTarget)
            }
            onContextMenu={(event) => {
              if (!props.oneClick) return;
              event.preventDefault();
              props.onCancelLevel(px);
            }}
            className={cx(
              "group relative grid shrink-0 items-center",
              props.lean ? LEAN_COLS : "grid-cols-[minmax(62px,100px)_1fr_1fr_1fr] px-2",
              // locked, a click only copies the price, and the pointer says so
              props.oneClick ? "cursor-pointer" : "cursor-copy",
              // yours: an edge in the side's colour along the row
              own &&
                (own.isBuy
                  ? "shadow-[inset_3px_0_0_rgb(var(--k-bid))]"
                  : "shadow-[inset_3px_0_0_rgb(var(--k-side-sell))]"),
              props.oneClick
                ? bid
                  ? "hover:bg-bid/25"
                  : "hover:bg-side-sell/25"
                : "hover:bg-ink-700",
            )}
            title={
              (props.oneClick
                ? `left click: post-only ${bid ? "BUY" : "SELL"} at ${pxText(px)} · right click: cancel yours at ${pxText(px)}`
                : "1-click is off: a click copies this price (or sends it to the active price field). No order is sent.") +
              (zone ? `\n${zoneTip}` : "") +
              (absorbed ? `\n${absorbed.title}` : "")
            }
          >
            {zone && (
              <div
                data-magnet-zone={zone.side}
                className={cx(
                  "absolute inset-y-0 right-0 z-[1] w-1",
                  zone.side === "long" ? "bg-ask" : "bg-bid",
                )}
                style={{ opacity: barOpacity(zone, props.zones) }}
                title={zoneTip}
              />
            )}
            <div
              className={cx(
                "absolute inset-y-0 right-0",
                props.lean
                  ? bid
                    ? "bg-bid/[0.13]"
                    : "bg-side-sell/[0.13]"
                  : bid
                    ? "bg-gradient-to-l from-bid/25 to-bid/[0.06]"
                    : "bg-gradient-to-l from-side-sell/25 to-side-sell/[0.06]",
              )}
              data-depth-bar
              style={{
                width: "100%",
                transform: `scaleX(${cumShare})`,
                transformOrigin: "right",
                transition: barEase(easeOn, wasBars?.[0], cumShare, rowWidth.current),
              }}
            />
            {/* the size of the level alone: on the new desk one bar says the depth, and a wall is the bright figure */}
            {!props.lean && (
              <div
                className={cx(
                  "absolute bottom-0 right-0 h-[3px]",
                  bid ? "bg-bid" : "bg-side-sell",
                  isWall ? "opacity-90" : "opacity-45",
                )}
                data-size-bar
                style={{
                  width: "100%",
                  transform: `scaleX(${sizeShare})`,
                  transformOrigin: "right",
                  transition: barEase(easeOn, wasBars?.[1], sizeShare, rowWidth.current),
                }}
              />
            )}
            {/* the pulse belongs to the price, and only for its own 600 ms: a row slot taken over by
                another price never replays an old pulse */}
            {pulse && pulse.n > 0 && now - pulse.at < PULSE_MS && (
              <span
                key={`${row.px}:${pulse.n}`}
                className={cx(
                  "dom-flash absolute inset-0",
                  pulse.up
                    ? bid
                      ? "bg-bid/20"
                      : "bg-side-sell/20"
                    : "bg-fg/[0.08]",
                )}
              />
            )}
            {markers.length > 0 && (
              <div
                className={cx(
                  "absolute inset-y-0 left-0 w-[3px]",
                  MARKER_TONE[markers[0]].bar,
                )}
              />
            )}
            {props.lean ? (
              <span className="relative flex min-w-0 items-center gap-1.5 overflow-hidden whitespace-nowrap">
                <span className={cx("num shrink-0 text-read", bid ? "text-bid" : "text-side-sell")}>{fmtFixed(row.px, props.pxDec)}</span>
                {own && (
                  <span
                    data-own-chip={px}
                    data-chasing={chased ? chased.side : undefined}
                    className={cx("inline-flex min-w-0 items-center gap-1 text-caption leading-none", own.isBuy ? "text-bid" : "text-side-sell")}
                    title={`${chased ? `${chased.label}: ${chased.exit ? "Chase Exit" : "Smart Maker"} #${chased.id} is moving this order with the best ${chased.side} (re-quoted ${chased.requotes}x so far)\n` : ""}${own.count} order${own.count === 1 ? "" : "s"} of yours at ${pxText(px)}: ${own.isBuy ? "buy" : "sell"} ${fmtUsd(own.usd)}`}
                  >
                    <span className={cx("h-1.5 w-1.5 shrink-0 rounded-full bg-current", chased && "pulse")} />
                    <span className="num min-w-0 truncate">${fmtCompact(own.usd)}</span>
                    {!chased && (
                      <button
                        type="button"
                        className="shrink-0 cursor-pointer px-0.5 text-read text-fg-dim hover:text-fg"
                        aria-label={`Cancel yours at ${pxText(px)}`}
                        title={`Cancel yours at ${pxText(px)}`}
                        onClick={(event) => {
                          event.stopPropagation();
                          props.onCancelLevel(px);
                        }}
                      >
                        ×
                      </button>
                    )}
                  </span>
                )}
                {markers.map((marker) => (
                  <span key={marker} data-book-tag={marker} className={cx("shrink-0 rounded-[3px] border px-1 text-caption leading-[calc(14px+var(--k-fs-step))]", MARKER_TONE[marker].tag)} title={MARKER_TITLE[marker]}>
                    {own ? (
                      MARKER_SHORT[marker]
                    ) : (
                      <>
                        <span className={tagFit(fmtFixed(row.px, props.pxDec))[1]}>{MARKER_WORD[marker]}</span>
                        <span className={tagFit(fmtFixed(row.px, props.pxDec))[2]}>{MARKER_SHORT[marker]}</span>
                      </>
                    )}
                  </span>
                ))}
                {affordance && (
                  <span data-click-affordance={bid ? "buy" : "sell"} className={cx("hidden text-caption group-hover:inline", bid ? "text-bid" : "text-side-sell")}>
                    {affordance}
                  </span>
                )}
                {absorbed && <AbsorptionTag badge={absorbed} />}
              </span>
            ) : (
              <>
                <span className="relative flex min-w-0 items-center gap-0.5 overflow-hidden">
                  {/* short of room the amount gives way (with an ellipsis), never the cancel or a marker */}
                  {own && (
                    <span
                      data-own-chip={px}
                      data-chasing={chased ? chased.side : undefined}
                      className={cx(
                        "inline-flex min-w-0 items-center gap-0.5 border px-0.5 text-caption font-bold leading-3",
                        own.isBuy
                          ? "border-bid/70 bg-bid/20 text-bid"
                          : "border-side-sell/70 bg-side-sell/20 text-side-sell",
                        chased && "chasing-tag",
                      )}
                      title={`${chased ? `${chased.label}: ${chased.exit ? "Chase Exit" : "Smart Maker"} #${chased.id} is moving this order with the best ${chased.side} (re-quoted ${chased.requotes}x so far)\n` : ""}${own.count} order${own.count === 1 ? "" : "s"} of yours at ${pxText(px)}: ${own.isBuy ? "buy" : "sell"} ${fmtUsd(own.usd)}`}
                    >
                      <span className="truncate">
                        {chased ? (
                          <>
                            {/* from text 14 the column has no room for the side and the amount (14 px caps): the chip says CHASING alone, its colour and
                                side of the book say which, the amount is in the ticket and the tooltip (owner 21.12: no ellipsis in the book) */}
                            {chased.label.split(" ")[0]}
                            <span data-large-text-drop>
                              {" "}
                              {chased.label.split(" ").slice(1).join(" ")}{" "}
                              <span className="font-normal">${fmtCompact(own.usd)}</span>
                            </span>
                          </>
                        ) : (
                          `${own.isBuy ? "BUY" : "SELL"} $${fmtCompact(own.usd)}`
                        )}
                      </span>
                      {/* a task's order is stopped from its card: only an order of your own has the cancel here */}
                      {!chased && (
                        <button
                          type="button"
                          className="shrink-0 text-fg-dim hover:text-fg"
                          title={`Cancel yours at ${pxText(px)}`}
                          onClick={(event) => {
                            event.stopPropagation();
                            props.onCancelLevel(px);
                          }}
                        >
                          ×
                        </button>
                      )}
                    </span>
                  )}
                  {markers.map((marker) => (
                    <span
                      key={marker}
                      className={cx(
                        "shrink-0 border px-0.5 text-caption font-bold leading-3",
                        MARKER_TONE[marker].tag,
                      )}
                      title={MARKER_TITLE[marker]}
                    >
                      {own ? MARKER_SHORT[marker] : marker}
                    </span>
                  ))}
                  {/* armed: the row under the pointer says which side a click sends, and how much */}
                  {affordance && (
                    <span
                      data-click-affordance={bid ? "buy" : "sell"}
                      className={cx(
                        "hidden whitespace-nowrap text-read font-bold leading-3 group-hover:inline",
                        bid ? "text-bid" : "text-side-sell",
                      )}
                    >
                      {affordance}
                    </span>
                  )}
                  {absorbed && <AbsorptionTag badge={absorbed} />}
                </span>
                <span
                  className={cx(
                    "num relative text-read group-hover:font-bold",
                    bid ? "text-bid" : "text-side-sell",
                  )}
                >
                  {fmtFixed(row.px, props.pxDec)}
                </span>
              </>
            )}
            <span
              className={cx(
                "num relative text-right text-read",
                isWall ? cx("font-bold", props.lean ? "text-fg-strong" : "text-fg") : "text-fg",
              )}
            >
              {props.sizeText(row.sz)}
            </span>
            <span className="num relative text-right text-read text-fg-dim">
              {props.totalText(row.cumulative)}
            </span>
          </div>
        );
      })}
      </div>
    </div>
  );
}

function toRows(levels: BookLevel[]): BookRow[] {
  let cumulative = 0;
  return levels.map(([px, sz]) => {
    cumulative += Number(sz);
    return { px: Number(px), sz: Number(sz), cumulative };
  });
}

/** The visible level nearest to `px`, if `px` lies within the visible range (half a step of slack). */
function nearestLevel(px: number, levels: number[]): number | null {
  if (!(px > 0) || levels.length === 0) return null;
  const sorted = [...levels].sort((a, b) => a - b);
  const step =
    sorted.length > 1
      ? (sorted[sorted.length - 1] - sorted[0]) / (sorted.length - 1)
      : 0;
  if (px < sorted[0] - step / 2 || px > sorted[sorted.length - 1] + step / 2)
    return null;
  return sorted.reduce(
    (best, level) =>
      Math.abs(level - px) < Math.abs(best - px) ? level : best,
    sorted[0],
  );
}

/** The tape's large-print threshold in USD, as typed (empty = auto). */
const TAPE_LARGE_KEY = "kerf.tapeLargeUsd";

/** The strip of order flow readouts under the card's title (`h-[22px]` in FlowSignals). */
const SIGNALS_ROW_PX = 22;

/** One book level (a row of BookSide; the new desk lets it grow, `leanRows`). */
const LEVEL_PX = 19;
/** The column labels above the book, and the spread row between its two sides. */
const BOOK_HEAD_PX = 18;
const SPREAD_PX = 46;
/** The new desk: the price and the spread between the two sides, at least this high (it takes what is left over from whole rows). */
const MID_ROW_PX = 34;
/** The rows of the new desk's book take what whole rows leave over, up to this height; the levels are the most the core sends for a side. */
const LEAN_ROW_MAX_PX = 22;
const LEAN_LEVELS = 20;

/** How many levels a side of the new desk's book shows in `area` px, and how tall a row is. */
function leanRows(area: number, textPx: number): { levels: number; rowPx: number } {
  const room = area - BOOK_HEAD_PX - (textPx - 12) - MID_ROW_PX;
  const levels = Math.max(1, Math.min(LEAN_LEVELS, Math.floor(room / (2 * LEVEL_PX))));
  return { levels, rowPx: Math.max(LEVEL_PX, Math.min(LEAN_ROW_MAX_PX, Math.floor((room / (2 * levels)) * 2) / 2)) };
}

/**
 * The book's area for `levels` levels a side. The tape takes exactly this height, so switching
 * BOOK / TAPE never resizes the card or the market list above it.
 */
function bookAreaPx(levels: number): number {
  return BOOK_HEAD_PX + SPREAD_PX + 2 * levels * LEVEL_PX;
}

function readPref(key: string, fallback: string): string {
  try {
    return localStorage.getItem(key) ?? fallback;
  } catch {
    return fallback;
  }
}

function writePref(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // remembered for this page only
  }
}

const TAPE_ONE_CLICK_HINT =
  "1-click orders go where you click a price in the book or the DOM ladder: switch to BOOK or DOM to place or cancel them. 1-click stays on meanwhile.";

/**
 * Frozen market data: what is under it stays readable but cannot be mistaken for live. The words are one card with a solid
 * surface, so no digit of the book shows through them; it sits at the top, over the farthest levels, and leaves the touch
 * and the spread readable. `quiet`: another panel of the window (the DOM) already says it, so this one only dims its
 * numbers and says nothing twice.
 */
function StaleVeil(props: {
  reason: string;
  onClick?: () => void;
  quiet?: boolean;
}) {
  return (
    <div
      className="stale-veil absolute inset-0 z-20 flex cursor-not-allowed flex-col items-center justify-start px-2 pt-1.5 text-center"
      title={`Stale data: ${props.reason}. Engines pause new entries and 1-click is blocked until the book is live again.`}
      onClick={props.onClick}
      onContextMenu={(event) => event.preventDefault()}
      data-stale-veil={props.quiet ? "quiet" : "words"}
    >
      {!props.quiet && (
        <div
          className="flex max-w-full flex-col items-center gap-0.5 rounded-card border border-amber bg-ink-950 px-3 py-1.5"
          data-stale-note
          data-covers
        >
          <span className="text-read font-bold uppercase tracking-[0.24em] text-amber">
            Stale data
          </span>
          <span className="text-read text-fg">{props.reason}</span>
          <span className="text-read text-fg-dim">
            New entries are paused and 1-click is blocked until the data is live
            again.
          </span>
        </div>
      )}
    </div>
  );
}

/**
 * The book's area: column labels, asks, spread, bids. The only part of the card that follows the
 * book frames; TAPE mode does not mount it.
 */
function BookArea(props: {
  coin: string;
  szd: number;
  /** the market's `px_max_decimals`: 6 for perps (the default), 8 for spot */
  pxMax?: number;
  levels: number;
  /** the height of a row, px */
  rowPx: number;
  mine: Order[] | undefined;
  position: Position | undefined;
  slPx: string | undefined;
  tpPx: string | undefined;
  ctx: State["selected"]["ctx"] | undefined;
  oneClick: boolean;
  oneClickUsd: number;
  chasing: ReadonlyMap<number, ChasingMark>;
  stale: string | undefined;
  onStaleClick: () => void;
  onPick: (px: string, element: HTMLElement) => void;
  onOneClick: (px: string, isBuy: boolean, element: HTMLElement) => void;
  onCancelLevel: (px: string) => void;
  /** v1.3: the spread and the mark are the card's top line: between the sides there is a divider alone */
  lean?: boolean;
}) {
  const quote = useStore((state) => state.marketByCoin.get(props.coin)?.quote);
  // the book as drawn: four frames a second in Calm, every update in Live (src/bookCalm.ts)
  const book = useShownBook();
  const calm = useCalmMotion();
  // your orders, their tags and the position's lines are drawn with the book's frames (src/bookCalm.ts useOnBeat): Calm is calm all through
  const refresh = useBookRefresh() === "calm";
  const mine = useOnBeat(props.mine, book, refresh);
  const chasingNow = useOnBeat(props.chasing, book, refresh);
  const position = useOnBeat(props.position, book, refresh);
  const slPx = useOnBeat(props.slPx, book, refresh);
  const tpPx = useOnBeat(props.tpPx, book, refresh);
  // the row under the pointer, by its place on the screen: the depth to it is read out in the header's line, and it stays the
  // row under the pointer as the book moves (a price would stay behind)
  const [hover, setHover] = useState<{ bid: boolean; slot: number } | null>(
    null,
  );
  useEffect(() => setHover(null), [props.coin]);
  // the zones, the absorptions and the clock come with their own messages: in Calm they are drawn with the book's frames too
  const zones = useOnBeat(
    useStore((s) => zonesFor(s.xray, props.coin)),
    book,
    refresh,
  );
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
  const { coin, szd, levels, rowPx, ctx } = props;
  const absorptions =
    absorptionLog.coin === coin ? absorptionLog.list : NO_ABSORPTIONS;
  const live = book && book.coin === coin ? book : null;
  const bids = toRows(live?.bids.slice(0, levels) ?? []);
  const asks = toRows(live?.asks.slice(0, levels) ?? []);
  const visible = [...bids, ...asks].map((r) => r.px);

  // Ours at each visible price: resting orders, and the position's entry / stop / take-profit.
  const own = new Map<number, OwnLevel>();
  for (const order of mine ?? []) {
    if (order.trigger_px) continue;
    const px = Number(order.px);
    const level = own.get(px) ?? { isBuy: order.is_buy, usd: 0, count: 0 };
    level.usd += px * Number(order.sz);
    level.count += 1;
    own.set(px, level);
  }
  const markers = new Map<number, Marker[]>();
  const mark = (px: number | undefined, marker: Marker) => {
    const level = px != null ? nearestLevel(px, visible) : null;
    if (level != null)
      markers.set(level, [...(markers.get(level) ?? []), marker]);
  };
  mark(position?.entry_px, "ENTRY");
  mark(slPx ? Number(slPx) : undefined, "SL");
  mark(tpPx ? Number(tpPx) : undefined, "TP");

  const maxCum = Math.max(
    bids[bids.length - 1]?.cumulative ?? 0,
    asks[asks.length - 1]?.cumulative ?? 0,
    1e-12,
  );
  const sizes = [...bids, ...asks].map((r) => r.sz).sort((a, b) => a - b);
  const maxSize = Math.max(sizes[sizes.length - 1] ?? 0, 1e-12);
  // a "wall": at least 3x the median level and among the larger levels on screen
  const wall = Math.max(
    (sizes[Math.floor(sizes.length / 2)] ?? 0) * 3,
    maxSize * 0.5,
  );

  // one number format per column: prices on the tick grid (the finest one among the visible
  // levels, so 130.50 never shows as 130.5), sizes and totals with fixed decimals
  const all = [...bids, ...asks];
  const pxDec = all.reduce(
    (d, r) => Math.max(d, pxDecimals(r.px, szd, props.pxMax)),
    0,
  );
  // (all of a column short from ten million on: a token of a fraction of a cent)
  const sizeText = columnSizes(Math.max(0, ...all.map((r) => r.sz)), szd, 1e7);
  const totalText = columnSizes(maxCum, szd, 1e7);

  const bestBid = bids[0]?.px;
  const bestAsk = asks[0]?.px;
  const mid = bestBid && bestAsk ? (bestBid + bestAsk) / 2 : undefined;
  const spreadBps =
    mid && bestBid && bestAsk ? ((bestAsk - bestBid) / mid) * 10000 : undefined;
  const divBps =
    ctx && ctx.oracle > 0
      ? ((ctx.mark - ctx.oracle) / ctx.oracle) * 10000
      : undefined;
  const divTone =
    divBps == null
      ? "text-fg"
      : Math.abs(divBps) >= 100
        ? "text-ask"
        : Math.abs(divBps) >= 50
          ? "text-amber"
          : "text-fg";
  const side = { ask: "ask", bid: "bid" } as const;
  const sideProps = {
    coin,
    own,
    chasing: chasingNow,
    markers,
    zones,
    absorptions,
    now,
    maxCum,
    maxSize,
    wall,
    pxDec,
    sizeText,
    totalText,
    oneClick: props.oneClick,
    oneClickUsd: props.oneClickUsd,
    onHover: setHover,
    onPick: props.onPick,
    onOneClick: props.onOneClick,
    onCancelLevel: props.onCancelLevel,
    lean: props.lean,
    rowPx: props.rowPx,
    calm,
  };
  // the row under the pointer: the book from the touch to it, in coins and in dollars
  const hoverPx =
    hover === null
      ? null
      : ((hover.bid ? bids[hover.slot] : asks[asks.length - 1 - hover.slot])
          ?.px ?? null);
  const depth = hoverPx !== null ? depthTo(live, hoverPx) : null;

  return (
    <>
      <div className={cx("relative grid shrink-0 pt-1", props.lean ? cx("h-[calc(18px+var(--k-fs-step))]", LEAN_COLS) : "h-[18px] grid-cols-[minmax(62px,100px)_1fr_1fr_1fr] px-2")}>
        {!props.lean && <span className="label">Mine</span>}
        <span className="label">{props.lean ? priceHead("Price", quote) : "Price"}</span>
        {depth ? (
          // over the two labels on the right, in their line: nothing moves
          <span
            className="num col-span-2 truncate text-right text-read leading-[calc(14px+var(--k-fs-step))] text-fg-dim"
            data-hover-readout={hoverPx?.toFixed(pxDec)}
            title="The row under the pointer: the size and the notional resting from the touch to this price, this price included"
          >
            Σ{" "}
            <span
              className={depth.side === "bid" ? "text-bid" : "text-side-sell"}
            >
              {totalText(depth.sz)}
            </span>{" "}
            ·{" "}
            <span className="font-semibold text-fg-strong">
              ${fmtCompact(depth.usd)}
            </span>
          </span>
        ) : (
          <>
            <span className="label text-right">Size</span>
            <span className="label text-right">Total</span>
          </>
        )}
      </div>
      {live ? (
        <div className={cx("relative", props.lean && "flex min-h-0 flex-1 flex-col")}>
          {props.stale && (
            <StaleVeil reason={props.stale} onClick={props.onStaleClick} />
          )}
          <BookGapNote
            bids={bids.length}
            asks={asks.length}
            height={levels * rowPx}
          />
          <BookSide
            rows={asks}
            side={side.ask}
            height={levels * rowPx}
            {...sideProps}
          />
          {props.lean && (
            // the spread and the mark between the sides: one height always; what whole rows leave over is the rows' (leanRows)
            <div className="flex shrink-0 items-center border-y border-line px-3" style={{ height: MID_ROW_PX }} data-book-spread="lean">
              <BookTop coin={coin} szd={szd} pxMax={props.pxMax} ctx={ctx} />
            </div>
          )}
          {/* the spread, the mark and its gap to the oracle: three equal columns, each centred, the value brighter than its name */}
          <div
            className={cx(
              "grid h-[46px] grid-cols-3 items-center gap-2 border-y border-line-strong bg-elevated px-2 py-1.5",
              props.lean && "hidden",
            )}
            data-book-spread={props.lean ? undefined : ""}
          >
            <div className="text-center" title={SPREAD_TIP}>
              <div className="label">Spread</div>
              <div className="num text-value font-semibold text-fg-strong">
                {fmtBps(spreadBps, 2)}
              </div>
            </div>
            <div className="text-center">
              <div className="label">Mark</div>
              <div className="num text-value text-fg-strong">
                {ctx ? fmtFixed(ctx.mark, pxDec) : "—"}
              </div>
            </div>
            <div
              className="text-center"
              title={`${ctx ? `Oracle ${fmtFixed(ctx.oracle, pxDec)}. ` : ""}${MARK_ORACLE_TIP}`}
            >
              {/* the longest of the three names, in a third of the card: a little tighter, so that a wide font keeps it whole */}
              <div className="label whitespace-nowrap tracking-[0.04em]">
                Mark - Oracle
              </div>
              <div
                className={cx(
                  "num text-value font-semibold",
                  divTone === "text-fg" ? "text-fg-strong" : divTone,
                )}
              >
                {divBps != null ? fmtSignedBps(divBps, 1) : "—"}
              </div>
            </div>
          </div>
          <BookSide
            rows={bids}
            side={side.bid}
            height={levels * rowPx}
            {...sideProps}
          />
        </div>
      ) : (
        <div style={{ height: bookAreaPx(levels) - BOOK_HEAD_PX }}>
          <EmptyState
            name="book"
            title="Waiting for the order book"
            hint="It appears as soon as the engine streams this market."
          />
        </div>
      )}
    </>
  );
}

const NO_PRINTS: TapePrint[] = [];

/** One window of the core's CVD: the aggressive buy / sell split as a thin bar, and the net in $. */
function CvdBar(props: { label: string; window: CvdWindow | undefined }) {
  const split = cvdSplit(props.window);
  const buy = (split.total + split.net) / 2;
  const net = Math.round(split.net);
  return (
    <div
      className="grid h-3.5 grid-cols-[1.7em_1fr_5.2em] items-center gap-1.5 text-read"
      title={`last ${props.label}: aggressive buys ${fmtUsd(buy, 0)}, aggressive sells ${fmtUsd(split.total - buy, 0)}, net ${fmtDelta(split.net)}`}
    >
      <span className="num text-read text-fg-faint">{props.label}</span>
      <div className="flex h-1 overflow-hidden rounded-full bg-ink-700">
        {split.buyShare != null && (
          <>
            <div
              className="h-full bg-bid/70"
              style={{ width: `${split.buyShare * 100}%` }}
            />
            <div className="h-full flex-1 bg-side-sell/70" />
          </>
        )}
      </div>
      <span
        className={cx(
          "num text-right text-read",
          net > 0 ? "text-bid" : net < 0 ? "text-side-sell" : "text-fg-dim",
        )}
      >
        {fmtDelta(split.net)}
      </span>
    </div>
  );
}

// memoized on content: a print on screen never changes, newer ones only push it down
// the time column is 8 characters of the numbers font ("12:34:56"), 0.6 em each: in em, so a bigger base size (--k-fs-step) does not clip it. Rows and head say text-read: that is the em
// A narrow tape leaves a column out, whole, and cuts none (`data-gives` of the list, measured: ./fold.ts): first Fills, then Size (the tooltip of a row has both).
const TAPE_FOLDS = ["all", "fills", "size"] as const;
const TAPE_CUT = { cut: (list: HTMLElement): boolean => [...list.querySelectorAll("[data-tape-cell]")].some((cell) => cell.scrollWidth > cell.clientWidth) };
const NO_FILLS = "group-data-[gives=fills]/tape:hidden group-data-[gives=size]/tape:hidden";
const NO_SIZE = "group-data-[gives=size]/tape:hidden";
const TAPE_COLS = "grid-cols-[4.9em_minmax(0,1fr)_minmax(0,1fr)_5em] group-data-[gives=size]/tape:grid-cols-[4.9em_minmax(0,1fr)_5em]";
/** the grouped view adds the number of fills between the price and the size */
const TAPE_COLS_GROUPED =
  "grid-cols-[4.9em_minmax(0,1.5fr)_2.5em_minmax(0,1fr)_5em] group-data-[gives=fills]/tape:grid-cols-[4.9em_minmax(0,1fr)_minmax(0,1fr)_5em] group-data-[gives=size]/tape:grid-cols-[4.9em_minmax(0,1fr)_5em]";

/** The widest texts the tape has shown of this market in this view, as lengths: it changes only when a longer one comes, and then the columns are measured again. */
function useWidest(rows: readonly TapeRow[], pxDec: number, view: string): string {
  const held = useRef({ view: "", px: 0, sz: 0, usd: 0 });
  if (held.current.view !== view) held.current = { view, px: 0, sz: 0, usd: 0 };
  const most = held.current;
  for (const row of rows) {
    const swept = row.pxLo !== undefined && row.pxHi !== undefined ? fmtFixed(Number(row.pxHi) - Number(row.pxLo), pxDec).length + 1 : 0;
    most.px = Math.max(most.px, fmtFixed(Number(row.px), pxDec).length + swept);
    most.sz = Math.max(most.sz, String(row.sz).length);
    most.usd = Math.max(most.usd, fmtPrintUsd(row.usd).length);
  }
  return [view, most.px, most.sz, most.usd].join(" ");
}

/** What a grouped row says when it holds more than one print: the order, its fills and the levels it swept. */
function groupTitle(row: TapeRow, pxDec: number): string {
  const side = row.buy ? "buyer" : "seller";
  const fills = row.fills ?? 1;
  if (fills < 2) return "";
  const range =
    row.pxLo !== undefined && row.pxHi !== undefined
      ? `, swept ${fmtFixed(Number(row.pxLo), pxDec)} to ${fmtFixed(Number(row.pxHi), pxDec)}`
      : "";
  return `${side} took ${row.sz} in ${fills} fills (one aggressor, one moment) @ ${pxText(row.px)} average${range} · ${fmtUsd(row.usd)}`;
}

const TapeLine = memo(
  function TapeLine(props: { row: TapeRow; pxDec: number; grouped: boolean }) {
    useDeskZone();
    const { row } = props;
    const fills = row.fills ?? 1;
    const swept = row.pxLo !== undefined && row.pxHi !== undefined;
    return (
      <div
        // h-4 is the Comfortable height; the style says the density's (--row-tape) and wins
        style={{ height: "var(--row-tape)" }}
        className={cx(
          "grid h-4 items-center gap-1 px-2 text-read",
          props.grouped ? TAPE_COLS_GROUPED : TAPE_COLS,
          row.large && "bg-ink-700/80",
        )}
        data-tape-row
        data-public
        data-side={row.buy ? "B" : "A"}
        data-fills={props.grouped ? fills : undefined}
        data-range={swept ? `${row.pxLo} ${row.pxHi}` : undefined}
        title={
          groupTitle(row, props.pxDec) ||
          `${row.buy ? "buyer" : "seller"} took ${row.sz} @ ${pxText(row.px)} · ${fmtUsd(row.usd)}${row.large ? " · large print" : ""}`
        }
      >
        <span className="num text-read text-fg-faint">
          {fmtClock(row.t_ms)}
        </span>
        <span
          className={cx(
            "num truncate text-read",
            row.buy
              ? "text-bid"
              : row.large
                ? "text-side-sell-soft"
                : "text-side-sell",
          )}
          data-tape-cell
        >
          {fmtFixed(Number(row.px), props.pxDec)}
          {/* a sweep of several levels: how wide it was, in the price's own units (the tip has both ends) */}
          {swept && (
            <span className="ml-0.5 text-read text-fg-dim" data-tape-range-width>
              {`\u0394${fmtFixed(Number(row.pxHi) - Number(row.pxLo), props.pxDec)}`}
            </span>
          )}
        </span>
        {props.grouped && (
          <span
            className={cx("num text-right text-read text-fg-dim", NO_FILLS)}
            data-tape-fills
          >
            {`x${fills}`}
          </span>
        )}
        <span className={cx("num truncate text-right text-read text-fg", NO_SIZE)} data-tape-cell>
          {row.sz}
        </span>
        <span
          className={cx(
            "num truncate text-right text-read",
            row.large ? "font-semibold text-fg-strong" : "text-fg-dim",
          )}
          data-tape-cell
        >
          {fmtPrintUsd(row.usd)}
        </span>
      </div>
    );
  },
  (a, b) =>
    a.pxDec === b.pxDec &&
    a.grouped === b.grouped &&
    a.row.key === b.row.key &&
    a.row.t_ms === b.row.t_ms &&
    a.row.px === b.row.px &&
    a.row.sz === b.row.sz &&
    a.row.buy === b.row.buy &&
    a.row.large === b.row.large &&
    a.row.fills === b.row.fills &&
    a.row.pxLo === b.row.pxLo &&
    a.row.pxHi === b.row.pxHi,
);

/**
 * The tape in the book's place, at the book's height: the core's CVD of the last 1 and 5 minutes,
 * then the newest prints on top, as many as fit. It re-renders when a tape message arrives, never
 * on book frames; BOOK mode does not mount it.
 */
export const TapeArea = memo(function TapeArea(props: {
  coin: string;
  szd: number;
  pxMax?: number;
  stale: string | undefined;
  /** the DOM beside it already says the data is stale: only dim the numbers */ quiet?: boolean;
}) {
  const lean = useDesk().shell === "modes";
  const quote = useStore((state) => state.marketByCoin.get(props.coin)?.quote);
  const tape = useStore((s) => s.tape);
  const [largeText, setLargeTextState] = useState(() =>
    readPref(TAPE_LARGE_KEY, ""),
  );
  const setLargeText = (text: string) => {
    setLargeTextState(text);
    writePref(TAPE_LARGE_KEY, text);
  };
  const [listRef, listHeight] = useHeight<HTMLDivElement>();
  // the tape of the previous market is never shown under this one
  const ours = tape.coin === props.coin;
  const prints = ours ? tape.prints : NO_PRINTS;
  const first = ours ? tape.first : 0;
  const grouping = tapeGroupingPref.use();
  const grouped = grouping === "aggressor";
  // the rows of the view: one per print, or one per aggressor and moment; the large mark and the whale filter read their notional
  const units = useMemo(
    () => tapeUnits({ prints, first }, grouping),
    [prints, first, grouping],
  );
  const auto = useMemo(
    () => autoLargeFrom(units.map((unit) => unit.usd)),
    [units],
  );
  const largeFrom = userLargeUsd(largeText) ?? auto;
  // the whale filter: prints under the size are not listed (the chart's Whale VWAP counts from the same size)
  const minUsd = whaleFilterUsd(whaleMinUsdPref.use());
  // a row is as tall as the density says (--row-tape): the page counts how many fit with the same height
  useDensity();
  const count = tapeRowCount(listHeight, tapeRowPx());
  // a message that only moved the CVD keeps `prints`: the list is not rebuilt
  const rows = useMemo(
    () => unitRows(units, count, largeFrom, minUsd),
    [units, count, largeFrom, minUsd],
  );
  const passing = useMemo(() => unitsAtLeast(units, minUsd), [units, minUsd]);
  const pxDec = useMemo(
    () =>
      Math.max(
        columnDecimals(rows.map((row) => row.px)),
        rows.length > 0
          ? pxDecimals(Number(rows[0].px), props.szd, props.pxMax)
          : 0,
      ),
    [rows, props.szd, props.pxMax],
  );
  const fold = useFold(TAPE_FOLDS, TAPE_CUT, useWidest(rows, pxDec, `${props.coin} ${grouping}`));
  return (
    <div className="flex h-full flex-col" data-tape-area>
      {/* one line while it fits; in a narrow panel the switch goes to a line of its own */}
      <div
        className="flex min-h-6 shrink-0 flex-wrap items-center gap-x-1.5 gap-y-1 px-2 pt-1"
        data-tape-head
      >
        <span className="label whitespace-nowrap">Large from</span>
        {/* 76 px when the line has room, down to 60 where a wider font needs it: the label, the field and the switch stay on one line (a field of 60 px has 40 px of text, so its hint is "~43.7K", six characters; the tooltip says the empty field is the automatic threshold) */}
        <div className="relative w-[6.4em] shrink-0 text-read">
          <input
            className="field field-sm pl-3.5 pr-1 text-read"
            type="number"
            inputMode="decimal"
            min={0}
            step="any"
            value={largeText}
            placeholder={`~${fmtCompact(auto)}`}
            onChange={(event) => setLargeText(event.target.value)}
            aria-label="Large print threshold in USD"
            title={`${grouped ? "A row" : "A print"} of at least this notional gets a shaded row. Empty = auto: ${LARGE_MEDIAN_MULT} x the median notional of the ${units.length} buffered ${grouped ? "rows" : "prints"}, never below ${fmtUsd(LARGE_FLOOR_USD, 0)} (now ${fmtUsd(auto, 0)}).`}
          />
          <span className="pointer-events-none absolute left-1.5 top-1/2 -translate-y-1/2 text-read text-fg-faint">
            $
          </span>
        </div>
        <span
          className="seg-group seg-group-sm seg-even ml-auto shrink-0"
          role="group"
          aria-label="Rows of the tape"
          data-tape-grouping
        >
          <button
            type="button"
            aria-pressed={!grouped}
            data-tape-grouping-option="trade"
            className={cx("seg px-1", !grouped && "seg-on")}
            onClick={() => tapeGroupingPref.set("trade")}
            title="One row for every print."
          >
            Trade
          </button>
          <button
            type="button"
            aria-pressed={grouped}
            data-tape-grouping-option="aggressor"
            className={cx("seg px-1", grouped && "seg-on")}
            onClick={() => tapeGroupingPref.set("aggressor")}
            title="One row for the prints of one aggressor at one moment: a market order that swept several resting orders reads as one row. The delta and the 200 prints the desk keeps are the same."
          >
            Aggressor
          </button>
        </span>
      </div>
      <WhaleFilter
        held={units.length}
        shown={passing}
        unit={grouped ? "rows" : "prints"}
      />
      {/* frozen data veils the numbers, not the threshold field */}
      <div className="relative flex min-h-0 flex-1 flex-col">
        {props.stale && <StaleVeil reason={props.stale} quiet={props.quiet} />}
        <div className="shrink-0 space-y-0.5 px-2 py-1">
          <CvdBar label="1m" window={ours ? tape.cvd.m1 : undefined} />
          <CvdBar label="5m" window={ours ? tape.cvd.m5 : undefined} />
        </div>
        <div ref={fold} className="group/tape flex min-h-0 flex-1 flex-col text-read" data-tape-list>
        {/* as wide as the text is large: a new text size measures the columns again */}
        <span className="h-0 w-[1em] shrink-0" aria-hidden="true" />
        <div
          className={cx(
            "grid h-4 shrink-0 items-center gap-1 px-2 text-read",
            grouped ? TAPE_COLS_GROUPED : TAPE_COLS,
          )}
          data-tape-cols
        >
          <span className="label">Time</span>
          <span className="label whitespace-nowrap" data-tape-cell>
            {/* the short word goes with a narrow tape: a row's tooltip says that its price is the average */}
            {grouped && <span className={NO_FILLS}>{lean ? priceHead("Avg price", quote) : "Avg price"}</span>}
            <span className={cx(grouped && "hidden group-data-[gives=fills]/tape:inline group-data-[gives=size]/tape:inline")}>{lean ? priceHead("Price", quote) : "Price"}</span>
          </span>
          {grouped && <span className={cx("label text-right", NO_FILLS)}>Fills</span>}
          <span className={cx("label text-right", NO_SIZE)}>Size</span>
          <span className="label text-right">Notional</span>
        </div>
        <div ref={listRef} className="min-h-0 flex-1 overflow-hidden">
          {prints.length === 0 ? (
            <EmptyState
              name="tape"
              title={ours ? "No trades yet" : "Waiting for trades…"}
              hint={
                ours
                  ? "Prints of this market appear here as they trade."
                  : "They appear once the engine streams this market."
              }
            />
          ) : rows.length === 0 && minUsd > 0 ? (
            <EmptyState
              name="tape-filter"
              title={
                <span
                  data-whale-empty
                >{`No print of ${usdShort(minUsd)} or more among the last ${units.length} the tape holds`}</span>
              }
              hint="Lower the minimum to see smaller prints."
              action={
                <button
                  type="button"
                  className="btn"
                  data-whale-show-all
                  onClick={() => whaleMinUsdPref.set("")}
                >
                  Show every print
                </button>
              }
            />
          ) : (
            rows.map((row) => (
              <TapeLine
                key={row.key}
                row={row}
                pxDec={pxDec}
                grouped={grouped}
              />
            ))
          )}
        </div>
        </div>
      </div>
    </div>
  );
});

/** v1.3: the spread and the mark, the top line of the book on the new desk. The figures keep their width: a book that ticks moves nothing. */
function BookTop(props: {
  coin: string;
  szd: number;
  pxMax?: number;
  ctx: State["selected"]["ctx"] | undefined;
}) {
  // the spread of the frame the rows show (src/bookCalm.ts)
  const book = useShownBookOf(props.coin);
  const bid = book ? Number(book.bids[0]?.[0]) : NaN;
  const ask = book ? Number(book.asks[0]?.[0]) : NaN;
  const mid = bid > 0 && ask > 0 ? (bid + ask) / 2 : undefined;
  const spreadBps = mid ? ((ask - bid) / mid) * 10000 : undefined;
  const { ctx } = props;
  const divBps =
    ctx && ctx.oracle > 0
      ? ((ctx.mark - ctx.oracle) / ctx.oracle) * 10000
      : undefined;
  const wide = divBps != null && Math.abs(divBps) >= 50;
  return (
    <span
      // one line high: what does not fit whole beside the spread wraps out of sight, it is never cut or drawn over its neighbour
      className="flex h-[1lh] min-w-0 flex-1 flex-wrap items-baseline gap-x-2 overflow-hidden whitespace-nowrap text-read"
      data-book-top
      title={`${SPREAD_TIP}${ctx ? `\nMark ${pxText(ctx.mark)}, oracle ${pxText(ctx.oracle)}${divBps != null ? `: mark - oracle ${fmtSignedBps(divBps, 1)}` : ""}. ${MARK_ORACLE_TIP}` : ""}`}
    >
      <span className="flex shrink-0 items-baseline gap-2">
        <span className="text-fg-dim">Spread</span>
        <span className="num min-w-[8ch] text-fg">
          {fmtBps(spreadBps, 2)}
        </span>
      </span>
      <span className="flex shrink-0 items-baseline gap-2" data-book-top-mark>
        <span className="text-fg-dim">Mark</span>
        <span className="num min-w-[52px] text-fg-strong">
          {ctx ? fmtTickPx(ctx.mark, props.szd, props.pxMax) : "—"}
        </span>
      </span>
      {wide && (
        <span
          className={cx(
            "num shrink-0 font-semibold",
            Math.abs(divBps) >= 100 ? "text-ask" : "text-amber",
          )}
        >
          {fmtSignedBps(divBps, 1)}
        </span>
      )}
    </span>
  );
}

/**
 * The order book card. In a pop-out window (`popout`) it is the DOM ladder alone, as tall as the
 * window: there is no book and no tape to switch to, and no pop-out button.
 */
export function Dom(props: {
  popout?: boolean;
  /** a panel of the workspace: the card fills the box it is given and shows the views in `views` */
  fill?: boolean;
  /** the views the switch offers in a panel (the tape and X-Ray are panels of their own there) */
  views?: readonly DomView[];
  /** the 1-click size stays on screen while 1-click is locked (SCALPER) */
  quick?: boolean;
  /** the strip of OBI and VPIN under the title, and the reference quotes (a panel of CLEAN leaves them out) */
  strip?: boolean;
  /** the market chips take the title's place (a panel whose Markets are a tab behind it): the open market opens the list, a few pinned ones are one click */
  chips?: boolean;
  /** the narrow left column (see `MarketPanel`): the card's head is the column's tabs, the market chips are a row under it, the leverage button sits in that row */
  column?: { onMarkets: () => void };
  /** v1.3, a panel of the new desk: the spread and the mark on top, OBI, VPIN and the reference quotes behind the Signals switch, no line of the market's facts */
  lean?: boolean;
}) {
  const lean = props.lean === true;
  const signals = useDesk().signals;
  const selected = useStore((s) => s.state?.selected);
  // the market the card follows: the selected one while its chip is Blue (as it always was), else its colour's or its own
  const linkedCoin = useLinkedCoin(props.popout ? "pop" : "book");
  const cockpit = cockpitPref.use();
  // a panel of the workspace is not a page in a cockpit mode: the modes are workspaces of their own now
  const mode = props.fill ? "none" : cockpit;
  const fits = Boolean(props.popout || props.fill);
  const orders = useStore((s) => s.state?.orders);
  const positions = useStore((s) => s.state?.positions);
  const unread = useStore(holdingsUnread);
  const oneClick = useStore((s) => s.state?.one_click) ?? false;
  const coin = linkedCoin || selected?.coin || "";
  const market = useStore((s) => (coin ? s.marketByCoin.get(coin) : undefined));
  const link = useStore((s) => s.link);
  const liveMode = useStore((s) => s.hello?.exec_mode === "live");
  const staleReason = useStore((s) =>
    s.state ? s.state.stale?.[coin] : undefined,
  );
  // the core streams the book, the tape and X-Ray of the selected market only: a card that follows another one has no live book to show
  const away = Boolean(selected) && coin !== selected?.coin;
  const awayName = useStore((s) =>
    selected
      ? marketName(selected.coin, s.marketByCoin.get(selected.coin))
      : "",
  );
  // the reference quotes under the title take a few rows: the book gets that much fewer levels
  const referenceOn = useStore((s) => s.state?.reference?.allowed === true);
  // the OBI and VPIN strip and the reference quotes are Pro metrics: with the switch off they are not drawn and the book has their rows
  const pro = useProMetrics();
  const strip = props.fill
    ? props.strip !== false
    : showsFlowStrip(mode) || Boolean(props.popout);
  const extraKind = fits ? null : domExtra(mode);
  const viewportH = typeof window === "undefined" ? 800 : window.innerHeight;
  const extraPx = extraKind ? domExtraPx(mode, viewportH) : 0;
  // the position's line and its close buttons have their place on a perp with and without a position, the book's
  // imbalance bar has its row in every layout, and the 1-click strip its second line: the book gets that much fewer levels
  const positionSlot = !isSpot(market);
  const windowLevels = useDomLevels(
    (referenceOn && strip && pro ? 48 : 0) +
      (pro ? SIGNALS_ROW_PX : 0) +
      extraPx +
      (positionSlot ? CLOSE_ROW_PX : 0) +
      ONE_CLICK_NOTE_PX,
  );
  // in a panel the levels are what its book area has room for
  const [areaRef, areaHeight] = useHeight<HTMLDivElement>();
  const textSize = useTextSize();
  const leanBook = leanRows(areaHeight, textSize);
  const rowPx = props.fill && lean ? leanBook.rowPx : LEVEL_PX;
  const levels = props.fill
    ? lean
      ? leanBook.levels
      : Math.max(1, Math.min(24, Math.floor((areaHeight - BOOK_HEAD_PX - SPREAD_PX) / (2 * LEVEL_PX))))
    : windowLevels;
  // the tick line reads the mid feed, not the book: this part of the card never follows book frames
  const lastMid = useStore((s) => s.mids[coin]);
  // frozen prices must not be traded on: the engine says which markets are stale, and a lost
  // link to the engine freezes everything on this page
  const stale =
    link !== "open" ? "no connection to the local KERF engine" : staleReason;
  const szd = market?.sz_decimals ?? 2;
  const pxMax = market?.px_max_decimals;
  // a spot pair: its name in the header, no leverage (the core refuses it there)
  const spot = isSpot(market);
  const name = marketName(coin, market);
  const chosen = domViewPref.use();
  // a view the panel does not offer (the tape and X-Ray have panels of their own) shows as the ladder
  const offered = props.views ?? (["book", "dom", "tape", "xray"] as const);
  const view: DomView = props.popout
    ? "dom"
    : offered.includes(chosen)
      ? chosen
      : offered.includes("dom")
        ? "dom"
        : offered[0];
  const setView = domViewPref.set;
  const tape = view === "tape";
  const xray = view === "xray";
  // the tape and X-Ray have no prices to click: 1-click waits for the book or the ladder
  const noPrices = tape || xray;
  const dom = view === "dom";
  const [quickUsd, setQuickUsdState] = useState(() =>
    readPref(ONE_CLICK_USD_KEY, "100"),
  );
  const setQuickUsd = (value: string) => {
    setQuickUsdState(value);
    writePref(ONE_CLICK_USD_KEY, value);
  };

  const keepQuick =
    !props.popout && (keepsQuickSize(mode) || Boolean(props.quick));
  const mine = orders?.filter((o) => o.coin === coin);
  const position = positions?.find(
    (p) => p.coin === coin && Number(p.szi) !== 0,
  );
  const [slotRef, slotWidth] = useWidth<HTMLDivElement>(999);
  const lineRef = useRef<HTMLDivElement>(null);
  const lineAsked = useRef(0);
  // the position's line is one line; a card too narrow for it (a panel of a workspace) gives it two, with a position and without,
  // so the book under it still never moves. It is two once the line, as it is drawn, does not fit, and one again when the room is as wide as it asked for.
  const [twoLines, setTwoLines] = useState(false);
  useLayoutEffect(() => {
    const line = lineRef.current;
    if (!line) return;
    if (!twoLines) {
      if (position && line.scrollWidth > line.clientWidth + 1) {
        lineAsked.current = line.scrollWidth;
        setTwoLines(true);
      }
    } else if (slotWidth >= lineAsked.current) {
      setTwoLines(false);
    }
  });
  const slPx = mine?.find((o) => o.tpsl === "sl")?.trigger_px;
  const tpPx = mine?.find((o) => o.tpsl === "tp")?.trigger_px;

  // the orders the working Smart Makers and Chase Exits have on this market: the book and the ladder tag them CHASING
  const chases = useStore((s) => s.state?.chases);
  const chaseExits = useStore((s) => s.state?.chase_exits);
  const chasing = useMemo(
    () =>
      chasingByPrice(chasingMarks({ chases, chase_exits: chaseExits }), coin),
    [chases, chaseExits, coin],
  );

  const target = usePriceTargetLabel(coin);
  const [picked, setPicked] = useState<{
    text: string;
    error?: boolean;
  } | null>(null);
  // where the pointer last went down inside the card, and the small tick a copied price leaves there
  const card = useRef<HTMLElement>(null);
  const pressedAt = useRef<{ x: number; y: number } | null>(null);
  const [tick, setTick] = useState<{
    n: number;
    x: number;
    y: number;
    text: string;
  } | null>(null);
  useEffect(() => {
    if (!tick) return;
    const timer = setTimeout(() => setTick(null), 900);
    return () => clearTimeout(timer);
  }, [tick]);
  const leaveTick = (words: string) => {
    const box = card.current?.getBoundingClientRect();
    const at = pressedAt.current;
    if (!box || !at) return;
    // beside the pointer, inside the card
    setTick((before) => ({
      n: (before?.n ?? 0) + 1,
      x: Math.max(4, Math.min(box.width - 76, at.x - box.left + 12)),
      y: Math.max(4, at.y - box.top - 20),
      text: words,
    }));
  };
  // a note about the market before is not about this one
  useEffect(() => setPicked(null), [coin]);
  useEffect(() => {
    if (!picked) return;
    const timer = setTimeout(() => setPicked(null), picked.error ? 4000 : 1800);
    return () => clearTimeout(timer);
  }, [picked]);
  const onPick = (px: string, element: HTMLElement) => {
    flash(element);
    const label = sendPrice(px, coin);
    if (label) {
      setPicked({ text: `${pxText(px)} -> ${pxText(label)}` });
      leaveTick("✓ sent to the field");
    } else {
      // said as it went: it used to say "copied" whether or not the window let the page write (M-8). No dialog for a price in sight.
      void copyOut(px, "the price", { quiet: true }).then((ok) => {
        setPicked({ text: ok ? `${pxText(px)} copied` : `${pxText(px)}: not copied, this window keeps the clipboard closed` });
        leaveTick(ok ? "✓ copied" : "not copied");
      });
    }
  };
  // The line next to the switch has room for a few words: it says the action did not go through,
  // and the reason with its hint goes into a toast (the whole of it also in the line's tooltip).
  const refused = (what: string, error: Error) => {
    if (error instanceof RepeatedPress) return;
    setPicked({
      text: `${what}: ${error.message.split("\n")[0]}`,
      error: true,
    });
    toastError(what, error);
  };
  // while a hard Tilt Guard lock runs the 1-click strip says so (what only reduces a position still goes)
  const entryLock = useEntryLock();
  const quickNumber = Number(quickUsd);
  const quickField = useAmountField(quickUsd);
  const quickProblem = !(quickNumber > 0)
    ? "enter a size"
    : quickNumber < MIN_ORDER_USD
      ? `min $${MIN_ORDER_USD}`
      : null;
  const onOneClick = (px: string, isBuy: boolean, element: HTMLElement) => {
    flash(element);
    if (stale) {
      setPicked({
        text: `stale data - 1-click blocked (${stale})`,
        error: true,
      });
      return;
    }
    if (quickProblem) {
      setPicked({
        text: `1-click size: ${quickProblem} (Hyperliquid minimum is $${MIN_ORDER_USD})`,
        error: true,
      });
      return;
    }
    const usd = quickNumber;
    // a hard Tilt Guard lock refuses new entries: a click that would open one says so and sends nothing (an order against the position within its size goes)
    const lock = lockNow({
      coin,
      isBuy,
      spot,
      size: Number(px) > 0 ? usd / Number(px) : null,
    });
    if (lock) {
      setPicked({ text: lock.reason, error: true });
      toast(lock.reason, "warn");
      return;
    }
    sendOneClick(coin, isBuy, Number(px), usd)
      .then((note) => {
        setPicked({
          text: `${isBuy ? "BUY" : "SELL"} ${fmtSizeUsd(usd)} post-only @ ${pxText(px)} sent${note}`,
        });
        orderToast(
          oneClickPlaced(isBuy, usd, coin, getSnapshot().marketByCoin, px) + note,
        );
      })
      .catch((e: Error) =>
        refused(
          `1-click ${isBuy ? "BUY" : "SELL"} ${fmtSizeUsd(usd)} @ ${pxText(px)} not placed`,
          e,
        ),
      );
  };
  const onCancelLevel = (px: string) => {
    post<{ canceled: number; stopped?: string[] }>("/api/oneclick/cancel-level", {
      coin,
      px: Number(px),
    })
      .then((r) => setPicked({ text: canceledAt(r, px) }))
      .catch((e: Error) => refused(`Nothing canceled at ${pxText(px)}`, e));
  };
  // a limit order of yours dropped on another row of the ladder
  const onMoveOrder = (oid: number, px: number, from: string, to: string) => {
    if (stale) {
      setPicked({
        text: `stale data - order not moved (${stale})`,
        error: true,
      });
      return;
    }
    post<{ kind: string; px: string; moved: number }>("/api/orders/move", {
      coin,
      kind: "limit",
      px,
      oid,
    })
      .then((answer) => {
        if (answer.moved === 0)
          throw new Error(
            "The order is no longer there to move: it was filled or canceled a moment ago.",
          );
        setPicked({ text: `moved ${pxText(from)} -> ${pxText(answer.px)}` });
      })
      .catch((e: Error) => refused(`Order not moved from ${from} to ${to}`, e));
  };
  const toggleOneClick = () =>
    armOneClick(!oneClick).catch((e: Error) =>
      refused(`1-click not ${oneClick ? "locked" : "unlocked"}`, e),
    );
  const onStaleClick = () =>
    setPicked({
      text: `stale data - ${oneClick ? "1-click blocked" : "prices not sent"} (${stale})`,
      error: true,
    });

  const refPx = lastMid > 0 ? lastMid : (market?.mark ?? 0);

  // the 1-click switch and its size, and what a click does (and what the last one did): two lines over the book, or the foot of the new desk's book
  const oneClickStrip = (
    <div
      className={cx(
        lean
          ? "flex h-8 shrink-0 flex-row-reverse items-center gap-2 border-t border-line pl-3 pr-1.5"
          : "border-b border-line/60 px-2 py-1",
      )}
      data-one-click-strip={oneClick ? "armed" : "off"}
    >
      <div className="flex h-[22px] shrink-0 items-center gap-2">
        <button
          type="button"
          data-one-click-chip
          aria-pressed={oneClick}
          onClick={toggleOneClick}
          // the desk's button: armed it is the amber of a live-money state, locked it is the plain graphite one
          className={cx(
            lean
              ? headTool(false, false, "!h-[22px]")
              : "btn btn-sm shrink-0 whitespace-nowrap px-2 text-read",
            oneClick
              ? cx("!border-amber !bg-amber/15 !text-amber hover:!bg-amber/25", lean && "border")
              : "text-fg-dim hover:text-fg",
          )}
          title={
            oneClick
              ? `1-click trading is ARMED (${liveMode ? "LIVE: real orders on Hyperliquid" : "PAPER: simulated"}): a left click on a price posts a post-only order of ${quickNumber > 0 ? fmtSizeUsd(quickNumber) : "the size next to this switch"} with no confirmation (a manual order: no KERF fee), a right click cancels yours at that price. It locks again at every start of KERF. Click to lock it now.`
              : `${ONE_CLICK_NOTE} Click to arm it.`
          }
        >
          <svg
            width="11"
            height="11"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            aria-hidden="true"
          >
            <rect x="3" y="7" width="10" height="7" />
            <path
              d={
                oneClick
                  ? "M5.5 7V4.5a2.5 2.5 0 0 1 4.9-.7"
                  : "M5.5 7V4.5a2.5 2.5 0 0 1 5 0V7"
              }
            />
          </svg>
          {lean ? oneClickWords(oneClick) : oneClickChip(oneClick, quickNumber)}
        </button>
        {oneClick ? (
          // kept in TAPE mode, disabled: the row and the card keep their height
          <div
            className="relative w-[64px] shrink-0"
            title={noPrices ? TAPE_ONE_CLICK_HINT : undefined}
          >
            <WholeInput
              className={cx(
                "field field-sm pl-4 text-read disabled:cursor-not-allowed disabled:opacity-40",
                quickProblem && !noPrices && "field-bad",
              )}
              type="number"
              step="any"
              min={MIN_ORDER_USD}
              value={quickUsd}
              disabled={noPrices}
              aria-label="1-click size in USD"
              onChange={(e) => setQuickUsd(e.target.value)}
              {...quickField}
              title={
                noPrices
                  ? TAPE_ONE_CLICK_HINT
                  : quickProblem
                    ? `1-click size: ${quickProblem} - Hyperliquid refuses orders below $${MIN_ORDER_USD}`
                    : "size of every 1-click order, in USD"
              }
            />
            <span className="pointer-events-none absolute left-1.5 top-1/2 -translate-y-1/2 text-read text-fg-faint">
              $
            </span>
          </div>
        ) : (
          // SCALPER keeps the size where it can be typed while 1-click is locked
          keepQuick && (
            <div className="relative w-[64px] shrink-0" data-quick-size>
              <WholeInput
                className="field field-sm pl-4 text-read"
                type="number"
                step="any"
                min={MIN_ORDER_USD}
                value={quickUsd}
                onChange={(e) => setQuickUsd(e.target.value)}
                {...quickField}
                aria-label="1-click size in USD"
                title="The size of every 1-click order. 1-click is locked: arm it to place orders at this size."
              />
              <span className="pointer-events-none absolute left-1.5 top-1/2 -translate-y-1/2 text-read text-fg-faint">
                $
              </span>
            </div>
          )
        )}
        {oneClick && (
          <span
            data-one-click-mode={liveMode ? "live" : "paper"}
            className={cx(
              "whitespace-nowrap font-sans text-caption font-bold uppercase tracking-[0.14em]",
              liveMode ? "text-amber" : "text-fg-faint",
            )}
            title={
              liveMode
                ? "LIVE: a click sends a real order to Hyperliquid"
                : "PAPER: a click places a simulated order"
            }
          >
            {liveMode ? "live" : "paper"}
          </span>
        )}
      </div>
      <div
        className={cx(
          "flex items-center overflow-hidden",
          lean && "min-w-0 flex-1",
        )}
        style={{ height: lean ? 20 : ONE_CLICK_NOTE_PX }}
      >
        {lean && !oneClick && !picked ? (
          // the step of the prices: the desk streams the finest levels of the exchange, one step apart
          market && (
            <span className="flex h-[1lh] min-w-0 flex-wrap gap-x-2 overflow-hidden whitespace-nowrap text-read text-fg-faint" title={tickLotTip(market.asset_id, spot)} data-book-step>
              <span>
                Step <span className="num text-fg-dim">{refPx > 0 ? fmtTick(refPx, szd, pxMax) : "—"}</span>
              </span>
              <span>
                Lot <span className="num text-fg-dim">{(10 ** -szd).toFixed(szd)}</span>
              </span>
            </span>
          )
        ) : oneClick ? (
          noPrices ? (
            <span
              data-card-note
              className={cx(
                "min-w-0 truncate text-read",
                picked?.error ? "text-ask" : "text-amber",
              )}
              title={picked?.text ?? TAPE_ONE_CLICK_HINT}
            >
              {picked?.text ?? "1-click: in BOOK or DOM view"}
            </span>
          ) : (
            <span
              data-card-note
              className={cx(
                "min-w-0 truncate text-read",
                picked?.error || quickProblem || entryLock
                  ? "text-ask"
                  : picked
                    ? "text-fg-strong"
                    : "text-amber",
              )}
              title={
                picked?.text ??
                entryLock?.reason ??
                (quickProblem
                  ? `1-click size: ${quickProblem}`
                  : "left click posts a post-only order at the price, right click cancels yours there")
              }
            >
              {picked?.text ??
                (entryLock
                  ? `${entryLock.label} · exits open`
                  : quickProblem
                    ? `size: ${quickProblem}`
                    : "L: post-only · R: cancel")}
            </span>
          )
        ) : (
          <span
            data-card-note
            className={cx(
              "min-w-0 truncate text-read",
              picked?.error
                ? "text-ask"
                : picked
                  ? "text-fg-strong"
                  : "text-fg-dim",
            )}
            title={
              picked?.text ??
              (noPrices
                ? "click prices in BOOK or DOM view"
                : target
                  ? `locked: a click on a price sends it to ${target}. No order is sent.`
                  : "locked: a click on a price copies it. No order is sent.")
            }
          >
            {picked?.text ??
              (noPrices
                ? "click prices in BOOK or DOM view"
                : target
                  ? `locked · click a price -> ${target}`
                  : "locked · click a price to copy it")}
          </span>
        )}
      </div>
    </div>
  );
  return (
    <section
      ref={card}
      className={cx(
        "panel relative",
        fits ? "flex h-full min-h-0 flex-col" : "shrink-0",
        props.fill && "overflow-auto",
        oneClick &&
          "border-amber outline outline-1 -outline-offset-1 outline-amber/60",
      )}
      data-dom-card={props.fill ? "panel" : undefined}
      data-toast-keepout
      data-one-click={oneClick ? "armed" : "off"}
      onPointerDownCapture={(event) =>
        (pressedAt.current = { x: event.clientX, y: event.clientY })
      }
    >
      {tick && (
        <span
          key={tick.n}
          data-copied-tick
          className="copied-tick pointer-events-none absolute z-30 whitespace-nowrap rounded-[3px] border border-ink-600 bg-ink-800 px-1 text-read font-semibold leading-[calc(14px+var(--k-fs-step))] text-fg-strong shadow-[0_2px_8px_rgba(var(--k-shadow),0.6)]"
          style={{ left: tick.x, top: tick.y }}
        >
          {tick.text}
        </span>
      )}
      {props.column && (
        <>
          <div className="panel-hd">
            <LeftTabs
              view={view}
              onView={(next) => (setView(next), leftColumnPref.set("view"))}
              onMarkets={props.column.onMarkets}
            />
          </div>
          <div className="flex shrink-0 items-center gap-1.5 border-b border-line px-2 py-1">
            <MarketChips className="flex-1" />
            {!spot && !away && (
              <BookLeverage
                coin={coin}
                view={selected?.leverage}
                live={liveMode}
              />
            )}
          </div>
        </>
      )}
      {lean && (
        <>
          {/* the head: what does not fit whole (the "?" of a narrow book in a large text) wraps out of sight, nothing is cut */}
          <PanelHeadContent row="contents">
          <div className="flex h-9 shrink-0 flex-wrap content-start items-center gap-x-0.5 overflow-hidden border-b border-line bg-elevated px-1 [&>*]:my-1" data-book-head style={{ containerType: "inline-size" }}>
              <span className="flex shrink-0 items-center gap-0.5" role="group" aria-label="What the panel shows" data-dom-views data-plain-press="a row of tabs: the chosen view has a surface">
                <HeadButton on={view === "book"} onClick={() => setView("book")} title="Order book: depth, your orders and stops, click a price, 1-click">
                  Book
                </HeadButton>
                <HeadButton on={dom} onClick={() => setView("dom")} title="DOM ladder: the tick grid around the mid with bid and ask size, your orders (drag one to another price) and the volume traded at each price">
                  DOM
                </HeadButton>
              </span>
              <HeadTool on={signals} data-book-signals-switch title="Signals: the book's imbalance (OBI), the flow's toxicity (VPIN) and the reference quotes of other venues" onClick={() => saveDesk({ signals: !signals })}>
                <span className="[@container_(max-width:15.4em)]:sr-only">Signals</span>
                <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="hidden [@container_(max-width:15.4em)]:block">
                  <path d="M1.5 8.5h3l2-5 3 9 2-4h3" />
                </svg>
              </HeadTool>
            <span className="flex h-7 flex-1 items-center justify-end">
              <HelpDot id="dom" />
            </span>
          </div>
          </PanelHeadContent>
          {/* the ladder has no row between the sides: the spread, the mark and its gap to the oracle stand over it */}
          {!(view === "book") && !away && (
            <div className="flex h-6 shrink-0 items-center border-b border-line px-3">
              <BookTop coin={coin} szd={szd} pxMax={pxMax} ctx={selected?.ctx} />
            </div>
          )}
        </>
      )}
      {!props.column && !lean && (
        <div className="panel-hd flex-wrap gap-y-1 py-1">
          {/* the BOOK | DOM | TAPE switch names the view: the market's name keeps its width, and it is the leverage that goes to a second row when the card is narrow */}
          {props.chips ? (
            <MarketChips className="min-w-0 flex-1" />
          ) : (
            <>
              <span
                className="panel-title flex min-w-0 max-w-full shrink-0"
                title={
                  coin
                    ? `Order book, DOM ladder, tape and X-Ray of ${name}${spot ? ` (spot ${coin})` : ""}`
                    : undefined
                }
              >
                {coin ? (
                  <MarketText
                    name={name}
                    className="num"
                    title={`Order book, DOM ladder, tape and X-Ray of ${name}${spot ? ` (spot ${coin})` : ""}`}
                  />
                ) : (
                  "Order book"
                )}
              </span>
              <span className="flex-1" />
            </>
          )}
          {!props.popout && (
            <span
              className="seg-group seg-group-sm seg-even shrink-0"
              data-dom-views
              data-plain-press="a row of tabs: the chosen view has a surface"
            >
              {offered.includes("book") && (
                <button
                  type="button"
                  aria-pressed={view === "book"}
                  className={cx("seg px-0.5", view === "book" && "seg-on")}
                  onClick={() => setView("book")}
                  title="Order book: depth, your orders and stops, click a price, 1-click"
                >
                  Book
                </button>
              )}
              {offered.includes("dom") && (
                <button
                  type="button"
                  aria-pressed={dom}
                  className={cx("seg px-0.5", dom && "seg-on")}
                  onClick={() => setView("dom")}
                  title="DOM ladder: the tick grid around the mid with bid and ask size, your orders (drag one to another price) and the volume traded at each price since this page began recording"
                >
                  DOM
                </button>
              )}
              {offered.includes("tape") && (
                <button
                  type="button"
                  aria-pressed={tape}
                  className={cx("seg px-0.5", tape && "seg-on")}
                  onClick={() => setView("tape")}
                  title="Tape: the last trades, newest on top, with the buy / sell split of the last 1 and 5 minutes"
                >
                  Tape
                </button>
              )}
              {offered.includes("xray") && (
                <button
                  type="button"
                  aria-pressed={xray}
                  className={cx("seg px-0.5", xray && "seg-on")}
                  onClick={() => setView("xray")}
                  title="X-Ray: the large taker orders with the account behind each and what it did with its position, Mirror and Fade, watched wallets and vaults. Liquidation magnets: Studies on the chart"
                  data-view="xray"
                >
                  X-Ray
                </button>
              )}
            </span>
          )}
          {!spot && !away && (
            <BookLeverage
              coin={coin}
              view={selected?.leverage}
              live={liveMode}
            />
          )}
        </div>
      )}
      {(lean ? signals : pro) && (
        <BookSignals coin={coin} flow={lean ? true : strip} />
      )}
      {lean &&
        (signals ||
          (props.quick && positionSlot) ||
          (selected?.reduce_only && !away) ||
          market?.isolated_only ||
          market?.growth_mode) && (
          <div
            className="space-y-1 border-b border-line px-2 py-1"
            data-book-facts
          >
            {((selected?.reduce_only && !away) ||
              market?.isolated_only ||
              market?.growth_mode) && (
              <div className="flex flex-wrap items-center gap-1.5">
                {selected?.reduce_only && !away && (
                  <span className="chip border-ask/60 text-ask">
                    reduce-only
                  </span>
                )}
                {market?.isolated_only && (
                  <span
                    className="chip border-amber/50 text-amber"
                    title={ISO_ADL_HINT}
                  >
                    ISO · ADL
                  </span>
                )}
                {market?.growth_mode && (
                  <span
                    className="chip border-ink-600 text-fg-dim"
                    title="HIP-3 growth mode: all-in fees are 90% lower"
                  >
                    growth
                  </span>
                )}
              </div>
            )}
            {/* the ladder of a scalper keeps the position and its close at hand, in a place that is there with and without a position */}
            {props.quick && positionSlot && (
              <div
                data-position-slot={position ? "open" : "flat"}
                className="num flex h-[24px] items-center gap-x-1 overflow-hidden whitespace-nowrap text-read"
              >
                {position ? (
                  <>
                    <span
                      className={
                        Number(position.szi) > 0
                          ? "font-bold text-bid"
                          : "font-bold text-ask"
                      }
                    >
                      {Number(position.szi) > 0 ? "LONG" : "SHORT"}
                    </span>
                    <span className="text-fg">
                      {share.amount(position.szi.replace("-", ""))} @{" "}
                      {fmtTickPx(position.entry_px, szd)}
                    </span>
                    <span className={pnlTone(position.upnl)}>
                      {fmtSignedUsd(position.upnl)}
                    </span>
                    <span className="ml-auto">
                      <CloseOne position={position} />
                    </span>
                  </>
                ) : (
                  <span className="font-bold text-fg-faint">{unread ? "reading…" : "FLAT"}</span>
                )}
              </div>
            )}
            {signals && <ReferenceQuotes />}
          </div>
        )}
      <div
        className={cx(
          "space-y-1 border-b border-line px-2 pb-2 pt-1.5",
          lean && "hidden",
        )}
      >
        <div className="flex flex-wrap items-center gap-1.5">
          {/* the card's link: the market its book, DOM, tape and X-Ray follow (the header has no room left for it) */}
          {!props.popout && <LinkChip panel="book" coin={coin} labeled />}
          {selected?.reduce_only && !away && (
            <span className="chip border-ask/60 text-ask">reduce-only</span>
          )}
          {market?.isolated_only && (
            <span
              className="chip border-amber/50 text-amber"
              title={ISO_ADL_HINT}
            >
              ISO · ADL
            </span>
          )}
          {market?.growth_mode && (
            <span
              className="chip border-ink-600 text-fg-dim"
              title="HIP-3 growth mode: all-in fees are 90% lower"
            >
              growth
            </span>
          )}
          {market && (
            <span
              className="ml-auto whitespace-nowrap text-read text-fg-faint"
              title="All-in exchange fees for your tier: taker / maker"
            >
              Fees{" "}
              <span className="num text-fg-dim">
                {fmtFixed(market.taker_bps, 2)} /{" "}
                {fmtFixed(market.maker_bps, 2)} bps
              </span>
            </span>
          )}
        </div>
        {market && (
          <div
            className="whitespace-nowrap text-read text-fg-faint"
            title={tickLotTip(market.asset_id, spot)}
          >
            Tick{" "}
            <span className="num text-fg-dim">
              {refPx > 0 ? fmtTick(refPx, szd, pxMax) : "—"}
            </span>{" "}
            · Lot{" "}
            <span className="num text-fg-dim">{(10 ** -szd).toFixed(szd)}</span>{" "}
            ·{" "}
            {spot ? (
              "Spot, no leverage"
            ) : (
              <>
                Max{" "}
                <span className="num text-fg-dim">{market.max_leverage}x</span>
              </>
            )}
          </div>
        )}
        {/* the position and its close button: two lines that are there with and without a position, so nothing under them moves when one opens or closes */}
        {positionSlot && (
          <div
            ref={slotRef}
            data-position-slot={position ? "open" : "flat"}
            data-position-line={twoLines ? "two" : "one"}
            className="close-slot"
            style={{ minHeight: POSITION_LINE_PX + CLOSE_ROW_PX }}
          >
            <div
              ref={lineRef}
              className={cx(
                // a hair tighter than the rest: with a stop and a target the line is as wide as the card of the Classic desk
                "num flex items-center gap-x-1 whitespace-nowrap text-read [letter-spacing:-0.025em]",
                twoLines ? "flex-wrap content-center" : "overflow-hidden",
              )}
              style={
                twoLines
                  ? { minHeight: POSITION_LINE_PX * 2 }
                  : { height: POSITION_LINE_PX }
              }
            >
              {position ? (
                <>
                  <span
                    className={
                      Number(position.szi) > 0
                        ? "font-bold text-bid"
                        : "font-bold text-ask"
                    }
                  >
                    {Number(position.szi) > 0 ? "LONG" : "SHORT"}
                  </span>
                  <span className="text-fg">
                    {share.amount(position.szi.replace("-", ""))} @{" "}
                    {fmtTickPx(position.entry_px, szd)}
                  </span>
                  <span className={pnlTone(position.upnl)}>
                    {fmtSignedUsd(position.upnl)}
                  </span>
                  <span className={cx("-mx-0.5 text-fg-faint", twoLines && "hidden")}>
                    ·
                  </span>
                  <span
                    className={slPx ? "text-ask" : "text-fg-faint"}
                    title={
                      slPx
                        ? "exchange stop resting on Hyperliquid"
                        : "no exchange stop - press Set stop in Positions"
                    }
                  >
                    SL {slPx ? fmtTickPx(Number(slPx), szd) : "—"}
                  </span>
                  {tpPx && (
                    <span className="text-bid">
                      TP {fmtTickPx(Number(tpPx), szd)}
                    </span>
                  )}
                </>
              ) : (
                <>
                  <span className="font-bold text-fg-faint">{unread ? "reading…" : "FLAT"}</span>
                  <span className="font-sans text-fg-faint">
                    {unread ? "the account is not read yet" : `no position on ${name}`}
                  </span>
                </>
              )}
            </div>
            {/* the close of the position, one button with and without a position (the other shares, Chase Exit and Reverse are on its row in the Positions tab) */}
            <div
              className="flex items-center"
              style={{ minHeight: CLOSE_ROW_PX }}
            >
              {position ? (
                <CloseOne position={position} />
              ) : (
                <CloseOneIdle name={name} />
              )}
            </div>
          </div>
        )}
        {strip && pro && <ReferenceQuotes />}
      </div>
      {!lean && oneClickStrip}
      <div
        ref={props.fill ? areaRef : undefined}
        className={cx(
          "relative overflow-hidden",
          fits && "min-h-0 flex-1",
          props.fill && "min-h-[160px]",
          extraKind && dom && !away && "flex flex-col",
        )}
        style={
          fits
            ? undefined
            : {
                height:
                  bookAreaPx(levels) +
                  (extraKind && dom && !away ? extraPx : 0),
              }
        }
      >
        <div
          className={cx(
            "relative overflow-hidden",
            extraKind && dom && !away ? "shrink-0" : "h-full",
            lean && "flex flex-col",
          )}
          style={
            extraKind && dom && !away
              ? { height: bookAreaPx(levels) }
              : undefined
          }
        >
          {away ? (
            <div className="h-full" data-card-away>
              <EmptyState
                title={
                  <>
                    The desk streams the book of{" "}
                    <span className="num">{awayName}</span> only. This card
                    follows <span className="num">{name}</span>.
                  </>
                }
                hint={`Link the card to Blue to read the selected market's book, or stream ${name}: it becomes the selected market and every Blue panel moves to it.`}
                action={
                  <button
                    type="button"
                    className="btn"
                    data-card-stream
                    onClick={() =>
                      post("/api/select", { coin }).catch((e: Error) =>
                        toastError(`${name} not selected`, e),
                      )
                    }
                  >
                    Stream {name}
                  </button>
                }
              />
            </div>
          ) : tape ? (
            <TapeArea coin={coin} szd={szd} pxMax={pxMax} stale={stale} />
          ) : xray ? (
            <XrayArea
              coin={coin}
              szd={szd}
              pxMax={pxMax}
              linkPanel={props.popout ? "pop" : "book"}
            />
          ) : dom ? (
            <DomLadder
              coin={coin}
              szd={szd}
              pxMax={pxMax}
              mine={mine}
              fallbackPx={refPx}
              oneClick={oneClick}
              oneClickUsd={quickNumber}
              chasing={chasing}
              stale={stale}
              veil={
                stale ? (
                  <StaleVeil reason={stale} onClick={onStaleClick} />
                ) : null
              }
              onPick={onPick}
              onOneClick={onOneClick}
              onCancelLevel={onCancelLevel}
              onMove={onMoveOrder}
              onNote={(text, error) => setPicked({ text, error })}
              popButton={
                fits && !props.column ? undefined : (
                  <PopButton
                    icon
                    className="shrink-0"
                    request={coin ? { panel: "dom", coin } : null}
                    why="no market selected"
                    title="Pop out the DOM ladder in a window of its own"
                  />
                )
              }
            />
          ) : (
            <BookArea
              coin={coin}
              szd={szd}
              pxMax={pxMax}
              levels={levels}
              rowPx={rowPx}
              mine={mine}
              position={position}
              slPx={slPx}
              tpPx={tpPx}
              ctx={selected?.ctx}
              oneClick={oneClick}
              oneClickUsd={quickNumber}
              chasing={chasing}
              stale={stale}
              onStaleClick={onStaleClick}
              onPick={onPick}
              onOneClick={onOneClick}
              onCancelLevel={onCancelLevel}
              lean={lean}
            />
          )}
        </div>
        {extraKind && dom && !away && (
          <div
            className="relative min-h-0 flex-1 overflow-hidden border-t border-line"
            data-dom-extra={extraKind}
          >
            {extraKind === "tape" ? (
              <TapeArea
                coin={coin}
                szd={szd}
                pxMax={pxMax}
                stale={stale}
                quiet
              />
            ) : (
              <XrayArea
                coin={coin}
                szd={szd}
                pxMax={pxMax}
                linkPanel={props.popout ? "pop" : "book"}
              />
            )}
          </div>
        )}
      </div>
      {lean && oneClickStrip}
    </section>
  );
}

/**
 * The narrow window's left column: one panel, the tabs BOOK | DOM | TAPE | X-RAY | MARKETS. A view of the card fills the column (its ladder counts its
 * own rows from the room it has); MARKETS is the list, and a click on a market of it goes back to the view that was on.
 */
function LeftColumn() {
  const where = leftColumnPref.use();
  const view = domViewPref.use();
  const onMarkets = () => leftColumnPref.set("markets");
  // a view asked for from outside the tabs (a key, the command palette) is shown, not hidden behind the list
  const shown = useRef(view);
  useEffect(() => {
    if (shown.current === view) return;
    shown.current = view;
    leftColumnPref.set("view");
  }, [view]);
  if (where === "markets") {
    return (
      <div
        className="flex min-h-0 flex-1 flex-col"
        data-left-column-view="markets"
        // the market list's rows select a market (their own click goes first: this one is the bubble after it): the person came for the book of it
        onClick={(event) => {
          const target = event.target as HTMLElement;
          if (target.closest("[data-market-row]") && !target.closest("button"))
            leftColumnPref.set("view");
        }}
      >
        <MarketList
          tabs={
            <LeftTabs
              view={null}
              onView={(next) => (
                domViewPref.set(next),
                leftColumnPref.set("view")
              )}
              onMarkets={onMarkets}
            />
          }
        />
      </div>
    );
  }
  return (
    <div className="min-h-0 flex-1" data-left-column-view={view}>
      <Dom fill column={{ onMarkets }} />
    </div>
  );
}

export function MarketPanel() {
  const narrow = useNarrowWindow();
  if (narrow) {
    return (
      <aside
        className="flex w-[330px] shrink-0 flex-col gap-[6px]"
        data-left-column="tabs"
      >
        <LeftColumn />
      </aside>
    );
  }
  return (
    <aside
      className="flex w-[330px] shrink-0 flex-col gap-[6px]"
      data-left-column="split"
    >
      <MarketList />
      <Dom />
    </aside>
  );
}
