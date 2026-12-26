// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The Markets field of a bot (owner 21.12): a choice with search over the desk's list of Hyperliquid markets, quick chips of the
// most traded perps, a pasted list read name by name, a red line for a name that is no market, and the markets other bots of the
// same world already have shown grey with their bot's name. Empty is every market, said in the field. Before the desk has read the
// list (a first start, no connection) it takes names as typed and checks them when the list comes. Chips as in v130/design/bots-connect-1.

import { useEffect, useId, useMemo, useRef, useState, type ClipboardEvent, type KeyboardEvent } from "react";
import { botsApi } from "../botsDeskApi";
import { cx } from "../format";
import {
  addNames,
  labelOf,
  parseNames,
  pickables,
  quickPicks,
  recheck,
  refusalText,
  search,
  noListWords,
  takenBy,
  takenIn,
  type Pickable,
  type TakenRow,
} from "../marketPick";
import { useStore } from "../store";
import { KEPT_ESCAPE } from "./ui";
import { MENU_PANEL } from "./workspace/menuKit";

/** The bots of the desk, read once (a market is one bot's in a world); the rows given when the caller has them. */
export function useBotRows(rows?: TakenRow[]): TakenRow[] | null {
  const [read, setRead] = useState<TakenRow[] | null>(null);
  useEffect(() => {
    if (rows) return;
    let live = true;
    botsApi.state().then(
      (answer) => live && setRead(answer.bots),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [rows]);
  return rows ?? read;
}

export function MarketPicker(props: {
  value: string[];
  onChange: (coins: string[]) => void;
  /** a name typed that is no market (or another bot's): the dialog keeps its button off until it is fixed or removed */
  onInvalid?: (invalid: boolean) => void;
  /** the world the bot trades in: a market is one bot's in a world */
  world: string;
  /** the bot whose markets these are (in its settings), never in its own way */
  self?: number;
  /** the other bots; read once from the desk when not given */
  rows?: TakenRow[];
  /** smaller, in a bot's card */
  compact?: boolean;
  autoFocus?: boolean;
  /** Enter with nothing typed (a bot's settings save with it) */
  onEnter?: () => void;
}) {
  const markets = useStore((s) => s.markets);
  const all = useMemo(() => pickables(markets), [markets]);
  const loaded = all.length > 0;
  const rows = useBotRows(props.rows);
  const taken = useMemo(() => takenIn(rows, props.world, props.self), [rows, props.world, props.self]);
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [refusal, setRefusal] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const id = useId();
  // inside a dialog the dialog takes Esc first and hands it here while the list is open
  useEffect(() => {
    const field = input.current;
    const close = () => setOpen(false);
    field?.addEventListener(KEPT_ESCAPE, close);
    return () => field?.removeEventListener(KEPT_ESCAPE, close);
  }, []);
  const found = useMemo(() => (open ? search(all, query, props.value) : []), [open, all, query, props.value]);
  const quick = useMemo(() => quickPicks(all), [all]);
  const invalid = refusal !== "" && query.trim() !== "";
  const { onInvalid } = props;
  useEffect(() => onInvalid?.(invalid), [invalid, onInvalid]);

  // the list came after names were typed freely: each to its exact name, a name that is no market out and said
  const latest = useRef(props);
  latest.current = props;
  useEffect(() => {
    if (!loaded) return;
    const now = latest.current.value;
    const { coins, unknown } = recheck(all, now);
    if (coins.join("\n") !== now.join("\n")) latest.current.onChange(coins);
    if (unknown.length) {
      setRefusal(refusalText(unknown, []));
      setQuery(unknown.join(" "));
    }
    // once, when the list is read
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loaded]);

  const commit = (text: string): boolean => {
    const names = parseNames(text);
    if (!names.length) {
      setQuery("");
      return true;
    }
    const added = addNames(all, props.value, names, taken);
    if (added.coins.length !== props.value.length) props.onChange(added.coins);
    const left = [...added.unknown, ...added.taken.map((t) => t.name)];
    setRefusal(refusalText(added.unknown, added.taken));
    setQuery(left.join(" "));
    setActive(0);
    // at once, not after the next paint: a press of Create that blurred the field must find its button off already
    props.onInvalid?.(left.length > 0);
    // what was typed is in: the list closes until the next letter, so it covers nothing under the field
    setOpen(false);
    return left.length === 0;
  };
  // a quick chip adds and leaves the focus where it was (the list stays closed)
  const pick = (market: Pickable, focus = true) => {
    if (takenBy(taken, market.coin)) return;
    if (!props.value.includes(market.coin)) props.onChange([...props.value, market.coin]);
    if (focus) {
      setQuery("");
      setRefusal("");
      setActive(0);
      setOpen(false);
      input.current?.focus();
    }
  };
  const remove = (coin: string) => props.onChange(props.value.filter((c) => c !== coin));

  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!open) return setOpen(true);
      const step = e.key === "ArrowDown" ? 1 : -1;
      setActive((a) => (found.length ? (a + step + found.length) % found.length : 0));
    } else if (e.key === "Enter") {
      e.preventDefault();
      const choice = open && query.trim() !== "" ? found[active] : undefined;
      const by = choice ? takenBy(taken, choice.coin) : null;
      if (choice && by) setRefusal(refusalText([], [{ name: choice.label, by }]));
      else if (choice) pick(choice);
      else if (query.trim() !== "") commit(query);
      else props.onEnter?.();
    } else if (e.key === "Escape") {
      // outside a dialog (a bot's card): the open list takes the key, the page behind does not get it
      if (open && found.length > 0) {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
      }
    } else if (e.key === "Backspace" && query === "" && props.value.length) {
      remove(props.value[props.value.length - 1]);
    }
  };
  const onPaste = (e: ClipboardEvent<HTMLInputElement>) => {
    const text = e.clipboardData.getData("text");
    if (!/[\s,;]/.test(text.trim())) return;
    e.preventDefault();
    commit(`${query} ${text}`);
  };

  const listId = `${id}-list`;
  const row = (market: Pickable, i: number) => {
    const by = takenBy(taken, market.coin);
    return (
      <li
        key={market.coin}
        id={`${id}-o${i}`}
        role="option"
        aria-selected={i === active}
        aria-disabled={by !== null}
        data-market-option={market.coin}
        data-taken={by ?? undefined}
        title={by ? `${market.label} already belongs to ${by}: a market is one bot's` : undefined}
        className={cx(
          "flex cursor-pointer items-center gap-2 rounded-[6px] px-2.5 py-1.5",
          by ? "cursor-default text-fg-faint" : "text-fg",
          i === active && !by && "bg-lime/10",
        )}
        onMouseDown={(e) => e.preventDefault()}
        onMouseEnter={() => setActive(i)}
        onClick={() => pick(market)}
      >
        <span className="mono text-value">{market.label}</span>
        {market.venue && <span className="mono text-read text-fg-faint">{market.venue}</span>}
        <span className="ml-auto mono text-read text-fg-faint">{by ?? ""}</span>
      </li>
    );
  };

  return (
    <div className="flex flex-col gap-1.5" data-market-picker data-loaded={loaded ? "1" : "0"}>
      <div className="relative">
        <span
          className={cx("bv-input flex flex-wrap items-center gap-1.5", props.compact ? "py-1" : "py-2", invalid && "!border-ask/60")}
          onClick={() => input.current?.focus()}
        >
          {props.value.map((coin) => {
            const market = all.find((p) => p.coin === coin);
            return (
              <span
                key={coin}
                data-market-chip={coin}
                className="mono flex items-center gap-1.5 rounded-[6px] bg-lime/10 px-2 py-1 text-value leading-none text-lime"
              >
                {labelOf(all, coin)}
                {market?.venue && <span className="text-read text-lime/60">{market.venue}</span>}
                <button
                  type="button"
                  aria-label={`Remove ${labelOf(all, coin)}`}
                  className="text-lime/70 hover:text-fg"
                  onClick={(e) => {
                    e.stopPropagation();
                    remove(coin);
                  }}
                >
                  ×
                </button>
              </span>
            );
          })}
          <input
            ref={input}
            role="combobox"
            aria-expanded={open && found.length > 0}
            aria-controls={listId}
            aria-autocomplete="list"
            aria-activedescendant={open && found[active] ? `${id}-o${active}` : undefined}
            aria-invalid={invalid || undefined}
            aria-label="Markets"
            data-keeps-escape={open && found.length > 0 ? "1" : undefined}
            autoFocus={props.autoFocus}
            className={cx(
              "mono min-w-[120px] flex-1 bg-transparent text-fg outline-none placeholder:text-fg-faint",
              props.compact ? "text-value" : "text-title",
            )}
            value={query}
            placeholder={props.value.length ? "+ add market" : noListWords(taken) === "all" ? "All markets" : "All other markets"}
            // a click opens the list; focus alone (Tab, the card's Edit) does not cover what is under the field
            onMouseDown={() => setOpen(true)}
            onChange={(e) => {
              const text = e.target.value;
              setOpen(true);
              setActive(0);
              if (refusal && text.trim() === "") {
                setRefusal("");
                props.onInvalid?.(false);
              }
              if (/[\s,;]$/.test(text) && text.trim() !== "") commit(text);
              else setQuery(text);
            }}
            onKeyDown={onKey}
            onPaste={onPaste}
            onBlur={() => {
              setOpen(false);
              if (query.trim() !== "") commit(query);
            }}
          />
        </span>
        {open && found.length > 0 && (
          <ul
            id={listId}
            role="listbox"
            aria-label="Hyperliquid markets"
            data-market-list
            className={cx("absolute left-0 right-0 top-full z-30 mt-1 max-h-[264px] overflow-y-auto p-1", MENU_PANEL)}
          >
            {found.map(row)}
          </ul>
        )}
      </div>
      {refusal && (
        <span className="text-read text-ask" data-market-error role="alert">
          {refusal}
        </span>
      )}
      {!loaded ? (
        <span className="text-read text-fg-faint" data-market-loading>
          market list loading · names are checked when it comes
        </span>
      ) : (
        quick.length > 0 && (
          <span className="flex flex-wrap items-center gap-1.5" data-market-quick-row>
            {quick.map((market) => {
              const on = props.value.includes(market.coin);
              const by = takenBy(taken, market.coin);
              return (
                <button
                  key={market.coin}
                  type="button"
                  aria-pressed={on}
                  disabled={by !== null && !on}
                  data-market-quick={market.coin}
                  title={by && !on ? `${market.label} already belongs to ${by}` : on ? `Remove ${market.label}` : `Add ${market.label}`}
                  className={cx(
                    "mono rounded-[6px] border px-2 py-0.5 text-read",
                    on
                      ? "border-transparent bg-lime/10 text-lime"
                      : by
                        ? "border-line text-fg-faint opacity-60"
                        : "border-line-strong text-fg-dim hover:text-fg",
                  )}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => (on ? remove(market.coin) : pick(market, false))}
                >
                  {market.label}
                  {by && !on ? ` · ${by}` : ""}
                </button>
              );
            })}
          </span>
        )
      )}
    </div>
  );
}
