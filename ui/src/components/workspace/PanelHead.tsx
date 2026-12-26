// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The head of a panel (v1.3.1): one row of 36 px that every panel of the desk has all the time. On the left its tabs, or its name when it has
// none, then the panel's own controls; on the right its "?" and the three window buttons: a window of its own, the whole screen, hide. The row
// is what a panel is moved by, and a double click on it fills the screen.
//
// Three ways to use it:
// * a panel of the workspace gets its head from the frame (WorkspaceView.tsx) and puts its own controls into it with <PanelHeadContent>:
//   the frame draws the row and the buttons, the panel says what stands in the row, and no panel has two rows on top;
// * a screen that lays its panels out itself (Bots) draws <PanelHead> with its own handlers;
// * a row that is drawn by someone else and only needs the buttons at its end takes <PanelHeadButtons>.
//
// Nothing in here knows the workspace: what a button does is given by the one who draws the head. Colours are tokens only (`elevated` is the
// head's surface, `line` the rule under it); the frame around the panel is the `.panel` class.

import { createContext, useContext, useLayoutEffect, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { cx } from "../../format";
import { useFold } from "../fold";

/** The height of a head, px. */
export const PANEL_HEAD_PX = 36;

/** What a press in a head belongs to: these keep it, the rest of the row moves the panel. */
export const HEAD_CONTROLS = "button, a, input, select, textarea, label, summary, [role=tab], [role=button], [role=switch], [role=menuitem], [role=slider], [contenteditable=true], [data-no-drag]";

// the icons

function Icon(props: { children: ReactNode }) {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
      {props.children}
    </svg>
  );
}

const PopIcon = () => (
  <Icon>
    <path d="M9 2.5h4.5V7M13.5 2.5 7.5 8.5M12 10v3.5H2.5V4H6" />
  </Icon>
);
/** The picture of "a window of its own", for a menu that offers the same. */
export const PopOutIcon = PopIcon;
const MaximiseIcon = () => (
  <Icon>
    <path d="M2.5 6V2.5H6M10 2.5h3.5V6M13.5 10v3.5H10M6 13.5H2.5V10" />
  </Icon>
);
const RestoreIcon = () => (
  <Icon>
    <path d="M6 2.5V6H2.5M10 2.5V6h3.5M13.5 10H10v3.5M2.5 10H6v3.5" />
  </Icon>
);
const CloseIcon = () => (
  <Icon>
    <path d="m3.5 3.5 9 9m0-9-9 9" />
  </Icon>
);
const BackIcon = () => (
  <Icon>
    <path d="M6.5 3.5 2.5 8l4 4.5M3 8h10.5" />
  </Icon>
);

// the window buttons

/** A button of the head that cannot be used now stays where it is, pale, and its tooltip says why (`unavailable`). */
export interface PanelWindowActions {
  /** the panel's name: the words of the buttons ("Hide Chart") */
  title: string;
  /** a window of its own. `out`: the panel is in one now, and the button brings it back */
  pop?: { out?: boolean; onPress(): void; unavailable?: string; hint?: string };
  /** the whole screen. `on`: the panel fills it now */
  maximise?: { on: boolean; onPress(): void; hint?: string };
  /** hide the panel (the classic workspace says Close). A panel is hidden, a position is closed: the words never say "closed" */
  hide?: { onPress(): void; unavailable?: string; word?: "Hide" | "Close"; hint?: string };
}

/** A button of a head: `ws-btn` (src/index.css) is a surface with a border, as every button is (v1.3.1, owner 23.12: what is pressed is seen), with its size, hover and the pale look of one that cannot be used. */
export const HEAD_BTN = "ws-btn";

/** The three window buttons, in their order. The `data-ws-btn` names are what the tests and the styles know them by. */
export function PanelHeadButtons(props: PanelWindowActions) {
  const { title, pop, maximise, hide } = props;
  const word = hide?.word ?? "Hide";
  return (
    <>
      {pop && (
        <button
          type="button"
          data-ws-btn="pop"
          className={HEAD_BTN}
          disabled={pop.unavailable !== undefined}
          aria-label={pop.out ? `Bring ${title} back` : `Pop out ${title}`}
          title={pop.unavailable ?? pop.hint ?? (pop.out ? `Bring ${title} back from its window` : `Open ${title} in a window of its own: move it to another monitor`)}
          onClick={pop.onPress}
        >
          {pop.out ? <BackIcon /> : <PopIcon />}
        </button>
      )}
      {maximise && (
        <button
          type="button"
          data-ws-btn="maximise"
          className={HEAD_BTN}
          aria-pressed={maximise.on}
          aria-label={maximise.on ? `Restore ${title}` : `Maximise ${title}`}
          title={maximise.hint ?? (maximise.on ? `Restore ${title} to its place (Esc, or double-click the head)` : `Maximise ${title}: it fills the screen (double-click the head)`)}
          onClick={maximise.onPress}
        >
          {maximise.on ? <RestoreIcon /> : <MaximiseIcon />}
        </button>
      )}
      {hide && (
        <button
          type="button"
          data-ws-btn="close"
          className={HEAD_BTN}
          disabled={hide.unavailable !== undefined}
          aria-label={`${word} ${title}`}
          title={hide.unavailable ?? hide.hint ?? `${word} this panel: ${title} leaves the desk, the Panels menu brings it back`}
          onClick={hide.onPress}
        >
          <CloseIcon />
        </button>
      )}
    </>
  );
}

// the head

export interface PanelHeadTab {
  id: string;
  label: string;
  /** the tooltip; the label when there is none */
  title?: string;
  /** a number after the label (open orders, refusals) */
  count?: number | string;
  /** a small mark after the label (a tab that is in a window) */
  mark?: ReactNode;
}

export interface PanelHeadProps extends PanelWindowActions {
  /** the tabs of the panel, in their order. None or one: the head shows the panel's name */
  tabs?: readonly PanelHeadTab[];
  /** the tab that shows */
  active?: string;
  onTab?(id: string): void;
  /** a tab pressed: the start of dragging it to another panel */
  onTabGrab?(event: ReactPointerEvent, id: string): void;
  /** what stands in the row after the tabs: the panel's own controls (a timeframe, a filter, a count). The frame puts the slot of <PanelHeadContent> here */
  children?: ReactNode;
  /** the "?" of the panel (a <HelpDot>) */
  help?: ReactNode;
  /** a press on the empty part of the row: the start of moving the panel */
  onGrab?(event: ReactPointerEvent): void;
  /** a double click on the row, off its buttons */
  onDouble?(): void;
  /** the panel's own controls begin the row and take its width (the chart, the book, the strip): no name, and no empty part to grab beside them */
  bare?: boolean;
  /** the row of the classic workspace: 28 px */
  dense?: boolean;
  /** the tooltip of the row itself */
  hint?: string;
  className?: string;
}

/** A head whose controls say the panel's name themselves (`data-head-names`: X-Ray and Tape) leaves the name out when the two do not fit whole. */
const HEAD_FOLDS = ["named", "nameless"] as const;
const HEAD_CUT = {
  cut: (head: HTMLElement): boolean => {
    const slot = head.querySelector("[data-head-names]")?.closest("[data-panel-head-slot]");
    if (!slot) return false;
    const name = head.querySelector("[data-panel-head-title] > span");
    return slot.scrollWidth > slot.clientWidth || (name !== null && name.scrollWidth > name.clientWidth);
  },
};

export function PanelHead(props: PanelHeadProps) {
  const fold = useFold(HEAD_FOLDS, HEAD_CUT);
  const { title, tabs, active, dense } = props;
  const named = !tabs || tabs.length === 0;
  // one panel in the frame: its name, plainly (no tab with its line: there is nothing to switch to). The classic row keeps its tab.
  const lone = !dense && tabs?.length === 1 ? tabs[0] : null;
  const windowed = props.pop !== undefined || props.maximise !== undefined || props.hide !== undefined;
  return (
    <header
      ref={fold}
      className={cx("group/panel flex shrink-0 select-none items-stretch gap-1 border-b border-line bg-elevated pl-1", dense ? "h-7 pr-1" : "h-9 pr-1.5", props.className)}
      data-panel-head
      data-ws-header
      title={props.hint}
      onDoubleClick={(event) => {
        if (!props.onDouble || (event.target as HTMLElement).closest(HEAD_CONTROLS)) return;
        props.onDouble();
      }}
    >
      {props.bare ? null : named ? (
        <span className="panel-title flex min-w-0 shrink items-center truncate px-2.5" data-panel-head-title onPointerDown={props.onGrab}>
          {title}
        </span>
      ) : lone ? (
        <span
          className="panel-title flex min-w-0 shrink cursor-grab group-data-[gives=nameless]/panel:hidden items-center gap-1 truncate px-2.5 text-fg-strong"
          data-panel-head-title
          data-ws-tab={lone.id}
          title={lone.title ?? lone.label}
          onPointerDown={props.onTabGrab ? (event) => props.onTabGrab?.(event, lone.id) : props.onGrab}
        >
          <span className="min-w-0 truncate">{lone.label}</span>
          {lone.count !== undefined && <span className="num shrink-0 font-normal text-fg-faint">{lone.count}</span>}
          {lone.mark}
        </span>
      ) : (
        <div role="tablist" aria-label={`${title} tabs`} className="flex min-w-0 shrink items-stretch overflow-hidden">
          {tabs.map((tab) => {
            const on = tab.id === active;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={on}
                data-ws-tab={tab.id}
                aria-label={tab.label}
                title={tab.title ?? tab.label}
                className={cx("ws-tab", on && "ws-tab-on")}
                onPointerDown={props.onTabGrab ? (event) => props.onTabGrab?.(event, tab.id) : undefined}
                onClick={() => props.onTab?.(tab.id)}
              >
                <span className="panel-title min-w-0 truncate text-inherit">{tab.label}</span>
                {tab.count !== undefined && <span className="num shrink-0 text-fg-faint">{tab.count}</span>}
                {tab.mark}
              </button>
            );
          })}
        </div>
      )}
      {props.children}
      {!props.bare && <div className={cx("min-w-0 flex-1", props.onGrab && "cursor-grab")} data-ws-grip onPointerDown={props.onGrab} />}
      {props.help && <span className="mx-1 flex shrink-0 items-center">{props.help}</span>}
      {windowed && (
        <div className="flex shrink-0 items-center gap-0.5" data-ws-head-buttons>
          {!dense && <span className="mx-1 h-4 w-px shrink-0 bg-line" aria-hidden="true" />}
          <PanelHeadButtons title={title} pop={props.pop} maximise={props.maximise} hide={props.hide} />
        </div>
      )}
    </header>
  );
}

// a panel's own controls, put into the head the frame draws

export interface PanelHeadSlot {
  /** the element of the head the controls go into; null until the head is drawn */
  node: HTMLElement | null;
  /** a panel has (or has no more) controls for the head */
  claim(on: boolean): void;
}

/** The head of the frame this panel is drawn in; none: the panel stands on its own (a pop-out window, the classic page, a screen of its own). */
export const PanelHeadSlotContext = createContext<PanelHeadSlot | null>(null);

/**
 * The controls a panel has for its head: its view switch, its timeframes, its filter. Inside a frame of the workspace they are drawn in the
 * frame's head, between the tabs and the window buttons, and take no row of the panel. Where there is no frame they are drawn where they are
 * written, as a row of the panel (`row` is the class of that row).
 */
export function PanelHeadContent(props: { children: ReactNode; row?: string }) {
  const slot = useContext(PanelHeadSlotContext);
  const claim = slot?.claim;
  useLayoutEffect(() => {
    if (!claim) return;
    claim(true);
    return () => claim(false);
  }, [claim]);
  if (!slot) return <div className={props.row ?? "flex shrink-0 items-center gap-2 border-b border-line px-2 py-1"}>{props.children}</div>;
  return slot.node ? createPortal(props.children, slot.node) : null;
}
