// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The one-minute tour and its offer (owner 21.12, v130/design/live-tour.png and live-help.png). The offer "New to KERF?" sits in the chart,
// above its volume, once, after the first start's questions; Start the tour or Not now. The tour is six steps (src/deskGuide.ts): one element of
// the desk lit with a lime ring, the rest of the screen dimmed to 40%, a card with the step, Skip tour and Next. Esc ends it; Enter or the
// right arrow is Next, the left arrow goes back. The menu ⋯ starts it again (Take the tour).

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { holdKeys } from "../../topKeys";
import { createPortal } from "react-dom";
import { enterDeskMode, useDesk } from "../../deskShell";
import { endTour, newToKerfCell, nextTourStep, startTour, tourCell, TOUR_STEPS } from "../../deskGuide";
import { cx } from "../../format";
import { KerfMark } from "../KerfLogo";

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

const PAD = 4;
const CARD_W = 340;

/** The first element of `selector` that is on screen, as a box of the window. */
function boxOf(selector: string): Box | null {
  for (const element of document.querySelectorAll<HTMLElement>(selector)) {
    const rect = element.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0 && element.offsetParent !== null) return { x: rect.left, y: rect.top, w: rect.width, h: rect.height };
  }
  return null;
}

function TourStepCard(props: { step: number }) {
  const desk = useDesk();
  const step = TOUR_STEPS[props.step];
  const [box, setBox] = useState<Box | null>(null);
  const card = useRef<HTMLDivElement>(null);
  const [cardH, setCardH] = useState(180);
  const last = props.step === TOUR_STEPS.length - 1;

  // the steps are on TRADING: the tour puts the desk there
  useEffect(() => {
    if (desk.mode !== "trading") enterDeskMode("trading");
  }, [desk.mode]);
  useLayoutEffect(() => {
    const measure = () => setBox(boxOf(step.target));
    measure();
    // a panel that settles after a mode change moves its element: the ring follows for a moment
    const timer = window.setInterval(measure, 200);
    const stop = window.setTimeout(() => window.clearInterval(timer), 1600);
    window.addEventListener("resize", measure);
    return () => {
      window.clearInterval(timer);
      window.clearTimeout(stop);
      window.removeEventListener("resize", measure);
    };
  }, [step.target]);
  useLayoutEffect(() => {
    if (card.current) setCardH(card.current.offsetHeight);
  });
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") endTour();
      else if (event.key === "Enter" || event.key === "ArrowRight") nextTourStep();
      else if (event.key === "ArrowLeft") tourCell.set(Math.max(0, props.step - 1));
      else return;
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    return holdKeys(key);
  }, [props.step]);
  useEffect(() => {
    card.current?.querySelector<HTMLElement>("[data-tour-next]")?.focus();
  }, [props.step]);

  const ring = box ? { x: box.x - PAD, y: box.y - PAD, w: box.w + PAD * 2, h: box.h + PAD * 2 } : null;
  const width = typeof window === "undefined" ? 1440 : window.innerWidth;
  const height = typeof window === "undefined" ? 900 : window.innerHeight;
  // the card under the lit element, or over it when the window has no room under it; in the middle when the step has nothing on screen
  const left = ring ? Math.max(8, Math.min(width - CARD_W - 8, ring.x)) : (width - CARD_W) / 2;
  const top = ring ? (ring.y + ring.h + 8 + cardH <= height - 8 ? ring.y + ring.h + 8 : Math.max(8, ring.y - 8 - cardH)) : (height - cardH) / 2;
  return createPortal(
    <div data-tour={props.step + 1} data-overlay>
      {/* the screen under the tour takes no press: the card is the way on */}
      <div className={cx("fixed inset-0 z-[70]", !ring && "bg-canvas/60")} aria-hidden="true" />
      {ring && (
        <div
          className="pointer-events-none fixed z-[71] rounded-[10px] shadow-[0_0_0_2px_rgba(var(--k-lime),0.9),0_0_0_6px_rgba(var(--k-lime),0.18),0_0_0_9999px_rgba(var(--k-canvas),0.6)]"
          style={{ left: ring.x, top: ring.y, width: ring.w, height: ring.h }}
          data-tour-ring
        />
      )}
      <div
        ref={card}
        role="dialog"
        aria-modal="true"
        aria-label={`Tour, step ${props.step + 1} of ${TOUR_STEPS.length}: ${step.title}`}
        className="fixed z-[72] space-y-2 rounded-card border border-lime/50 bg-elevated px-4 py-3.5 shadow-[0_16px_40px_rgba(var(--k-shadow),0.55)]"
        style={{ width: CARD_W, left, top }}
        data-tour-card
      >
        <div className="label !text-lime">
          Tour · {props.step + 1} of {TOUR_STEPS.length}
        </div>
        <h3 className="text-value font-semibold text-fg-strong">{step.title}</h3>
        <p className="text-read text-fg">{step.text}</p>
        <div className="flex items-center gap-3 pt-1">
          <span className="flex min-w-0 flex-1 items-center gap-1.5" aria-hidden="true">
            {TOUR_STEPS.map((_, index) => (
              <span key={index} className={cx("h-1.5 rounded-full", index === props.step ? "w-4 bg-lime" : "w-1.5 bg-ink-500")} />
            ))}
          </span>
          {!last && (
            <button type="button" className="btn btn-ghost shrink-0" data-tour-skip onClick={endTour}>
              Skip tour
            </button>
          )}
          <button type="button" className="btn btn-lime shrink-0 px-4 normal-case" data-tour-next onClick={nextTourStep}>
            {last ? "Done" : "Next"}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

/** The tour, while a step is open (mounted once by the desk). */
export function Tour() {
  const step = tourCell.use();
  if (step === null) return null;
  return <TourStepCard step={step} />;
}

interface OfferPlace {
  left: number;
  top: number;
  width: number;
}

const OFFER_W = 360;
/** The foot of the chart: the time axis, the strip of the credit over it (a link) and the four buttons of the scale (two rows of 24 px), which come up under the pointer. */
const CHART_FOOT = 92;

/**
 * Where the offer stands: inside the chart's own panel and over nothing that takes a press. On a wide chart at its left, above the volume bars (the lower
 * fifth of the price pane); on a chart narrower than the card and its margins, at the chart's foot, over the buttons of its scale, and as wide as the chart.
 */
export function offerPlace(chart: { left: number; top: number; width: number; height: number }, cardH: number): OfferPlace {
  const narrow = chart.width < OFFER_W + 60;
  const width = narrow ? chart.width - 16 : OFFER_W;
  const foot = narrow ? chart.top + chart.height - CHART_FOOT : chart.top + (chart.height - 28) * 0.8 - 8;
  // a low chart: the card keeps inside it from the top, and takes the volume's room if it must
  return { left: chart.left + (narrow ? 8 : 12), top: Math.max(chart.top + 8, foot - cardH), width };
}

/** The offer of the tour after the first start's questions: inside the chart, never over the order or the positions. Once. */
export function NewToKerf() {
  const open = newToKerfCell.use();
  const desk = useDesk();
  const card = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState<OfferPlace | null>(null);
  const here = open && desk.mode === "trading";
  useLayoutEffect(() => {
    if (!here) return;
    const place = () => {
      const chart = document.querySelector<HTMLElement>('[data-panel-kind="chart"] [data-chart-market]')?.getBoundingClientRect();
      const next =
        chart && chart.width > 0 && chart.height > 0
          ? offerPlace(chart, card.current?.offsetHeight ?? 160)
          : { left: Math.max(8, (window.innerWidth - OFFER_W) / 2), top: window.innerHeight / 3, width: Math.min(OFFER_W, window.innerWidth - 16) };
      setAt((now) => (now && now.left === next.left && now.top === next.top && now.width === next.width ? now : next));
    };
    place();
    // the chart settles after the first draw, and a layout may be picked while the card is up: the card stays with its chart
    const timer = window.setInterval(place, 300);
    window.addEventListener("resize", place);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("resize", place);
    };
  }, [here]);
  if (!here) return null;
  return createPortal(
    <div
      role="dialog"
      aria-label="New to KERF?"
      data-new-to-kerf
      ref={card}
      className="fixed z-[45] space-y-2 rounded-card border border-line-strong bg-elevated px-4 py-3.5 shadow-[0_16px_40px_rgba(var(--k-shadow),0.55)]"
      style={at ?? { left: 0, top: 0, width: OFFER_W, visibility: "hidden" }}
    >
      <div className="flex items-center gap-2.5">
        <KerfMark size={18} className="shrink-0" />
        <h3 className="kerf-says text-value text-fg-strong">New to KERF?</h3>
      </div>
      <p className="text-read text-fg">A one-minute tour: how to buy, set a stop and close, then where the rest is.</p>
      <div className="flex items-center gap-2 pt-1">
        <button type="button" className="btn btn-lime px-3.5 normal-case" data-new-to-kerf-start onClick={startTour}>
          Start the tour
        </button>
        <button type="button" className="btn px-3.5 normal-case" data-new-to-kerf-later onClick={() => newToKerfCell.set(false)}>
          Not now
        </button>
      </div>
      <p className="text-read text-fg-dim">Shown once. Later: ⋯ → Take the tour.</p>
    </div>,
    document.body,
  );
}
