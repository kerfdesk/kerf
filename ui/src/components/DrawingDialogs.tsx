// The two questions a drawing asks before it acts: which levels of a Fibonacci get an alert, and
// whether the alerts a drawing set go with it when it is deleted.

import { useState } from "react";
import { FIB_ALERT_DEFAULT, removalNote } from "../drawingAlerts";
import { fibExtLevels, fibLevels, ratioText } from "../drawingGeometry";
import type { Drawing } from "../drawings";
import { fmtTickPx } from "../format";
import { ConfirmDialog } from "./ui";

/** The levels a Fibonacci has, to choose from. */
function levelsOf(drawing: Drawing) {
  if (drawing.kind === "fib" && drawing.b) return fibLevels(drawing.a, drawing.b, drawing.extra === true);
  if (drawing.kind === "fibext" && drawing.b && drawing.c) return fibExtLevels(drawing.a, drawing.b, drawing.c);
  return [];
}

/** Price alerts on the levels of a Fibonacci that the user ticks. */
export function FibAlertDialog(props: { drawing: Drawing; szDecimals: number; pxMax: number; onSet: (ratios: number[]) => Promise<unknown>; onClose: () => void }) {
  const levels = levelsOf(props.drawing);
  const [chosen, setChosen] = useState<number[]>(() => levels.filter((line) => FIB_ALERT_DEFAULT.includes(line.ratio)).map((line) => line.ratio));
  const toggle = (ratio: number) => setChosen((now) => (now.includes(ratio) ? now.filter((r) => r !== ratio) : [...now, ratio]));
  return (
    <ConfirmDialog title="Alerts on Fibonacci levels" confirmLabel={`Set ${chosen.length} alert${chosen.length === 1 ? "" : "s"}`} onConfirm={() => (chosen.length > 0 ? props.onSet(chosen) : Promise.reject(new Error("Tick at least one level.")))} onClose={props.onClose}>
      <div>One price alert on each level you tick. The desk refuses a level the price is already at.</div>
      <div className="grid grid-cols-2 gap-x-4 gap-y-1" data-fib-levels>
        {levels.map((line) => (
          <label key={line.ratio} className="flex cursor-pointer items-center gap-2">
            <input type="checkbox" checked={chosen.includes(line.ratio)} onChange={() => toggle(line.ratio)} />
            <span className="num text-fg">{ratioText(line.ratio)}</span>
            <span className="num text-fg-dim">{fmtTickPx(line.px, props.szDecimals, props.pxMax)}</span>
          </label>
        ))}
      </div>
    </ConfirmDialog>
  );
}

/** Deleting a drawing that set alerts: they go with it, or stay on the desk. */
export function RemoveDrawingDialog(props: { drawing: Drawing; count: number; onRemove: (withAlerts: boolean) => Promise<unknown>; onClose: () => void }) {
  const [withAlerts, setWithAlerts] = useState(true);
  return (
    <ConfirmDialog title="Delete drawing" confirmLabel="Delete drawing" danger onConfirm={() => props.onRemove(withAlerts)} onClose={props.onClose}>
      <div>{removalNote(props.count)}</div>
      <label className="flex cursor-pointer items-center gap-2 text-fg">
        <input type="checkbox" checked={withAlerts} onChange={(event) => setWithAlerts(event.target.checked)} data-remove-alerts />
        Remove {props.count === 1 ? "the alert" : "the alerts"} too
      </label>
      <div className="text-fg-faint">Without the tick the {props.count === 1 ? "alert stays" : "alerts stay"} in the ALERTS tab and fire as set, with no drawing to show them.</div>
    </ConfirmDialog>
  );
}
