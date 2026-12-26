// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// X-Ray in the order book card: TAPE, the large taker orders of the followed markets, one line each
// (when, what the account did with its position, how large, at what price, who) with a bar that
// says how large the order is next to the others in view; a click on a row opens the account's
// dossier in place. WALLETS, the watched wallets and vaults with their position on the market, the
// accounts the scanner found and its settings. Everything shown comes from `{"t": "xray"}`; what the
// scanner has not read is said so, never guessed.

import { useTextSize } from "../workspacePrefs";
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from "react";
import { useDeskZone } from "../deskTime";
import { isSpot } from "../carry";
import {
  xrayIntentPref,
  xrayRiskPref,
  xrayStopPref,
  xrayViewPref,
} from "../deskPrefs";
import { useFitSegments } from "../fitSegments";
import {
  cx,
  fmtAvgPx,
  fmtClock,
  fmtCompact,
  fmtFixed,
  fmtSizeUsd,
  fmtTickPx,
  fmtUsd,
  shortAddr,
  symbolOf,
} from "../format";
import { createPref, readPref } from "../prefs";
import { toast, toastError } from "../toast";
import { ensureXray, getSnapshot, useStore } from "../store";
import { fmtPrintUsd } from "../tape";
import type { XrayConfig, XrayRow, XrayWhale } from "../types";
import { shortAddress, useWhaleTags, whaleName } from "../whaleBook";
import {
  DEFAULT_RISK_USD,
  DEFAULT_STOP_PCT,
  HLP_VAULT,
  HOST_WEIGHT_PER_MIN,
  INTENT_FILTERS,
  MAX_BUDGET,
  MAX_STOP_PCT,
  MIN_BUDGET,
  MIN_STOP_PCT,
  SCAN_MARKETS_CAP,
  isAddress,
  intentLabel,
  pauseLeft,
  positionLine,
  positiveNumber,
  readAge,
  rowTitle,
  settingsProblem,
  followHint,
  watchProblem,
  watchedAddresses,
  type FollowMode,
} from "../xray";
import { secondOfDouble } from "../pressGuard";
import { followRow, saveXrayConfig, watchWallet } from "../xrayActions";
import {
  TAPE_CHOICE_KEY,
  WHALES_TITLE,
  filterTape,
  heatShare,
  hiddenLine,
  largestUsd,
  parseChoice,
  serializeChoice,
  sizeChips,
  tapeAction,
  vaultAddresses,
  walletWord,
  type TapeAction,
  type TapeChoice,
} from "../xrayTape";
import type { LinkPanel } from "../links";
import { EmptyState, ErrorLine, Toggle, useWidth } from "./ui";
import { DOSSIER_CLICK_HINT, WalletDossier } from "./WalletDossier";
import { TopView } from "./TopTradersPanel";

const NO_ROWS: XrayRow[] = [];
const NO_WHALES: XrayWhale[] = [];
const NO_ADDRESSES: ReadonlySet<string> = new Set<string>();

/**
 * What a row shows at the width of its panel: wide (from 408 px) has room for the side as a word and the account's whole short address; the normal
 * row (from 356) is one line of time, word, side and size, price and account; under 356 the
 * time is without its seconds, under 326 it has them again and the price goes (both are in the tooltip), and under 276 the time (the
 * narrowest panel a workspace makes is 190 wide: a row fits from 200). Each is the sum of its columns in the type of v1.3.1, which is larger: from 300 px the
 * time ran into the word and the size into the price ("$335.4KHYPE 6…"). `step`: the px that Settings > Text size adds to the type.
 */
type RowMode = "wide" | "normal" | "close" | "compact" | "tiny";
const rowMode = (width: number, step: number): RowMode =>
  width >= 408 + 30 * step
    ? "wide"
    : width >= 356 + 26 * step
      ? "normal"
      : width >= 326 + 24 * step
        ? "close"
        : width >= 276 + 20 * step
          ? "compact"
          : "tiny";

// what the tape's header holds (the size, whales only), kept in this browser as JSON with its version (src/xrayTape.ts)
const tapeChoicePref = createPref<string>(
  TAPE_CHOICE_KEY,
  "",
  (value): value is string => typeof value === "string",
);
// what the tape kept before it had chips: read once, when nothing newer was kept
const LEGACY_CHOICE = {
  minUsd: readPref("kerf.xray.minUsd", ""),
  watched: readPref("kerf.xray.watched", "off"),
};

function useTapeChoice(): [
  TapeChoice,
  (change: Partial<Omit<TapeChoice, "v">>) => void,
] {
  const kept = tapeChoicePref.use();
  const choice = useMemo(() => parseChoice(kept, LEGACY_CHOICE), [kept]);
  const change = useCallback(
    (next: Partial<Omit<TapeChoice, "v">>) =>
      tapeChoicePref.set(
        serializeChoice({
          ...parseChoice(tapeChoicePref.get(), LEGACY_CHOICE),
          ...next,
        }),
      ),
    [],
  );
  return [choice, change];
}

/** The core's clock, re-read every second: the ages and the pause countdown move without a push. */
function useCoreNow(): number {
  const [, tick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(timer);
  }, []);
  return getSnapshot().state?.now ?? Date.now();
}

const BADGE_TONES: Record<TapeAction["tone"], string> = {
  bid: "border-bid/60 bg-ink-900 text-bid",
  ask: "border-side-sell/60 bg-ink-900 text-side-sell",
  quiet: "border-ink-600 bg-ink-900 text-fg-dim",
  flip: "border-fg-dim bg-ink-700 text-fg-strong",
  // a liquidation is the one loud badge of the tape
  liq: "border-amber bg-amber text-ink-950",
  vault: "border-sky/50 bg-ink-900 text-sky",
};

/**
 * The slot of a row that says what the order did: one width for every word, so nothing moves when the read of the account
 * arrives. Until then it holds three quiet dots, not a word.
 */
function ActionBadge(props: {
  action: TapeAction | null;
  estimated: boolean;
  title: string;
  quiet: string;
}) {
  const { action } = props;
  return (
    <span
      data-xray-intent={action?.text ?? ""}
      data-xray-estimated={props.estimated || undefined}
      className={cx(
        props.quiet,
        "num relative inline-flex h-[15px] w-[calc(68px+5*var(--k-fs-step))] shrink-0 items-center justify-center whitespace-nowrap border text-caption font-bold uppercase leading-none",
        action
          ? BADGE_TONES[action.tone]
          : "border-dashed border-line font-normal tracking-[0.2em] text-fg-faint",
        props.estimated && "border-dashed",
      )}
      title={props.title}
    >
      {action ? action.text : "···"}
    </span>
  );
}

// the columns of a row, px: the time, the badge, the side with the size, the price (the rest), the account. What comes in on hover takes the
// place of the price and leaves the account alone: a click on the wallet is always a click on the wallet
const ROW_PAD = 8;
const ROW_GAP = 6;
const TIME_W = 54;
// the same without its seconds
const MINUTES_W = 34;
// 68 px: "OPEN SHORT", the longest word, with room at its sides (62 px held it in the type of v1.2.3 and cut it by 3 px in the type of v1.3)
const BADGE_W = 68;
const COLUMNS: Record<
  RowMode,
  { time: number; price: boolean; side: number; who: number }
> = {
  wide: { time: TIME_W, price: true, side: 86, who: 76 },
  normal: { time: TIME_W, price: true, side: 68, who: 44 },
  close: { time: MINUTES_W, price: true, side: 68, who: 44 },
  compact: { time: TIME_W, price: false, side: 68, who: 52 },
  tiny: { time: 0, price: false, side: 68, who: 36 },
};
/** A column in the text size of the desk: `per` more px for each step of the type. */
const col = (px: number, per: number) => `calc(${px}px + ${per} * var(--k-fs-step))`;
/** Where what comes in on hover lies: over the price where there is one, else over everything to the left of the account. */
function actionsBox(mode: RowMode): { left: number | string; right: number | string } {
  const c = COLUMNS[mode];
  return {
    left: c.price
      ? col(ROW_PAD + c.time + ROW_GAP + BADGE_W + ROW_GAP + c.side + ROW_GAP, 16)
      : ROW_PAD,
    right: col(ROW_PAD + c.who + ROW_GAP, 4),
  };
}

// memoized on the row: a row on screen never changes except when its read confirms it, or a larger order rescales the bars
const XrayLine = memo(
  function XrayLine(props: {
    row: XrayRow;
    selectedCoin: string;
    reading: boolean;
    sz: number;
    pxMax: number;
    fmtRisk: string;
    oneClick: boolean;
    share: number;
    vault: boolean;
    mode: RowMode;
    /** the user's tags: a row draws again when one changes */ tags: object;
    onOpen: (address: string) => void;
  }) {
    useDeskZone();
    const { row, mode } = props;
    const named = whaleName(row.taker);
    const makerNamed = row.maker ? whaleName(row.maker) : null;
    const columns = COLUMNS[mode];
    const wide = mode === "wide";
    // with no price on the row what comes in on hover covers the time, the word and the size: they step aside
    const quiet = columns.price ? "" : "xray-quiet";
    const action = tapeAction(row, props.vault);
    const label =
      row.intent_label ?? (row.intent ? intentLabel(row.intent) : null);
    const symbol = symbolOf(row.display ?? row.coin);
    const other = row.coin !== props.selectedCoin;
    const estimated = row.intent !== null && !row.confirmed;
    const fmtSz = (value: number) => fmtFixed(value, Math.min(props.sz, 4));
    const what = (mode: FollowMode) =>
      followHint(mode, row.buy, symbol, props.fmtRisk, props.oneClick);
    const badgeTitle =
      row.intent === null
        ? `${props.vault ? "a vault account. " : ""}${props.reading ? "the account is queued for a read" : "the account was not read yet"}: what it did with its position is not known`
        : `${props.vault ? "a vault account, whose flow is no bet on direction: " : ""}${label}${row.confirmed ? "" : ": estimated from the account's last read and the prints since, confirmed by the next read"}`;
    const onKey = (event: KeyboardEvent<HTMLDivElement>) => {
      // a button inside the row has its own keys
      if (event.target !== event.currentTarget) return;
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        props.onOpen(row.taker);
      } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        const next =
          event.key === "ArrowDown"
            ? event.currentTarget.nextElementSibling
            : event.currentTarget.previousElementSibling;
        if (next instanceof HTMLElement && next.dataset.xrayRow) {
          event.preventDefault();
          next.focus();
        }
      }
    };
    return (
      <div
        tabIndex={0}
        className="relative flex cursor-pointer items-center gap-1.5 border-b border-line/40 px-2 hover:bg-ink-800/60 focus-visible:bg-ink-800/60 focus-visible:-outline-offset-2"
        style={{ height: "calc(var(--row-tape) + 4px)" }}
        data-xray-row={row.id}
        data-xray-action={action?.id ?? "unread"}
        title={`${fmtClock(row.t_ms)} · ${rowTitle(row, label, fmtSz)}\n${DOSSIER_CLICK_HINT}`}
        aria-label={`${fmtClock(row.t_ms)} ${row.buy ? "buy" : "sell"} ${fmtPrintUsd(row.usd)} ${symbol}${action ? `, ${action.text}` : ""}, ${named?.label ?? row.tag ?? row.taker}. Enter opens the dossier.`}
        onClick={() => props.onOpen(row.taker)}
        onKeyDown={onKey}
      >
        <span
          aria-hidden="true"
          className={cx(
            "pointer-events-none absolute inset-y-0 left-0 transition-[width] duration-150 ease-out",
            row.buy ? "bg-bid/[0.17]" : "bg-side-sell/[0.17]",
          )}
          style={{ width: `${(props.share * 100).toFixed(1)}%` }}
          data-xray-heat={row.buy ? "buy" : "sell"}
        />
        {columns.time > 0 && (
          <span
            className={cx(
              quiet,
              "num relative shrink-0 text-read text-fg-faint",
            )}
            style={{ width: col(columns.time, 5) }}
            data-xray-time
          >
            {mode === "close" ? fmtClock(row.t_ms).slice(0, 5) : fmtClock(row.t_ms)}
          </span>
        )}
        <ActionBadge
          action={action}
          estimated={estimated}
          title={badgeTitle}
          quiet={quiet}
        />
        <span
          className={cx(
            quiet,
            "num relative shrink-0 whitespace-nowrap text-value font-semibold",
            row.buy ? "text-bid" : "text-side-sell",
          )}
          style={{ width: col(columns.side, 6) }}
          data-xray-size
        >
          {wide ? (
            <span className="font-sans text-read font-bold tracking-[0.04em]">
              {row.buy ? "Buy" : "Sell"}{" "}
            </span>
          ) : (
            // drawn, not a letter: the desk's fonts have no such sign, and the one a Linux system lends is wider than its column
            <svg aria-hidden="true" viewBox="0 0 8 8" className="mr-1 inline-block h-2 w-2 align-baseline" fill="currentColor" data-xray-arrow={row.buy ? "up" : "down"}>
              <path d={row.buy ? "M4 1 7.5 7h-7z" : "M4 7 .5 1h7z"} />
            </svg>
          )}
          {fmtPrintUsd(row.usd)}
        </span>
        {columns.price ? (
          <span
            className={cx(
              "xray-quiet num relative min-w-0 flex-1 truncate text-right text-read",
              row.source === "read" ? "text-fg-faint" : "text-fg",
            )}
            data-xray-px
          >
            {other && <span className="text-read text-fg-dim">{symbol} </span>}
            {row.source === "read" && "~"}
            {fmtAvgPx(row.px, props.sz, props.pxMax)}
          </span>
        ) : null}
        <span
          className={cx(
            "num relative ml-auto shrink-0 truncate text-read",
            row.tag || named ? "text-fg" : "text-fg-dim",
          )}
          style={{ width: col(columns.who, 4) }}
          title={`${named ? `${named.label}${named.kind === "mine" ? " (your tag)" : ""}\n` : ""}${row.taker}\n${DOSSIER_CLICK_HINT}`}
          data-xray-who
          data-xray-named={named?.kind}
        >
          {walletWord(row, wide, named)}
        </span>
        {/* what a pointer that rests on the row (or the keyboard) is offered: the two ways to act on the order and, where the row has the room, the other side of it.
            It takes the place of the price (of the time, the word and the size on a row with no price), which is hidden meanwhile and never of the account; a click
            on it anywhere but a button is a click on the row */}
        <span
          className="xray-actions absolute inset-y-0 items-center justify-end gap-0.5"
          style={actionsBox(mode)}
          data-xray-actions
        >
          {row.maker && (
            <button
              type="button"
              className="xray-vs num shrink-0 px-1 text-read text-fg-dim hover:text-fg hover:underline"
              onClick={(event) => (
                event.stopPropagation(),
                props.onOpen(row.maker as string)
              )}
              title={`the largest account on the other side: ${makerNamed ? `${makerNamed.label}, ` : ""}${row.maker}\n${DOSSIER_CLICK_HINT}`}
              data-xray-maker
            >
              vs {makerNamed ? makerNamed.label : shortAddr(row.maker)}
            </button>
          )}
          <button
            type="button"
            className="btn btn-sm shrink-0 px-[2px] text-read normal-case leading-none tracking-normal"
            onClick={(event) => (
              event.stopPropagation(),
              secondOfDouble(event) || void followRow(row, "mirror")
            )}
            title={what("mirror")}
            data-xray-follow="mirror"
          >
            Mirror
          </button>
          <button
            type="button"
            className="btn btn-sm shrink-0 px-[2px] text-read normal-case leading-none tracking-normal"
            onClick={(event) => (
              event.stopPropagation(),
              secondOfDouble(event) || void followRow(row, "fade")
            )}
            title={what("fade")}
            data-xray-follow="fade"
          >
            Fade
          </button>
        </span>
      </div>
    );
  },
  (a, b) =>
    a.row === b.row &&
    a.selectedCoin === b.selectedCoin &&
    a.reading === b.reading &&
    a.sz === b.sz &&
    a.pxMax === b.pxMax &&
    a.fmtRisk === b.fmtRisk &&
    a.oneClick === b.oneClick &&
    a.share === b.share &&
    a.vault === b.vault &&
    a.tags === b.tags &&
    a.mode === b.mode,
);

/** `dossierOpen`: an account's dossier is over the list. In the sandbox it carries its own "simulated account" band, so the line leaves its mark to it (the sandbox says it at most twice on one screen: the bar's chip and one mark). */
function StatusLine(props: { now: number; dossierOpen: boolean; /** Top has a line of its own reads at its head: this one is there only when it has something wrong to say */ quiet: boolean }) {
  const status = useStore((s) => s.xray?.status ?? null);
  const note = useStore((s) => s.xray?.note ?? null);
  const sandbox = useStore((s) => s.hello?.sandbox === true);
  if (!status)
    return (
      <div className="shrink-0 border-t border-line px-2 py-0.5 text-read text-fg-faint">
        Waiting for X-Ray…
      </div>
    );
  const left = pauseLeft(status.paused_until, props.now);
  const stats = status.stats;
  if (props.quiet && status.enabled && left <= 0 && !note && !stats.last_error) return null;
  return (
    <div
      className="mt-1.5 shrink-0 overflow-hidden border-t border-line bg-ink-900/70 px-2 pb-1 pt-1.5 text-read leading-[calc(16px+var(--k-fs-step))]"
      data-xray-status
    >
      {note && (
        <div className="truncate text-amber" title={note} data-xray-note>
          Settings file set aside: {note}
        </div>
      )}
      <div className="num flex flex-wrap items-center gap-x-2 whitespace-nowrap text-fg-faint">
        {!status.enabled ? (
          <span
            className="text-amber"
            title="X-Ray is switched off: nothing is read. Switch it on in WALLETS, Settings."
          >
            X-Ray off
          </span>
        ) : left > 0 ? (
          <span
            className="text-amber"
            title={`Hyperliquid answered HTTP 429 (too many requests): the scanner waits, trading does not. Reads go on in ${left} s.`}
            data-xray-paused
          >
            Paused after HTTP 429: {left} s
          </span>
        ) : (
          <span
            title={`${status.used_last_min} of the ${status.budget_per_min} weight a minute X-Ray may use (each read counts ${status.weight_per_read}; Hyperliquid allows ${HOST_WEIGHT_PER_MIN.toLocaleString("en-US")} a minute per IP, shared with trading)`}
          >
            Using {status.used_last_min} of {status.budget_per_min} a minute
          </span>
        )}
        <span title="accounts waiting for a read">{status.queue} waiting</span>
        <span
          title={`${stats.reads} account reads, ${stats.vault_reads} vault reads, ${status.profiles} accounts known`}
        >
          {stats.reads} read
        </span>
        <span
          className={stats.rate_limited > 0 ? "text-amber" : undefined}
          title="Times Hyperliquid answered HTTP 429 (too many requests) to X-Ray's reads"
        >
          {stats.rate_limited} rate-limited
        </span>
        {status.in_flight && <span title="a read is on its way">…</span>}
        {sandbox && !props.dossierOpen && (
          <span
            className="ml-auto shrink-0 font-bold uppercase tracking-[0.06em] text-amber"
            title="The sandbox makes up every account, order and position here: nothing on this tape is real"
            data-xray-simulated
          >
            Simulated
          </span>
        )}
      </div>
      {stats.last_error && (
        <div
          className="truncate text-ask"
          title={stats.last_error}
          data-xray-error
        >
          {stats.last_error}
        </div>
      )}
    </div>
  );
}

/** The smallest order shown, one click: every order the desk sends, or from a size. A size under the desk's own limit is off and says why. */
function SizeChips() {
  const serverMin = useStore((s) => s.xray?.config.min_print_usd ?? 0);
  const [choice, change] = useTapeChoice();
  return (
    <span
      className="seg-group seg-group-sm ml-auto grid-flow-col"
      role="group"
      aria-label="Smallest order shown"
      data-xray-sizes
    >
      {sizeChips(choice, serverMin).map((chip) => (
        <button
          key={chip.id}
          type="button"
          aria-pressed={chip.on}
          disabled={chip.disabled}
          className={cx(
            "seg num px-1 text-caption",
            chip.on && "seg-on",
            chip.disabled && "cursor-not-allowed opacity-40 hover:text-fg-dim",
          )}
          onClick={() => change({ size: chip.usd ?? "all" })}
          title={chip.title}
          data-xray-size-chip={chip.id}
        >
          {chip.label}
        </button>
      ))}
    </span>
  );
}

/** A size of one's own behind the chips: typed, it is the filter; a chip or Esc puts it aside. */
function CustomSize() {
  const serverMin = useStore((s) => s.xray?.config.min_print_usd ?? 0);
  const [choice, change] = useTapeChoice();
  const on = choice.size === "custom";
  return (
    <span className="relative ml-auto w-[54px] shrink-0">
      <input
        className={cx(
          "field field-sm pl-3.5 pr-1 text-read",
          on && "border-ink-600 text-fg-strong",
        )}
        type="number"
        inputMode="decimal"
        min={0}
        step="any"
        value={on ? choice.custom : ""}
        placeholder="custom"
        onChange={(event) =>
          change(
            event.target.value === ""
              ? { size: "all", custom: "" }
              : { size: "custom", custom: event.target.value },
          )
        }
        onKeyDown={(event) =>
          event.key === "Escape" &&
          (event.stopPropagation(),
          change({ size: "all", custom: "" }),
          event.currentTarget.blur())
        }
        aria-label="Smallest order shown, USD"
        title={`A size of your own: orders under it are hidden. X-Ray itself only sends orders of at least ${fmtUsd(serverMin, 0)} (and $1,000 for a watched wallet), so a lower value shows nothing more: change that limit in WALLETS, Settings. Esc clears the field.`}
        data-xray-size-custom
      />
      <span className="pointer-events-none absolute left-1.5 top-1/2 -translate-y-1/2 text-read text-fg-faint">
        $
      </span>
    </span>
  );
}

function TapeView(props: {
  coin: string;
  szd: number;
  pxMax: number;
  mode: RowMode;
  onOpen: (address: string) => void;
}) {
  const rows = useStore((s) => s.xray?.rows ?? NO_ROWS);
  const enabled = useStore((s) => s.xray?.status.enabled ?? true);
  const loaded = useStore((s) => s.xray !== null);
  const queue = useStore((s) => s.xray?.status.queue ?? 0);
  const serverMin = useStore((s) => s.xray?.config.min_print_usd ?? 0);
  const config = useStore((s) => s.xray?.config ?? null);
  const whales = useStore((s) => s.xray?.whales ?? NO_WHALES);
  const markets = useStore((s) => s.marketByCoin);
  const oneClick = useStore((s) => s.state?.one_click ?? false);
  const [choice, change] = useTapeChoice();
  const tags = useWhaleTags();
  const intent = xrayIntentPref.use();
  const risk = xrayRiskPref.use();
  const stop = xrayStopPref.use();
  const watched = useMemo(
    () => (config ? watchedAddresses({ config, whales }) : NO_ADDRESSES),
    [config, whales],
  );
  const vaults = useMemo(
    () => (config ? vaultAddresses({ config, whales }) : NO_ADDRESSES),
    [config, whales],
  );
  const shown = useMemo(
    () => filterTape(rows, choice, intent, serverMin, watched),
    [rows, choice, intent, serverMin, watched],
  );
  // the bars are measured against the largest order in view
  const largest = useMemo(() => largestUsd(shown), [shown]);
  // the four intent filters are one group that cannot wrap inside itself: in a narrow panel and a wide font its text steps down until the line holds it
  const filters = useRef<HTMLDivElement>(null);
  const intentGroup = useRef<HTMLSpanElement>(null);
  useFitSegments(
    intentGroup,
    INTENT_FILTERS.map((filter) => filter.label).join("|"),
    filters,
  );
  const fmtRisk = `Risk $${risk || "?"} with a ${stop || "?"}% stop`;
  return (
    <>
      <div
        ref={filters}
        className="flex min-h-[22px] shrink-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 px-2 pb-0.5"
        data-xray-filters
      >
        <span
          ref={intentGroup}
          className="seg-group seg-group-sm seg-fit grid-flow-col"
          role="group"
          aria-label="Intent filter"
        >
          {INTENT_FILTERS.map((filter) => (
            <button
              key={filter.id}
              type="button"
              aria-pressed={intent === filter.id}
              className={cx(
                "seg px-1 text-caption",
                intent === filter.id && "seg-on",
              )}
              onClick={() => xrayIntentPref.set(filter.id)}
              title={filter.title}
            >
              {filter.label}
            </button>
          ))}
        </span>
        <button
          type="button"
          aria-pressed={choice.whales}
          className={cx(
            "btn btn-sm shrink-0 px-1 text-read",
            choice.whales && "btn-strong",
          )}
          onClick={() => change({ whales: !choice.whales })}
          title={WHALES_TITLE}
          data-xray-whales
        >
          Whales
        </button>
        <CustomSize />
      </div>
      <div
        className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden"
        data-xray-rows
      >
        {shown.length === 0 ? (
          <EmptyState
            name="xray"
            title={
              <span data-xray-empty>
                {!loaded
                  ? "Waiting for X-Ray…"
                  : !enabled
                    ? "X-Ray is off"
                    : rows.length === 0
                      ? "No large order yet"
                      : hiddenLine(rows.length, choice, intent, serverMin)}
              </span>
            }
            hint={
              !loaded
                ? "It starts reading as soon as the engine answers."
                : !enabled
                  ? "Switch it on in Wallets, Settings."
                  : rows.length === 0
                    ? "Orders of at least the print limit show up here with the account behind them."
                    : "Widen the filters to see them."
            }
            action={
              !loaded ? undefined : !enabled ? (
                <button
                  type="button"
                  className="btn"
                  data-xray-open-wallets
                  onClick={() => xrayViewPref.set("wallets")}
                >
                  Open Wallets
                </button>
              ) : rows.length > 0 ? (
                <button
                  type="button"
                  className="btn"
                  data-xray-clear-filters
                  onClick={() => {
                    change({ size: "all", custom: "", whales: false });
                    xrayIntentPref.set("all");
                  }}
                >
                  Show every order
                </button>
              ) : undefined
            }
          />
        ) : (
          shown.map((row) => {
            const m = markets.get(row.coin);
            return (
              <XrayLine
                key={row.id}
                row={row}
                selectedCoin={props.coin}
                reading={queue > 0}
                sz={m?.sz_decimals ?? props.szd}
                pxMax={m?.px_max_decimals ?? props.pxMax}
                fmtRisk={fmtRisk}
                oneClick={oneClick}
                share={heatShare(row.usd, largest)}
                vault={vaults.has(row.taker.toLowerCase())}
                tags={tags}
                mode={props.mode}
                onOpen={props.onOpen}
              />
            );
          })
        )}
      </div>
    </>
  );
}

// WALLETS

function positionOf(whale: XrayWhale, szd: number, pxMax: number): string {
  return positionLine(
    whale.position,
    (px) => fmtTickPx(px, szd, pxMax),
    (sz) => fmtFixed(sz, Math.min(szd, 4)),
  );
}

function WalletLine(props: {
  whale: XrayWhale;
  coin: string;
  szd: number;
  pxMax: number;
  now: number;
  entryLabel: string | null;
  onRemove?: () => void;
  onWatch?: () => void;
  onOpen: (address: string) => void;
  vaultName: string | null;
}) {
  const { whale } = props;
  const member = whale.vault !== null;
  const kind =
    whale.kind === "vault"
      ? "Vault"
      : member
        ? "Member"
        : whale.kind === "whale"
          ? "Whale"
          : null;
  const named = whaleName(whale.address);
  // the user's own tag first, then what the desk and the watch list call it, then a built-in name
  const name =
    named?.kind === "mine"
      ? named.label
      : (whale.label ??
        props.entryLabel ??
        named?.label ??
        shortAddr(whale.address));
  return (
    // the two lines of the wallet at the left, Watch beside both: a 24 px button in a 16 px line stood over the age under it
    <div
      className="flex items-center gap-1.5 border-b border-line/50 px-2 py-[3px]"
      data-xray-wallet={whale.address}
      title={`${whale.address}${whale.positions > 0 ? `\n${whale.positions} open position${whale.positions === 1 ? "" : "s"}, the largest ${fmtUsd(whale.largest_usd, 0)}` : ""}`}
    >
      <div className="min-w-0 flex-1">
        <div className="flex h-4 items-center gap-1.5">
          {kind ? (
            <span
              className="num shrink-0 border border-ink-600 px-0.5 text-caption font-bold leading-3 text-fg-dim"
              title={
                member
                  ? `a member account of the vault ${props.vaultName ?? shortAddr(whale.vault)}`
                  : whale.kind === "vault"
                    ? "a vault: its member accounts are read through it"
                    : "a wallet you watch"
              }
            >
              {kind}
            </span>
          ) : (
            <span
              className="shrink-0 border border-line px-0.5 text-caption leading-3 text-fg-faint"
              title="Found by the scanner, not watched"
            >
              Found
            </span>
          )}
          <button
            type="button"
            className="num min-w-0 flex-1 truncate text-left text-read text-fg hover:underline"
            onClick={() => props.onOpen(whale.address)}
            title={`${whale.address}\n${DOSSIER_CLICK_HINT}`}
            data-xray-wallet-open
          >
            {name}
          </button>
          <span
            className="num shrink-0 text-read text-fg-dim"
            title="account value at the last read"
          >
            {whale.account_value === null
              ? "—"
              : `$${fmtCompact(whale.account_value)}`}
          </span>
          {props.onRemove && (
            <button
              type="button"
              className="shrink-0 px-1 text-read leading-none text-fg-dim hover:text-ask"
              onClick={props.onRemove}
              title={`Stop watching ${name}`}
              aria-label={`Stop watching ${name}`}
            >
              ×
            </button>
          )}
        </div>
        <div className="num flex h-4 items-center gap-1.5 text-read text-fg-dim">
          {member && (
            <span className="shrink-0 text-fg-faint">
              {props.vaultName ?? shortAddr(whale.vault)}
            </span>
          )}
          <span
            className={cx(
              "min-w-0 flex-1 truncate",
              whale.position
                ? whale.position.szi > 0
                  ? "text-bid"
                  : "text-ask"
                : "text-fg-faint",
            )}
            title={
              whale.position
                ? positionOf(whale, props.szd, props.pxMax)
                : `no position on ${symbolOf(props.coin)} at the last read`
            }
          >
            {whale.position
              ? positionOf(whale, props.szd, props.pxMax)
              : whale.read_ms === null
                ? "not read yet"
                : `no position on ${symbolOf(props.coin)}`}
          </span>
          <span
            className="shrink-0 text-fg-faint"
            title="when X-Ray last read this account"
          >
            {readAge(whale.read_ms, props.now)}
          </span>
        </div>
      </div>
      {props.onWatch && (
        <button
          type="button"
          className="btn btn-sm shrink-0 px-1.5 text-read leading-none"
          onClick={props.onWatch}
          title="Watch this account: it is read every minute and its position changes show on the tape"
        >
          Watch
        </button>
      )}
    </div>
  );
}

interface Draft {
  enabled: boolean;
  minPrint: string;
  minPosition: string;
  budget: number;
  scan: string[];
}

const draftOf = (config: XrayConfig): Draft => ({
  enabled: config.enabled,
  minPrint: String(config.min_print_usd),
  minPosition: String(config.min_position_usd),
  budget: config.budget_per_min,
  scan: config.scan_markets,
});

function Settings(props: { config: XrayConfig }) {
  const { config } = props;
  const key = JSON.stringify([
    config.enabled,
    config.min_print_usd,
    config.min_position_usd,
    config.budget_per_min,
    config.scan_markets,
  ]);
  const [draft, setDraft] = useState<Draft>(() => draftOf(config));
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  // the desk's answer (a save, another window) is the new starting point
  useEffect(() => setDraft(draftOf(config)), [key]); // eslint-disable-line react-hooks/exhaustive-deps
  const markets = useStore((s) => s.markets);
  const risk = xrayRiskPref.use();
  const stop = xrayStopPref.use();
  const choices = useMemo(() => {
    const perps = markets
      .filter((m) => !isSpot(m))
      .sort((a, b) => b.volume - a.volume);
    const top = perps
      .filter((m) => !m.hip3)
      .slice(0, 18)
      .map((m) => m.coin);
    return [...new Set([...draft.scan, ...top])];
  }, [markets, draft.scan]);
  const problem = settingsProblem(
    draft.minPrint,
    draft.minPosition,
    draft.budget,
  );
  const dirty =
    draft.enabled !== config.enabled ||
    Number(draft.minPrint) !== config.min_print_usd ||
    Number(draft.minPosition) !== config.min_position_usd ||
    draft.budget !== config.budget_per_min ||
    draft.scan.join(",") !== config.scan_markets.join(",");
  const riskProblem =
    positiveNumber(risk) === null ? "enter the risk in dollars" : null;
  const stopNumber = positiveNumber(stop);
  const stopProblem =
    stopNumber === null ||
    stopNumber < MIN_STOP_PCT ||
    stopNumber > MAX_STOP_PCT
      ? `${MIN_STOP_PCT} to ${MAX_STOP_PCT} %`
      : null;
  const save = async (event?: FormEvent) => {
    event?.preventDefault();
    if (problem) {
      setError(problem);
      return;
    }
    setBusy(true);
    try {
      await saveXrayConfig({
        ...config,
        enabled: draft.enabled,
        min_print_usd: Number(draft.minPrint),
        min_position_usd: Number(draft.minPosition),
        budget_per_min: draft.budget,
        scan_markets: draft.scan,
      });
      setError("");
      toast("X-Ray settings saved", "ok");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const toggleScan = (coin: string) =>
    setDraft((d) => ({
      ...d,
      scan: d.scan.includes(coin)
        ? d.scan.filter((c) => c !== coin)
        : d.scan.length >= SCAN_MARKETS_CAP
          ? d.scan
          : [...d.scan, coin],
    }));
  return (
    <form
      className="set-card m-2 space-y-2 p-2.5"
      onSubmit={(event) => void save(event)}
      data-xray-settings
      onKeyDown={(event: KeyboardEvent) =>
        event.key === "Escape" &&
        (event.stopPropagation(),
        setDraft(draftOf(config)),
        setError(""),
        (event.target as HTMLElement).blur?.())
      }
    >
      <div>
        <div className="set-card-title">Settings</div>
        <div className="set-card-hint">
          What X-Ray reads, how much of the request budget it may use, and what
          Mirror and Fade size.
        </div>
      </div>
      <Toggle
        checked={draft.enabled}
        onChange={(on) => setDraft({ ...draft, enabled: on })}
        label="Scan the large orders"
        hint="reads the accounts behind them from Hyperliquid's public API"
      />
      <div className="grid grid-cols-2 gap-2">
        <label className="block">
          <span className="label mb-1 block">Min print $</span>
          <input
            className="field field-sm text-read"
            type="number"
            min={1000}
            step="any"
            value={draft.minPrint}
            onChange={(e) => setDraft({ ...draft, minPrint: e.target.value })}
            aria-label="Smallest taker order X-Ray looks into, USD"
            title="A taker order this large (USD) is looked into: at least $1,000"
          />
        </label>
        <label className="block">
          <span className="label mb-1 block">Min position $</span>
          <input
            className="field field-sm text-read"
            type="number"
            min={10000}
            step="any"
            value={draft.minPosition}
            onChange={(e) =>
              setDraft({ ...draft, minPosition: e.target.value })
            }
            aria-label="Smallest position that makes an account a whale, USD"
            title="An account with a position this large is followed as a whale: at least $10,000"
          />
        </label>
      </div>
      <label
        className="block"
        title={`The weight a minute X-Ray may use for its reads. Each read counts 20. Hyperliquid allows ${HOST_WEIGHT_PER_MIN.toLocaleString("en-US")} a minute per IP, shared with your trading: X-Ray yields to it and pauses after any HTTP 429.`}
      >
        <span className="label mb-1 flex items-baseline justify-between">
          <span>Budget</span>
          <span
            className="num text-read normal-case text-fg-dim"
            data-xray-budget
          >
            {draft.budget} weight a minute · {Math.round(draft.budget / 20)}{" "}
            reads
          </span>
        </span>
        <input
          type="range"
          className="w-full accent-ink-300"
          min={MIN_BUDGET}
          max={MAX_BUDGET}
          step={10}
          value={draft.budget}
          onChange={(e) =>
            setDraft({ ...draft, budget: Number(e.target.value) })
          }
          aria-label="Reads budget, weight a minute"
        />
        <span className="block text-read text-fg-faint">
          of {HOST_WEIGHT_PER_MIN.toLocaleString("en-US")} a minute shared with
          trading
        </span>
      </label>
      <div>
        <div className="label mb-1 flex items-baseline justify-between">
          <span>Scan markets</span>
          <span className="num text-read normal-case text-fg-faint">
            {draft.scan.length} of {SCAN_MARKETS_CAP}
          </span>
        </div>
        <div className="flex flex-wrap gap-1">
          {choices.map((coin) => {
            const on = draft.scan.includes(coin);
            const full = !on && draft.scan.length >= SCAN_MARKETS_CAP;
            return (
              <button
                key={coin}
                type="button"
                aria-pressed={on}
                aria-disabled={full || undefined}
                className={cx(
                  "chip",
                  on
                    ? "border-ink-600 bg-ink-700 text-fg-strong"
                    : "text-fg-dim",
                  full && "cursor-not-allowed opacity-40",
                )}
                onClick={() => toggleScan(coin)}
                title={
                  full
                    ? `at most ${SCAN_MARKETS_CAP} scan markets: take one off first`
                    : `${on ? "Stop following" : "Follow"} the prints of ${coin} to find large accounts`
                }
                data-xray-scan={coin}
              >
                {symbolOf(coin)}
              </button>
            );
          })}
        </div>
      </div>
      <ErrorLine message={error || (dirty ? (problem ?? "") : "")} />
      <button
        type="submit"
        className="btn btn-strong w-full text-read"
        disabled={busy || !dirty}
      >
        Save settings
      </button>
      <div className="label">Mirror and Fade</div>
      <div className="grid grid-cols-2 gap-2">
        <label
          className="block"
          title="The loss at the stop that sizes the Smart Maker of Mirror and Fade, USD: the form's own Risk $ sizing"
        >
          <span className="label mb-1 flex justify-between">
            <span>Risk $</span>
            {riskProblem && (
              <span className="text-read normal-case text-ask">
                {riskProblem}
              </span>
            )}
          </span>
          <input
            className={cx(
              "field field-sm text-read",
              riskProblem && "field-bad",
            )}
            type="number"
            min={1}
            step="any"
            value={risk}
            onChange={(e) => xrayRiskPref.set(e.target.value)}
            aria-label="Mirror and Fade risk, USD"
            placeholder={String(DEFAULT_RISK_USD)}
          />
        </label>
        <label
          className="block"
          title="How far from the price the stop goes, in percent: the exchange stop sent with the Smart Maker"
        >
          <span className="label mb-1 flex justify-between">
            <span>Stop %</span>
            {stopProblem && (
              <span className="text-read normal-case text-ask">
                {stopProblem}
              </span>
            )}
          </span>
          <input
            className={cx(
              "field field-sm text-read",
              stopProblem && "field-bad",
            )}
            type="number"
            min={MIN_STOP_PCT}
            max={MAX_STOP_PCT}
            step="any"
            value={stop}
            onChange={(e) => xrayStopPref.set(e.target.value)}
            aria-label="Mirror and Fade stop distance, percent"
            placeholder={String(DEFAULT_STOP_PCT)}
          />
        </label>
      </div>
    </form>
  );
}

function AddWallet(props: { listed: { address: string }[]; network: string }) {
  const [address, setAddress] = useState("");
  const [label, setLabel] = useState("");
  const [kind, setKind] = useState<"whale" | "vault">("whale");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const problem = address === "" ? null : watchProblem(address, props.listed);
  const hlp =
    props.network === "mainnet" &&
    !props.listed.some((entry) => entry.address.toLowerCase() === HLP_VAULT);
  const add = async (request: {
    address: string;
    label?: string;
    kind: "whale" | "vault";
  }) => {
    setBusy(true);
    try {
      await watchWallet(request);
      toast(`Watching ${request.label || shortAddr(request.address)}`, "ok");
      setAddress("");
      setLabel("");
      setError("");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const found = watchProblem(address, props.listed);
    if (found) {
      setError(found);
      return;
    }
    void add({ address: address.trim(), label: label.trim(), kind });
  };
  return (
    <form
      className="set-card m-2 space-y-1.5 p-2.5"
      onSubmit={submit}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.stopPropagation();
        setAddress("");
        setLabel("");
        setError("");
        (event.target as HTMLElement).blur?.();
      }}
      data-xray-add
    >
      <div>
        <div className="set-card-title">Watch a wallet or a vault</div>
        <div className="set-card-hint">
          Its position changes show on the tape.
        </div>
      </div>
      <input
        className={cx("field field-sm text-read", problem && "field-bad")}
        value={address}
        onChange={(e) => (setAddress(e.target.value), setError(""))}
        placeholder="0x... (40 hex digits)"
        aria-label="Address to watch"
        spellCheck={false}
        autoComplete="off"
      />
      <div className="flex gap-1.5">
        <input
          className="field field-sm min-w-0 flex-1 text-read"
          value={label}
          onChange={(e) => setLabel(e.target.value)}
          placeholder="label"
          maxLength={32}
          aria-label="Label of the watched account"
        />
        <span className="seg-group seg-group-sm grid-flow-col">
          {(["whale", "vault"] as const).map((value) => (
            <button
              key={value}
              type="button"
              aria-pressed={kind === value}
              className={cx(
                "seg px-1.5 text-caption",
                kind === value && "seg-on",
              )}
              onClick={() => setKind(value)}
              title={
                value === "vault"
                  ? "a vault: its member accounts are read through it"
                  : "a single wallet"
              }
            >
              {value === "vault" ? "Vault" : "Whale"}
            </button>
          ))}
        </span>
      </div>
      <ErrorLine message={error || problem || ""} />
      <div className="flex gap-1.5">
        <button
          type="submit"
          className="btn btn-strong flex-1 text-read"
          disabled={busy || address.trim() === ""}
        >
          Watch
        </button>
        {hlp && (
          <button
            type="button"
            className="btn shrink-0 px-2 text-read"
            disabled={busy}
            onClick={() =>
              void add({ address: HLP_VAULT, label: "HLP", kind: "vault" })
            }
            title="Hyperliquid's own liquidity vault (HLP) and its member accounts: they take the other side of the liquidations"
          >
            Add HLP
          </button>
        )}
      </div>
    </form>
  );
}

function WalletsView(props: {
  coin: string;
  szd: number;
  pxMax: number;
  onOpen: (address: string) => void;
}) {
  const whales = useStore((s) => s.xray?.whales ?? NO_WHALES);
  const config = useStore((s) => s.xray?.config ?? null);
  const network = useStore(
    (s) => s.xray?.network ?? s.hello?.network ?? "mainnet",
  );
  const note = useStore((s) => s.xray?.note ?? null);
  const now = useCoreNow();
  const entries = config?.watch ?? [];
  // the user's tags change the names in this list: it draws again when one does
  const tags = useWhaleTags();
  const vaultNames = useMemo(
    () =>
      new Map(
        entries.map((entry) => [
          entry.address.toLowerCase(),
          entry.label ||
            whaleName(entry.address)?.label ||
            shortAddress(entry.address),
        ]),
      ),
    [entries, tags],
  );
  if (!config)
    return (
      <EmptyState
        name="wallets"
        title="Waiting for X-Ray…"
        hint="The wallets list appears as soon as the engine answers."
      />
    );
  const listed = whales.filter(
    (whale) => whale.kind !== null || whale.vault !== null,
  );
  const found = whales.filter(
    (whale) => whale.kind === null && whale.vault === null,
  );
  const remove = (address: string, name: string) =>
    watchWallet({ address, remove: true }).then(
      () => toast(`Stopped watching ${name}`, "ok"),
      (e: Error) => toastError(`${name} not removed`, e),
    );
  const watch = (whale: XrayWhale) =>
    watchWallet({ address: whale.address, label: "", kind: "whale" }).then(
      () => toast(`Watching ${shortAddr(whale.address)}`, "ok"),
      (e: Error) => toastError("Not added to the watch list", e),
    );
  const line = (whale: XrayWhale, mode: "watched" | "found") => {
    const entry =
      entries.find(
        (item) => item.address.toLowerCase() === whale.address.toLowerCase(),
      ) ?? null;
    return (
      <WalletLine
        key={whale.address}
        whale={whale}
        coin={props.coin}
        szd={props.szd}
        pxMax={props.pxMax}
        now={now}
        entryLabel={entry?.label || null}
        vaultName={
          whale.vault
            ? (vaultNames.get(whale.vault.toLowerCase()) ?? null)
            : null
        }
        onRemove={
          entry
            ? () =>
                void remove(
                  whale.address,
                  whale.label || entry.label || shortAddr(whale.address),
                )
            : undefined
        }
        onWatch={mode === "found" ? () => void watch(whale) : undefined}
        onOpen={props.onOpen}
      />
    );
  };
  return (
    <div className="min-h-0 flex-1 overflow-y-auto" data-xray-wallets>
      {note && (
        <div className="truncate px-2 py-0.5 text-read text-amber" title={note}>
          Settings file set aside: {note}
        </div>
      )}
      <div className="label flex items-baseline justify-between px-2 pt-1.5">
        <span>Watching</span>
        <span className="num text-read normal-case text-fg-faint">
          {config.watch.length}
        </span>
      </div>
      {listed.length === 0 ? (
        <EmptyState
          className="!h-auto !min-h-0 py-3"
          name="watching"
          title="Nothing watched yet"
          hint="A watched wallet is read every minute and its position changes show on the tape, even on markets X-Ray does not follow."
        />
      ) : (
        listed.map((whale) => line(whale, "watched"))
      )}
      <div className="label flex items-baseline justify-between px-2 pt-2">
        <span>Found by the scanner</span>
        <span className="num text-read normal-case text-fg-faint">
          {found.length}
        </span>
      </div>
      {found.length === 0 ? (
        <EmptyState
          className="!h-auto !min-h-0 py-3"
          name="found"
          title="No large account found yet"
          hint={`An account with a position of ${fmtSizeUsd(config.min_position_usd)} or more shows up here once it is read.`}
        />
      ) : (
        found.map((whale) => line(whale, "found"))
      )}
      <AddWallet listed={config.watch} network={network} />
      <Settings config={config} />
    </div>
  );
}

/**
 * The X-RAY view of the order book card, at the card's height: TAPE and WALLETS, the card keeps its size
 * (the lists scroll inside it). The dossier of an account opens in place, over the list: the header and the
 * status line stay where they are, so nothing around the list moves.
 */
export function XrayArea(props: {
  coin: string;
  szd: number;
  pxMax?: number;
  linkPanel?: LinkPanel;
}) {
  const view = xrayViewPref.use();
  const now = useCoreNow();
  useEffect(() => ensureXray(), []);
  const pxMax = props.pxMax ?? 6;
  const [measure, width] = useWidth<HTMLDivElement>(320);
  const step = useTextSize() - 12;
  // the account whose dossier is open: one at a time (a click on another address replaces it)
  const [dossier, setDossier] = useState<string | null>(null);
  // what had the focus when the dossier opened: the row gets it back when the dossier closes
  const opener = useRef<HTMLElement | null>(null);
  const open = useCallback((address: string) => {
    const active = document.activeElement;
    setDossier((before) => {
      if (before === null)
        opener.current =
          active instanceof HTMLElement && active.closest("[data-xray]")
            ? active
            : null;
      return address;
    });
  }, []);
  const close = useCallback(() => {
    setDossier(null);
    const back = opener.current;
    opener.current = null;
    // after the list is on screen again
    if (back)
      requestAnimationFrame(
        () => back.isConnected && back.focus({ preventScroll: true }),
      );
  }, []);
  const show = (next: "tape" | "wallets" | "top") => {
    xrayViewPref.set(next);
    opener.current = null;
    setDossier(null);
  };
  return (
    <div
      ref={measure}
      className="relative flex h-full min-h-0 flex-col"
      data-xray
      data-public
      data-xray-view={view}
    >
      <div
        className="flex min-h-[26px] shrink-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 px-2 pb-0.5 pt-1"
        data-xray-header
      >
        {/* three views: the buttons are as snug as the size chips beside them (px-1), so that the header of a 350 px card, the width of the Scalper preset at 1280x720, keeps the chips on its one row */}
        <span
          className="seg-group seg-group-sm grid-flow-col"
          role="group"
          aria-label="X-Ray view"
        >
          <button
            type="button"
            aria-pressed={view === "tape"}
            className={cx("seg px-1 text-caption", view === "tape" && "seg-on")}
            onClick={() => show("tape")}
            title="The large taker orders with the account behind each and what it did with its position"
          >
            Tape
          </button>
          <button
            type="button"
            aria-pressed={view === "wallets"}
            className={cx(
              "seg px-1 text-caption",
              view === "wallets" && "seg-on",
            )}
            onClick={() => show("wallets")}
            title="Watched wallets and vaults, the large accounts found, and X-Ray's settings"
          >
            Wallets
          </button>
          <button
            type="button"
            aria-pressed={view === "top"}
            className={cx("seg px-1 text-caption", view === "top" && "seg-on")}
            onClick={() => show("top")}
            title="The best traders of Hyperliquid's leaderboard by profit, what they hold and what they do with it (opt-in: one more public file, asked first)"
            data-xray-view-top
          >
            Top
          </button>
        </span>
        {view === "tape" ? (
          <SizeChips />
        ) : view === "top" ? (
          <span
            className="min-w-0 flex-1 truncate text-right text-read text-fg-faint"
            title="Top traders: the leaderboard's best by profit and their positions, read by the desk. Other people's public numbers, not a recommendation"
          >
            Leaderboard
          </span>
        ) : (
          <span
            className="min-w-0 flex-1 truncate text-right text-read text-fg-faint"
            title="X-Ray shows what Hyperliquid's public trades and account reads say: the accounts X-Ray has read, not the whole market"
          >
            Read by X-Ray
          </span>
        )}
      </div>
      <div className="relative flex min-h-0 flex-1 flex-col" data-xray-body>
        {/* under the dossier the list keeps its place and its scroll, and takes no focus: what is covered is not reached with Tab */}
        <div
          className={cx("flex min-h-0 flex-1 flex-col", dossier && "invisible")}
          aria-hidden={dossier ? true : undefined}
        >
          {view === "tape" ? (
            <TapeView
              coin={props.coin}
              szd={props.szd}
              pxMax={pxMax}
              mode={rowMode(width, step)}
              onOpen={open}
            />
          ) : view === "top" ? (
            <TopView
              coin={props.coin}
              szd={props.szd}
              pxMax={pxMax}
              wide={width >= 380}
              onOpen={open}
            />
          ) : (
            <WalletsView
              coin={props.coin}
              szd={props.szd}
              pxMax={pxMax}
              onOpen={open}
            />
          )}
        </div>
        {dossier && isAddress(dossier) && (
          <WalletDossier
            key={dossier.toLowerCase()}
            address={dossier}
            coin={props.coin}
            linkPanel={props.linkPanel}
            back={view === "tape" ? "Tape" : view === "top" ? "Top" : "Wallets"}
            onClose={close}
            onOpen={open}
          />
        )}
      </div>
      <StatusLine
        now={now}
        quiet={view === "top" && !dossier}
        dossierOpen={Boolean(dossier && isAddress(dossier))}
      />
    </div>
  );
}
