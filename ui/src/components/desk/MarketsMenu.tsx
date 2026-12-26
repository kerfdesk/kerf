// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The markets under the button that names the market (v1.3.1; owner 23.12: "a press on BTC opens a search; a list of markets is what belongs there"): a
// field, the classes of markets, and a table one sorts by its columns. The same list opens in a window of the chart or of the book, where the market
// of the window is chosen. Alt+M opens the list as a drawer, as before, and the palette (Ctrl+K) finds a market among the commands.

import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { isSpot, marketName, spotTokens } from "../../carry";
import { cx, fmtCompact, fmtPct, fmtTickPx, symbolOf, priceHead, pxInColumn } from "../../format";
import { MENU_SORT, MENU_TABS, dayMove, menuOrder, rowsInSight, sortBy, type MenuColumn, type MenuSort, type MenuTab } from "../../marketMenu";
import { useStore } from "../../store";
import { CaretIcon } from "../header/icons";
import { toggleWatch, useWatchlist } from "../MarketPanel";

const WIDTH = 520;
const ROW_PX = 32;
const COLS = "grid grid-cols-[28px_minmax(0,1fr)_88px_72px_80px_78px] items-center";
const COLUMNS: { id: MenuColumn; label: string; title?: string }[] = [
  { id: "name", label: "Market" },
  { id: "price", label: priceHead("Price") },
  { id: "day", label: "24h", title: "The change of the price in 24 hours" },
  { id: "volume", label: "Volume", title: "Traded in the last 24 hours, in dollars" },
  { id: "funding", label: "Funding", title: "The rate of this hour. A positive rate: longs pay shorts." },
];

function StarSign(props: { on: boolean }) {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill={props.on ? "currentColor" : "none"} stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" aria-hidden="true">
      <path d="m8 2 1.8 3.8 4.2.5-3.1 2.9.8 4.1L8 11.3l-3.7 2 .8-4.1L2 6.3l4.2-.5z" />
    </svg>
  );
}

function List(props: { at: { left: number; top: number }; current: string; onChoose: (coin: string) => void; onKeep?: () => void; box: (node: HTMLDivElement | null) => void }) {
  const markets = useStore((s) => s.markets);
  const byCoin = useStore((s) => s.marketByCoin);
  const mids = useStore((s) => s.mids);
  const hello = useStore((s) => s.hello);
  const starred = useWatchlist();
  const stars = useMemo(() => new Set(starred), [starred]);
  const [tab, setTab] = useState<MenuTab>("all");
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<MenuSort>(MENU_SORT);
  // the order of the moment: prices, volumes and stars that change while the list is open are shown in the rows and do not move them
  const live = useRef({ markets, mids, stars });
  live.current = { markets, mids, stars };
  const count = markets.length;
  const order = useMemo(() => menuOrder(live.current.markets, live.current.mids, live.current.stars, { tab, query, sort }), [count, tab, query, sort]);
  const [active, setActive] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const [view, setView] = useState({ top: 0, height: 320 });
  const ids = useId();
  // the row the keys start from: the open market while nothing is typed, the first find after
  useLayoutEffect(() => {
    const own = query.trim() === "" ? Math.max(0, order.indexOf(props.current)) : 0;
    setActive(own);
    const box = list.current;
    if (!box) return;
    box.scrollTop = Math.max(0, own * ROW_PX - box.clientHeight / 2);
    setView({ top: box.scrollTop, height: box.clientHeight });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [order]);
  const go = (to: number) => {
    const next = Math.max(0, Math.min(order.length - 1, to));
    setActive(next);
    const box = list.current;
    if (!box) return;
    if (next * ROW_PX < box.scrollTop) box.scrollTop = next * ROW_PX;
    else if ((next + 1) * ROW_PX > box.scrollTop + box.clientHeight) box.scrollTop = (next + 1) * ROW_PX - box.clientHeight;
  };
  const onKey = (event: ReactKeyboardEvent) => {
    const page = Math.max(1, Math.floor(view.height / ROW_PX) - 1);
    const step = { ArrowDown: 1, ArrowUp: -1, PageDown: page, PageUp: -page }[event.key];
    if (step !== undefined) go(active + step);
    else if (event.key === "Enter") {
      // a button of the list (a tab, a column, a star) has its own Enter
      if ((event.target as HTMLElement).closest("button")) return;
      if (order[active]) props.onChoose(order[active]);
    } else return;
    event.preventDefault();
    event.stopPropagation();
  };
  const { from, to } = rowsInSight(order.length, view.top, view.height, ROW_PX);
  const empty: ReactNode =
    count === 0 ? (hello?.universe_error ?? "Loading markets…") : query.trim() !== "" ? `No market is called "${query.trim()}"${tab === "all" ? "." : " here. Look in All."}` : tab === "favorites" ? "No favorites yet. Press the star of a market." : "No markets here.";
  return (
    <div
      ref={props.box}
      data-overlay
      data-markets-menu
      role="dialog"
      aria-label="Markets"
      className="pop-in menu-card fixed z-[58] flex flex-col !p-0"
      style={{ ...props.at, width: WIDTH, maxWidth: "calc(100vw - 16px)", maxHeight: `calc(100vh - ${Math.round(props.at.top)}px - 8px)` }}
      onKeyDown={onKey}
    >
      <div className="grid shrink-0 gap-2 p-3 pb-2">
        <label className="relative block">
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true" className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-fg-faint">
            <path d="M7 12A5 5 0 1 0 7 2a5 5 0 0 0 0 10M11 11l3 3" />
          </svg>
          <input
            autoFocus
            role="combobox"
            aria-expanded="true"
            aria-controls={`${ids}list`}
            aria-activedescendant={order[active] ? `${ids}${active}` : undefined}
            aria-label="Find a market"
            placeholder="Find a market"
            spellCheck={false}
            autoComplete="off"
            data-markets-find
            className="field w-full !pl-8 text-value"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
        <div className="flex flex-wrap gap-1" role="tablist" aria-label="Class of the markets" data-plain-press>
          {MENU_TABS.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={tab === item.id}
              title={item.title}
              data-markets-tab={item.id}
              className={cx("h-7 cursor-pointer whitespace-nowrap rounded-ctl px-2.5 text-read font-medium", tab === item.id ? "bg-seg-on text-fg-strong" : "text-fg-dim hover:bg-ink-700 hover:text-fg")}
              // the field keeps the cursor: a person types on after a press here
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => setTab(item.id)}
            >
              {item.label}
            </button>
          ))}
        </div>
      </div>
      <div className={cx(COLS, "h-7 shrink-0 border-b border-line px-3 text-read text-fg-faint")} data-plain-press>
        <span />
        {COLUMNS.map((column) => {
          const on = sort.column === column.id;
          return (
            <button
              key={column.id}
              type="button"
              data-markets-sort={column.id}
              aria-label={`Sort by ${column.label}${on ? (sort.down ? ", largest first now" : ", smallest first now") : ""}`}
              title={column.title}
              className={cx("h-7 cursor-pointer whitespace-nowrap rounded-ctl font-medium hover:text-fg", column.id === "name" ? "text-left" : "text-right", on && "text-fg-dim")}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => setSort(sortBy(sort, column.id))}
            >
              {column.label}
              {on && <span aria-hidden="true"> {sort.down ? "↓" : "↑"}</span>}
            </button>
          );
        })}
      </div>
      <div
        ref={list}
        id={`${ids}list`}
        role="listbox"
        aria-label="Markets"
        data-markets-list
        data-public
        className="min-h-0 overflow-y-auto"
        style={{ height: ROW_PX * 11 }}
        onScroll={(event) => setView({ top: event.currentTarget.scrollTop, height: event.currentTarget.clientHeight })}
      >
        {order.length === 0 && (
          <div className="px-3 py-6 text-center text-read text-fg-faint" role="status">
            {empty}
          </div>
        )}
        <div className="relative" style={{ height: order.length * ROW_PX }}>
          {order.slice(from, to).map((coin, i) => {
            const market = byCoin.get(coin);
            if (!market) return null;
            const at = from + i;
            const spot = isSpot(market);
            const tokens = spot ? spotTokens(market) : null;
            const name = marketName(coin, market);
            const price = mids[coin] ?? market.mark;
            const move = dayMove(market, mids[coin]);
            const open = coin === props.current;
            const star = stars.has(coin);
            return (
              <div
                key={coin}
                id={`${ids}${at}`}
                role="option"
                aria-selected={open}
                data-market-row={coin}
                data-active={open ? "" : undefined}
                data-at={at === active ? "" : undefined}
                className={cx(COLS, "absolute inset-x-0 cursor-pointer border-b border-line/60 px-3 text-read", open ? "bg-seg-on" : at === active ? "bg-ink-750" : "hover:bg-ink-750", at === active && "shadow-[inset_0_0_0_1px_rgb(var(--k-line-strong))]")}
                style={{ top: at * ROW_PX, height: ROW_PX }}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => props.onChoose(coin)}
              >
                <button
                  type="button"
                  tabIndex={-1}
                  aria-pressed={star}
                  aria-label={star ? `Remove ${name} from favorites` : `Add ${name} to favorites`}
                  title={star ? "Remove from favorites" : "Add to favorites: it stands on top the next time the list opens"}
                  className={cx("-ml-1.5 flex h-6 w-6 cursor-pointer items-center justify-center rounded-ctl hover:bg-ink-650", star ? "text-accent" : "text-fg-faint hover:text-fg")}
                  onClick={(event) => {
                    event.stopPropagation();
                    toggleWatch(coin, name);
                  }}
                >
                  <StarSign on={star} />
                </button>
                <span className="flex min-w-0 items-baseline gap-1.5" title={spot ? `${name} (spot ${coin})` : undefined}>
                  <span className="truncate text-value font-semibold text-fg-strong" data-market-name>
                    {tokens ? tokens.base : symbolOf(coin)}
                    {tokens?.quote && <span className="font-normal text-fg-faint">/{tokens.quote}</span>}
                  </span>
                  {!spot && <span className="num shrink-0 text-fg-faint">{market.max_leverage}x</span>}
                  {market.hip3 && <span className="truncate text-fg-faint">{market.dex}</span>}
                </span>
                <span className="num text-right text-fg">{price > 0 ? pxInColumn(fmtTickPx(price, market.sz_decimals, market.px_max_decimals), market.quote) : "—"}</span>
                <span className={cx("num text-right", move === null ? "text-fg-faint" : move >= 0 ? "text-bid" : "text-ask")}>{move === null ? "—" : fmtPct(move, 2)}</span>
                <span className="num text-right text-fg-dim">${fmtCompact(market.volume)}</span>
                <span className="num text-right text-fg-dim">{spot ? "—" : `${(market.funding * 100).toFixed(4)}%`}</span>
              </div>
            );
          })}
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-3 rounded-b-[12px] border-t border-line bg-elevated px-3 py-2">
        <span className="min-w-0 flex-1 truncate text-read text-fg-faint">Enter opens the market, the star keeps it on top</span>
        {props.onKeep && (
          <button type="button" className="btn shrink-0" data-markets-keep title="The list as a panel of the desk" onClick={props.onKeep}>
            Keep as a panel
          </button>
        )}
      </div>
    </div>
  );
}

/** The button that names a market, and the list of markets it opens under itself. `onKeep`: the list can stay on the desk as a panel. */
export function MarketButton(props: { coin: string; name: string; onChoose: (coin: string) => void; onKeep?: () => void; title: string; label: string; className: string; children: ReactNode; caret?: number; data?: Record<string, string> }) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const [menu, setMenu] = useState<HTMLDivElement | null>(null);
  const [at, setAt] = useState<{ left: number; top: number } | null>(null);
  const place = useCallback(() => {
    const box = button.current?.getBoundingClientRect();
    if (box) setAt({ left: Math.max(8, Math.min(box.left, window.innerWidth - WIDTH - 8)), top: box.bottom + 6 });
  }, []);
  useEffect(() => {
    if (!open) return;
    const outside = (event: MouseEvent) => {
      const target = event.target as Node;
      if (!menu?.contains(target) && !button.current?.contains(target)) setOpen(false);
    };
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      button.current?.focus();
    };
    window.addEventListener("mousedown", outside, true);
    window.addEventListener("keydown", key, true);
    window.addEventListener("resize", place);
    return () => {
      window.removeEventListener("mousedown", outside, true);
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("resize", place);
    };
  }, [open, menu, place]);
  return (
    <>
      <button
        ref={button}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={props.label}
        title={props.title}
        className={cx(props.className, open && "border-ink-550 bg-ink-650")}
        {...props.data}
        onClick={() => {
          place();
          setOpen(!open);
        }}
      >
        {props.children}
        <CaretIcon size={props.caret ?? 14} className="shrink-0 text-fg-faint" />
      </button>
      {open &&
        at &&
        createPortal(
          <List
            box={setMenu}
            at={at}
            current={props.coin}
            onChoose={(coin) => {
              setOpen(false);
              button.current?.focus();
              if (coin !== props.coin) props.onChoose(coin);
            }}
            onKeep={
              props.onKeep &&
              (() => {
                setOpen(false);
                props.onKeep?.();
              })
            }
          />,
          document.body,
        )}
    </>
  );
}
