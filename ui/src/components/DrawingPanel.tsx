// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The panel of a chart's selected drawing (a bar over the lower edge of the chart, or under it for an R:R box): how it looks (color, width, dash,
// labels, the templates and the default of its tool), what is particular to its kind (a note's text,
// how far a line goes on, the levels of a Fibonacci), the alerts it can set and its bell, and for an
// R:R box the whole of its sizing and its Execute button.

import { useEffect, useRef, useState } from "react";
import { alertOffers, bellState, canAlert, liveLinks } from "../drawingAlerts";
import { clearDrawingAlerts, setDrawingAlerts, type DrawingHost } from "../drawingActions";
import { drawStylesPref } from "../deskPrefs";
import { DASHES, STYLE_COLORS, STYLE_WIDTHS, cleanStyle, findTemplate, formatBook, removeTemplate, resolveStyle, saveTemplate, setDefault, templateNameProblem, toolStyle, type DrawStyle, type StyleBook } from "../drawingStyle";
import { MAX_NOTE_CHARS, drawingName, type Drawing } from "../drawings";
import { cx } from "../format";
import { isRiskKind } from "../riskBox";
import { Caret } from "./workspace/menuKit";
import type { PriceAlert } from "../types";
import { RiskBoxPanel, type BoxPlans } from "./RiskBoxPanel";
import { Select } from "./Select";

export interface DrawingPanelProps {
  drawing: Drawing;
  host: DrawingHost;
  book: StyleBook;
  coin: string;
  name: string;
  szDecimals: number;
  pxMax: number;
  last: number;
  /** why an alert cannot be set from this chart (a spread has no alerts, a replay has none); null when it can */
  alertsOff: string | null;
  plans: BoxPlans;
  spot: boolean;
  replay: boolean;
  alerts: PriceAlert[] | undefined;
  onDelete: (drawing: Drawing) => void;
  /** the levels of a Fibonacci to set alerts on are to be chosen */
  onLevels: (drawing: Drawing) => void;
  /** the panel floats over the lower part of the chart as a bar, so that the candles keep every px of their room (a window of its own, a panel of the workspace) */
  overlay?: boolean;
}

/** What each kind of drawing has to say about its look. */
function controlsOf(kind: Drawing["kind"]): { color: boolean; dash: boolean; label: string | null } {
  switch (kind) {
    case "hline":
      return { color: true, dash: true, label: "Name" };
    case "fib":
    case "fibext":
      return { color: true, dash: true, label: "Levels" };
    case "note":
      return { color: true, dash: false, label: "Box" };
    case "long":
    case "short":
      return { color: false, dash: false, label: "Tags" };
    // a measurement is green or red by the direction of the move: nothing of its look is chosen
    case "measure":
      return { color: false, dash: false, label: null };
    default:
      return { color: true, dash: true, label: null };
  }
}

/** A bell: an outline while the alert waits, filled once it fired. */
function BellIcon(props: { filled: boolean }) {
  return (
    <svg width="11" height="11" viewBox="0 0 12 12" aria-hidden="true">
      <path d="M1.5 9.5h9L9 8.2V5.3C9 3.5 7.9 2 6 2S3 3.5 3 5.3v2.9z" fill={props.filled ? "currentColor" : "none"} stroke="currentColor" strokeWidth="1" strokeLinejoin="round" />
      <circle cx="6" cy="10.6" r="0.9" fill="currentColor" />
    </svg>
  );
}

export function DrawingPanel(props: DrawingPanelProps) {
  const { drawing, host, book } = props;
  const look = resolveStyle(drawing.kind, drawing.style, book);
  const show = controlsOf(drawing.kind);
  const [naming, setNaming] = useState<string | null>(null);
  const [chosen, setChosen] = useState("");
  const [busy, setBusy] = useState(false);
  // the bar over the chart keeps its look group (templates, the tool's default) folded: it is a row of its own, and the candles are what the bar floats over
  const [lookOpen, setLookOpen] = useState(false);
  const noteInput = useRef<HTMLInputElement | null>(null);

  // a note that has no text yet is waiting for it
  useEffect(() => {
    if (drawing.kind === "note" && !drawing.text) noteInput.current?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [drawing.id]);

  const patch = (change: Partial<DrawStyle>) => host.updateDrawing(drawing.id, (current) => ({ ...current, style: cleanStyle({ ...resolveStyle(current.kind, current.style, book), ...change }) }));
  const edit = (change: (current: Drawing) => Drawing) => host.updateDrawing(drawing.id, change);
  const setBook = (next: StyleBook) => drawStylesPref.set(formatBook(next));
  const live = liveLinks(drawing, props.alerts);
  const bell = bellState(drawing, props.alerts);
  const offers = canAlert(drawing.kind) ? alertOffers(drawing.kind, drawing.extend) : [];
  const own = book.defaults[drawing.kind];
  const nameProblem = naming === null ? null : templateNameProblem(naming);

  const run = (what: () => Promise<unknown>) => {
    setBusy(true);
    what().finally(() => setBusy(false));
  };
  const alertNow = (choice: { on?: "enter" | "exit" }) => run(() => setDrawingAlerts(host, drawing.id, props.coin, drawingName(drawing.kind), choice));

  return (
    <section className={cx("space-y-1 rounded-ctl border text-read", props.overlay ? "absolute bottom-8 left-1.5 right-[74px] z-[5] max-h-[60%] overflow-auto border-line-strong bg-elevated px-2 py-1 shadow-[0_8px_24px_rgba(var(--k-shadow),0.5)]" : "mx-2 mb-1 border-line bg-ink-900 px-2 py-1.5")} data-draw-panel={drawing.kind} data-draw-panel-id={drawing.id} aria-label={`Selected drawing: ${drawingName(drawing.kind)}`}>
      <div className={cx("flex flex-wrap items-center gap-y-1", props.overlay ? "gap-x-2" : "gap-x-3")}>
        <span className="label" title="The drawing selected on the chart. Delete takes it away.">
          {drawingName(drawing.kind)}
        </span>
        {show.color && (
          <span className="flex items-center gap-1" role="group" aria-label="Color">
            {STYLE_COLORS.map((swatch) => (
              <button
                key={swatch.color}
                type="button"
                title={swatch.name}
                aria-label={`Color ${swatch.name}`}
                aria-pressed={look.color === swatch.color}
                data-swatch={swatch.color}
                className={cx("h-3.5 w-3.5 rounded-[3px] border", look.color === swatch.color ? "border-fg-strong" : "border-line")}
                style={{ backgroundColor: swatch.color }}
                onClick={() => patch({ color: swatch.color })}
              />
            ))}
          </span>
        )}
        <span className="seg-group seg-group-sm grid-flow-col" role="group" aria-label="Width">
          {STYLE_WIDTHS.map((width) => (
            <button key={width} type="button" title={`${width} px`} aria-pressed={look.width === width} className={cx("seg px-1.5", look.width === width && "seg-on")} onClick={() => patch({ width })}>
              {width}
            </button>
          ))}
        </span>
        {show.dash && (
          <span className="seg-group seg-group-sm grid-flow-col" role="group" aria-label="Dash">
            {DASHES.map((dash) => (
              <button key={dash} type="button" title={dash} aria-pressed={look.dash === dash} className={cx("seg px-1.5", look.dash === dash && "seg-on")} onClick={() => patch({ dash })}>
                {dash === "solid" ? "──" : dash === "dashed" ? "╌╌" : "┈┈"}
              </button>
            ))}
          </span>
        )}
        {show.label && (
          <button type="button" className={cx("btn btn-sm px-1.5", look.label && "seg-on")} aria-pressed={look.label} title={`${show.label} shown on the drawing`} onClick={() => patch({ label: !look.label })}>
            {show.label}
          </button>
        )}
        {(drawing.kind === "trend" || drawing.kind === "channel") && (
          <span className="flex items-center gap-1" role="group" aria-label="Extend">
            <span className="label">Extend</span>
            <span className="seg-group seg-group-sm grid-flow-col">
              {(
                [
                  [undefined, "none", "between its two ends"],
                  ["right", "right", "on to the right: an alert on it follows the line on"],
                  ["both", "both", "both ways"],
                ] as const
              ).map(([value, label, title]) => (
                <button
                  key={label}
                  type="button"
                  title={title}
                  aria-pressed={drawing.extend === value}
                  className={cx("seg px-1.5", drawing.extend === value && "seg-on")}
                  onClick={() =>
                    edit((current) => {
                      const { extend: _old, ...rest } = current;
                      return value ? { ...rest, extend: value } : rest;
                    })
                  }
                >
                  {label}
                </button>
              ))}
            </span>
          </span>
        )}
        {drawing.kind === "hline" && (
          <button type="button" className={cx("btn btn-sm px-1.5", drawing.ray && "seg-on")} aria-pressed={drawing.ray === true} data-draw-ray title="A ray: the line starts at its candle and runs on to the right instead of across the whole chart" onClick={() => edit((current) => ({ ...current, ray: current.ray ? undefined : true }))}>
            Ray
          </button>
        )}
        {drawing.kind === "fib" && (
          <button type="button" className={cx("btn btn-sm px-1.5", drawing.extra && "seg-on")} aria-pressed={drawing.extra === true} title="Also draw 1.272 and 1.618" onClick={() => edit((current) => ({ ...current, extra: current.extra ? undefined : true }))}>
            +1.272 / 1.618
          </button>
        )}
        {drawing.kind === "channel" && (
          <button type="button" className={cx("btn btn-sm px-1.5", drawing.middle && "seg-on")} aria-pressed={drawing.middle === true} title="Draw the middle line" onClick={() => edit((current) => ({ ...current, middle: current.middle ? undefined : true }))}>
            Middle
          </button>
        )}
        {drawing.kind === "note" && (
          <input
            ref={noteInput}
            className="field field-sm min-w-[160px] flex-1 text-read"
            value={drawing.text ?? ""}
            maxLength={MAX_NOTE_CHARS}
            placeholder="note text"
            aria-label="Note text"
            onChange={(event) => edit((current) => ({ ...current, text: event.target.value }))}
            onKeyDown={(event) => {
              if (event.key === "Enter" || event.key === "Escape") (event.target as HTMLInputElement).blur();
            }}
          />
        )}
        {/* the looks and, at the end of the row, the alerts and Delete: one group that goes on with the row where it fits and under it where it does not */}
        <div className={cx("flex flex-auto flex-wrap items-center gap-y-1", props.overlay ? "gap-x-2" : "gap-x-3")} data-draw-templates>
          <span className={props.overlay && !lookOpen && naming === null ? "hidden" : "contents"} data-draw-look>
          <span className={cx("label", props.overlay && "sr-only")} title="Named looks you saved: apply one to this drawing, or make the look of this one what its tool starts from.">
            Look
          </span>
          <Select
            size="sm"
            className={props.overlay ? "max-w-[112px]" : "max-w-[140px]"}
            value={chosen}
            label="Style template"
            options={[{ value: "", label: "template…" }, ...book.templates.map((template) => ({ value: template.name, label: template.name }))]}
            onChange={(name) => {
              const picked = findTemplate(book, name);
              setChosen(name);
              if (picked) patch(picked.style);
            }}
          />
          {chosen && (
            <button
              type="button"
              className="btn btn-sm btn-ghost px-1"
              title={`Delete the template ${chosen}`}
              onClick={() => {
                setBook(removeTemplate(book, chosen));
                setChosen("");
              }}
            >
              ×
            </button>
          )}
          {naming === null ? (
            <button type="button" className="btn btn-sm px-1.5" title="Save the look of this drawing as a named template" onClick={() => setNaming("")}>
              Save look
            </button>
          ) : (
            <span className="flex items-center gap-1">
              <input
                className={cx("field field-sm w-[120px] text-read", naming !== "" && nameProblem && "field-bad")}
                value={naming}
                autoFocus
                placeholder="template name"
                aria-label="Template name"
                title={nameProblem ?? "the name of the template"}
                onChange={(event) => setNaming(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape") setNaming(null);
                  if (event.key === "Enter" && !nameProblem) {
                    setBook(saveTemplate(book, naming, look));
                    setChosen(naming.trim());
                    setNaming(null);
                  }
                }}
              />
              <button
                type="button"
                className="btn btn-sm px-1.5"
                disabled={nameProblem !== null}
                title={nameProblem ?? "Save the template"}
                onClick={() => {
                  setBook(saveTemplate(book, naming, look));
                  setChosen(naming.trim());
                  setNaming(null);
                }}
              >
                Save
              </button>
              <button type="button" className="btn btn-sm btn-ghost px-1" onClick={() => setNaming(null)}>
                cancel
              </button>
            </span>
          )}
          <button type="button" className="btn btn-sm px-1.5" title={`What a new ${drawingName(drawing.kind)} starts with: the look of this one`} onClick={() => setBook(setDefault(book, drawing.kind, look))}>
            Make default
          </button>
          {own && (
            <button type="button" className="btn btn-sm btn-ghost px-1.5" title={`Go back to the look a ${drawingName(drawing.kind)} had before you chose a default (${toolStyle(drawing.kind).color})`} onClick={() => setBook(setDefault(book, drawing.kind, null))}>
              Reset default
            </button>
          )}
          </span>
          {props.overlay && (
            <button type="button" className={cx("btn btn-sm px-1.5", lookOpen && "btn-strong")} aria-expanded={lookOpen} data-draw-look-toggle title="Templates, and the look a new drawing of this tool starts with" onClick={() => setLookOpen((was) => !was)}>
              Look
              <Caret />
            </button>
          )}
          <span className="ml-auto flex items-center gap-2">
            {offers.map((offer) => (
              <button
                key={offer.action}
                type="button"
                className="btn btn-sm px-1.5"
                disabled={busy || props.alertsOff !== null}
                data-draw-alert={offer.action}
                title={props.alertsOff ?? `${offer.label.replace("...", "")}: ${offer.detail}`}
                onClick={() => (offer.action === "levels" ? props.onLevels(drawing) : alertNow({ on: offer.action === "exit" ? "exit" : "enter" }))}
              >
                {offer.action === "enter" ? "Alert on enter" : offer.action === "exit" ? "Alert on exit" : offer.action === "levels" ? "Alert levels" : "Alert when crossed"}
              </button>
            ))}
            {bell !== "none" && (
              <span className={cx("flex items-center gap-1", bell === "fired" ? "text-amber" : "text-fg-dim")} data-draw-bell={bell} title={bell === "fired" ? "every alert of this drawing has fired" : "an alert of this drawing is waiting"}>
                <BellIcon filled={bell === "fired"} />
                <span>{live.length === 1 ? (bell === "fired" ? "fired" : "waiting") : `${live.length} alerts`}</span>
                <button type="button" className="btn btn-sm btn-ghost px-1" disabled={busy} title="Remove the alerts of this drawing" onClick={() => run(() => clearDrawingAlerts(host, drawing.id))}>
                  clear
                </button>
              </span>
            )}
            <button type="button" className="btn btn-sm px-1.5 hover:text-ask" title="Delete this drawing (Delete)" onClick={() => props.onDelete(drawing)}>
              Delete
            </button>
          </span>
        </div>
      </div>
      {isRiskKind(drawing.kind) && <RiskBoxPanel drawing={drawing} host={host} coin={props.coin} name={props.name} szDecimals={props.szDecimals} pxMax={props.pxMax} last={props.last} plans={props.plans} spot={props.spot} replay={props.replay} />}
    </section>
  );
}
