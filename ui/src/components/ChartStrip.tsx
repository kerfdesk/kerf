// The controls of a chart in a panel of the workspace: ONE row above the candles that never wraps (the market, the
// timeframes, the Indicators menu, the Draw menu, the Tools button), and the chart's tools themselves, which open over the top
// of the chart when the Tools button is pressed and go away again (src/chartStrip.ts). Nothing else stands above the candles,
// so the chart keeps its room. The fixed page keeps its own header and tool rows (components/ChartDock.tsx).

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal, flushSync } from "react-dom";
import { analysisToolCell } from "../analysisState";
import { ANALYSIS_TOOLS } from "../analysis";
import { INDICATORS, STUDIES } from "../chart";
import { STRIP_PX, stripPlan, toolsPlace } from "../chartStrip";
import { candleIntervalPref } from "../deskPrefs";
import { DRAWING_KINDS, type DrawingKind } from "../drawings";
import { cx } from "../format";
import { useBindings } from "../hotkeyBindings";
import { intervalOptions } from "../keyTitles";
import { MarketText } from "./MarketText";
import { TimeframeSeg, TOOL_HINT, toggleIndicator, toggleStudy, toolCell, useChartCount, useIndicators, useStudies } from "./ChartDock";
import { useOpenFocus } from "./popFocus";
import { Caret, MENU_CAPTION, MENU_PANEL, MENU_ROW, menuKey, useMenuFocus } from "./workspace/menuKit";

/** A button of the row that opens a short menu under itself; the menu closes on a click outside it and on Esc. */
function StripMenu(props: { label: ReactNode; title: string; name: string; /** the button is lit: a choice of the menu is on */ lit?: boolean; width?: number; children: (close: () => void) => ReactNode }) {
  const [open, setOpen] = useState(false);
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const [menu, setMenu] = useState<HTMLDivElement | null>(null);
  const [at, setAt] = useState<{ left: number; top: number } | null>(null);
  const close = useCallback(() => setOpen(false), []);

  // under its button, inside the window
  useLayoutEffect(() => {
    if (!open) return;
    const box = anchor?.getBoundingClientRect();
    const own = menu?.getBoundingClientRect();
    if (!box) return;
    setAt({ left: Math.max(4, Math.min(box.left, window.innerWidth - (own?.width ?? props.width ?? 200) - 4)), top: Math.max(4, Math.min(box.bottom + 4, window.innerHeight - (own?.height ?? 0) - 4)) });
  }, [open, anchor, menu, props.width]);
  useMenuFocus(open ? menu : null, anchor);

  useEffect(() => {
    if (!open) return;
    const outside = (event: MouseEvent) => {
      const target = event.target as Node;
      if (!menu?.contains(target) && !anchor?.contains(target)) close();
    };
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      close();
    };
    window.addEventListener("mousedown", outside, true);
    window.addEventListener("keydown", key, true);
    window.addEventListener("blur", close);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("mousedown", outside, true);
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("blur", close);
      window.removeEventListener("resize", close);
    };
  }, [open, anchor, menu, close]);

  return (
    <>
      <button
        ref={setAnchor}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        title={props.title}
        data-strip-menu={props.name}
        className={cx("btn btn-sm shrink-0 whitespace-nowrap px-1.5 text-read", (open || props.lit) && "btn-strong")}
        onClick={() => setOpen((was) => !was)}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" && !open) {
            event.preventDefault();
            setOpen(true);
          }
        }}
      >
        {props.label}
        <Caret />
      </button>
      {open &&
        createPortal(
          <div
            ref={setMenu}
            data-overlay
            data-strip-menu-list={props.name}
            role="menu"
            aria-label={props.title}
            className={cx("pop-in fixed z-[60] py-1", MENU_PANEL)}
            style={{ left: at?.left ?? -9999, top: at?.top ?? -9999, minWidth: props.width ?? 168 }}
            onKeyDown={(event) => menuKey(menu, event)}
          >
            {props.children(close)}
          </div>,
          document.body,
        )}
    </>
  );
}

/** A row of a menu: a mark that says whether it is on, and its name. */
function MenuRow(props: { on: boolean; label: ReactNode; title?: string; onClick: () => void; radio?: boolean; data?: Record<string, string> }) {
  return (
    <button type="button" role={props.radio ? "menuitemradio" : "menuitemcheckbox"} aria-checked={props.on} title={props.title} className={MENU_ROW} onClick={props.onClick} {...props.data}>
      <span className={cx("num inline-block w-3 shrink-0 text-center", props.on ? "text-accent" : "text-ink-500")} aria-hidden="true">
        {props.on ? "✓" : "·"}
      </span>
      <span className="min-w-0 flex-1">{props.label}</span>
    </button>
  );
}

/** The timeframes as one menu, named by the one on show. */
function TimeframeMenu() {
  const interval = candleIntervalPref.use();
  const bindings = useBindings();
  const options = intervalOptions(bindings);
  return (
    <StripMenu name="timeframe" label={<span className="num">{options.find((option) => option.value === interval)?.label ?? interval}</span>} title="The timeframe of the chart">
      {(close) =>
        options.map((option) => (
          <MenuRow
            key={option.value}
            radio
            on={option.value === interval}
            label={option.label}
            title={option.title}
            onClick={() => {
              candleIntervalPref.set(option.value);
              close();
            }}
          />
        ))
      }
    </StripMenu>
  );
}

/** The indicator lines and the studies as one menu; its name says how many are on. */
function IndicatorMenu() {
  const lines = useIndicators();
  const studies = useStudies();
  const on = INDICATORS.filter((item) => lines[item.id]).length + STUDIES.filter((item) => studies[item.id]).length;
  return (
    <StripMenu name="indicators" lit={on > 0} label={<>Indicators{on > 0 ? <span className="num text-fg-dim"> {on}</span> : null}</>} title="Indicator lines and studies: VWAP, EMA, SMA, Bollinger Bands, RSI">
      {() => (
        <>
          {INDICATORS.map((item) => (
            <MenuRow key={item.id} on={lines[item.id]} label={item.label} title={item.title} onClick={() => toggleIndicator(item.id)} />
          ))}
          {STUDIES.map((item) => (
            <MenuRow key={item.id} on={studies[item.id]} label={item.label} title={item.title} onClick={() => toggleStudy(item.id)} />
          ))}
        </>
      )}
    </StripMenu>
  );
}

/** Every drawing tool of the chart, in the groups of the Draw menu. `tool` is an analysis tool (it places an indicator, not a drawing). */
const DRAW_GROUPS: readonly { caption: string; items: readonly { kind?: DrawingKind; tool?: "avwap" | "frvp"; name: string }[] }[] = [
  {
    caption: "Lines",
    items: [
      { kind: "hline", name: "Horizontal line / ray" },
      { kind: "trend", name: "Trendline" },
      { kind: "channel", name: "Parallel channel" },
    ],
  },
  {
    caption: "Shapes",
    items: [
      { kind: "rect", name: "Zone" },
      { kind: "measure", name: "Measure" },
      { kind: "note", name: "Note" },
    ],
  },
  {
    caption: "Fibonacci",
    items: [
      { kind: "fib", name: "Fib retracement" },
      { kind: "fibext", name: "Fib extension" },
    ],
  },
  {
    caption: "Risk and reward",
    items: [
      { kind: "long", name: "Long R:R box" },
      { kind: "short", name: "Short R:R box" },
    ],
  },
  {
    caption: "Volume",
    items: [
      { tool: "avwap", name: "Anchored VWAP" },
      { tool: "frvp", name: "Fixed range volume profile" },
    ],
  },
];

/** What each drawing tool is called in the Draw menu and in the hint beside it. */
const DRAW_NAME: Partial<Record<DrawingKind, string>> = Object.fromEntries(DRAW_GROUPS.flatMap((group) => group.items.flatMap((item) => (item.kind ? [[item.kind, item.name]] : []))));

/** The Draw menu: every drawing tool of the chart. A choice arms the tool for the next click on the chart (a second pick, or Esc, lets go of it). */
function DrawMenu() {
  const tool = toolCell.use();
  const analysis = analysisToolCell.use();
  const armed = tool !== null || analysis !== null;
  return (
    <span className="relative inline-flex shrink-0" data-chart-draw-wrap>
      <StripMenu name="draw" lit={armed} width={212} label={<span data-chart-draw-label>Draw</span>} title="Draw on the chart: lines, zones, Fibonacci, R:R boxes, an anchored VWAP and a volume profile. Esc lets go of the tool; select a drawing and press Delete.">
        {(close) => (
          <>
            {DRAW_GROUPS.map((group, index) => (
              <div key={group.caption} className={cx(index > 0 && "mt-0.5 border-t border-line")}>
                <div className={MENU_CAPTION}>{group.caption}</div>
                {group.items.map((item) => {
                  if (item.kind) {
                    const kind = item.kind;
                    const info = DRAWING_KINDS.find((one) => one.kind === kind);
                    const on = tool === kind;
                    return (
                      <MenuRow
                        key={kind}
                        on={on}
                        label={item.name}
                        title={info?.title}
                        data={{ "data-draw-tool": kind }}
                        onClick={() => {
                          analysisToolCell.set(null);
                          toolCell.set(on ? null : kind);
                          close();
                        }}
                      />
                    );
                  }
                  const which = item.tool as "avwap" | "frvp";
                  const info = ANALYSIS_TOOLS.find((one) => one.tool === which);
                  const on = analysis === which;
                  return (
                    <MenuRow
                      key={which}
                      on={on}
                      label={item.name}
                      title={info?.title}
                      data={{ "data-analysis-tool": which }}
                      onClick={() => {
                        toolCell.set(null);
                        analysisToolCell.set(on ? null : which);
                        close();
                      }}
                    />
                  );
                })}
              </div>
            ))}
          </>
        )}
      </StripMenu>
    </span>
  );
}

/** What the tool that is armed waits for, said in the row beside the Draw button. */
function ArmedHint() {
  const tool = toolCell.use();
  const analysis = analysisToolCell.use();
  const drawing = tool ? DRAWING_KINDS.find((item) => item.kind === tool) : undefined;
  const study = analysis ? ANALYSIS_TOOLS.find((item) => item.tool === analysis) : undefined;
  const text = drawing && tool ? `${DRAW_NAME[tool] ?? drawing.label}: ${TOOL_HINT[tool]}` : study ? `${study.label}: ${study.hint}` : "";
  if (!text) return <span className="min-w-0 flex-1" />;
  return (
    <span className="min-w-0 flex-1 truncate text-read text-fg-dim" title={`${text} (Esc lets go of the tool)`} data-strip-armed>
      {text}
    </span>
  );
}

/**
 * The width and the height of a panel's box, kept up to date before a frame is painted: a row planned for the width the
 * panel had a moment ago would be cut for as long as the page took to draw it again, and a panel that changes size
 * (a divider, a panel added beside it) is exactly when the row has to change.
 */
function useBox(fallback: { w: number; h: number }): [(element: HTMLDivElement | null) => void, { w: number; h: number }] {
  const [box, setBox] = useState(fallback);
  const observer = useRef<ResizeObserver | null>(null);
  const ref = useCallback((element: HTMLDivElement | null) => {
    observer.current?.disconnect();
    observer.current = null;
    if (!element) return;
    const read = (was: { w: number; h: number }) => (was.w === element.clientWidth && was.h === element.clientHeight ? was : { w: element.clientWidth, h: element.clientHeight });
    const next = new ResizeObserver(() => flushSync(() => setBox(read)));
    next.observe(element);
    observer.current = next;
    setBox(read);
  }, []);
  return [ref, box];
}

export interface ChartToolsState {
  /** where the tools are now */
  place: "over" | "closed";
  /** a press of the Tools button */
  press(): void;
  /** lets go of the tools */
  dismiss(): void;
  /** the panel's box, measured for the row's plan */
  measure(element: HTMLDivElement | null): void;
  width: number;
  /** the Tools button, which the keyboard goes back to when the tools close */
  anchor: HTMLButtonElement | null;
  setAnchor(element: HTMLButtonElement | null): void;
}

/** The Tools button of a chart panel and what it opens. */
export function useChartTools(): ChartToolsState {
  const [measure, { w: width }] = useBox({ w: 600, h: 400 });
  const [opened, setOpened] = useState(false);
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const dismiss = useCallback(() => setOpened(false), []);
  const press = useCallback(() => setOpened((was) => !was), []);
  return { place: toolsPlace(opened), press, dismiss, measure, width, anchor, setAnchor };
}

/** The one row above the chart of a workspace panel. */
export function ChartStrip(props: { name: string; single: boolean; tools: ChartToolsState }) {
  const interval = candleIntervalPref.use();
  const charts = useChartCount();
  const timeframes = props.single || charts === 1;
  const plan = stripPlan(props.tools.width, timeframes);
  const shown = props.tools.place !== "closed";
  return (
    <div className="flex shrink-0 items-center gap-2 overflow-x-auto overflow-y-hidden border-b border-line px-2 [&::-webkit-scrollbar]:hidden" style={{ height: STRIP_PX, scrollbarWidth: "none" }} data-chart-strip data-chart-toolbar data-strip-plan={plan.timeframes}>
      {props.name ? (
        <MarketText name={props.name} className="num max-w-[88px] shrink-0 text-read font-semibold text-fg-strong" title={`${props.name}: the chart follows the selected market`} />
      ) : (
        <span className="num shrink-0 text-read font-semibold text-fg-strong" title="no market: the chart follows the selected market">
          —
        </span>
      )}
      {timeframes && (plan.timeframes === "seg" ? <TimeframeSeg value={interval} onChange={candleIntervalPref.set} /> : <TimeframeMenu />)}
      <IndicatorMenu />
      <DrawMenu />
      <ArmedHint />
      <button
        ref={props.tools.setAnchor}
        type="button"
        className={cx("btn btn-sm shrink-0 whitespace-nowrap px-1.5 text-read", shown && "btn-strong")}
        aria-pressed={shown}
        aria-expanded={shown}
        aria-haspopup="dialog"
        data-chart-tools-toggle
        data-tools-place={props.tools.place}
        title={shown ? "Close the chart's tools" : "The chart's tools: overlays, panes, flow views, studies, replay, the number of charts"}
        onClick={props.tools.press}
      >
        Tools
        <Caret />
      </button>
    </div>
  );
}

/** The buttons of the tools that the arrow keys move between. */
const TOOL_KEYS = ["ArrowDown", "ArrowRight", "ArrowUp", "ArrowLeft"];

/**
 * The chart's tools opened over the top of the chart, under the row: gone again on Esc, on a press on the chart and
 * after a choice that needs the chart next (a tool to place, a replay to start). The arrows move from button to button.
 */
export function ToolsOver(props: { onClose: () => void; anchor?: HTMLElement | null; children: ReactNode }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const { onClose, anchor } = props;
  const tool = toolCell.use();
  const analysis = analysisToolCell.use();
  // a tool was armed: the chart is what the next click is for
  const armed = Boolean(tool || analysis);
  const was = useRef(armed);
  useEffect(() => {
    if (armed && !was.current) onClose();
    was.current = armed;
  }, [armed, onClose]);
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      // a menu of the tools (Studies) takes its own Esc first
      if (event.key !== "Escape" || document.querySelector("[data-studies-menu], [data-strip-menu-list], [data-chart-popover]")) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    const down = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      const panel = ref.current?.closest("[data-chart-box]");
      if (target && panel?.contains(target) && target.closest("[data-chart-fit]") && !ref.current?.contains(target)) onClose();
    };
    window.addEventListener("keydown", key, true);
    window.addEventListener("mousedown", down, true);
    return () => {
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("mousedown", down, true);
    };
  }, [onClose]);
  // the keyboard is in the tools when they open, and back on the button when they close (also when Esc closes them from a control Tab reached)
  useOpenFocus(true, ref, anchor ?? null);
  return (
    <div
      ref={ref}
      tabIndex={-1}
      role="dialog"
      aria-label="Chart tools"
      data-overlay
      data-chart-tools-over
      className={cx("pop-in absolute right-1 z-[6] w-[calc(100%-8px)] max-w-[560px] overflow-auto pb-2 pt-1.5 outline-none", MENU_PANEL)}
      style={{ top: STRIP_PX + 2, maxHeight: `calc(100% - ${STRIP_PX + 10}px)` }}
      onKeyDown={(event) => {
        // the arrows go from button to button (a field keeps them for its own text)
        if (!TOOL_KEYS.includes(event.key) || (event.target as HTMLElement).closest("input, select, textarea")) return;
        const buttons = [...(ref.current?.querySelectorAll<HTMLElement>("button:not(:disabled)") ?? [])].filter((button) => button.offsetParent !== null);
        const at = buttons.indexOf(event.target as HTMLElement);
        if (buttons.length === 0 || at < 0) return;
        event.preventDefault();
        const forward = event.key === "ArrowDown" || event.key === "ArrowRight";
        buttons[(at + (forward ? 1 : -1) + buttons.length) % buttons.length].focus();
      }}
      onClick={(event) => {
        const button = (event.target as HTMLElement).closest("button");
        if (button && button.closest("[data-tools-once]") && !button.closest("[data-studies-button], [data-overlay-caret]") && !button.disabled) onClose();
      }}
    >
      {props.children}
    </div>
  );
}
