// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The TOP view of X-Ray (opt-in): the best traders of Hyperliquid's leaderboard by profit, what each holds, and what they did with it between two reads.
// One header strip (the state, the window the profit is ranked over, how many to follow, the alerts, a refresh), the budget it costs, then one of the states of the
// desk with its own words - off, loading, no data, stale, not on testnet - or the table: two lines a trader (rank, name, result in the window, return; the largest
// positions as chips, the age of the read), a click opens the trader's positions with the liquidation price and its distance, and a list of the changes the desk
// saw. Everything shown comes from `{"t": "top_traders"}` (src/topTradersCell.ts); what the desk has not read is said so, never guessed. The figures are other
// people's public ones: the panel stands in X-Ray's public region, so share mode leaves them and hides the addresses.

import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { cx, fmtAvgPx, fmtClock, fmtFixed, shortAddr } from "../format";
import { createPref } from "../prefs";
import { post, useStore } from "../store";
import { toast, toastError } from "../toast";
import { useWhaleTags, whaleName } from "../whaleBook";
import {
  CHANGE_BADGES,
  DEFAULT_FILTERS,
  LIVE_FILLS_HINT,
  LIVE_FILLS_LABEL,
  LIVE_MAX,
  LIVE_STREAMS_HELP,
  LIVE_STREAMS_LABEL,
  LOCKED_BY_FLAG,
  changeToast,
  NOT_ANNOUNCED,
  OFF_CARD,
  LOADING_CARD,
  TESTNET_CARD,
  TOP_COUNT,
  TOP_SORTS,
  TOP_WINDOWS,
  budgetLine,
  eventAge,
  fillLine,
  isTopWindow,
  leverageWords,
  liqDistancePct,
  liveBadge,
  liveFillsOf,
  liveMark,
  liveMaxOf,
  liveStreamOptions,
  noDataCard,
  pausedFor,
  pickWarning,
  plainUsd,
  positionChips,
  readWords,
  roiWords,
  signedUsd,
  staleBanner,
  stateChip,
  tagSize,
  traderName,
  visibleTraders,
  windowLabel,
  type TopEvent,
  type TopFilters,
  type TopLive,
  type TopSort,
  type TopSideFilter,
  type TopTrader,
  type TopTradersView,
} from "../topTraders";
import { useTopTradersView } from "../topTradersCell";
import { configureTopTraders, ensureTopTraders, setTopSwitch, useTopSwitch, type TopConfigChange } from "../topTradersStore";
import { takeTopFocus, useTopFocus } from "../topTradersFocus";
import { explainError } from "../errors";
import { watchWallet } from "../xrayActions";
import { ActionButton, EmptyState, ErrorLine, Modal, Toggle } from "./ui";
import { Select } from "./Select";
import { Caret } from "./workspace/menuKit";
import { TopTradersConsent } from "./setup/TopTradersConsent";

const NO_TRADERS: TopTrader[] = [];
const NO_EVENTS: TopEvent[] = [];

/** The two parts of the view the person picks between: the table, and the list of changes (kept in this browser like the tape's choices). */
type Part = "traders" | "changes";
const partPref = createPref<Part>("kerf.xray.topPart", "traders", (value): value is Part => value === "traders" || value === "changes");
const filtersPref = createPref<string>("kerf.xray.topFilters", "", (value): value is string => typeof value === "string");

/** What the person picked in the filter row: only the traders on the market on screen, a side, a sort (kept in this browser as JSON). */
interface PickedFilters {
  market: boolean;
  side: TopSideFilter;
  sort: TopSort;
}

const NO_PICK: PickedFilters = { market: false, side: DEFAULT_FILTERS.side, sort: DEFAULT_FILTERS.sort };

function parseFilters(text: string): PickedFilters {
  try {
    const raw = JSON.parse(text) as Partial<PickedFilters> | null;
    const side: TopSideFilter = raw?.side === "long" || raw?.side === "short" ? raw.side : "all";
    const sort: TopSort = TOP_SORTS.some((entry) => entry.id === raw?.sort) ? (raw?.sort as TopSort) : "rank";
    return { market: raw?.market === true, side, sort };
  } catch {
    return NO_PICK;
  }
}

/** The core's clock, re-read every second: the ages and the pause countdown move without a push. */
function useDeskNow(view: TopTradersView | null): number {
  const [, tick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(timer);
  }, []);
  const now = useStore((s) => s.state?.now ?? 0);
  return now > 0 ? now : (view?.at_ms ?? Date.now());
}

// status is graphite and white, a warning amber, a failure red: green and red are buy and sell on this desk (src/components/ui.tsx, the event kinds); a live stream is the accent
const CHIP_TONE = { quiet: "border-line text-fg-dim", ok: "border-line-strong text-fg-strong", warn: "border-amber/60 text-amber", bad: "border-ask/60 text-ask", live: "border-sky/60 text-sky" } as const;

/** The state as a chip with its words in the tooltip. */
function StateChip(props: { view: TopTradersView | null }) {
  const state = props.view?.state ?? "loading";
  const chip = stateChip(props.view ? state : "loading");
  return (
    <span className={cx("chip num shrink-0 border bg-ink-900 font-bold", CHIP_TONE[chip.tone])} title={chip.title} data-top-state-chip={state}>
      {props.view ? chip.label : "…"}
    </span>
  );
}

/** The one way the panel sends a change of the settings: the lock of a press is taken in the press itself (as ActionButton does), so two clicks in one tick send one request. */
function useConfigure() {
  const [busy, setBusy] = useState(false);
  const flying = useRef(false);
  /** Sends `change`. The desk's refusal goes to `fail` with its own words (the control it belongs to shows them), or, with none, to a toast. True when the desk took it. */
  const apply = async (change: TopConfigChange, options: { done?: string; fail?: (message: string, error: unknown) => void } = {}): Promise<boolean> => {
    if (flying.current) return false;
    flying.current = true;
    setBusy(true);
    try {
      await configureTopTraders(change);
      options.fail?.("", null);
      if (options.done) toast(options.done, "ok");
      return true;
    } catch (error) {
      // the desk's own words: the five-minute cooldown of a refresh, a count out of range, a number of streams out of range
      if (options.fail) options.fail(explainError(error), error);
      else toastError("Top traders", error);
      return false;
    } finally {
      flying.current = false;
      setBusy(false);
    }
  };
  return { apply, busy };
}

/**
 * The status line of the live fills, under the strip: the desk's own sentence as it wrote it, with the state of the streams as a badge. It opens the settings (a dialog: the
 * switch "Live fills" and "Live streams: up to N", with their words and warnings, which need more room than this card has). A warning the desk reports for the number in
 * force (a setting above 4) stays under the line, in the warning tone, so it is on screen whether the settings are open or not.
 */
function LiveLine(props: { live: TopLive }) {
  const { live } = props;
  const [open, setOpen] = useState(false);
  const badge = liveBadge(live.state);
  return (
    <div className="space-y-1" data-top-live data-top-live-state={live.state}>
      <button type="button" className="target-sm flex w-full items-start gap-1.5 text-left" aria-haspopup="dialog" onClick={() => setOpen(true)} title="The settings of the live fills: the switch and the number of streams" data-top-live-toggle>
        <span className={cx("chip shrink-0 border bg-ink-900 font-bold", CHIP_TONE[badge.tone])} title={badge.title} data-top-live-badge={live.state}>
          {badge.label}
        </span>
        <span className="min-w-0 flex-1 text-read leading-snug text-fg-dim" data-top-live-summary>
          {live.summary}
        </span>
        <Caret className="mt-1 shrink-0 -rotate-90 text-fg-faint" />
      </button>
      {live.warning && !open && (
        <p className="text-read leading-snug text-amber" role="status" data-top-live-warning>
          {live.warning}
        </p>
      )}
      {open && <LiveSettings onClose={() => setOpen(false)} />}
    </div>
  );
}

/**
 * The settings of the live fills. A pick of 5 to 8 takes more of the ten streamed accounts an IP address is allowed, so it is NOT sent at once: the sentence the desk will put
 * in `live.warning` is worked out here from the desk's own accounts and shown with one press to confirm. The warning the desk reports is shown as it is, right under the
 * control, and a refusal of the desk is shown there too.
 */
function LiveSettings(props: { onClose: () => void }) {
  const view = useTopTradersView();
  const { apply, busy } = useConfigure();
  const live = view?.live ?? null;
  const max = liveMaxOf(view?.settings);
  const fills = liveFillsOf(view?.settings);
  /** a pick above the default that waits for its confirm */
  const [picked, setPicked] = useState<number | null>(null);
  const [error, setError] = useState("");
  const options = useMemo(liveStreamOptions, []);
  // the desk took the setting (or another one arrived): nothing waits for a confirm any more
  useEffect(() => setPicked(null), [max]);
  // switched off from elsewhere while this is open: there is nothing to set
  const gone = live === null;
  const { onClose } = props;
  useEffect(() => {
    if (gone) onClose();
  }, [gone, onClose]);
  if (!live) return null;
  const pick = (value: string) => {
    const number = Number(value);
    setError("");
    if (number >= LIVE_MAX.warnFrom) setPicked(number);
    else {
      setPicked(null);
      void apply({ live_max: number }, { fail: (message) => setError(message) });
    }
  };
  const confirm = async () => {
    if (picked === null) return;
    await apply({ live_max: picked }, { fail: (message) => setError(message) });
    setPicked(null);
  };
  const sentence = picked !== null ? pickWarning(live.desk_users, picked) : null;
  const warning = picked === null ? live.warning : null;
  return (
    <Modal
      title="Live fills"
      width={400}
      onClose={onClose}
      busy={busy}
      closeText={false}
      data={{ "top-live-settings": "" }}
      footer={
        <button type="button" className="btn" onClick={onClose} data-top-live-done>
          Done
        </button>
      }
    >
      <div className="space-y-3">
        <Toggle
          checked={fills}
          label={LIVE_FILLS_LABEL}
          hint={LIVE_FILLS_HINT}
          disabled={busy}
          onChange={(on) => {
            setError("");
            void apply({ live_fills: on }, { fail: (message) => setError(message) });
          }}
        />
        <div className="space-y-1.5" data-top-live-streams>
          <div className="text-read font-medium text-fg">{LIVE_STREAMS_LABEL}</div>
          <Select size="sm" className="w-full" label={LIVE_STREAMS_LABEL} value={String(picked ?? max)} options={options} onChange={pick} disabled={busy} data={{ "top-live-max": "" }} />
          {sentence !== null && picked !== null && (
            <div className="space-y-1.5 rounded-ctl border border-amber/60 bg-amber/[0.08] px-2 py-1.5 text-read leading-snug text-amber" role="alert" data-top-live-confirm>
              <p data-top-live-pick-warning>{sentence}</p>
              <div className="flex flex-wrap items-center gap-1.5 text-fg">
                <ActionButton className="btn-sm btn-strong px-2 text-read" onClick={confirm} data={{ "top-live-allow": "" }} title={`Allow ${picked} live streams: ${sentence}`}>
                  Allow {picked} streams
                </ActionButton>
                <button
                  type="button"
                  className="btn btn-sm px-2 text-read"
                  onClick={() => {
                    setPicked(null);
                    setError("");
                  }}
                  data-top-live-cancel
                >
                  Keep {max}
                </button>
              </div>
            </div>
          )}
          {warning && (
            <p className="text-read leading-snug text-amber" role="status" data-top-live-warning>
              {warning}
            </p>
          )}
          <ErrorLine message={error} />
          <p className="text-read leading-snug text-fg-faint" data-top-live-help>
            {LIVE_STREAMS_HELP}
          </p>
        </div>
      </div>
    </Modal>
  );
}

function Strip(props: { view: TopTradersView; part: Part; onPart: (part: Part) => void; events: number; wide: boolean }) {
  const { view } = props;
  const settings = view.settings;
  const [draft, setDraft] = useState(String(settings.count));
  const { apply: send, busy } = useConfigure();
  useEffect(() => setDraft(String(settings.count)), [settings.count]);
  // a refusal (the five-minute cooldown of a refresh, a count out of range) is the desk's own words in a toast, and the count field goes back to what is in force
  const apply = (change: TopConfigChange, done?: string) => send(change, { done, fail: (message, error) => message && (toastError("Top traders", error), setDraft(String(settings.count))) });
  const commit = () => {
    const value = Math.round(Number(draft));
    if (!Number.isFinite(value) || value === settings.count) return setDraft(String(settings.count));
    void apply({ count: Math.min(TOP_COUNT.max, Math.max(TOP_COUNT.min, value)) });
  };
  const step = (by: number) => void apply({ count: Math.min(TOP_COUNT.max, Math.max(TOP_COUNT.min, settings.count + by)) });
  const on = view.state === "ok" || view.state === "stale" || view.state === "loading" || view.state === "no_data";
  const { view: sw } = useTopSwitch();
  const locked = sw?.source === "cli";
  // off is one click and asks nothing; the command line's flag wins over it
  const turnOff = async () => {
    await setTopSwitch(false);
    toast(changeToast(false), "ok");
  };
  return (
    <div className="shrink-0 space-y-1 px-2 pb-1" data-top-strip>
      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
        <StateChip view={view} />
        <span className="seg-group seg-group-sm grid-flow-col" role="group" aria-label="Traders or changes">
          {(["traders", "changes"] as const).map((id) => (
            <button key={id} type="button" aria-pressed={props.part === id} className={cx("seg px-1.5 text-caption", props.part === id && "seg-on")} onClick={() => props.onPart(id)} title={id === "traders" ? "The traders, their results and positions" : "What the traders did with their positions between two reads"} data-top-part={id}>
              {id === "traders" ? "Traders" : `Changes ${props.events}`}
            </button>
          ))}
        </span>
        <ActionButton
          className="btn-sm ml-auto shrink-0 px-1.5 text-read"
          disabled={busy || !on}
          onClick={async () => {
            await configureTopTraders({ refresh: true });
            toast("Asking the leaderboard host again", "ok");
          }}
          onError={(message) => message && toast(message, "warn")}
          title="Check the leaderboard file now (the desk allows it once in five minutes: a conditional request that costs a few hundred bytes while the file has not changed)"
          data={{ "top-refresh": "" }}
        >
          Refresh
        </ActionButton>
      </div>
      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
        <span className="seg-group seg-group-sm grid-flow-col" role="group" aria-label="Ranked over">
          {TOP_WINDOWS.map((window) => (
            <button key={window.id} type="button" aria-pressed={settings.window === window.id} className={cx("seg num px-1.5 text-caption", settings.window === window.id && "seg-on")} disabled={busy} onClick={() => settings.window !== window.id && isTopWindow(window.id) && void apply({ window: window.id })} title={window.title} data-top-window={window.id}>
              {window.label}
            </button>
          ))}
        </span>
        <span className="flex items-center gap-0.5" role="group" aria-label="How many traders">
          <button type="button" className="btn btn-sm px-1.5 text-read" disabled={busy || settings.count <= TOP_COUNT.min} onClick={() => step(-5)} aria-label="Follow 5 fewer traders" title="Follow 5 fewer traders" data-top-count-step="-5">
            −
          </button>
          <input
            className="field field-sm num w-[38px] px-1 text-center text-read"
            type="number"
            inputMode="numeric"
            min={TOP_COUNT.min}
            max={TOP_COUNT.max}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onBlur={commit}
            onKeyDown={(event) => {
              if (event.key === "Enter") commit();
              else if (event.key === "Escape") (event.stopPropagation(), setDraft(String(settings.count)), event.currentTarget.blur());
            }}
            aria-label="Number of traders followed, 1 to 50"
            title={`How many of the best to follow, ${TOP_COUNT.min} to ${TOP_COUNT.max}. Each is read once in 60 seconds up to 20 traders; the desk's budget stays the same.`}
            data-top-count
          />
          <button type="button" className="btn btn-sm px-1.5 text-read" disabled={busy || settings.count >= TOP_COUNT.max} onClick={() => step(5)} aria-label="Follow 5 more traders" title="Follow 5 more traders" data-top-count-step="5">
            +
          </button>
        </span>
        <button type="button" aria-pressed={settings.alerts} className={cx("btn btn-sm shrink-0 px-1.5 text-read", settings.alerts && "btn-strong")} disabled={busy} onClick={() => void apply({ alerts: !settings.alerts }, settings.alerts ? "Top traders: alerts off, changes are still listed" : "Top traders: alerts on")} title="Announce a change of position as an alert of the X-Ray kind (at most 6 a minute, 3 a minute per trader). The changes are listed either way." data-top-alerts>
          Alerts
        </button>
      </div>
      <div className="flex items-center gap-1.5">
        <div className="min-w-0 flex-1 truncate text-read text-fg-faint" title={view.status ? `${view.status.used_last_min} of the ${view.status.budget_per_min} weight a minute used just now (each read counts ${view.status.weight_per_read}); Hyperliquid allows ${(1200).toLocaleString("en-US")} a minute per IP, shared with trading. ${view.status.stats.reads} reads, ${view.status.stats.errors} errors, ${view.status.stats.rate_limited} rate-limited.` : undefined} data-top-budget>
          {view.status ? budgetLine(view.status, !props.wide) : ""}
        </div>
        <ActionButton className="btn-sm shrink-0 px-1.5 text-read" disabled={busy || locked} onClick={turnOff} onError={(message) => message && toast(message, "warn")} title={locked ? LOCKED_BY_FLAG : "Switch Top traders off: one click, nothing is asked, and nothing more is read from the leaderboard host"} data={{ "top-switch-off": "" }}>
          Switch off
        </ActionButton>
      </div>
      {view.live && <LiveLine live={view.live} />}
    </div>
  );
}

/** The card of a state with no table: a title, its lines, the one button it has. */
function StateBody(props: { name: string; title: string; lines: string[]; action?: ReactNode }) {
  return (
    <div className="min-h-0 flex-1 overflow-y-auto" data-top-card={props.name}>
      <EmptyState
        name={`top-${props.name}`}
        className="!h-auto !min-h-0 py-4"
        title={props.title}
        hint={
          <span className="block space-y-1.5 text-left">
            {props.lines.map((line) => (
              <span key={line} className="block">
                {line}
              </span>
            ))}
          </span>
        }
        action={props.action}
      />
    </div>
  );
}

function SkeletonRows() {
  return (
    <div className="space-y-1.5 px-2 pt-1" aria-hidden="true" data-top-skeleton>
      {Array.from({ length: 5 }, (_, index) => (
        <div key={index} className="h-[30px] animate-pulse rounded-ctl border border-line/60 bg-ink-800/60" />
      ))}
    </div>
  );
}

function PositionLines(props: { trader: TopTrader; szd: number; pxMax: number; onSelect: (coin: string) => void }) {
  const { trader } = props;
  if (trader.positions.length === 0) return <div className="px-2 py-1 text-read text-fg-faint">{trader.read_ms === null ? "Positions not read yet." : "No open position at the last read."}</div>;
  return (
    <ul className="divide-y divide-line/40" data-top-positions>
      {trader.positions.map((position) => {
        const dist = liqDistancePct(position);
        const symbol = position.coin.includes(":") ? position.coin.slice(position.coin.indexOf(":") + 1) : position.coin;
        return (
          <li key={position.coin} className="px-2 py-1" data-top-position={position.coin}>
            <div className="num flex items-center gap-1.5 text-read">
              <button type="button" className="target-sm -my-1 shrink-0 font-semibold text-fg-strong hover:underline" onClick={() => props.onSelect(position.coin)} title={`Show ${position.coin} on the chart`}>
                {symbol}
              </button>
              <span className={cx("shrink-0 font-bold", position.side === "long" ? "text-bid" : "text-ask")}>{position.side === "long" ? "Long" : "Short"}</span>
              <span className="shrink-0 text-fg">{tagSize(position.size)}</span>
              <span className="min-w-0 flex-1 truncate text-fg-dim" title="entry price">
                @ {fmtAvgPx(position.entry_px, props.szd, props.pxMax)}
              </span>
              <span className={cx("shrink-0", position.unrealized_pnl >= 0 ? "text-bid" : "text-ask")} title="unrealized profit and loss at the last read">
                {signedUsd(position.unrealized_pnl)}
              </span>
            </div>
            <div className="num flex items-center gap-1.5 text-read text-fg-faint">
              <span className="min-w-0 flex-1 truncate" title="the mark of the last read (value over size), and the exchange's liquidation price with its distance from it">
                {position.mark_px !== null ? `mark ${fmtAvgPx(position.mark_px, props.szd, props.pxMax)}` : "mark —"} · {position.liquidation_px !== null ? `liq ${fmtAvgPx(position.liquidation_px, props.szd, props.pxMax)}${dist !== null ? ` (${dist >= 0 ? "+" : "-"}${Math.abs(dist).toFixed(1)}%)` : ""}` : "no liquidation price"}
              </span>
              <span className="shrink-0">
                {leverageWords(position.leverage)} {position.cross ? "cross" : "isolated"}
              </span>
            </div>
          </li>
        );
      })}
    </ul>
  );
}

interface RowProps {
  trader: TopTrader;
  window: string;
  now: number;
  open: boolean;
  watched: boolean;
  wide: boolean;
  szd: number;
  pxMax: number;
  name: string;
  onToggle: (rank: number) => void;
  onOpenDossier: (address: string) => void;
  onSelect: (coin: string) => void;
}

function TraderRow(props: RowProps) {
  const { trader, open } = props;
  // a card of the usual width (330 px) has room for two chips and the age of the read, not three: the rest is "+N", and the open row lists every position
  const chips = positionChips(trader, props.wide ? 3 : 2);
  const mark = liveMark(trader, props.now);
  const pnlTone = trader.pnl >= 0 ? "text-bid" : "text-ask";
  const [watching, setWatching] = useState(false);
  const onKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget) return;
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      props.onToggle(trader.rank);
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      // the rows are the first child of one wrapper each: the next trader is the next wrapper's row
      const wrapper = event.currentTarget.parentElement;
      const next = event.key === "ArrowDown" ? wrapper?.nextElementSibling : wrapper?.previousElementSibling;
      const target = next instanceof HTMLElement ? next.querySelector<HTMLElement>("[data-top-row]") : null;
      if (target) {
        event.preventDefault();
        target.focus();
      }
    }
  };
  return (
    <div className="border-b border-line/40" data-top-trader={trader.rank} data-top-address={trader.address} data-top-open={open ? "" : undefined} data-top-stale={trader.stale ? "" : undefined}>
      <div
        role="button"
        tabIndex={0}
        aria-expanded={open}
        aria-label={`#${trader.rank} ${props.name}, ${props.window} result ${signedUsd(trader.pnl)}, ${roiWords(trader.roi)}. Enter shows the positions.`}
        className={cx("flex cursor-pointer flex-col justify-center gap-px px-2 hover:bg-ink-800/60 focus-visible:bg-ink-800/60 focus-visible:-outline-offset-2", trader.stale && "opacity-60", open && "bg-ink-800/60")}
        style={{ height: 38 }}
        title={`${props.name}${trader.name ? "\nthe name this account chose for itself" : ""}\n${trader.address}\nenter or click: the positions`}
        data-top-row
        onClick={() => props.onToggle(trader.rank)}
        onKeyDown={onKey}
      >
        <div className="flex items-center gap-1.5 text-read">
          <span className="num w-[22px] shrink-0 text-fg-faint" data-top-rank>
            #{trader.rank}
          </span>
          {mark && (
            <span className="num inline-flex shrink-0 items-center border border-sky/60 px-1 text-caption font-bold leading-[13px] text-sky" title={mark.title} data-top-live-mark>
              {mark.text}
            </span>
          )}
          <span className="min-w-0 flex-1 truncate font-semibold text-fg" data-top-name>
            {props.name}
          </span>
          {props.wide && (
            <span className="num shrink-0 text-fg-dim" title="the account's value on the leaderboard" data-top-value>
              {plainUsd(trader.account_value)}
            </span>
          )}
          <span className={cx("num shrink-0 font-semibold", pnlTone)} title={`profit and loss over the window (${props.window})`} data-top-pnl>
            {signedUsd(trader.pnl)}
          </span>
          <span className="num w-[44px] shrink-0 text-right text-fg-dim" title="return over the window" data-top-roi>
            {roiWords(trader.roi)}
          </span>
        </div>
        <div className="num flex items-center gap-1.5 text-read text-fg-dim">
          <span className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden whitespace-nowrap" data-top-chips>
            {chips.chips.length === 0 ? (
              <span className="text-fg-faint">{trader.read_ms === null ? "not read yet" : "no position"}</span>
            ) : (
              chips.chips.map((chip) => (
                <span key={chip.coin} className="shrink-0" title={`${chip.side} ${chip.coin}, worth ${plainUsd(chip.usd)}`}>
                  <span className="font-sans text-fg">{chip.coin.includes(":") ? chip.coin.slice(chip.coin.indexOf(":") + 1) : chip.coin}</span> <span className={chip.side === "long" ? "text-bid" : "text-ask"}>{chip.side === "long" ? "▲" : "▼"}</span> {plainUsd(chip.usd)}
                </span>
              ))
            )}
            {chips.more > 0 && <span className="shrink-0 text-fg-faint">+{chips.more}</span>}
          </span>
          {trader.error && (
            <span className="shrink-0 text-amber" title={trader.error} data-top-error>
              !
            </span>
          )}
          <span className="shrink-0 text-fg-faint" title={mark ? "when the desk last read this trader's positions: it confirms what the live stream said" : "when the desk read this trader's positions; this trader is only polled"} data-top-read>
            {readWords(trader, props.now)}
          </span>
        </div>
      </div>
      {open && (
        <div className="bg-ink-900/60 pb-1" data-top-detail>
          <div className="num flex flex-wrap items-center gap-x-2 px-2 py-0.5 text-read text-fg-faint">
            <span title={`${trader.address}\nthe address is public`}>{shortAddr(trader.address)}</span>
            <span title="the account's value on the leaderboard">value {plainUsd(trader.account_value)}</span>
            {trader.perp_value !== null && <span title="the perp account value at the last read">perp {plainUsd(trader.perp_value)}</span>}
            <span title="the sum of the sizes of all the positions">exposure {plainUsd(trader.exposure_usd)}</span>
            <span title="the volume traded over the window">volume {plainUsd(trader.volume)}</span>

          </div>
          <PositionLines trader={trader} szd={props.szd} pxMax={props.pxMax} onSelect={props.onSelect} />
          {trader.positions_total > trader.positions.length && <div className="px-2 py-0.5 text-read text-fg-faint">{trader.positions_total - trader.positions.length} more smaller positions are not listed.</div>}
          <div className="flex gap-1.5 px-2 pt-1">
            <button type="button" className="btn btn-sm px-2 text-read" onClick={() => props.onOpenDossier(trader.address)} title="The account's dossier: positions on every dex, the fills of the last day, Mirror and Fade, Alert on Next Trade" data-top-dossier>
              Open dossier
            </button>
            <button
              type="button"
              className="btn btn-sm px-2 text-read"
              disabled={props.watched || watching}
              onClick={() => {
                setWatching(true);
                watchWallet({ address: trader.address, label: trader.name ?? "", kind: "whale" }).then(
                  () => toast(`Watching #${trader.rank} ${props.name}`, "ok"),
                  (error: Error) => toastError("Not added to the watch list", error),
                ).finally(() => setWatching(false));
              }}
              title={props.watched ? "Already on your watch list" : "Watch this account: it is read every minute and its position changes show on the tape"}
              data-top-watch
            >
              {props.watched ? "Watching" : "Add to Watchlist"}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function ChangesList(props: { events: readonly TopEvent[]; now: number; nameOf: (event: TopEvent) => string; onSelect: (coin: string) => void }) {
  if (props.events.length === 0) return <StateBody name="no-changes" title="No change yet" lines={["A position that opens, grows, shrinks, closes or flips, seen in a live fill or between two reads of a trader, is listed here, newest first. The first read of a trader is only a baseline."]} />;
  return (
    <div className="min-h-0 flex-1 overflow-y-auto" data-top-changes>
      {props.events.map((event) => {
        const badge = CHANGE_BADGES[event.change];
        const symbol = event.coin.includes(":") ? event.coin.slice(event.coin.indexOf(":") + 1) : event.coin;
        // a change that came from the live stream says the exchange's own words, the time of the fill and how many fills it sums
        const fill = fillLine(event, fmtClock);
        const heard = event.since_ms !== null && event.since_ms !== undefined && fill !== null ? `\nthe desk heard of it ${event.since_ms < 1000 ? `${Math.round(event.since_ms)} ms` : `${(event.since_ms / 1000).toFixed(1)} s`} after the fill` : "";
        return (
          <div
            key={event.id}
            role="button"
            tabIndex={0}
            className={cx("flex cursor-pointer flex-col gap-px border-b border-line/40 px-2 py-0.5 hover:bg-ink-800/60 focus-visible:bg-ink-800/60 focus-visible:-outline-offset-2", !event.alert && "opacity-60")}
            title={`${event.text}${heard}\n${event.alert ? "announced as an alert" : NOT_ANNOUNCED}\nclick: show ${event.coin} on the chart`}
            data-top-event={event.id}
            data-top-event-source={event.source ?? "poll"}
            data-top-event-alert={event.alert ? "1" : "0"}
            onClick={() => props.onSelect(event.coin)}
            onKeyDown={(key) => {
              if (key.target === key.currentTarget && (key.key === "Enter" || key.key === " ")) {
                key.preventDefault();
                props.onSelect(event.coin);
              }
            }}
          >
            <div className="flex items-center gap-1.5 text-read">
              <span className="num w-[34px] shrink-0 text-fg-faint">{eventAge(event.t_ms, props.now)}</span>
              <span className="num shrink-0 text-fg-faint">#{event.rank}</span>
              <span className="min-w-0 flex-1 truncate font-semibold text-fg">{props.nameOf(event)}</span>
              <span className={cx("num inline-flex shrink-0 items-center justify-center border px-1 text-caption font-bold leading-[13px]", event.side === "long" ? "border-bid/60 text-bid" : "border-ask/60 text-ask")} title={badge.title} data-top-event-badge={event.change}>
                {badge.text}
              </span>
            </div>
            <div className="num flex items-center gap-1.5 text-read text-fg-dim">
              <span className="w-[34px] shrink-0" />
              <span className="shrink-0 font-sans text-fg">{symbol}</span>
              <span className={cx("shrink-0 font-bold", event.side === "long" ? "text-bid" : "text-ask")}>{event.side === "long" ? "Long" : "Short"}</span>
              <span className="min-w-0 flex-1 truncate">
                {event.delta >= 0 ? "+" : "-"}
                {tagSize(event.delta)} @ {fmtFixed(event.px, event.px >= 100 ? 1 : event.px >= 1 ? 3 : 5)}
              </span>
              <span className="shrink-0 text-fg-faint">{plainUsd(event.usd)}</span>
            </div>
            {fill !== null && (
              <div className="num flex items-center gap-1.5 text-read text-fg-faint">
                <span className="w-[34px] shrink-0" />
                <span className="shrink-0 font-bold text-sky" title="seen on the live stream of this trader's fills, not between two reads">
                  Live
                </span>
                <span className="min-w-0 flex-1 truncate" title={fill} data-top-event-fill>
                  {fill}
                </span>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

function Filters(props: { filters: PickedFilters; coin: string; onChange: (next: Partial<PickedFilters>) => void; shown: number; total: number }) {
  const { filters } = props;
  const symbol = props.coin.includes(":") ? props.coin.slice(props.coin.indexOf(":") + 1) : props.coin;
  const onMarket = filters.market;
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-x-1.5 gap-y-1 px-2 pb-1" data-top-filters>
      <button type="button" aria-pressed={onMarket} className={cx("btn btn-sm shrink-0 px-1.5 text-read", onMarket && "btn-strong")} onClick={() => props.onChange({ market: !onMarket })} title={`Only the traders who hold a position on ${props.coin}, the market on screen`} data-top-filter="market">
        On {symbol}
      </button>
      <span className="seg-group seg-group-sm grid-flow-col" role="group" aria-label="Side">
        {(["all", "long", "short"] as const).map((side) => (
          <button key={side} type="button" aria-pressed={filters.side === side} className={cx("seg px-1.5 text-caption", filters.side === side && "seg-on")} onClick={() => props.onChange({ side })} title={side === "all" ? "Both sides" : `Only ${side} positions`} data-top-side={side}>
            {side === "all" ? "Both" : side === "long" ? "Long" : "Short"}
          </button>
        ))}
      </span>
      <Select<TopSort> size="sm" className="min-w-[88px] flex-1" label="Sort the traders by" value={filters.sort} options={TOP_SORTS.map((sort) => ({ value: sort.id, label: sort.label, title: sort.title }))} onChange={(sort) => props.onChange({ sort })} data={{ "top-sort": "" }} />
      {props.shown !== props.total && (
        <span className="num shrink-0 text-read text-fg-faint" data-top-count-shown>
          {props.shown} of {props.total}
        </span>
      )}
    </div>
  );
}

/**
 * The TOP view of the X-Ray card. `onOpen` opens the dossier of an address in the card (XrayArea owns it); `coin` is the selected market, the one the chart's
 * marks and the `On market` filter are for.
 */
export function TopView(props: { coin: string; szd: number; pxMax: number; wide: boolean; onOpen: (address: string) => void }) {
  const view = useTopTradersView();
  const tags = useWhaleTags();
  const now = useDeskNow(view);
  const filtersText = filtersPref.use();
  const part = partPref.use();
  const picked = useMemo(() => parseFilters(filtersText), [filtersText]);
  const watch = useStore((s) => s.xray?.config.watch);
  const [open, setOpen] = useState<ReadonlySet<number>>(() => new Set());
  const [asking, setAsking] = useState(false);
  const focus = useTopFocus();
  const list = useRef<HTMLDivElement>(null);
  const testnet = useStore((s) => s.hello?.network === "testnet");
  useEffect(() => ensureTopTraders(), []);

  const traders = view?.traders ?? NO_TRADERS;
  const events = view?.events ?? NO_EVENTS;
  // the person's own tag first, then the built-in name of a known account, then what the leaderboard calls it
  const nameOf = useCallback((trader: Pick<TopTrader, "label" | "name" | "address">) => traderName(trader, whaleName(trader.address)), [tags]); // eslint-disable-line react-hooks/exhaustive-deps
  const watched = useMemo(() => new Set((watch ?? []).map((entry) => entry.address.toLowerCase())), [watch]);
  const effective = useMemo<TopFilters>(() => ({ coin: picked.market ? props.coin : null, side: picked.side, sort: picked.sort }), [picked, props.coin]);
  const shown = useMemo(() => visibleTraders(traders, effective, props.coin), [traders, effective, props.coin]);

  // an alert or a log line that names a rank asks for it: its row opens and comes into view
  useEffect(() => {
    if (!focus || traders.length === 0) return;
    const wanted = takeTopFocus();
    if (wanted === null) return;
    const trader = traders.find((entry) => entry.rank === wanted);
    if (!trader) return;
    partPref.set("traders");
    setOpen((before) => new Set(before).add(trader.rank));
    requestAnimationFrame(() => list.current?.querySelector<HTMLElement>(`[data-top-trader="${trader.rank}"] [data-top-row]`)?.scrollIntoView({ block: "nearest" }));
  }, [focus, traders]);

  const toggle = useCallback(
    (rank: number) =>
      setOpen((before) => {
        const next = new Set(before);
        if (!next.delete(rank)) next.add(rank);
        return next;
      }),
    [],
  );
  const select = useCallback((coin: string) => void post("/api/select", { coin }).catch((error: Error) => toastError("Not selected", error)), []);
  const change = (next: Partial<PickedFilters>) => filtersPref.set(JSON.stringify({ ...picked, ...next }));

  if (!view) {
    return (
      <div className="flex min-h-0 flex-1 flex-col" data-top-traders data-top-state="waiting">
        <StateBody name="waiting" title="Waiting for the desk…" lines={["Top traders appears as soon as the engine answers."]} />
      </div>
    );
  }

  const state = view.state;
  const switchOn = (
    <>
      <button type="button" className="btn btn-strong px-3" disabled={testnet} onClick={() => setAsking(true)} data-top-switch-on title={testnet ? "Top traders follows the mainnet leaderboard" : "Asks first: the dialog names the host and what is read"}>
        Switch on
      </button>
      <TopTradersConsent open={asking} onClose={() => setAsking(false)} />
    </>
  );
  const strip = state === "off" || state === "unavailable" ? null : <Strip view={view} part={part} onPart={(next) => partPref.set(next)} events={events.length} wide={props.wide} />;
  let body: React.ReactNode;
  if (state === "off") {
    body = testnet || view.network === "testnet" ? <StateBody name="off" title={OFF_CARD.title} lines={[...OFF_CARD.lines, TESTNET_CARD.lines[0]]} action={switchOn} /> : <StateBody name="off" title={OFF_CARD.title} lines={OFF_CARD.lines} action={switchOn} />;
  } else if (state === "unavailable") {
    body = <StateBody name="unavailable" title={TESTNET_CARD.title} lines={TESTNET_CARD.lines} />;
  } else if (state === "loading") {
    body = (
      <>
        <div className="px-2 pb-1 text-read text-fg-dim" data-top-loading>
          <span className="font-semibold text-fg">{LOADING_CARD.title}</span> {LOADING_CARD.lines[0]}
        </div>
        <SkeletonRows />
      </>
    );
  } else if (state === "no_data") {
    const card = noDataCard(view);
    body = <StateBody name="no-data" title={card.title} lines={card.lines} />;
  } else if (part === "changes") {
    body = (
      <>
        {state === "stale" && <StaleBanner view={view} />}
        <ChangesList events={events} now={now} nameOf={(event) => nameOf({ label: event.name ?? shortAddr(event.address), name: event.name, address: event.address })} onSelect={select} />
      </>
    );
  } else {
    body = (
      <>
        {state === "stale" && <StaleBanner view={view} />}
        <Filters filters={picked} coin={props.coin} onChange={change} shown={shown.length} total={traders.length} />
        <div ref={list} className={cx("min-h-[76px] flex-1 overflow-y-auto overflow-x-hidden", state === "stale" && "opacity-70")} data-top-rows>
          {traders.length === 0 ? (
            <StateBody name="empty" title="No trader to follow" lines={["The leaderboard has no account with a profit in this window that holds $10,000 or more and traded in the last month. Try another window."]} />
          ) : shown.length === 0 ? (
            <StateBody name="filtered" title="No trader matches" lines={["None of the followed traders holds a position that fits the filters above."]} action={
                <button type="button" className="btn" onClick={() => change({ market: false, side: "all" })}>
                  Show every trader
                </button>
              } />
          ) : (
            shown.map((trader) => (
              <TraderRow
                key={trader.rank}
                trader={trader}
                window={windowLabel(view.settings.window)}
                now={now}
                open={open.has(trader.rank)}
                watched={watched.has(trader.address.toLowerCase())}
                wide={props.wide}
                szd={props.szd}
                pxMax={props.pxMax}
                name={nameOf(trader)}
                onToggle={toggle}
                onOpenDossier={props.onOpen}
                onSelect={select}
              />
            ))
          )}
        </div>
      </>
    );
  }
  const paused = pausedFor(view.status, now);
  return (
    // a panel lower than its head and two rows scrolls whole: the head never runs over what stands under it
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto overflow-x-hidden" data-top-traders data-top-state={state}>
      {strip}
      {view.note && (
        <div className="truncate px-2 pb-0.5 text-read text-amber" title={view.note} data-top-note>
          Settings file set aside: {view.note}
        </div>
      )}
      {paused > 0 && (
        <div className="px-2 pb-0.5 text-read text-amber" title="Hyperliquid answered HTTP 429 (too many requests): the reads wait, trading does not" data-top-paused>
          Paused after HTTP 429: {paused} s
        </div>
      )}
      {body}
    </div>
  );
}

function StaleBanner(props: { view: TopTradersView }) {
  return (
    <div className="mx-2 mb-1 shrink-0 rounded-ctl border border-amber/60 bg-amber/[0.08] px-2 py-1 text-read leading-snug text-fg" data-top-stale-banner role="status">
      {staleBanner(props.view)}
    </div>
  );
}
