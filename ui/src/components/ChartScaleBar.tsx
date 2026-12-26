// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// What a chart shows of how it is moved: the scale bar in its bottom right corner (Auto, Fit, Reset, Lock)
// and the card of the four gestures that comes up the first time a chart is shown (and again on "Show
// chart tips"). Both only drive the chart through its commands (src/chartNav.ts); what they show is what the
// chart publishes. The words and the pictures of the card are drawn here (SVG), no image file is loaded.

import { useEffect, useState, type ReactNode } from "react";
import { activeNav, chartPrefs, onTipsRequest, saveChartPrefs, tipsRequest, type NavCommand, type NavSnapshot } from "../chartNav";
import { BOTTOM_MARGIN, GUTTER } from "../chartDesk";
import { firstRunDecidedCell, newToKerfCell, tourCell } from "../deskGuide";
import { firstQuestions } from "../deskShell";
import { cx } from "../format";
import { useKeyTip } from "../hotkeyBindings";
import { prefsStore, usePrefSection } from "../prefsStore";

export const FIT_TITLE = "Fit: the price scale takes the highs and lows of the candles in view; pressed again, every loaded candle is fitted in both directions";
/** The Reset button's tooltip, with the key Reset Chart Scale has now. */
export const resetTitle = (hint: string) => `Reset the chart${hint}`;
export const LOCK_TITLE = "Lock the price-to-bar ratio";
export const AUTO_TITLE = "Auto-scale: the price scale follows the candles. Click to keep the range you have; a double click on the chart or on the price axis brings it back.";

const ICON = { width: 12, height: 12, viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", strokeWidth: 1.5, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true } as const;

function Icon(props: { name: "auto" | "fit" | "reset" | "lock" }) {
  switch (props.name) {
    case "auto":
      return (
        <svg {...ICON}>
          <path d="M8 2v12M5 5l3-3 3 3M5 11l3 3 3-3" />
        </svg>
      );
    case "fit":
      return (
        <svg {...ICON}>
          <path d="M2 6V2h4M10 2h4v4M14 10v4h-4M6 14H2v-4" />
        </svg>
      );
    case "reset":
      return (
        <svg {...ICON}>
          <path d="M3 8a5 5 0 1 0 1.6-3.7M3 2v3h3" />
        </svg>
      );
    case "lock":
      return (
        <svg {...ICON}>
          <rect x="3.5" y="7" width="9" height="6.5" rx="1" />
          <path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" />
        </svg>
      );
  }
}

/** The room under the price area in the price axis column, px: the volume bars stand under the price area, and the axis has no price there. */
export function scaleBarRoom(paneHeight: number): number {
  return Math.floor(paneHeight * BOTTOM_MARGIN) - 6;
}

/**
 * The two shapes of the bar: four icons in two rows of two, each button 24 px high (the least a click may land on: the bar was 24 px for the two rows, 12 px a button), or in one
 * row where the room under the price area is too short for two rows of 24 px and their frame. A button of the row is 13 px wide, as high as the bar: the price axis column is 66 px wide.
 */
export const SCALE_BAR_GRID_ROOM = 52;

/**
 * The four buttons (Auto, Fit, Reset, Lock) in the price axis column, in the free stretch at the foot of the main pane: the axis
 * carries no price there (the volume bars stand under the price area), so the bar covers neither the volume bars nor the time axis
 * nor a price tag. They are icons, each with its words as the title and the accessible name. `paneHeight` is the main pane's height:
 * two rows of two where the stretch has the room, one row of four where it does not.
 */
export function ChartScaleBar(props: { nav: NavSnapshot | null; bottom: number; paneHeight: number; onCommand: (command: NavCommand) => void }) {
  const grid = scaleBarRoom(props.paneHeight) >= SCALE_BAR_GRID_ROOM;
  const resetKey = useKeyTip("chart_reset");
  const nav = props.nav;
  const button = (command: NavCommand, label: string, icon: "auto" | "fit" | "reset" | "lock", title: string, pressed?: boolean) => (
    <button
      key={command}
      type="button"
      data-chart-scale-button={command}
      aria-pressed={pressed}
      aria-label={label}
      title={title}
      className={cx("seg inline-flex items-center justify-center px-0 text-caption leading-[14px]", grid ? "h-6 w-[28px]" : "w-[13px]", pressed && "seg-on")}
      onMouseDown={(event) => event.stopPropagation()}
      onClick={() => props.onCommand(command)}
    >
      <Icon name={icon} />
    </button>
  );
  return (
    <div className="pointer-events-none absolute right-0 z-[3] flex justify-center" style={{ bottom: props.bottom, width: GUTTER }} data-chart-scalebar-box>
      <span className={cx("seg-group seg-group-sm pointer-events-auto bg-ink-850/90", grid ? "grid-cols-2" : "grid-flow-col")} data-chart-scalebar={grid ? "grid" : "row"} role="group" aria-label="Chart scale">
        {button("auto", "Auto", "auto", AUTO_TITLE, nav?.auto ?? true)}
        {button("fit", "Fit", "fit", FIT_TITLE)}
        {button("reset", "Reset", "reset", resetTitle(resetKey))}
        {button("lock", "Lock", "lock", LOCK_TITLE, nav?.lock ?? false)}
      </span>
    </div>
  );
}

const SHOWN_MS = 5000;

/** No other card of a first start is on screen or still to come: the questions, the offer of the tour, the tour. */
function useFirstCardsOver(): boolean {
  const decided = firstRunDecidedCell.use();
  const questions = firstQuestions.use();
  const offered = newToKerfCell.use();
  const step = tourCell.use();
  return decided && !questions && !offered && step === null;
}

/**
 * Whether this chart shows the card of the four gestures: the first chart that is on screen once the settings
 * have been read, as long as the card was never shown; or this chart, once, when "Show chart tips" asks for it.
 * It is saved as seen the moment it comes up, so it never comes back by itself. On a first start it waits for its turn: one card at a time, the
 * questions, then the offer of the tour or the tour, then this (`useFirstCardsOver`).
 */
export function useChartHint(wrap: HTMLElement | null): [boolean, () => void] {
  const [open, setOpen] = useState(false);
  const section = usePrefSection("chart");
  const ready = prefsStore.ready();
  const turn = useFirstCardsOver();
  useEffect(() => {
    if (!ready || !wrap || open || !turn || chartPrefs().hint_seen) return;
    saveChartPrefs({ hint_seen: true });
    setOpen(true);
    // `section` is part of the dependencies: another chart that came up first has saved it by now
  }, [ready, wrap, open, section, turn]);
  useEffect(() => {
    let seen = tipsRequest();
    return onTipsRequest(() => {
      const now = tipsRequest();
      if (now === seen) return;
      seen = now;
      if (wrap && activeNav()?.wrap === wrap) setOpen(true);
    });
  }, [wrap]);
  useEffect(() => {
    if (!open) return;
    const timer = window.setTimeout(() => setOpen(false), SHOWN_MS);
    return () => window.clearTimeout(timer);
  }, [open]);
  return [open, () => setOpen(false)];
}

function Gesture(props: { children: ReactNode; text: string }) {
  return (
    <div className="flex items-center gap-1.5">
      <span className="inline-flex h-5 w-8 shrink-0 items-center justify-center rounded-[2px] border border-ink-600 bg-ink-800 text-fg">
        <svg width="18" height="14" viewBox="0 0 18 14" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          {props.children}
        </svg>
      </span>
      <span className="min-w-0">{props.text}</span>
    </div>
  );
}

/** The card, in the upper part of the chart (the chips of the order flow layers stand at the foot of the price pane, in the middle of a chart with panes under it): four gestures with a picture each, a `Got it`, and nothing that takes a click under it once it is gone. */
export function ChartHint(props: { onClose: () => void }) {
  return (
    <div className="pointer-events-none absolute left-1/2 top-9 z-[5] -translate-x-1/2" data-chart-hint>
      <div className="pointer-events-none w-[300px] max-w-[calc(100vw-16px)] rounded-[3px] border border-ink-600 bg-ink-850/95 px-2.5 py-1.5 text-read leading-[15px] text-fg-dim shadow-[0_8px_22px_rgba(var(--k-shadow),0.55)]">
        <div className="mb-1 flex items-center justify-between gap-2">
          <span className="font-semibold text-fg">Moving the chart</span>
          <button type="button" data-chart-hint-ok className="btn btn-sm pointer-events-auto px-2 text-read" onMouseDown={(event) => event.stopPropagation()} onClick={props.onClose}>
            Got it
          </button>
        </div>
        <div className="flex flex-col gap-1">
          <Gesture text="Drag to pan">
            <path d="M9 1v12M3 7h12M9 1 7 3m2-2 2 2M9 13l-2-2m2 2 2-2M3 7l2-2M3 7l2 2M15 7l-2-2m2 2-2 2" />
          </Gesture>
          <Gesture text="Wheel to zoom">
            <rect x="5.5" y="1.5" width="7" height="11" rx="3.5" />
            <path d="M9 4v3" />
          </Gesture>
          <Gesture text="Drag an axis to scale - double click for Auto">
            <path d="M14 1v12M11.5 4H14M11.5 7H14M11.5 10H14M3 10V4m0 0L1.5 5.5M3 4l1.5 1.5M3 10l-1.5-1.5M3 10l1.5-1.5" />
          </Gesture>
          <Gesture text="Shift+Click a price to place an order">
            <path d="M1 7h16" strokeDasharray="2 2" />
            <circle cx="9" cy="7" r="2.2" fill="currentColor" stroke="none" />
          </Gesture>
        </div>
      </div>
    </div>
  );
}
