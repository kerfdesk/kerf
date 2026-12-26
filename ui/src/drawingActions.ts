// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// What the chart's drawings do on the desk: the alerts a drawing sets (each asked of the desk, the
// refusals shown as the desk words them, the ones that went through kept as the drawing's own) and
// the alerts that go when it does. The arithmetic is in drawingAlerts.ts; this file is the part that
// talks to the core.

import { alertAsks, alertIdsOf, type AlertChoice } from "./drawingAlerts";
import type { AlertLink, Drawing } from "./drawings";
import { withLinks } from "./drawingAlerts";
import { explainError } from "./errors";
import { getSnapshot, post } from "./store";
import { toast, toastError } from "./toast";

/** The chart's side of it: the drawing as it is now, and a way to change it. */
export interface DrawingHost {
  drawingById(id: string): Drawing | null;
  updateDrawing(id: string, change: (drawing: Drawing) => Drawing): void;
}

/** What `POST /api/alerts` answers. */
interface Added {
  id: number;
  way: "up" | "down";
  level: number;
}

/** How many alerts went through, and why the others did not (the desk's words). */
export interface AlertOutcome {
  made: number;
  refused: string[];
}

/**
 * Sets the alerts a drawing asks for and keeps the ones the desk took with the drawing (its bell).
 * An alert the desk refuses (it would fire at once, no price for the market yet) is said as it
 * came and the rest are still set.
 */
export async function setDrawingAlerts(host: DrawingHost, drawingId: string, coin: string, name: string, choice: AlertChoice = {}): Promise<AlertOutcome> {
  const drawing = host.drawingById(drawingId);
  if (!drawing) return { made: 0, refused: [] };
  const asks = alertAsks(drawing, coin, choice);
  if (typeof asks === "string") {
    toast(`${name}: ${asks}`, "warn");
    return { made: 0, refused: [asks] };
  }
  const made: AlertLink[] = [];
  const refused: string[] = [];
  for (const ask of asks) {
    try {
      const added = await post<Added>("/api/alerts", ask.body);
      made.push({ id: added.id, what: ask.what });
    } catch (error) {
      refused.push(`${ask.what}: ${explainError(error)}`);
      toastError(`Alert on the ${ask.what} of ${name} not set`, error);
    }
  }
  if (made.length > 0) {
    host.updateDrawing(drawingId, (current) => withLinks(current, made));
    toast(made.length === 1 ? `Alert set: ${name}, ${made[0].what}` : `${made.length} alerts set: ${name}`, "ok");
  }
  return { made: made.length, refused };
}

/** Takes alerts off the desk. An alert already gone (fired and removed, or removed elsewhere) is not an error. */
export async function removeAlertIds(ids: readonly number[]): Promise<void> {
  for (const id of ids) {
    try {
      await post("/api/alerts/remove", { id });
    } catch (error) {
      if (!/no such alert/i.test((error as Error).message)) toastError("Alert not removed", error);
    }
  }
}

/** The alerts of a drawing that are on the desk now. */
export function alertsOnDesk(drawing: Pick<Drawing, "alerts">): number[] {
  return alertIdsOf(drawing, getSnapshot().state?.price_alerts);
}

/** Removes the alerts a drawing set and forgets them in the drawing. */
export async function clearDrawingAlerts(host: DrawingHost, drawingId: string): Promise<void> {
  const drawing = host.drawingById(drawingId);
  if (!drawing) return;
  await removeAlertIds(alertsOnDesk(drawing));
  host.updateDrawing(drawingId, (current) => {
    const { alerts: _gone, ...rest } = current;
    return rest;
  });
}
