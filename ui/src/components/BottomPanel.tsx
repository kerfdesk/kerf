import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { PROPOSALS_TAB, fitTabs, moreLabel, moreRowText, moreTitle, proposalsTabOffered, type MoreRow } from "../bottomTabs";
import { placementOfOrder, placementOfTask } from "../placement";
import { MarketText } from "./MarketText";
import { ScrollFadeBox } from "./ScrollFade";
import { PlacementBadge } from "./PlacementBadge";
import { bottomHeightPref } from "../deskPrefs";
import { explain } from "../errors";
import { cx, fmtFixed, fmtMicros, fmtMs, fmtPnlUsd, fmtPx, fmtSignedBps, fmtSignedUsd, fmtTickPx, fmtTime, fmtUsd, pnlTone, rounded, symbolOf } from "../format";
import { createPref, setBottomTab, useBottomTab, type BottomTab } from "../prefs";
import { share } from "../shareMode";
import { adlCell, ADL_LABEL, ADL_NOTE, liquidationCell, marginModeCell, marginUsedCell } from "../positionRisk";
import { isPooled } from "../unifiedAccount";
import { armedText, breakevenPreview, breakevenStopPx, breakevenView, breakevenWhen, protectConfig, protectDraft, protectorTitle, protectTriggerPx, TRAIL_DEFAULT, trailText, triggerPct, type TrailStart, type TrailUnit } from "../protect";
import { currentTrading, protectDraftOf } from "../tradingDefaults";
import { askBreakevenPreview, rememberBeRefusal, useBeRefusal, useBreakevenPreview } from "../breakevenPreview";
import { previewLine } from "../quickClose";
import { post, useStore } from "../store";
import { useExecLog, useExecLogCount, wantExecLog } from "../execLogStore";
import { toast, toastError } from "../toast";
import { DEFAULT_LADDER, ladderDetail, ladderProblem, ladderRungs, ladderState, openRows, restingLadder, type RungDraft } from "../tpLadder";
import type { PopRequest } from "../popout";
import type { ExchangeStop, ExecLog, Market, Position, ProtectSnapshot } from "../types";
import { deskCount } from "../desks";
import { multiAccountVisible } from "../multiDesk";
import { countWaiting } from "../priceAlerts";
import { AlertsTab } from "./AlertsTab";
import { AnalyticsTab } from "./AnalyticsView";
import { NewsTab } from "./NewsTab";
import { ProposalsTab } from "./ProposalsTab";
import { usePendingCount } from "../proposalsStore";
import { RulesTab } from "./RulesTab";
import { BasketPanel } from "./BasketPanel";
import { DesksPanel } from "./DesksPanel";
import { PopButton } from "./PopButton";
import { ScriptsTab } from "./ScriptsTab";
import { ReplayLabPage } from "./ReplayLab";
import { effectiveBottomTab, isLabsBottomTab, scriptsTabHint, scriptsTabLabel, useLabs } from "../labs";
import { BulkBar, PositionDialogs, useReverseToasts } from "./PositionActions";
import { PositionBar, type BarStops } from "./PositionBar";
import { useOpenFocus } from "./popFocus";
import { StressPanel } from "./StressPanel";
import { EXCHANGE_STOP_TOOLTIP, LadderRows } from "./stops";
import { AutoBeFields } from "./ProtectFields";
import { hiddenNote, setLogView, splitLog, useLogView, type LogView } from "../logView";
import { ActionButton, EmptyState, ErrorLine, NumberInput, Segmented, useAmountField, useWidth } from "./ui";
import { StuckExitBanner } from "./StuckExitBanner";
import { LOG_ACTION_TIP, LOG_DECIDE_TIP, LOG_DETAIL_TIP, LOG_ENGINE_TIP, LOG_SIGN_TIP } from "../glossary";
import { TopTraderLink } from "./TopTraderLink";

/**
 * Where a breakeven stop goes by this page's own math (the entry moved by the round-trip taker + builder fees): only for a core that
 * sends no `position.be` (older than v1.2.0). `null` without data.
 */
function localBreakevenPx(position: Position, market: Market | undefined): number | null {
  if (!market) return null;
  return breakevenStopPx(position.entry_px, Number(position.szi) > 0, market.taker_bps + market.builder_bps, 0, market.sz_decimals);
}

// BE: moves (or sets) the exchange stop to breakeven; only offered for a position in profit. The level, the "in profit" test and the
// tooltip are the core's own (`position.be`, v1.2.0): the tooltip names the price the click will set. A core that sends none is the
// older one: this page computes the level and asks the core for its preview (GET /api/positions/breakeven) when the pointer comes.
// What a refusal or a preview said is kept per market + side + entry and gone with the position (src/breakevenPreview.ts).
export function BreakevenButton(props: { position: Position; market: Market | undefined; szd: number; className?: string }) {
  const { position, market } = props;
  const [busy, setBusy] = useState(false);
  const preview = useBreakevenPreview(position);
  const refusal = useBeRefusal(position);
  const px = (value: number | null) => fmtTickPx(value, props.szd);
  const view = breakevenView(position, px, position.be ? null : localBreakevenPx(position, market));
  const ask = () => {
    if (!position.be) askBreakevenPreview(position);
  };
  const lines = [view.tip];
  if (view.source === "page" && preview) lines.push(previewLine(preview, (value) => fmtTickPx(value, props.szd)));
  if (refusal) lines.push(`The last click on BE was refused: ${refusal}`);
  return (
    <button
      type="button"
      disabled={busy}
      aria-disabled={!view.ok}
      className={cx("btn px-1.5 py-0 text-read", !view.ok && "cursor-not-allowed opacity-40", props.className)}
      data-breakeven={position.coin}
      data-act="be"
      data-breakeven-source={view.source}
      title={lines.join("\n")}
      onMouseEnter={ask}
      onFocus={ask}
      onClick={async () => {
        if (!view.ok) {
          toast(`${position.coin}: ${view.why}`, "warn");
          return;
        }
        setBusy(true);
        try {
          const done = await post<{ stop_px: number; buffer_bps: number; moved?: boolean }>("/api/positions/breakeven", { coin: position.coin });
          rememberBeRefusal(position, null);
          toast(`${position.coin}: exchange stop ${done.moved ? "moved" : "set"} to breakeven ${fmtTickPx(done.stop_px, props.szd)} (entry + ${fmtFixed(done.buffer_bps, 1)} bps fees)`, "ok");
        } catch (e) {
          rememberBeRefusal(position, e instanceof Error ? e.message.split("\n")[0].slice(0, 300) : String(e).slice(0, 300));
          toastError(`${position.coin}: stop not moved to breakeven`, e);
        } finally {
          setBusy(false);
        }
      }}
    >
      BE
    </button>
  );
}

/** `text` with `part` (a price in it) in the brighter ink. */
function Emphasis(props: { text: string; part: string | null }) {
  const at = props.part ? props.text.indexOf(props.part) : -1;
  if (!props.part || at < 0) return <>{props.text}</>;
  return (
    <>
      {props.text.slice(0, at)}
      <span className="text-fg">{props.part}</span>
      {props.text.slice(at + props.part.length)}
    </>
  );
}

function ProtectField(props: { label: string; hint: string; value: string; onChange: (value: string) => void; suffix: string; placeholder?: string }) {
  return (
    <label className="grid grid-cols-[1fr_108px] items-center gap-2" title={props.hint}>
      <span className="label">{props.label}</span>
      <NumberInput value={props.value} onChange={props.onChange} suffix={props.suffix} placeholder={props.placeholder} />
    </label>
  );
}

/** A field of the trailing stop with a small switch next to its name: what the number means. */
function ProtectChoice<T extends string>(props: { label: string; hint: string; choice: T; choices: { value: T; label: string; title: string }[]; onChoice: (value: T) => void; value: string; onChange: (value: string) => void; suffix: string; placeholder?: string; hidden?: boolean }) {
  return (
    <div className="grid grid-cols-[1fr_108px] items-center gap-2" title={props.hint}>
      <span className="flex min-w-0 items-center justify-between gap-1">
        <span className="label truncate">{props.label}</span>
        <span className="flex shrink-0 border border-line text-caption font-bold uppercase">
          {props.choices.map((choice) => (
            <button key={choice.value} type="button" aria-pressed={props.choice === choice.value} title={choice.title} onClick={() => props.onChoice(choice.value)} className={cx("px-[3px] leading-4", props.choice === choice.value ? "bg-ink-700 text-fg-strong" : "bg-ink-900 text-fg-faint hover:text-fg")}>
              {choice.label}
            </button>
          ))}
        </span>
      </span>
      {props.hidden ? <span className="num text-right text-read text-fg-dim">from now</span> : <NumberInput value={props.value} onChange={props.onChange} suffix={props.suffix} placeholder={props.placeholder} />}
    </div>
  );
}

const START_CHOICES: { value: TrailStart; label: string; title: string }[] = [
  { value: "now", label: "now", title: "Trails from the first mark, without waiting for a profit." },
  { value: "pct", label: "+%", title: "Starts once the position is this far in profit, in % of the entry." },
  { value: "px", label: "px", title: "Starts once the exchange mark reaches this price." },
];

const UNIT_CHOICES: { value: TrailUnit; label: string; title: string }[] = [
  { value: "pct", label: "%", title: "Distance in % of the best mark." },
  { value: "bps", label: "bps", title: "Distance in basis points of the best mark." },
  { value: "usd", label: "$", title: "Distance in price units (USD for a USD market)." },
];

// Protect: Auto-BE or a step trailing stop for one position. Once set, the button is the badge:
// it reads BE ARMED / TRAILING and opens the same popover (the row has no room for both at 1280 px).
// The popover is fixed to the window and opens upward: inside the panel its scroll box would clip it.
function ProtectButton(props: { position: Position; protector: ProtectSnapshot | undefined; market: Market | undefined; szd: number; mark: number | null; hasTakeProfit: boolean }) {
  const { position, protector, market } = props;
  const [at, setAt] = useState<{ right: number; bottom: number } | null>(null);
  // the popover opens with what Setup, Risk & Execution says an Auto-BE and a trail start with
  const [draft, setDraft] = useState(() => protectDraftOf(currentTrading().protect));
  const [error, setError] = useState("");
  const ref = useRef<HTMLSpanElement>(null);
  const popover = useRef<HTMLDivElement>(null);
  const open = at !== null;
  // the keyboard moves into the popover when it opens and back to its button when it closes (popFocus.ts)
  useOpenFocus(open, popover, () => ref.current?.querySelector<HTMLElement>(":scope > button") ?? null);
  useEffect(() => {
    if (!open) return;
    const close = (event: MouseEvent) => !ref.current?.contains(event.target as Node) && setAt(null);
    const escape = (event: KeyboardEvent) => event.key === "Escape" && setAt(null);
    window.addEventListener("mousedown", close);
    window.addEventListener("keydown", escape);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("keydown", escape);
    };
  }, [open]);
  const toggle = () => {
    if (open || !ref.current) {
      setAt(null);
      return;
    }
    const rect = ref.current.getBoundingClientRect();
    // a protected position shows what it is armed with; one that is not starts from the defaults of Setup
    setDraft(protector ? protectDraft(protector.config) : protectDraftOf(currentTrading().protect));
    setError("");
    setAt({ right: Math.max(8, window.innerWidth - rect.right), bottom: window.innerHeight - rect.top + 6 });
  };
  const long = Number(position.szi) > 0;
  const config = protectConfig(draft);
  const problem = typeof config === "string" ? config : null;
  const set = (patch: Partial<typeof draft>) => setDraft({ ...draft, ...patch });
  const px = (value: number | null) => fmtTickPx(value, props.szd);
  // the mark that fires it; an Auto-BE with the first take-profit alone has none
  const profit = draft.mode === "auto_be" ? triggerPct(draft) : Number(draft.activate);
  const fires = draft.mode === "trail" && draft.start === "px" ? px(Number(draft.activatePx)) : profit == null ? null : px(protectTriggerPx(position.entry_px, long, profit));
  const when = draft.mode === "auto_be" ? breakevenWhen(draft, fires) : "";
  const preview = draft.mode === "auto_be" ? breakevenPreview(draft, { entry: position.entry_px, isLong: long, feeBps: market ? market.taker_bps + market.builder_bps : null, szDecimals: props.szd, pxMaxDecimals: market?.px_max_decimals, core: position.be }) : "";
  const working = protector?.badge === "BE DONE" || protector?.badge === "TRAILING";
  // Hyperliquid's mark price: its triggers fire on it, and it can sit a few bps off the book's middle
  const mark = protector?.mark_px ?? props.mark;
  const markNow = mark !== null && (
    <span title="Hyperliquid's mark price: its triggers fire on it. It can differ from the middle of the book by a few bps.">
      {" "}
      · now <span className="text-fg">{px(mark)}</span>
    </span>
  );
  return (
    <span ref={ref}>
      <button
        type="button"
        onClick={toggle}
        aria-expanded={open}
        data-act="protect"
        className={cx("btn px-1.5 py-0 text-read", open ? "btn-strong" : working ? "border-bid/60 text-bid" : protector && "border-ink-600 text-fg-strong")}
        title={protector ? protectorTitle(protector, mark, px) : "Auto-BE or a step trailing stop. Moves this position's exchange stop as the price goes your way, never back."}
      >
        {protector ? protector.badge : "Protect"}
      </button>
      {at && (
        <div ref={popover} data-overlay data-pos-controls className="pop-in fixed z-50 w-[272px] whitespace-normal rounded-card border border-line-strong bg-elevated p-3 text-left font-sans shadow-[0_16px_40px_rgba(var(--k-shadow),0.6)]" style={at}>
          <div className="flex items-baseline justify-between gap-2">
            <span className="panel-title">
              Protect · <span className="num">{symbolOf(position.coin)}</span>
            </span>
            <span className="num whitespace-nowrap text-read text-fg-faint">
              {long ? "long" : "short"} · entry {px(position.entry_px)}
            </span>
          </div>
          <Segmented
            small
            className="mt-2.5"
            value={draft.mode}
            onChange={(mode) => set({ mode })}
            options={[
              { value: "auto_be", label: "Auto-BE", title: "One move: the stop goes to breakeven (the entry and the round-trip fees) once the position is in profit by the trigger, or its first take-profit fills." },
              { value: "trail", label: "Step Trailing", title: "The stop follows the best price at a set distance, in steps." },
            ]}
          />
          <div className="mt-2.5 space-y-1.5">
            {draft.mode === "auto_be" ? (
              <AutoBeFields draft={draft} onChange={set} noTakeProfit={!props.hasTakeProfit} />
            ) : (
              <>
                <ProtectChoice
                  label="Activate"
                  hint="When trailing starts: at once, at a profit in % of the entry, or at a mark price."
                  choice={draft.start}
                  choices={START_CHOICES}
                  onChoice={(start) => set({ start })}
                  value={draft.start === "px" ? draft.activatePx : draft.activate}
                  onChange={(value) => set(draft.start === "px" ? { activatePx: value } : { activate: value })}
                  suffix={draft.start === "px" ? "px" : "+%"}
                  placeholder={draft.start === "px" ? "mark price" : undefined}
                  hidden={draft.start === "now"}
                />
                <ProtectChoice
                  label="Distance"
                  hint="Distance of the stop from the best mark."
                  choice={draft.unit}
                  choices={UNIT_CHOICES}
                  onChoice={(unit) => set({ unit, trail: unit === draft.unit ? draft.trail : TRAIL_DEFAULT[unit] })}
                  value={draft.trail}
                  onChange={(trail) => set({ trail })}
                  suffix={draft.unit === "pct" ? "%" : draft.unit === "bps" ? "bps" : "$"}
                  placeholder={draft.unit === "usd" ? "price units" : undefined}
                />
                <ProtectField label="Min step" hint="The smallest improvement worth moving the stop for." value={draft.minStep} onChange={(minStep) => set({ minStep })} suffix="bps" />
              </>
            )}
          </div>
          <div className="num mt-2.5 rounded-ctl border border-line bg-ink-900 px-2 py-1.5 text-read text-fg-dim">
            {problem ? (
              <span className="text-ask">{problem}</span>
            ) : draft.mode === "auto_be" ? (
              <>
                <div data-protect-preview>{preview}</div>
                <div data-protect-when>
                  <Emphasis text={when} part={fires} />
                  {markNow}
                </div>
              </>
            ) : (
              <>
                {`stop ${trailText(draft)} behind the best mark`}
                {draft.start === "now" ? (
                  " from now"
                ) : (
                  <>
                    {" "}
                    once the exchange mark reaches <span className="text-fg">{fires}</span>
                  </>
                )}
                {markNow}
              </>
            )}
          </div>
          <div className="mt-2 text-read leading-snug text-fg-faint">Moves the exchange stop on Hyperliquid and never loosens it.</div>
          {error && (
            <div className="mt-2">
              <ErrorLine message={error} />
            </div>
          )}
          <div className="mt-2.5 flex items-center gap-2">
            {protector && (
              <ActionButton
                className="px-2 py-1"
                title="The exchange stop stays where it is."
                onError={setError}
                onClick={async () => {
                  await post("/api/positions/protect", { coin: position.coin, protect: null });
                  toast(`${position.coin}: protection removed · the exchange stop stays where it is`, "ok");
                  setAt(null);
                }}
              >
                Remove
              </ActionButton>
            )}
            <span className="flex-1" />
            <button type="button" className="btn btn-ghost px-2" onClick={() => setAt(null)}>
              Cancel
            </button>
            <ActionButton
              className="btn-strong px-3"
              blocked={problem}
              onError={setError}
              onClick={async () => {
                const armed = await post<ProtectSnapshot>("/api/positions/protect", { coin: position.coin, protect: config });
                toast(`${position.coin}: ${armed.badge} · ${armedText(armed, px)}`, "ok");
                setAt(null);
              }}
            >
              Arm
            </ActionButton>
          </div>
        </div>
      )}
    </span>
  );
}

/** The hover of a table row of the bottom panel: the one look in every tab (the head and the cells are `.th` / `.td`). */
const ROW_HOVER = "hover:bg-ink-800/60";

export function Orders() {
  const orders = useStore((s) => s.state?.orders) ?? [];
  const marketByCoin = useStore((s) => s.marketByCoin);
  // v1.2.1: the ten columns need about 820 px. A panel of a workspace is narrower: there the table keeps what a decision needs (market,
  // side, type, price, size, Cancel) and says the rest in tooltips, so it never scrolls sideways. `wide` = all ten, `mid` = no Original and
  // no Order id, `few` = no Time and no Owner either, and a long type takes a second line.
  const [widthRef, width] = useWidth<HTMLDivElement>(1200);
  const box = useRef<HTMLDivElement | null>(null);
  const boxRef = useCallback(
    (element: HTMLDivElement | null) => {
      box.current = element;
      widthRef(element);
    },
    [widthRef],
  );
  // the widths above were measured on one font: a table that overflows its box in the font in use says how wide it asked to be, and that level
  // is chosen from that width up (the rest of the columns go to the tooltip, as in a narrower panel)
  const asked = useRef({ wide: 0, mid: 0 });
  const [, redraw] = useState(0);
  useLayoutEffect(() => {
    const element = box.current;
    if (!element || element.scrollWidth <= element.clientWidth + 1) return;
    const level = element.dataset.ordersFit;
    if (level !== "wide" && level !== "mid") return;
    asked.current[level] = Math.max(asked.current[level], element.scrollWidth);
    redraw((n) => n + 1);
  });
  if (orders.length === 0) return <EmptyState name="orders" title="No open orders" hint="Limit, ladder, stop and take-profit orders rest here until they fill or you cancel them." />;
  const fit = width >= Math.max(ORDERS_WIDE_FROM_PX, asked.current.wide) ? "wide" : width >= Math.max(ORDERS_MID_FROM_PX, asked.current.mid) ? "mid" : "few";
  return (
    <div ref={boxRef} data-orders-fit={fit}>
    <table className="w-full" data-orders-table>
      <thead>
        <tr>
          {fit !== "few" && <th className="th">Time</th>}
          <th className="th">Market</th>
          <th className="th">Side</th>
          <th className="th">Type</th>
          <th className="th text-right">Price</th>
          <th className="th text-right">Size</th>
          {fit === "wide" && <th className="th text-right">Original</th>}
          {fit !== "few" && <th className="th !pl-5">Owner</th>}
          {fit === "wide" && <th className="th text-right">Order id</th>}
          <th className="th" />
        </tr>
      </thead>
      <tbody>
        {orders.map((order) => (
          <tr key={order.oid} className={ROW_HOVER} data-order-row={order.oid} title={fit === "wide" ? undefined : `Order #${order.oid} · placed ${fmtTime(order.t_ms)} · ${order.owner} · original size ${share.amount(order.orig_sz)}`}>
            {fit !== "few" && <td className="td text-fg-faint">{fmtTime(order.t_ms)}</td>}
            {/* a spot order by its pair's name (HYPE/USDC), not its coin (@107) */}
            <td className="td font-semibold text-fg-strong">
              {/* a long HIP-3 name is cut in its middle with the whole name as the tooltip: the column never grows the table past its panel */}
              <div className="flex max-w-[11rem]">
                <MarketText name={marketByCoin.get(order.coin)?.name || order.coin} />
              </div>
            </td>
            <td className={cx("td font-semibold", order.is_buy ? "text-bid" : "text-ask")} data-order-side={order.is_buy ? "buy" : "sell"}>
              {order.is_buy ? "Buy" : "Sell"}
              {order.reduce_only && (
                <span className="ml-1.5 text-caption font-normal text-fg-faint" title="Reduce-only: it can only shrink a position.">
                  RO
                </span>
              )}
            </td>
            <td className={cx("td", fit === "few" && "!whitespace-normal")} title={order.trigger_px ? EXCHANGE_STOP_TOOLTIP : undefined}>
              {order.tpsl ? (
                <span className={order.tpsl === "sl" ? "text-ask" : "text-bid"}>
                  {order.tpsl === "sl" ? "Stop" : "Take profit"}
                  {order.rung && ` ${order.rung.index + 1}/${order.rung.of} (${rounded(order.rung.share_pct, 2)}%)`} @ {order.trigger_px}
                </span>
              ) : (
                <span className="text-fg-dim">Limit</span>
              )}
              <PlacementBadge info={placementOfOrder(order)} compact className="ml-1.5" />
            </td>
            <td className="td text-right text-fg-strong">{order.px}</td>
            <td className="td text-right text-fg-strong">{share.amount(order.sz)}</td>
            {fit === "wide" && <td className="td text-right text-fg-dim">{share.amount(order.orig_sz)}</td>}
            {fit !== "few" && <td className="td !pl-5 text-fg-dim">{order.owner}</td>}
            {fit === "wide" && <td className="td text-right text-fg-faint">{order.oid}</td>}
            <td className="td text-right">
              {/* a refused cancel says so: the order is still resting */}
              <ActionButton
                className="px-1.5 py-0 text-read hover:text-ask"
                onError={(message) => message && toast(`${marketByCoin.get(order.coin)?.name || order.coin} order #${order.oid} not canceled: ${message}`, "error")}
                onClick={() => post("/api/orders/cancel", { coin: order.coin, oid: order.oid })}
              >
                Cancel
              </ActionButton>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
    </div>
  );
}

/** The widths of the Open orders table, px: all ten columns from the first, no Original and no Order id from the second, the six a decision needs under it. */
const ORDERS_WIDE_FROM_PX = 860;
const ORDERS_MID_FROM_PX = 640;

/** The rungs still open of a stop's ladder, as rows of the form (see `openRows`); null without a ladder. */
function restingRows(stop: ExchangeStop | undefined, entry: number, long: boolean): RungDraft[] | null {
  const rows = openRows(stop?.tp_ladder, entry, long);
  return rows.length > 0 ? rows : null;
}

function SetStopRow(props: { position: Position; szd: number; stop?: ExchangeStop; /** a block under a card, not a row of the table */ block?: boolean; /** the columns the row of the table spans */ cols?: number; onDone: (message: string) => void; onCancel: () => void }) {
  const { position } = props;
  const long = Number(position.szi) > 0;
  const [mode, setMode] = useState<"pct" | "px">("pct");
  const [stop, setStop] = useState("2");
  // a stop given as a price is the price of an order of the person's: dots in share mode while the field is not being typed in (a distance in % is a setting)
  const stopField = useAmountField(stop, mode === "px");
  const [tp, setTp] = useState("");
  // a ladder already resting is offered again as it is, so moving the stop does not drop it
  const [resting] = useState(() => restingRows(props.stop, position.entry_px, long));
  const [tpMode, setTpMode] = useState<"pct" | "ladder">(resting ? "ladder" : "pct");
  const [rows, setRows] = useState<RungDraft[]>(() => resting ?? [...DEFAULT_LADDER]);
  // the resting ladder's rows left as offered: it goes back unchanged (fired rungs and sizes kept)
  const unchanged = resting !== null && JSON.stringify(rows) === JSON.stringify(resting);
  const [error, setError] = useState("");
  const rungs = tpMode === "ladder" ? ladderRungs(rows, long) : [];
  const ladderText = typeof rungs === "string" ? rungs : tpMode === "ladder" && rungs.length > 0 ? ladderProblem(rungs, long, position.entry_px, Number(position.szi), props.szd) : null;
  const value = Number(stop);
  const preview = mode === "pct" && value > 0 && position.entry_px > 0 ? position.entry_px * (long ? 1 - value / 100 : 1 + value / 100) : mode === "px" ? value : NaN;
  // shown next to the field before the click: a stop on the wrong side of the price would fire at
  // once, and the engine refuses distances of 50% or more
  const mark = position.mark_px ?? 0;
  const tpNumber = Number(tp);
  const problem = !(value > 0)
    ? mode === "pct"
      ? "Enter the stop distance in %."
      : "Enter the stop price."
    : mode === "pct" && value >= 50
      ? "A stop must be less than 50% away."
      : mark > 0 && isFinite(preview) && (long ? preview >= mark : preview <= mark)
        ? `The stop must be ${long ? "below" : "above"} the mark ${fmtTickPx(mark, props.szd)}, or it fires at once.`
        : tpMode === "pct" && tp !== "" && !(tpNumber > 0)
          ? "TP: enter a positive % or leave it empty."
          : ladderText
            ? `TP ladder: ${ladderText}`
            : null;
  const form = (
    <>
        <div className="flex flex-wrap items-center gap-2 py-0.5" title={EXCHANGE_STOP_TOOLTIP} data-pos-controls>
          <span className="label text-fg">Exchange stop for the {long ? "long" : "short"}</span>
          <span className="seg-group seg-group-sm grid-flow-col">
            {(["pct", "px"] as const).map((m) => (
              <button key={m} type="button" aria-pressed={mode === m} onClick={() => (setMode(m), setStop(m === "pct" ? "2" : ""))} className={cx("seg px-1.5", mode === m && "seg-on")}>
                {m === "pct" ? "% from entry" : "price"}
              </button>
            ))}
          </span>
          <input
            className={cx("field field-sm w-24 text-read", problem && !problem.startsWith("TP") && "field-bad")}
            type="number"
            step="any"
            value={stop}
            placeholder={mode === "pct" ? "2" : "stop price"}
            onChange={(e) => setStop(e.target.value)}
            autoFocus
            {...stopField}
          />
          <span className="text-caption text-fg-faint">TP</span>
          <span className="seg-group seg-group-sm grid-flow-col">
            {(["pct", "ladder"] as const).map((m) => (
              <button
                key={m}
                type="button"
                aria-pressed={tpMode === m}
                onClick={() => setTpMode(m)}
                title={m === "pct" ? "One take-profit that closes the whole position." : "Up to 4 take-profits, each closing a share of the position at its own distance from the entry."}
                className={cx("seg px-1.5", tpMode === m && "seg-on")}
              >
                {m === "pct" ? "%" : "ladder"}
              </button>
            ))}
          </span>
          {tpMode === "pct" && <input className={cx("field field-sm w-20 text-read", problem?.startsWith("TP") && "field-bad")} type="number" step="any" value={tp} placeholder="off %" title="Take-profit distance from the entry in %, for the whole position. Empty: none." onChange={(e) => setTp(e.target.value)} />}
          {problem ? (
            <span className="num text-read text-ask">{problem}</span>
          ) : (
            isFinite(preview) &&
            preview > 0 && (
              <span className="num text-read text-fg-dim">
                Triggers at <span className="text-ask">{fmtTickPx(preview, props.szd)}</span> · reduce-only stop-market
              </span>
            )
          )}
          <span className="flex-1" />
          {error && (
            <span className="max-w-[420px] truncate text-read text-ask" title={error}>
              {error}
            </span>
          )}
          <ActionButton
            className="btn-sm btn-strong px-2"
            blocked={problem}
            onError={setError}
            onClick={async () => {
              const result = await post<{ moved?: boolean }>("/api/positions/stop", {
                coin: position.coin,
                stop_pct: mode === "pct" ? value : undefined,
                stop_px: mode === "px" ? value : undefined,
                tp_pct: tpMode === "pct" && Number(tp) > 0 ? Number(tp) : undefined,
                tp_ladder: tpMode !== "ladder" || typeof rungs === "string" || rungs.length === 0 ? undefined : unchanged ? restingLadder(props.stop?.tp_ladder) : rungs,
              });
              props.onDone(`${position.coin}: exchange stop ${result.moved ? "moved" : "sent to Hyperliquid"}`);
            }}
          >
            Arm stop
          </ActionButton>
          <button type="button" className="btn btn-sm btn-ghost px-2" onClick={props.onCancel}>
            Cancel
          </button>
        </div>
        {tpMode === "ladder" && (
          <div className="w-[320px] pb-1" title="Take-profit rungs: each is its own reduce-only trigger on Hyperliquid, and the stop shrinks to what is left after each one fills.">
            <LadderRows rows={rows} onChange={setRows} isLong={long} size={Math.abs(Number(position.szi))} price={position.entry_px} szd={props.szd} compact />
          </div>
        )}
    </>
  );
  if (props.block) {
    return (
      <div className="mt-1 rounded-ctl bg-ink-800/60 px-2" data-stop-form>
        {form}
      </div>
    );
  }
  return (
    <tr className="bg-ink-800/60">
      <td className="td" colSpan={props.cols ?? 9}>
        {form}
      </td>
    </tr>
  );
}

/** How the positions are drawn for the room they have: the table, the dense table, the table with each row's actions under its numbers, a card each. */
type FitLevel = 0 | 1 | 2 | 3;

/**
 * Whether the positions' table has the room it asks for. A table that would scroll sideways in a narrow panel is
 * first drawn with the cells' side padding halved (level 1, dense: a wider font needs a few px more than the table was fitted to),
 * then with the actions of each row on a line of its own under its numbers (level 2, stacked: the column of actions is the widest
 * of the table, and a row of two lines is still little more than half the height of a card), and if that still scrolls, as a card per
 * position instead (every figure and control of the row, wrapped to the room); it is the wider form again once the room is as wide as
 * that form asked for. The check runs after every draw, before the screen is painted, so no frame shows the wide table first.
 */
function useTableFits(): [(element: HTMLElement | null) => void, FitLevel] {
  const [element, setElement] = useState<HTMLElement | null>(null);
  const [level, setLevel] = useState<FitLevel>(0);
  // only so that a change of the room draws again and the check below runs
  const [, setSpace] = useState(0);
  const asked = useRef([0, 0, 0]);
  // the room is the box the table sits in: the panel's scrolling body
  const room = element?.parentElement ?? null;
  useEffect(() => {
    if (!room) return;
    const observer = new ResizeObserver(() => setSpace(room.clientWidth));
    observer.observe(room);
    return () => observer.disconnect();
  }, [room]);
  useLayoutEffect(() => {
    if (!room) return;
    if (level < 3 && room.scrollWidth > room.clientWidth + 1) {
      asked.current[level] = room.scrollWidth;
      setLevel((level + 1) as FitLevel);
    } else if (level > 0 && room.clientWidth >= asked.current[level - 1]) {
      setLevel((level - 1) as FitLevel);
    }
  });
  return [setElement, level];
}

/** A figure of a position card: its small label over its value. */
function CardStat(props: { label: string; title?: string; children: ReactNode }) {
  return (
    <div className="min-w-0" title={props.title}>
      <div className="truncate font-sans text-caption uppercase tracking-wider text-fg-faint">{props.label}</div>
      <div className="num min-w-0 text-read">{props.children}</div>
    </div>
  );
}

/**
 * The positions tab: the banner of an exit a network stall cut short (when the core lists one), then the table of the open positions
 * (or a card each in a narrow panel). On the other tabs of the bottom panel the same banner stands between the tabs and the tab's body.
 */
export function Positions() {
  return (
    <>
      <StuckExitBanner />
      <PositionsList />
    </>
  );
}

/** From this many open positions each is one line (the numbers, the stop, the actions) and its details open on a click: six positions fit a short panel. */
const COMPACT_FROM = 3;
/** A setting of the browser: "off" keeps every position whole whatever their number (the tests of the table's columns use it). */
const compactPref = createPref<"auto" | "off">("kerf.positionsCompact", "auto", (value): value is "auto" | "off" => value === "auto" || value === "off");

function PositionsList() {
  const positions = useStore((s) => s.state?.positions) ?? [];
  const stops = useStore((s) => s.state?.stops) ?? [];
  const orders = useStore((s) => s.state?.orders) ?? [];
  const protectors = useStore((s) => s.state?.protectors) ?? [];
  const marketByCoin = useStore((s) => s.marketByCoin);
  // a unified account has no liquidation price to show: its cell says why (src/unifiedAccount.ts)
  const pooled = useStore((s) => isPooled(s.state?.account));
  const [editing, setEditing] = useState<string | null>(null);
  // the positions whose details are open in the one-line form (kept while the tab is on screen)
  const [unfolded, setUnfolded] = useState<ReadonlySet<string>>(new Set());
  const compactOn = compactPref.use() === "auto";
  const [roomRef, level] = useTableFits();
  // 3: a card each; 2: the table with the actions of each row under its numbers; 1 and 2: the cells' padding halved
  const tight = level === 3;
  const stacked = level === 2;
  const dense = level === 1 || level === 2;
  // the stacked row has no column of actions
  const columns = stacked ? 8 : 9;
  const open = positions.filter((p) => Number(p.szi) !== 0);
  if (open.length === 0) return <EmptyState name="positions" title="No open positions" hint="Net exposure is flat." />;
  const compact = compactOn && open.length >= COMPACT_FROM;
  // a card each: where the table has not the room, and always in the one-line form
  const cards = tight || compact;
  const toggle = (coin: string) =>
    setUnfolded((before) => {
      const next = new Set(before);
      if (!next.delete(coin)) next.add(coin);
      return next;
    });

  const rows = open.map((p) => {
    const size = Number(p.szi);
    const market = marketByCoin.get(p.coin);
    const szd = market?.sz_decimals ?? 2;
    const stop = stops.find((b) => b.coin === p.coin && (b.status === "armed" || b.status === "resizing" || b.status === "arming"));
    const slOrder = orders.find((o) => o.coin === p.coin && o.tpsl === "sl");
    const tpOrder = orders.find((o) => o.coin === p.coin && o.tpsl === "tp");
    // a take-profit ladder: one order per rung, shown as the ladder's state
    const laddered = stops.find((b) => b.coin === p.coin && (b.tp_ladder?.length ?? 0) > 0 && b.status !== "flat" && b.status !== "disarmed");
    const protector = protectors.find((x) => x.coin === p.coin);
    const mode = marginModeCell(p);
    const margin = marginUsedCell(p);
    const liquidation = liquidationCell(p, szd, market?.px_max_decimals, pooled);
    const adl = adlCell(p);
    // the stop and the actions are the same in the table's row and in the card
    const stopCell = (
      <>
        {slOrder ? (
          <span className={cx("inline-flex items-center gap-1.5", cards && "flex-wrap")}>
            <span className="text-ask">SL {fmtTickPx(Number(slOrder.trigger_px), szd)}</span>
            {laddered ? (
              <span className="text-bid" title={`take-profit ladder\n${ladderDetail(laddered.tp_ladder)}`} data-ladder-state>
                {ladderState(laddered.tp_ladder)}
              </span>
            ) : (
              tpOrder && <span className="text-bid">TP {fmtTickPx(Number(tpOrder.trigger_px), szd)}</span>
            )}
            <span className="font-sans text-caption font-semibold text-fg-strong">ARMED</span>
            <PlacementBadge info={placementOfTask("stop")} compact />
            {/* a click target of its own size (24 px), not the width of a glyph */}
            <button
              type="button"
              data-act="stop-remove"
              className="inline-flex h-6 w-6 items-center justify-center rounded-ctl text-fg-dim hover:bg-ink-700 hover:text-ask"
              title="Remove the exchange stop"
              aria-label={`Remove the exchange stop of ${p.coin}`}
              onClick={() => post("/api/orders/cancel", { coin: slOrder.coin, oid: slOrder.oid }).catch((e) => toastError(`${p.coin}: exchange stop not removed`, e))}
            >
              ×
            </button>
          </span>
        ) : stop ? (
          <span className="text-fg-dim">Arming...</span>
        ) : (
          <span className="text-fg-faint">—</span>
        )}
        {protector && (
          <div className="mt-0.5 flex items-center gap-1 text-read text-fg-faint" data-protector-line>
            <span title={protectorTitle(protector, protector.mark_px ?? null, (value) => fmtTickPx(value, szd))}>{protector.badge}</span>
            <PlacementBadge info={placementOfTask("protector")} compact />
          </div>
        )}
      </>
    );
    // what protects the position (the stop, breakeven, the trail) is built here, where the stop and the protector of the row are known; the bar of the row
    // (src/components/PositionBar.tsx) places it beside the closes. The close of the position is on the row itself, never in a menu.
    const barStops: BarStops = {
      moveSl: (
        <button
          type="button"
          onClick={() => setEditing(editing === p.coin ? null : p.coin)}
          className={cx("btn px-1.5 py-0 text-read", editing === p.coin && "btn-strong")}
          data-act="move-sl"
          title="Set a stop-loss for this position on the exchange (a reduce-only trigger on Hyperliquid). Click again to move it."
        >
          {slOrder ? "Move SL" : "Set SL"}
        </button>
      ),
      be: <BreakevenButton position={p} market={market} szd={szd} />,
      protect: <ProtectButton position={p} protector={protector} market={market} szd={szd} mark={market?.mark ?? null} hasTakeProfit={Boolean(laddered || tpOrder)} />,
    };
    const bar = <PositionBar position={p} stops={barStops} nowrap={!cards && !stacked} />;
    const stopEditor =
      editing === p.coin ? (
        <SetStopRow
          key={`${p.coin}-stop`}
          position={p}
          szd={szd}
          stop={laddered}
          block={cards}
          cols={columns}
          onCancel={() => setEditing(null)}
          onDone={(message) => {
            setEditing(null);
            toast(message, "ok");
          }}
        />
      ) : null;
    if (cards) {
      // a card: the numbers of the row wrap to the room, the stop under them, and the bar of the row stands at the end of the first line. The one-line form
      // (v1.2.3, from three positions) keeps the first line, with the P&L and the stop in it, and opens the rest on the chevron or a click on the row
      const folded = compact && !unfolded.has(p.coin);
      const stopBlock = (
        <div className="flex min-w-0 flex-wrap items-center gap-x-3" title={slOrder || stop ? EXCHANGE_STOP_TOOLTIP : undefined} data-card-stop>
          <div className="whitespace-nowrap font-sans text-caption uppercase tracking-wider text-fg-faint">Exchange stop</div>
          <div className="num text-read">{stopCell}</div>
        </div>
      );
      return (
        <div
          key={p.coin}
          className={cx("border-b border-line/60 px-2 hover:bg-ink-800/60", compact ? "cursor-pointer py-1" : "py-1.5")}
          data-position-card={p.coin}
          data-fold={compact ? (folded ? "folded" : "open") : undefined}
          onClick={compact ? (event) => !(event.target as HTMLElement).closest("button, input, a, [role='switch'], [data-more-menu]") && toggle(p.coin) : undefined}
        >
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
            <div className={cx("flex flex-wrap gap-x-3", compact ? "items-center" : "items-baseline")}>
              {compact && (
                <button
                  type="button"
                  data-act="expand"
                  aria-expanded={!folded}
                  aria-label={`${folded ? "Show" : "Hide"} the details of ${p.coin}`}
                  title={folded ? "Entry, mark, notional, margin, realized P&L, ADL and the exchange stop" : "Fold the details"}
                  className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-ctl text-fg-dim hover:bg-ink-700 hover:text-fg"
                  onClick={() => toggle(p.coin)}
                >
                  <svg width="10" height="10" viewBox="0 0 10 10" fill="currentColor" aria-hidden="true" style={{ transform: folded ? undefined : "rotate(90deg)" }}>
                    <path d="M3 1l5 4-5 4z" />
                  </svg>
                </button>
              )}
              <span className="font-mono text-read font-semibold text-fg-strong">{p.coin}</span>
              <span className={cx("text-read font-semibold", size > 0 ? "text-bid" : "text-ask")}>{size > 0 ? "Long" : "Short"}</span>
              {mode && !compact && (
                <span className="font-mono text-read text-fg-faint" title={mode.title}>
                  {mode.text}
                </span>
              )}
              <span className={cx("num text-read font-semibold", size > 0 ? "text-bid" : "text-ask")} data-position-side={size > 0 ? "long" : "short"}>{share.amount(p.szi)}</span>
              {compact && (
                <>
                  <span className={cx("num text-read", pnlTone(p.upnl))} data-upnl title="Unrealized P&L">
                    {fmtPnlUsd(p.upnl)}
                  </span>
                  {/* is it protected: the first thing a trader checks, so the stop is in the line */}
                  <span className="num whitespace-nowrap text-read" data-stop-chip title={slOrder || stop ? EXCHANGE_STOP_TOOLTIP : "No exchange stop on this position"}>
                    {slOrder ? (
                      <>
                        <span className="text-ask">SL {fmtTickPx(Number(slOrder.trigger_px), szd)}</span>
                        {!laddered && tpOrder && <span className="text-bid"> TP {fmtTickPx(Number(tpOrder.trigger_px), szd)}</span>}
                      </>
                    ) : stop ? (
                      <span className="text-fg-dim">SL arming...</span>
                    ) : (
                      <span className="text-fg-faint">no SL</span>
                    )}
                  </span>
                </>
              )}
            </div>
            {bar}
          </div>
          {!folded && (
          <>
          <div className="mt-0.5 grid gap-x-3 gap-y-0.5" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(10em, 1fr))" }}>
            <CardStat label="Entry">{fmtPx(p.entry_px)}</CardStat>
            <CardStat label="Mark" title={liquidation?.title}>
              <div>{fmtPx(p.mark_px)}</div>
              {liquidation && <div className="text-read text-fg-faint">{liquidation.text}</div>}
            </CardStat>
            <CardStat label="Notional" title={margin?.title}>
              <div>{fmtUsd(p.notional)}</div>
              {margin && <div className="text-read text-fg-faint">{margin.text}</div>}
            </CardStat>
            <CardStat label="Unrealized" title="Unrealized P&L. Under it the net realized P&L of the position, fees and funding included.">
              <div className={pnlTone(p.upnl)} data-upnl={compact ? undefined : ""}>
                {fmtPnlUsd(p.upnl)}
              </div>
              <div className={cx("text-read", pnlTone(p.realized, true))} title="net realized P&L of this position: fees and funding included" data-realized>
                realized {p.realized != null ? fmtPnlUsd(p.realized) : "—"}
              </div>
            </CardStat>
            <CardStat label={ADL_LABEL} title={adl.title}>
              <span className={cx(p.adl_rank === 1 ? "font-semibold text-amber" : p.adl_rank != null ? "text-fg" : "text-fg-faint")} data-adl>
                {adl.text}
              </span>
            </CardStat>
          </div>
          <div className="mt-1">{stopBlock}</div>
          </>
          )}
          {stopEditor}
        </div>
      );
    }
    return [
      <tr key={p.coin} className={ROW_HOVER} data-position-row={p.coin}>
        <td className="td text-fg-strong">
          <div className="font-semibold">{p.coin}</div>
          {mode && (
            <div className="text-read text-fg-faint" title={mode.title}>
              {mode.text}
            </div>
          )}
        </td>
        {/* the side in words under the size (the column is as wide as its head, so the table keeps the width it had) */}
        <td className={cx("td text-right font-semibold", size > 0 ? "text-bid" : "text-ask")} data-position-side={size > 0 ? "long" : "short"}>
          <div>{share.amount(p.szi)}</div>
          <div className="font-sans text-read">{size > 0 ? "Long" : "Short"}</div>
        </td>
        <td className="td text-right">{fmtPx(p.entry_px)}</td>
        <td className="td text-right">
          <div>{fmtPx(p.mark_px)}</div>
          {liquidation && (
            <div className="text-read text-fg-faint" title={liquidation.title}>
              {liquidation.text}
            </div>
          )}
        </td>
        <td className="td text-right">
          <div>{fmtUsd(p.notional)}</div>
          {margin && (
            <div className="text-read text-fg-faint" title={margin.title}>
              {margin.text}
            </div>
          )}
        </td>
        <td className="td text-right">
          <div className={pnlTone(p.upnl)} data-upnl>
            {fmtPnlUsd(p.upnl)}
          </div>
          <div className={cx("text-read", pnlTone(p.realized, true))} title="net realized P&L of this position: fees and funding included" data-realized>
            {p.realized != null ? fmtPnlUsd(p.realized) : "—"}
          </div>
        </td>
        <td className={cx("td text-right", p.adl_rank === 1 ? "font-semibold text-amber" : p.adl_rank != null ? "text-fg" : "text-fg-faint")} title={adl.title} data-adl>
          {adl.text}
        </td>
        <td className="td" title={slOrder || stop ? EXCHANGE_STOP_TOOLTIP : undefined}>
          {stopCell}
        </td>
        {!stacked && <td className="td">{bar}</td>}
      </tr>,
      stacked ? (
        // the actions of the row on a line of their own, under its numbers (the numbers' row keeps its border, this one has none)
        <tr key={`${p.coin}-bar`} className={ROW_HOVER} data-position-bar={p.coin}>
          <td className="px-2 pb-1.5 pt-0" colSpan={columns}>
            {bar}
          </td>
        </tr>
      ) : null,
      stopEditor,
    ];
  });

  if (cards) return <div ref={roomRef} data-positions-cards data-positions-compact={compact ? "" : undefined}>{rows}</div>;
  return (
    <table ref={roomRef} className="w-full" data-positions-table data-dense={dense ? "" : undefined} data-stacked={stacked ? "" : undefined}>
      <thead>
        <tr>
          {["Market", "Size", "Entry", "Mark", "Notional"].map((h) => (
            <th key={h} className={cx("th", h !== "Market" && "text-right")}>
              {h}
            </th>
          ))}
          <th className="th text-right" title="Unrealized P&L. Under it the net realized P&L of the position, fees and funding included.">
            P&amp;L
          </th>
          <th className="th text-right" title={ADL_NOTE} data-adl-header>
            {ADL_LABEL}
          </th>
          <th className="th">Exchange stop</th>
          {!stacked && (
            <th className="th" title="Close the position or half of it at market, set a stop, move it to breakeven or protect it. More: the other shares, Chase Exit, Reverse.">
              Actions
            </th>
          )}
        </tr>
      </thead>
      <tbody>{rows}</tbody>
    </table>
  );
}

/** The word BUY or SELL that opens the line of a fill, in the colour of its side. */
function sideWord(text: string): ReactNode {
  const m = /^(BUY|SELL)\b/.exec(text);
  if (!m) return text;
  return (
    <>
      <span className={m[1] === "BUY" ? "text-bid" : "text-ask"} data-log-side={m[1].toLowerCase()}>
        {m[1]}
      </span>
      {text.slice(m[1].length)}
    </>
  );
}

function kindTone(entry: ExecLog): string {
  switch (entry.kind) {
    case "cancel":
    case "cancels":
    case "shield":
      return "text-amber";
    case "kill":
      return "text-ask";
    case "funding":
      return "text-amber";
    case "fill":
      // the side colours the word BUY / SELL of the line (sideWord), not the action: FILL is the same white on a sell as on a buy, and red in this column is an error
      return "text-fg-strong";
    case "verdict":
      return entry.result.includes("confirmed") ? "text-fg-strong" : "text-fg-dim";
    case "leverage":
    case "demo":
      return "text-fg-strong";
    case "dms":
      return entry.ok ? "text-fg-dim" : "text-ask";
    case "modify":
      return "text-fg-dim";
    default:
      return "text-fg";
  }
}

function resultTone(entry: ExecLog): string {
  if (!entry.ok) return "text-ask";
  if (entry.kind === "verdict") return entry.result.includes("confirmed") ? "text-fg-strong" : "text-fg-dim";
  if (entry.kind === "shield") return "text-amber";
  return "text-fg-dim";
}

const MARKOUT_HINT =
  "Markout: how the mid price moved after this fill, in bps (buy: (mid - fill) / fill, sell: mirrored). Green: the price moved your way. Red: it moved against the fill (adverse selection). Three dots while the timer runs.";

// green when the price moved the fill's way, red for adverse selection, "..." while measuring
function MarkoutCell(props: { fill?: boolean; bps?: number; usd?: number; horizon: string }) {
  if (!props.fill) return <td className="td text-right" />;
  if (props.bps == null) {
    return (
      <td className="td text-right text-fg-faint" title={`measuring the ${props.horizon} markout...`}>
        ...
      </td>
    );
  }
  const bps = props.bps;
  const tone = bps > 0.05 ? "text-bid" : bps < -0.05 ? "text-ask" : "text-fg-dim";
  // the cell is the figure at one decimal; one that rounds to zero is a bare 0.0 (a negative one is never written with a plus), and the
  // tooltip has the exact figure with its true sign
  const cell = rounded(bps, 1);
  const usd = props.usd != null ? ` · ${fmtSignedUsd(props.usd).replace("-", "−")}` : "";
  return (
    <td className={cx("td text-right", tone)} title={`${props.horizon} markout ${fmtSignedBps(bps)}${usd}`}>
      {cell === 0 ? "0.0" : `${cell > 0 ? "+" : "−"}${Math.abs(cell).toFixed(1)}`}
    </td>
  );
}

// memoized on content: a core older than v1.2.0 sends the log as fresh objects four times a second, but a line that is already on screen
// never changes. `open`: the line was clicked and shows its DETAIL and RESULT whole.
const LogRow = memo(
  function LogRow(props: { entry: ExecLog; rowKey: string; open: boolean; twoLines: boolean; compact: boolean; onToggle: (key: string) => void }) {
    const { entry, open } = props;
    // a spot pair by its name (HYPE/USDC), its coin (@107) in the tooltip
    const name = useStore((s) => (entry.coin ? s.marketByCoin.get(entry.coin)?.name : undefined));
    // the text of DETAIL and RESULT is cut to the room with its whole text in the tooltip; a click on the line wraps it instead. In a wide table a text
    // takes a second line before it is cut: at one line a sentence of the desk ("FLATTEN ALL verified on the exchange: nothing of it is left") was cut
    // beside a short answer, with room next to it
    const wrap = open ? "whitespace-normal break-words" : props.twoLines ? "line-clamp-2 whitespace-normal break-words" : "truncate";
    // a stop or a take-profit of the desk says its limit price and "reduce-only" at the END of the line: in a narrow table that is what a single line cuts,
    // so its ORDER / EVENT wraps whole there, as many lines as it needs (every other row stays one line)
    const detailWrap = !open && !props.twoLines && entry.kind === "trigger" ? "whitespace-normal break-words" : wrap;
    return (
      <tr
        data-log-row={entry.seq ?? ""}
        data-open={open || undefined}
        title={open ? "Click to fold the line" : undefined}
        className={cx("cursor-pointer hover:bg-ink-800/50 [&>td]:align-top", open && "bg-ink-800/80", !open && entry.kind === "verdict" && entry.result.includes("confirmed") && "bg-ink-800/70", !open && entry.owner.startsWith("ext") && "bg-accent/[0.05]")}
        onClick={() => {
          // a selection made with the mouse is a copy, not a click
          if (window.getSelection()?.toString()) return;
          props.onToggle(props.rowKey);
        }}
      >
        <td className="td text-fg-faint">{fmtTime(entry.t_ms)}</td>
        <td className={cx("td", entry.owner.startsWith("ext") ? "text-accent" : "text-fg-dim")} title={entry.owner.startsWith("ext:") ? `started by a local extension, source "${entry.owner.slice(4)}"` : entry.owner}>
          {entry.owner}
        </td>
        <td className={cx("td font-semibold uppercase", kindTone(entry))} title={entry.kind}>
          {entry.kind}
        </td>
        <td className="td font-semibold text-fg-strong" title={entry.coin || undefined}>
          {name || entry.coin}
        </td>
        <td className="td" title={share.text(entry.detail)} data-log-detail>
          {/* the tooltip is on the cut box as well as on its cell: a hover on the text reads the box's own */}
          <div className={detailWrap} title={share.text(entry.detail)} data-log-text>
            {entry.kind === "fill" ? sideWord(share.text(entry.detail)) : share.text(entry.detail)}
          </div>
          {open && entry.kind === "xray" && <TopTraderLink text={entry.detail} />}
        </td>
        <td className={cx("td", resultTone(entry))} title={share.text(entry.ok ? entry.result : explain(entry.result))} data-log-result>
          <div className={wrap} title={share.text(entry.ok ? entry.result : explain(entry.result))} data-log-text>
            {share.text(entry.result)}
          </div>
        </td>
        {!props.compact && (
          <>
            <MarkoutCell fill={entry.fill} bps={entry.m5_bps} usd={entry.m5_usd} horizon="+5 s" />
            <MarkoutCell fill={entry.fill} bps={entry.m30_bps} usd={entry.m30_usd} horizon="+30 s" />
            <td className="td text-right">{fmtMicros(entry.decide_us)}</td>
            <td className="td text-right">{fmtMicros(entry.sign_us)}</td>
          </>
        )}
        <td className="td text-right" title={entry.ack_ms != null ? fmtMs(entry.ack_ms) : undefined}>
          {entry.ack_ms != null ? fmtMs(entry.ack_ms) : entry.paper && ["place", "ioc", "modify", "cancel", "batch", "cancels", "trigger"].includes(entry.kind) ? <span className="text-fg-faint">paper</span> : "—"}
        </td>
      </tr>
    );
  },
  (a, b) =>
    a.rowKey === b.rowKey &&
    a.open === b.open &&
    a.twoLines === b.twoLines &&
    a.compact === b.compact &&
    a.onToggle === b.onToggle &&
    (a.entry === b.entry ||
      (a.entry.seq === b.entry.seq &&
        a.entry.t_ms === b.entry.t_ms &&
        a.entry.kind === b.entry.kind &&
        a.entry.detail === b.entry.detail &&
        a.entry.result === b.entry.result &&
        a.entry.ok === b.entry.ok &&
        a.entry.ack_ms === b.entry.ack_ms &&
        a.entry.decide_us === b.entry.decide_us &&
        a.entry.sign_us === b.entry.sign_us &&
        a.entry.m5_bps === b.entry.m5_bps &&
        a.entry.m5_usd === b.entry.m5_usd &&
        a.entry.m30_bps === b.entry.m30_bps &&
        a.entry.m30_usd === b.entry.m30_usd)),
);

/** Keys that stay with a line as new lines arrive (an index would shift every line by one). A row with a number of its own is keyed by it. */
function logKeys(log: ExecLog[]): string[] {
  const seen = new Map<string, number>();
  return log.map((entry) => {
    if (typeof entry.seq === "number") return `#${entry.seq}`;
    const base = `${entry.t_ms}|${entry.owner}|${entry.kind}|${entry.coin}|${entry.detail}`;
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    return n === 0 ? base : `${base}|${n}`;
  });
}

/** Rows drawn at first, and added each time the end of the list is scrolled into view: a thousand lines are not drawn at once. */
const LOG_CHUNK = 120;

/**
 * A table at least this wide gives ORDER / EVENT and RESULT a second line before a text is cut. From here on ORDER / EVENT is 210 px or more: an
 * order's own line ("BUY 0.19 @ 63.368 ($12.04)") still takes one line, and only a sentence takes two. In a narrower table every line would take
 * two and still be cut, in a panel that is short already: there a line stays one line, with its whole text in the tooltip and on a click.
 */
export const LOG_TWO_LINES_FROM_PX = 1240;

/**
 * The widths of the log's columns in px: Time, Engine, Action, Market, (DETAIL, RESULT: what is left), +5s, +30s, ws_recv, sign, ack. The EXCHANGE
 * header, the longest word of the row, does not break; 100 px fit an extension's source tag, ext:tv-strategy. ACTION holds a kind in capitals in the mono
 * face (6.6 px a letter at 11 px, 16 px of padding): 78 px read the longest kinds whole ("emergency", "simulated", nine letters); 66 cut "proposal" to "PROPOS...".
 */
const LOG_FIXED = [102, 100, 78, 84, 56, 56, 70, 60, 78];
/** The Time column is as wide as "12:34:56.789" is in the numbers font (12 characters and the cell's padding), not a number of pixels: 94 px held it in Cascadia Mono and cut its milliseconds in JetBrains Mono. LOG_FIXED[0] is the room the arithmetic below keeps for it. */
const LOG_TIME_WIDTH = "calc(12ch + 17px)";
const LOG_FIXED_TOTAL = LOG_FIXED.reduce((sum, w) => sum + w, 0);
/**
 * A table narrower than LOG_TWO_LINES_FROM_PX has no room for the four timing columns (the +5 s and +30 s markouts, Decide and Sign) and still
 * leaves ORDER / EVENT and RESULT a width a person can read (in a panel of the Clean workspace, 669 px, they were 60 and 90 px and the table
 * scrolled sideways). It keeps Time, Engine, Action, Market, the two texts and Ack; the wide table, a maximised panel and the pop-out have them all.
 * Its Engine and Ack columns are narrower than the wide table's, because ACTION is 78 px (so "PROPOSAL" and "EMERGENCY" read whole) and RESULT must keep 90 px beside
 * DETAIL's 110 in a Clean panel of 626 px (1280x720): ENGINE 92 px reads every engine's own name ("ladder#12", "iceberg#123", "earlier#123", 89 px at 11 characters; a
 * rule's or an extension's longer tag is cut, as it was at 100, with the whole tag in its tooltip), and ACK 70 px reads "12345 ms" (69 px; the ack is measured in ms and
 * a long one has its tooltip too).
 */
const LOG_FIXED_COMPACT = [102, 92, 78, 84, 70];
const LOG_FIXED_COMPACT_TOTAL = LOG_FIXED_COMPACT.reduce((sum, w) => sum + w, 0);

/**
 * DETAIL's width: a little over a third of what the other columns leave, so RESULT, the words the desk answers with, gets the larger part.
 * At 1920 px (a table about 1570 px wide) the longest answers of a live run read whole in one line (RESULT is about 570 px, DETAIL 335, where a
 * sentence of the desk takes its second line: LOG_TWO_LINES_FROM_PX); at 1280 px (about 930) RESULT is 170 px and a long text is cut, with its
 * whole text in the tooltip and a click on the line. RESULT never gets less than 90 px of what is left.
 */
export function logDetailWidth(tableWidth: number, longestResult = Infinity, compact = false): number {
  const free = Math.max(0, tableWidth - (compact ? LOG_FIXED_COMPACT_TOTAL : LOG_FIXED_TOTAL));
  // the compact table has no room to spare: the two texts share it about evenly (ORDER / EVENT carries a stop's limit price and reduce-only)
  if (compact) return Math.round(Math.max(110, Math.min(free * 0.5, free - 90)));
  // v1.2.1: while every answer on show is a short word ("filled", "taker", "resting") DETAIL takes the larger part instead, so the order's
  // own line ("BUY 31.2 @ 64.103") is not cut beside an empty RESULT. The first long answer gives RESULT its part back.
  const short = longestResult * LOG_CHAR_PX + LOG_CELL_PAD_PX <= free * 0.37;
  return Math.round(Math.max(60, Math.min(free * (short ? 0.63 : 0.37), free - 90)));
}
/** A character of the log's text and the padding of its cell, px: what "the answer fits" is judged by. */
const LOG_CHAR_PX = 6.7;
const LOG_CELL_PAD_PX = 18;

/**
 * The strip above the log: which lines show (ORDERS AND FILLS or EVERYTHING, src/logView.ts) and, while the view leaves lines out, how many: the note is
 * the way to all of them, so a log that shows only the orders is never taken for a desk that has nothing to say.
 */
function LogViewBar(props: { view: LogView; hidden: number }) {
  return (
    <div className="flex min-h-[32px] items-center gap-2 border-b border-line/60 px-2 py-1" data-log-view-bar data-log-view={props.view}>
      <span className="label">Show</span>
      <Segmented<LogView>
        className="seg-group-sm !w-[268px]"
        label="Lines of the log"
        value={props.view}
        onChange={setLogView}
        options={[
          { value: "orders", label: "Orders and fills", title: "What was sent to the exchange and what became of it: places, modifies, cancels, closes, stops, fills, and every line that failed or was refused. The desk's own notes are one click away." },
          { value: "all", label: "Everything", title: "Every line of the log: the orders and fills, and the engines' and guards' notes, the connection and market list reads, funding and the proposals' lines" },
        ]}
      />
      {props.view === "orders" && props.hidden > 0 && (
        <button
          type="button"
          className="target-sm min-w-0 truncate rounded-ctl text-read font-semibold text-fg-dim underline decoration-ink-600 underline-offset-2 hover:text-fg-strong"
          data-log-hidden={props.hidden}
          title="The log also holds the engines' and guards' notes, the connection and market list reads, funding and the proposals' lines: this shows them all"
          onClick={() => setLogView("all")}
        >
          {hiddenNote(props.hidden)}
        </button>
      )}
    </div>
  );
}

export function ExecutionLog() {
  // up to 1000 rows by their numbers (src/execLogStore.ts); the last push of a core that numbers none
  const everything = useExecLog();
  // the view: orders and fills (a fresh folder's), or everything (src/logView.ts); a failed or refused line and an emergency line are never left out
  const view = useLogView();
  const { shown: log, hidden } = useMemo(() => splitLog(everything, view), [everything, view]);
  const [shown, setShown] = useState(LOG_CHUNK);
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set());
  const more = useRef<HTMLDivElement>(null);
  const [tableRef, tableWidth] = useWidth<HTMLTableElement>(900);
  // the tab is on screen: the page reads the whole log once
  useEffect(() => wantExecLog(), []);
  const toggle = useCallback(
    (key: string) =>
      setOpen((before) => {
        const next = new Set(before);
        if (!next.delete(key)) next.add(key);
        return next;
      }),
    [],
  );
  // the next chunk when the end of the list comes into view (the observer fires at once if it is still in view: a tall panel fills up)
  useEffect(() => {
    const end = more.current;
    if (!end || shown >= log.length) return;
    const observer = new IntersectionObserver((entries) => entries.some((entry) => entry.isIntersecting) && setShown((n) => n + LOG_CHUNK), { rootMargin: "240px" });
    observer.observe(end);
    return () => observer.disconnect();
  }, [shown, log.length]);
  if (everything.length === 0) {
    return <EmptyState name="log" title="No activity yet" hint="Every order, fill and cancel appears here with its timing. A fill adds its markout: how the price moved 5 s and 30 s after." />;
  }
  if (log.length === 0) {
    return (
      <>
        <LogViewBar view={view} hidden={hidden} />
        <EmptyState name="log-orders" title="No orders or fills yet" hint="Every order, fill and cancel appears here with its timing. The desk's own notes are hidden: show all to read them." />
      </>
    );
  }
  const drawn = log.length > shown ? log.slice(0, shown) : log;
  const compact = tableWidth < LOG_TWO_LINES_FROM_PX;
  const keys = logKeys(drawn);
  // of the whole log, not of the lines drawn: the columns do not move as older lines are scrolled in
  const longestResult = everything.reduce((most, entry) => Math.max(most, entry.result.length), 0);
  return (
    <>
      <LogViewBar view={view} hidden={hidden} />
      <table ref={tableRef} className="tbl-fixed" data-exec-log={log.length}>
        {/* DETAIL and RESULT share what is left: RESULT, the words the desk answers with, gets the larger part (see logDetailWidth), so the
            longest answers read whole in one line at 1920 px, where a text that needs it takes a second line; a narrow window cuts a long text at
            one line, with the whole text in the tooltip */}
        <colgroup>
          {(compact ? LOG_FIXED_COMPACT : LOG_FIXED).slice(0, 4).map((w, i) => (i === 0 ? <col key={i} className="font-mono text-read" style={{ width: LOG_TIME_WIDTH }} /> : <col key={i} style={{ width: w }} />))}
          <col style={{ width: logDetailWidth(tableWidth, longestResult, compact) }} />
          <col />
          {(compact ? LOG_FIXED_COMPACT.slice(4) : LOG_FIXED.slice(4)).map((w, i) => (
            <col key={i} style={{ width: w }} />
          ))}
        </colgroup>
        <thead>
          <tr>
            <th className="th">Time</th>
            <th className="th" title={LOG_ENGINE_TIP}>
              Engine
            </th>
            <th className="th" title={LOG_ACTION_TIP}>
              Action
            </th>
            <th className="th">Market</th>
            <th className="th" title={LOG_DETAIL_TIP}>
              Order / event
            </th>
            <th className="th" title="What the exchange or the desk answered. A click on a line shows the whole text.">
              Result
            </th>
            {!compact && (
              <>
                <th className="th text-right" title={MARKOUT_HINT}>
                  +5s
                </th>
                <th className="th text-right" title={MARKOUT_HINT}>
                  +30s
                </th>
                <th className="th text-right" title={LOG_DECIDE_TIP}>
                  Decide
                </th>
                <th className="th text-right" title={LOG_SIGN_TIP}>
                  Sign
                </th>
              </>
            )}
            <th className="th text-right" title={compact ? "Request sent to the exchange acknowledged. This narrow table leaves out the +5 s and +30 s markouts and the Decide and Sign times: a wider panel shows them." : "Request sent to the exchange acknowledged."}>
              Ack
            </th>
          </tr>
        </thead>
        <tbody>
          {drawn.map((entry, index) => (
            <LogRow key={keys[index]} rowKey={keys[index]} entry={entry} open={open.has(keys[index])} twoLines={tableWidth >= LOG_TWO_LINES_FROM_PX} compact={compact} onToggle={toggle} />
          ))}
        </tbody>
      </table>
      {log.length > drawn.length && (
        <div ref={more} data-log-more className="px-2 py-1.5 text-center text-read text-fg-faint">
          {drawn.length} of {log.length} lines. Scroll for older ones.
        </div>
      )}
    </>
  );
}

/**
 * The room the Positions bulk buttons take in the tab row (px, the four buttons with their verbs): they stand in the row only where the row holds
 * every tab beside them; where it does not they are a line of their own. Measured against the tabs as they are, not against a window width: a
 * twelfth tab (PROPOSALS) moved the width from which they fit, and a strip that changes with the tab is what this rule exists to prevent.
 */
const BULK_BAR_PX = 340;

/** The panels of the bottom panel that open alone in a window of their own. */
const POPPABLE: Partial<Record<BottomTab, PopRequest["panel"]>> = { log: "log", orders: "orders", positions: "positions", alerts: "alerts" };

/**
 * The tabs that did not fit the strip: one button, "More 3", and a menu of them with their counts. The
 * menu opens upward from the button (the panel is at the bottom of the window) and is fixed to the
 * window: inside the panel its box would clip it.
 */
function MoreTabs(props: { hidden: MoreRow[]; onPick: (id: BottomTab) => void; buttonRef: RefObject<HTMLButtonElement> }) {
  const [at, setAt] = useState<{ left: number; bottom: number } | null>(null);
  const menu = useRef<HTMLDivElement>(null);
  const { buttonRef } = props;
  useEffect(() => {
    if (!at) return;
    const close = () => setAt(null);
    const outside = (event: MouseEvent) => {
      const target = event.target as Node;
      if (!menu.current?.contains(target) && !buttonRef.current?.contains(target)) close();
    };
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      close();
      buttonRef.current?.focus();
    };
    window.addEventListener("mousedown", outside, true);
    window.addEventListener("keydown", key, true);
    window.addEventListener("resize", close);
    window.addEventListener("blur", close);
    menu.current?.querySelector<HTMLElement>("[data-more-item]")?.focus();
    return () => {
      window.removeEventListener("mousedown", outside, true);
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("resize", close);
      window.removeEventListener("blur", close);
    };
  }, [at, buttonRef]);
  const open = () => {
    const box = buttonRef.current?.getBoundingClientRect();
    if (box) setAt({ left: Math.max(4, Math.min(box.left, window.innerWidth - 204)), bottom: window.innerHeight - box.top + 4 });
  };
  return (
    <>
      {/* shown by the strip's measuring (BottomPanel) only while some tab does not fit */}
      <button
        ref={buttonRef}
        type="button"
        data-bottom-more
        aria-haspopup="menu"
        aria-expanded={at !== null}
        title={moreTitle(props.hidden)}
        // a width of its own, whatever the count in it: the strip is measured before the count is known
        className={cx("tab min-w-[78px] shrink-0 whitespace-nowrap py-1.5 text-center max-[1400px]:px-1.5 max-[1400px]:tracking-[0.04em]", at !== null && "tab-on")}
        style={{ display: "none" }}
        onClick={() => (at ? setAt(null) : open())}
      >
        {moreLabel(props.hidden)} <span aria-hidden="true">▾</span>
      </button>
      {at &&
        createPortal(
          <div ref={menu} data-overlay data-bottom-more-menu role="menu" aria-label="More tabs" className="fixed z-[60] w-[208px] rounded-ctl border border-line-strong bg-elevated py-1 shadow-[0_12px_32px_rgba(var(--k-shadow),0.55)]" style={{ left: at.left, bottom: at.bottom }}>
            {props.hidden.map((row) => (
              <button
                key={row.id}
                type="button"
                role="menuitem"
                data-more-item={row.id}
                title={`${moreRowText(row)}: ${row.hint}`}
                className="flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left font-sans text-read font-semibold uppercase tracking-[0.08em] text-fg-dim hover:bg-ink-700 hover:text-fg-strong focus-visible:bg-ink-700 focus-visible:text-fg-strong"
                onClick={() => {
                  setAt(null);
                  props.onPick(row.id as BottomTab);
                }}
              >
                <span>{row.label}</span>
                {row.count !== null && <span className="num text-read font-normal text-fg-dim">{row.count}</span>}
              </button>
            ))}
          </div>,
          document.body,
        )}
    </>
  );
}

/**
 * The bottom panel of the fixed page, and the panel of the workspace that holds its tabs: with `only`
 * it offers just those tabs (a tab the page chose that is not among them shows the first one) and with
 * `fill` it takes the room it is given instead of its own height.
 */
export function BottomPanel(props: { only?: readonly BottomTab[]; fill?: boolean }) {
  const labs = useLabs();
  // News is a Labs tab and SCRIPTS is the L2 Replay Lab alone while the switch is off (src/labs.ts): a tab the page chose that is hidden shows the log
  const chosen0 = effectiveBottomTab(useBottomTab(), labs);
  // with one saved wallet there is nothing to mirror onto: the DESKS tab is not offered at all (a layout or a saved choice that names it shows the log)
  const multi = useStore((s) => multiAccountVisible(s.hello?.accounts, s.desks));
  // a saved choice of the PROPOSALS tab on a core that has none shows the log, as the DESKS tab does
  const proposalsHere = useStore((s) => proposalsTabOffered(s.state?.proposals));
  const chosen: BottomTab = (chosen0 === "desks" && !multi) || (chosen0 === "proposals" && !proposalsHere) ? "log" : chosen0;
  const only = props.only && !multi ? props.only.filter((id) => id !== "desks") : props.only;
  const tab: BottomTab = only && !only.includes(chosen) ? only[0] : chosen;
  // the editor, the backtest and the strategies, and the matrix of rules with its log, need the room: those tabs are always the taller panel
  const tallPref = bottomHeightPref.use() === "tall";
  const tall = tallPref || tab === "scripts" || tab === "rules";
  // a panel of the workspace has its own pop-out and its own height
  const poppable = props.fill ? undefined : POPPABLE[tab];
  const orders = useStore((s) => s.state?.orders.length) ?? 0;
  const positions = useStore((s) => s.state?.positions.filter((p) => Number(p.szi) !== 0).length) ?? 0;
  // the rows the table shows, not the orders sent this session
  const logRows = useExecLogCount();
  const waitingAlerts = useStore((s) => countWaiting(s.state?.price_alerts));
  const desks = useStore((s) => deskCount(s.desks));
  const rules = useStore((s) => s.rules?.rules.length) ?? 0;
  const news = useStore((s) => s.state?.news?.items.length) ?? 0;
  // the PROPOSALS tab is offered while the core has a proposal queue (src/bottomTabs.ts); its count is what waits for a decision
  const proposalsOffered = useStore((s) => proposalsTabOffered(s.state?.proposals));
  const proposalsWaiting = usePendingCount();
  useReverseToasts();
  // the tabs in their order, each with the count it carries (null: none)
  const allTabs: { id: BottomTab; label: string; count: number | null; hint: string }[] = [
    { id: "log", label: "Execution log", count: logRows, hint: "Every order action and fill of this session, with its timing." },
    { id: "orders", label: "Open orders", count: orders, hint: "The orders resting now, and where each one lives: on the exchange or in KERF." },
    { id: "positions", label: "Positions", count: positions, hint: "Open positions with their stops, protection and risk, and the bulk close buttons." },
    { id: "proposals", label: PROPOSALS_TAB.label, count: proposalsWaiting, hint: PROPOSALS_TAB.hint },
    { id: "basket", label: "Basket", count: null, hint: "Several markets in one order, sized together." },
    { id: "stress", label: "Stress test", count: null, hint: "What the open positions lose if every mark moves at once." },
    { id: "analytics", label: "Analytics", count: null, hint: "The journal's results: P&L, drawdown and execution quality." },
    { id: "desks", label: "Desks", count: desks > 0 ? desks : null, hint: "The accounts that run a desk in the background, and copy trading." },
    { id: "alerts", label: "Alerts", count: waitingAlerts, hint: "Price alerts that are waiting, and the ones that fired." },
    { id: "scripts", label: scriptsTabLabel(labs), count: null, hint: scriptsTabHint(labs) },
    { id: "rules", label: "Rules", count: rules > 0 ? rules : null, hint: "No-code rules: triggers on the order flow, news and positions, and what they do." },
    { id: "news", label: "News", count: news > 0 ? news : null, hint: "Headlines posted to the desk's webhook, with a Buy and a Sell button on each." },
  ];
  const offered = (multi ? allTabs : allTabs.filter((t) => t.id !== "desks")).filter((t) => labs || !isLabsBottomTab(t.id)).filter((t) => t.id !== "proposals" || proposalsOffered);
  const tabs = only ? offered.filter((t) => only.includes(t.id)) : offered;
  const countsKey = tabs.map((t) => t.count ?? "-").join(",");
  // the strip shows the tabs that fit and the chosen one; the rest are in the More menu (src/bottomTabs.ts)
  const row = useRef<HTMLDivElement>(null);
  const strip = useRef<HTMLDivElement>(null);
  const more = useRef<HTMLButtonElement>(null);
  const [hiddenIds, setHiddenIds] = useState<string[]>([]);
  // v1.2.1: the Positions bulk buttons stand in the tab row only where the row holds them and every tab. In a narrower
  // row they used to push half the tabs into the More menu the moment Positions was chosen: there they are a line of their own under the
  // strip, so the strip is the same on every tab.
  const [bulkInRow, setBulkInRow] = useState(true);
  // the widest the controls at the right end have been at this width of the row (Pop out and Taller come and go with the tab)
  const controlsRoom = useRef({ inner: 0, px: 0 });
  useLayoutEffect(() => {
    const bar = row.current;
    const list = strip.current;
    const button = more.current;
    if (!bar || !list || !button) return;
    const fit = () => {
      const buttons = [...list.querySelectorAll<HTMLElement>("[data-tab]")];
      // measured with every tab shown: the width a tab needs does not depend on what the row did before. In fractions of a pixel: whole pixels
      // (offsetWidth) round each tab, and nine or ten rounded tabs add up to a pixel or two the strip does not have (the last button was cut)
      for (const el of buttons) el.style.display = "";
      button.style.display = "";
      const moreWidth = button.getBoundingClientRect().width;
      button.style.display = "none";
      const style = getComputedStyle(bar);
      const inner = bar.getBoundingClientRect().width - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
      const others = [...bar.children].filter((child) => child !== list).reduce((sum, child) => sum + (child as HTMLElement).getBoundingClientRect().width, 0);
      const available = inner - others;
      // the words of the font in use may need more than the strip has: the tabs tighten (data-tight 1, then 2: index.css) before one falls into More
      const slotsAt = (level: number) => {
        if (level === 0) list.removeAttribute("data-tight");
        else list.dataset.tight = String(level);
        return buttons.map((el) => ({ id: el.dataset.tab as string, width: el.getBoundingClientRect().width }));
      };
      let slots = slotsAt(0);
      // the bulk buttons stand in the row when every tab fits beside them at its full width (the controls at the right end are always there; the
      // bulk buttons are counted by this rule, so what it decides does not depend on whether they are drawn yet)
      const controls = (bar.lastElementChild as HTMLElement).getBoundingClientRect().width;
      setBulkInRow(inner - controls >= slots.reduce((sum, slot) => sum + slot.width, 0) + BULK_BAR_PX);
      // how tight the tabs are must not depend on the tab that is chosen (the strip would breathe as tabs are chosen): the level is taken against the
      // room the row has with its widest set of controls, and only which tabs go behind More follows the room there is now
      const kept = controlsRoom.current;
      if (Math.abs(kept.inner - inner) > 0.5) controlsRoom.current = { inner, px: 0 };
      controlsRoom.current.px = Math.max(controlsRoom.current.px, controls);
      const steady = inner - (others - controls) - controlsRoom.current.px;
      for (let level = 1; level <= 2 && slots.reduce((sum, slot) => sum + slot.width, 0) > steady; level += 1) slots = slotsAt(level);
      const shown = new Set(fitTabs(slots, tab, available, moreWidth));
      for (const el of buttons) el.style.display = shown.has(el.dataset.tab as string) ? "" : "none";
      button.style.display = shown.size < buttons.length ? "" : "none";
      const hidden = buttons.map((el) => el.dataset.tab as string).filter((id) => !shown.has(id));
      setHiddenIds((before) => (before.join() === hidden.join() ? before : hidden));
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(bar);
    // a theme that sets another font or size writes it on the page's root: the tabs change width, the row does not
    const themed = new MutationObserver(fit);
    themed.observe(document.documentElement, { attributes: true, attributeFilter: ["style"] });
    return () => {
      observer.disconnect();
      themed.disconnect();
    };
  }, [tab, countsKey, poppable, tall, bulkInRow]);
  const hidden: MoreRow[] = tabs.filter((t) => hiddenIds.includes(t.id)).map((t) => ({ id: t.id, label: t.label, count: t.count, hint: t.hint }));
  const tabButton = (t: (typeof tabs)[number]) => (
    // twelve tabs and the Positions bulk buttons share the row: below 1400 px the tabs sit closer together, and the ones that still do not fit are in the More menu
    <button key={t.id} type="button" role="tab" data-tab={t.id} title={t.hint} aria-selected={tab === t.id} className={cx("tab shrink-0 whitespace-nowrap py-1.5 max-[1400px]:px-1.5 max-[1400px]:tracking-[0.04em] max-[1300px]:px-1", tab === t.id && "tab-on")} onClick={() => setBottomTab(t.id)}>
      {t.label}
      {t.count !== null && (
        <>
          {" "}
          {/* a quiet badge of a width of its own, so a count that grows never moves the tabs next to it (the log's holds four digits) */}
          <span className={cx("num inline-block rounded-[3px] bg-ink-900 px-px text-center text-read font-normal normal-case leading-[14px] tracking-normal", t.id === "log" ? "min-w-[28px]" : "min-w-[16px]", tab === t.id ? "text-fg" : t.count > 0 ? "text-fg-dim" : "text-fg-faint")} data-tab-count>
            {t.count}
          </span>
        </>
      )}
    </button>
  );
  return (
    // shorter on a short window, so the workspace above keeps room for its rows
    <section className={cx("panel flex flex-col", props.fill ? "h-full min-h-0" : tall ? "shrink-0 h-[clamp(260px,46vh,440px)]" : "min-h-[150px] shrink grow-0 basis-[clamp(150px,30vh,208px)]")} data-bottom-panel={props.fill ? "panel" : tall ? "tall" : "standard"} data-toast-keepout>
      <div ref={row} className="flex shrink-0 items-stretch rounded-t-[5px] border-b border-line bg-ink-800 px-1" role="tablist">
        <div ref={strip} className="flex min-w-0 items-stretch overflow-hidden" data-bottom-tabs>
          {tabs.map(tabButton)}
          <MoreTabs hidden={hidden} onPick={setBottomTab} buttonRef={more} />
        </div>
        {tab === "positions" && bulkInRow && <BulkBar positions={positions} />}
        {/* a width of its own while the strip is measured: with every tab drawn the row overflows, and a control that may shrink would hand the tabs room it needs */}
        <div className={cx("flex shrink-0 items-center gap-1 pr-1", !(tab === "positions" && bulkInRow) && "ml-auto")}>
          {poppable && <PopButton request={{ panel: poppable }} className="btn-ghost" title={`Pop out the ${tab === "log" ? "execution log" : tab === "orders" ? "open orders" : tab === "alerts" ? "price alerts" : "positions"} in a window of its own`} />}
          {!props.fill && tab !== "scripts" && tab !== "rules" && (
            <button
              type="button"
              className="btn btn-sm btn-ghost px-1.5 text-read"
              aria-pressed={tall}
              title={tall ? "Shrink the bottom panel to its usual height." : "Make the bottom panel taller."}
              onClick={() => bottomHeightPref.set(tall ? "standard" : "tall")}
            >
              {tall ? "Shorter" : "Taller"}
            </button>
          )}
        </div>
      </div>
      {/* an exit a network stall cut short is said on every tab, with its two buttons: the positions tab carries the banner itself */}
      {tab !== "positions" && <StuckExitBanner />}
      {/* the bulk buttons of a narrow row: a line of their own, and only while there is a position to act on */}
      {tab === "positions" && !bulkInRow && positions > 0 && (
        <div className="flex shrink-0 items-center gap-2 border-b border-line/60 px-2 py-0.5" data-bulk-line>
          <span className="label">All positions</span>
          <BulkBar positions={positions} line />
        </div>
      )}
      {/* the one scroller of the tabs: a table wider than the panel fades at the side that has more of it (ScrollFade.tsx) */}
      <ScrollFadeBox className="min-h-0 flex-1 overflow-auto rounded-b-[5px]" data-bottom-body>
        {tab === "log" && <ExecutionLog />}
        {tab === "orders" && <Orders />}
        {tab === "positions" && <Positions />}
        {tab === "basket" && <BasketPanel />}
        {tab === "stress" && <StressPanel />}
        {tab === "analytics" && <AnalyticsTab />}
        {tab === "desks" && <DesksPanel />}
        {tab === "alerts" && <AlertsTab />}
        {tab === "scripts" && (labs ? <ScriptsTab /> : <ReplayLabPage />)}
        {tab === "rules" && <RulesTab />}
        {tab === "news" && labs && <NewsTab />}
        {tab === "proposals" && <ProposalsTab />}
      </ScrollFadeBox>
      <PositionDialogs />
    </section>
  );
}
