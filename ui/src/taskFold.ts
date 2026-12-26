// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The list of task cards beside the chart. A working task always stands as its card. Of the finished ones only the newest stands as a
// card, and only while nothing works; every other one is behind ONE line ("+N earlier finished tasks", or "N finished tasks" beside a
// working task) with Show and Dismiss all. Before v1.2.0 every finished task stayed as a card of its own until it was dismissed (the
// desk keeps twelve of each kind): after a dozen trades the stack took 45 % of the centre column, the chart at 1920x1080 fell under
// 40 % of the window, and the stack's last row was cut by its box.

/** One card of the list. */
export interface TaskItem<T> {
  key: string;
  /** when the task finished, ms; null while it works */
  done: number | null;
  /** its engine ids, the newest last (a moved ladder is a chain of grids): what `POST /api/dismiss` takes */
  ids: number[];
  /** whether Dismiss takes it: a finished iceberg has no Dismiss (the desk drops the oldest by itself) */
  dismissable: boolean;
  /** it ended as it should: on the new desk its card leaves by itself (`DONE_CARD_MS`); one that failed or was stopped stays until the person has seen it */
  well?: boolean;
  node: T;
}

export interface TaskPlan<T> {
  /** the working tasks, in the list's own order */
  working: TaskItem<T>[];
  /** the finished cards on screen: none beside a working task, the newest when nothing works, all of them when the person asked for the list */
  shown: TaskItem<T>[];
  /** the finished tasks behind the fold's line */
  folded: TaskItem<T>[];
  /** every finished task, newest first */
  finished: TaskItem<T>[];
  /** whether the fold's line stands: a finished task is not on screen unless the person asks for the list */
  fold: boolean;
}

const newest = (item: TaskItem<unknown>): number => Math.max(...item.ids, 0);

/** How long the card of a task that ended well stands in the ticket of the new desk: a minute, then it is behind the fold's line. */
export const DONE_CARD_MS = 60_000;

/** What the list shows: `showAll` is the person's own choice (the fold's Show), off by default; `now`: the new desk's clock, by which a card that is done leaves. */
export function planTasks<T>(items: readonly TaskItem<T>[], showAll: boolean, now?: number): TaskPlan<T> {
  const working = items.filter((item) => item.done === null);
  const finished = items
    .filter((item) => item.done !== null)
    // newest first; two that finished in the same millisecond: the later engine id first
    .sort((a, b) => (b.done as number) - (a.done as number) || newest(b) - newest(a));
  // beside a working task every finished one is behind the line; with nothing working the newest finished one is a card
  const gone = now !== undefined && finished.length > 0 && finished[0].well === true && now - (finished[0].done as number) >= DONE_CARD_MS;
  const byDefault = working.length > 0 || gone ? 0 : 1;
  const shown = showAll ? finished : finished.slice(0, byDefault);
  return { working, shown, folded: finished.slice(shown.length), finished, fold: finished.length > byDefault };
}

/** The fold's line: `finished` tasks in all, `shown` of them as cards; `open` when the person asked for the whole list. */
export function foldText(finished: number, shown: number, open: boolean): string {
  const tasks = (count: number, what: string) => `${count} ${what} task${count === 1 ? "" : "s"}`;
  if (open) return `${tasks(finished, "finished")} listed`;
  return shown === 0 ? tasks(finished, "finished") : `+${tasks(finished - shown, "earlier finished")}`;
}

/** One line of a folded card: a text and its tone. */
export interface FoldedNote {
  text: string;
  tone: "bad" | "warn";
}

/**
 * What a folded card still has to say, a line each: why the task failed (`reason`, the words the card shows when it is whole), a warning
 * of its own, and why its own button did not work (`error`). A task that ended well and a button that worked say nothing.
 */
export function foldedNotes(input: { reason?: string | null; failed?: boolean; warn?: string | null; error?: string }): FoldedNote[] {
  const notes: FoldedNote[] = [];
  if (input.failed && input.reason) notes.push({ text: input.reason, tone: "bad" });
  if (input.warn) notes.push({ text: input.warn, tone: "warn" });
  if (input.error) notes.push({ text: input.error, tone: "bad" });
  return notes;
}

/** The least of a task card that is worth a box: its header and one line. */
const LEAST_PX = 56;

/**
 * How tall the box of the task cards may be. `column` is the height of the column it stands in, `share` the part of it the box may take,
 * `room` what the column has left after its other things (the chart at its least height, the Perp Pulse, the fold's line, the gaps) and
 * `first` the height of the box's first card. The box keeps to the room, so the column does not scroll for the tasks; where the room cannot hold
 * the first card (an R:R box asks the chart for more than the window has: the column scrolls then anyway) that card still stands whole, and of a
 * card taller than the share (a task opened whole on a small window: it scrolls inside the box) its header and one line at least.
 */
export function taskBoxCap(column: number, share: number, room: number, first: number): number {
  const byShare = column * share;
  const least = first <= byShare ? first : LEAST_PX;
  return Math.max(0, Math.min(byShare, Math.max(room, least)));
}

/**
 * The height of a list that scrolls, fitted to whole rows: the tallest run of rows from the top that fits `cap`. `heights` are the rows'
 * heights and `gap` the space between two. Null when everything fits (the list needs no fitting). A first row taller than `cap` cannot be
 * shown whole: the list is then `cap` tall and that row scrolls inside it.
 */
export function wholeRowsHeight(heights: readonly number[], gap: number, cap: number): number | null {
  let sum = 0;
  for (let i = 0; i < heights.length; i += 1) {
    const next = sum + (i === 0 ? 0 : gap) + heights[i];
    if (next > cap + 0.5) return i === 0 ? Math.floor(cap) : sum;
    sum = next;
  }
  return null;
}
