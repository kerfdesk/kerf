// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The controls of a chart in a panel of the workspace: ONE row above the candles that never wraps (the market, the
// timeframes, the Indicators menu, the Draw menu, the Tools button), and the chart's tools themselves, which open over the top
// of the chart when the Tools button is pressed and go away again (src/chartStrip.ts). Nothing else stands above the candles,
// so the chart keeps its room. The fixed page keeps its own header and tool rows (components/ChartDock.tsx).

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal, flushSync } from "react-dom";
import { analysisToolCell } from "../analysisState";
import { ANALYSIS_TOOLS } from "../analysis";
import { INDICATORS, STUDIES } from "../chart";
import { LEAN_STRIP_PX, STRIP_PX, stripPlan, toolsPlace } from "../chartStrip";
import { candleIntervalPref } from "../deskPrefs";
import { DRAWING_KINDS, type DrawingKind } from "../drawings";
import { cx } from "../format";
import { useMenuPlace } from "../placeMenu";
import { helpOfKind, type HelpId } from "../helpCards";
import { useBindings } from "../hotkeyBindings";
import { intervalOptions } from "../keyTitles";
import { useLabs } from "../labs";
import { usePanelKind } from "../panelKind";
import { useDesk } from "../deskShell";
import { HelpDot } from "./HelpDot";
import { PanelHeadContent } from "./workspace/PanelHead";
import { useHeadLayers } from "./OverlayBar";
import { HeadButton, HeadGap, headTool } from "./trading/headKit";
import { MENU_BOX, MenuFrame, MenuGroup, PickTile, SwitchLine } from "./trading/menuRows";
import { ToolSign, type SignId } from "./trading/signs";
import { MarketText } from "./MarketText";
import { useFold } from "./fold";
import { TimeframeSeg, TOOL_HINT, toggleIndicator, toggleStudy, toolCell, useChartCount, useIndicators, useStudies } from "./ChartDock";
import { useOpenFocus } from "./popFocus";
import { Caret, MENU_CAPTION, MENU_PANEL, MENU_ROW, menuKey, useMenuFocus } from "./workspace/menuKit";

/** The name of a menu in the chart's head, or its sign where the head has no room for the names (NAME_WIDE, SIGN_NARROW). */
function MenuName(props: { sign: SignId; count?: number; children: ReactNode }) {
  const lean = useDesk().shell === "modes";
  if (!lean) return <>{props.children}</>;
  return (
    <>
      <span className={NAME_WIDE}>{props.children}</span>
      <span className={cx("items-center gap-1", SIGN_NARROW)} aria-hidden="true">
        <ToolSign id={props.sign} />
        {props.count ? <span className="num text-fg-dim">{props.count}</span> : null}
      </span>
    </>
  );
}

/** A button of the row that opens a short menu under itself; the menu closes on a click outside it and on Esc. */
function StripMenu(props: { /** more of the button's look, in the head of the new desk */ className?: string; /** the width of its list there */ leanWidth?: number; label: ReactNode; /** its name where a sign stands for it */ ariaName?: string; title: string; name: string; /** the button is lit: a choice of the menu is on */ lit?: boolean; width?: number; children: (close: () => void) => ReactNode }) {
  const lean = useDesk().shell === "modes";
  const [open, setOpen] = useState(false);
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const [menu, setMenu] = useState<HTMLDivElement | null>(null);
  const at = useMenuPlace(open, anchor, menu);
  const close = useCallback(() => setOpen(false), []);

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
        aria-label={lean ? props.ariaName : undefined}
        title={props.title}
        data-strip-menu={props.name}
        className={lean ? headTool(open, props.lit === true, props.className) : cx("btn btn-sm shrink-0 whitespace-nowrap px-1.5 text-read", (open || props.lit) && "btn-strong")}
        onClick={() => setOpen((was) => !was)}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" && !open) {
            event.preventDefault();
            setOpen(true);
          }
        }}
      >
        {props.label}
        {lean ? <span className={cx("inline-flex", NAME_WIDE)}><Caret /></span> : <Caret />}
      </button>
      {open &&
        createPortal(
          <div
            ref={setMenu}
            data-overlay
            data-strip-menu-list={props.name}
            role="menu"
            aria-label={props.title}
            className={lean ? cx("pop-in fixed z-[60]", MENU_BOX) : cx("pop-in fixed z-[60] py-1", MENU_PANEL)}
            style={{ ...at, minWidth: props.width ?? 168, ...(lean ? { width: props.leanWidth, maxWidth: "calc(100vw - 12px)" } : {}) }}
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
function TimeframeMenu(props: { className?: string }) {
  const interval = candleIntervalPref.use();
  const bindings = useBindings();
  const options = intervalOptions(bindings);
  return (
    <StripMenu name="timeframe" className={props.className} label={<span className="num">{options.find((option) => option.value === interval)?.label ?? interval}</span>} title="The timeframe of the chart">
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

/** The timeframes as buttons, in the head of the new desk's chart. */
function TimeframeButtons(props: { className?: string }) {
  const interval = candleIntervalPref.use();
  const options = intervalOptions(useBindings());
  return (
    <span className={cx("flex shrink-0 items-center", props.className)} role="group" aria-label="The timeframe of the chart" data-timeframes>
      {options.map((option) => (
        <HeadButton key={option.value} className="!px-1" on={option.value === interval} title={option.title} data-timeframe={option.value} onClick={() => candleIntervalPref.set(option.value)}>
          {option.label}
        </HeadButton>
      ))}
    </span>
  );
}

const LAYER_NOTE: Partial<Record<string, string>> = { walls: "Large resting orders", bubbles: "Large market orders", ghost: "Binance or Coinbase price" };

/** Walls, Whales and Other venues: one button at every size, with how many are on. */
function LayerControls() {
  const { layers, consent } = useHeadLayers();
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const on = layers.filter((layer) => layer.on).length;
  return (
    <span ref={setAnchor} className="flex shrink-0 items-center" data-chart-layers>
      <StripMenu name="layers" leanWidth={300} lit={on > 0} label={<MenuName sign="layers" count={on}>Layers{on > 0 ? <span className="num text-fg-dim"> {on}</span> : null}</MenuName>} ariaName="Layers" title="What is drawn over the candles: walls of the book, whale trades, the price of other venues">
        {() => (
          <MenuGroup first name="Over the candles">
            <MenuFrame>
              {layers.map((layer) => (
                <SwitchLine key={layer.id} sign={layer.id as SignId} name={layer.label} note={LAYER_NOTE[layer.id]} title={layer.title} on={layer.on} data={{ "data-chart-layer": layer.id }} onPress={layer.press} />
              ))}
            </MenuFrame>
          </MenuGroup>
        )}
      </StripMenu>
      {consent(anchor)}
    </span>
  );
}

/** The sign and the few words of each line in the Indicators menu of the new desk. */
const LINE_SIGN: Partial<Record<string, SignId>> = { vwap: "vwap", ema20: "ema", ema50: "ema", sma20: "sma", sma50: "sma", boll: "boll" };
const LINE_NOTE: Partial<Record<string, string>> = {
  vwap: "Average price by volume, today",
  ema20: "Weighted average, 20 closes",
  ema50: "Weighted average, 50 closes",
  sma20: "Average of 20 closes",
  sma50: "Average of 50 closes",
  boll: "Bollinger Bands, 20 and 2",
  rsi: "Strength of the last 14 closes",
};

/** The indicator lines and the studies as one menu; its name says how many are on. */
function IndicatorMenu() {
  const lean = useDesk().shell === "modes";
  const lines = useIndicators();
  const studies = useStudies();
  const on = INDICATORS.filter((item) => lines[item.id]).length + STUDIES.filter((item) => studies[item.id]).length;
  return (
    <StripMenu name="indicators" leanWidth={320} lit={on > 0} label={<MenuName sign="studies" count={on}>Indicators{on > 0 ? <span className="num text-fg-dim"> {on}</span> : null}</MenuName>} ariaName="Indicators" title="Indicator lines and studies: VWAP, EMA, SMA, Bollinger Bands, RSI">
      {() =>
        lean ? (
          <>
            <MenuGroup first name="Over the candles">
              <MenuFrame>
                {INDICATORS.map((item) => (
                  <SwitchLine key={item.id} sign={LINE_SIGN[item.id] ?? "ema"} name={item.label} note={LINE_NOTE[item.id]} title={item.title} on={lines[item.id]} onPress={() => toggleIndicator(item.id)} />
                ))}
                {STUDIES.filter((item) => item.id !== "rsi").map((item) => (
                  <SwitchLine key={item.id} sign={LINE_SIGN[item.id] ?? "sma"} name={item.label} note={LINE_NOTE[item.id]} title={item.title} on={studies[item.id]} onPress={() => toggleStudy(item.id)} />
                ))}
              </MenuFrame>
            </MenuGroup>
            <MenuGroup name="Under the candles">
              <MenuFrame>
                {STUDIES.filter((item) => item.id === "rsi").map((item) => (
                  <SwitchLine key={item.id} sign="rsi" name={item.label} note={LINE_NOTE[item.id]} title={item.title} on={studies[item.id]} onPress={() => toggleStudy(item.id)} />
                ))}
              </MenuFrame>
            </MenuGroup>
          </>
        ) : (
        <>
          {INDICATORS.map((item) => (
            <MenuRow key={item.id} on={lines[item.id]} label={item.label} title={item.title} onClick={() => toggleIndicator(item.id)} />
          ))}
          {STUDIES.map((item) => (
            <MenuRow key={item.id} on={studies[item.id]} label={item.label} title={item.title} onClick={() => toggleStudy(item.id)} />
          ))}
        </>
        )
      }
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

/** A group of the Draw menu: its name over its tools; tiles two in a row on the new desk. */
function DrawGroup(props: { name: string; first: boolean; lean: boolean; children: ReactNode }) {
  if (props.lean)
    return (
      <MenuGroup name={props.name} first={props.first}>
        <div className="grid grid-cols-2 gap-1.5">{props.children}</div>
      </MenuGroup>
    );
  return (
    <div className={cx(!props.first && "mt-0.5 border-t border-line")}>
      <div className={MENU_CAPTION}>{props.name}</div>
      {props.children}
    </div>
  );
}

function DrawChoice(props: { lean: boolean; sign: SignId; on: boolean; name: string; title?: string; data: Record<string, string>; onPress: () => void }) {
  if (props.lean) return <PickTile sign={props.sign} name={props.name} title={props.title} on={props.on} data={props.data} onPress={props.onPress} />;
  return <MenuRow on={props.on} label={props.name} title={props.title} data={props.data} onClick={props.onPress} />;
}

/** The Draw menu: every drawing tool of the chart. A choice arms the tool for the next click on the chart (a second pick, or Esc, lets go of it). */
function DrawMenu() {
  const lean = useDesk().shell === "modes";
  const tool = toolCell.use();
  const analysis = analysisToolCell.use();
  const armed = tool !== null || analysis !== null;
  return (
    <span className="relative inline-flex shrink-0" data-chart-draw-wrap>
      <StripMenu name="draw" lit={armed} width={212} leanWidth={372} label={<MenuName sign="pencil"><span data-chart-draw-label>Draw</span></MenuName>} ariaName="Draw" title="Draw on the chart: lines, zones, Fibonacci, R:R boxes, an anchored VWAP and a volume profile. Esc lets go of the tool; select a drawing and press Delete.">
        {(close) => (
          <>
            {DRAW_GROUPS.map((group, index) => (
              <DrawGroup key={group.caption} name={group.caption} first={index === 0} lean={lean}>
                {group.items.map((item) => {
                  if (item.kind) {
                    const kind = item.kind;
                    const info = DRAWING_KINDS.find((one) => one.kind === kind);
                    const on = tool === kind;
                    return (
                      <DrawChoice
                        key={kind}
                        lean={lean}
                        sign={kind as SignId}
                        on={on}
                        name={item.name}
                        title={info?.title}
                        data={{ "data-draw-tool": kind }}
                        onPress={() => {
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
                    <DrawChoice
                      key={which}
                      lean={lean}
                      sign={which}
                      on={on}
                      name={item.name}
                      title={info?.title}
                      data={{ "data-analysis-tool": which }}
                      onPress={() => {
                        toolCell.set(null);
                        analysisToolCell.set(on ? null : which);
                        close();
                      }}
                    />
                  );
                })}
              </DrawGroup>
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

// The head of the new desk's chart gives way by what it measures, so any text size, count or name has the same order: first the timeframes become one
// menu, then the names of the menus become signs. Nothing is cut and nothing leaves the head.
const FOLDS = ["wide", "menu", "signs"] as const;
/** The last step: the menus show their signs, their names are in the hints. */
const NAME_WIDE = "group-data-[gives=signs]/head:hidden";
const SIGN_NARROW = "hidden group-data-[gives=signs]/head:inline-flex";
const FRAMES_WIDE = "group-data-[gives=menu]/head:hidden group-data-[gives=signs]/head:hidden";
const FRAMES_NARROW = "hidden group-data-[gives=menu]/head:inline-flex group-data-[gives=signs]/head:inline-flex";

/** With a tool armed its hint stands in the place of the layers: the head does not unfold for that moment. */
const ARMED = { hold: (row: HTMLElement) => row.querySelector("[data-strip-armed]") !== null };

/** The head of a chart on the new desk (v1.3.1): timeframes, Indicators, Draw, Tools, the layers and the "?"; the window buttons of the frame come after it. In a frame it is the frame's head; in a window of its own it is the first row. */
function LeanStrip(props: { timeframes: boolean; tools: ChartToolsState; help: HelpId }) {
  const shown = props.tools.place !== "closed";
  // each cell is read on its own line: after `||` the second hook came and went with the first tool, and the chart fell with it
  const drawing = toolCell.use();
  const measuring = analysisToolCell.use();
  const armed = drawing !== null || measuring !== null;
  const fold = useFold(FOLDS, ARMED);
  return (
    <PanelHeadContent row="contents">
    <div className="h-9 shrink-0 border-b border-line bg-elevated pl-1 text-read" data-chart-strip data-chart-toolbar data-strip-plan="lean">
      <div className="flex h-full items-center">
        <div ref={fold} className="group/head flex w-full min-w-0 items-center gap-1 overflow-hidden" data-strip-row>
          {props.timeframes && (
            <>
              <TimeframeButtons className={FRAMES_WIDE} />
              <TimeframeMenu className={FRAMES_NARROW} />
              <HeadGap className={cx("!mx-0", NAME_WIDE)} />
            </>
          )}
          <IndicatorMenu />
          <DrawMenu />
          <button
            ref={props.tools.setAnchor}
            type="button"
            className={headTool(shown, false)}
            aria-pressed={shown}
            aria-expanded={shown}
            aria-haspopup="dialog"
            aria-label="Tools"
            data-chart-tools-toggle
            data-tools-place={props.tools.place}
            title={shown ? "Close the chart's tools" : "The chart's tools: overlays, panes, flow views, studies, replay, the number of charts"}
            onClick={props.tools.press}
          >
            <MenuName sign="sliders">Tools</MenuName>
            <span className={cx("inline-flex", NAME_WIDE)}>
              <Caret />
            </span>
          </button>
          {/* a tool that is armed says what it waits for in the place of the layers */}
          <ArmedHint />
          {!armed && <LayerControls />}
          <HelpDot id={props.help} />
        </div>
      </div>
    </div>
    </PanelHeadContent>
  );
}

/** The one row above the chart of a workspace panel. */
export function ChartStrip(props: { name: string; single: boolean; tools: ChartToolsState; /** v1.3, the new desk: the market is the top bar's, the timeframes are one menu */ lean?: boolean }) {
  const interval = candleIntervalPref.use();
  const charts = useChartCount();
  const timeframes = props.single || charts === 1;
  const plan = stripPlan(props.tools.width, timeframes);
  const shown = props.tools.place !== "closed";
  const panelKind = usePanelKind();
  const labs = useLabs();
  if (props.lean) return <LeanStrip timeframes={timeframes} tools={props.tools} help={helpOfKind(panelKind ?? "chart", labs)} />;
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
  const lean = useDesk().shell === "modes";
  const strip = lean ? LEAN_STRIP_PX : STRIP_PX;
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
      className={cx("pop-in absolute right-1 z-[6] w-[calc(100%-8px)] max-w-[560px] overflow-auto pb-2 pt-1.5 outline-none", lean ? "rounded-card border border-ink-600 bg-panel shadow-[0_20px_60px_rgba(var(--k-shadow),0.5)]" : MENU_PANEL)}
      style={{ top: strip + 2, maxHeight: `calc(100% - ${strip + 10}px)` }}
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
