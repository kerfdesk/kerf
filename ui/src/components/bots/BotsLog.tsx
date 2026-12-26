// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The log under the list (v1.3.1, look-131: kerf-bots-v5), the third panel of the BOTS screen, in three tabs. Activity: what the bots did,
// newest first, a row an event with its bot. Orders in flight: one market's book with the bots' resting orders on it and their fills on a
// tape (the view the screen had before, as it was). Refused: what KERF did not send, with the rule and the server's words.
// The core keeps no journal of all bots: the rows are each bot's own journal, events and flow, merged by time (src/botsPanels.ts). So the
// log goes back as far as each bot's journal does, and it has no "took" column: the desk measures the answer time of a bot (its p95 is in
// the card), not of each order.

import { deskTimeHead, deskTimeTip, deskZoneName, useDeskZone } from "../../deskTime";
import { useMemo, useState, type ReactNode } from "react";
import type { BotRow } from "../../botsDesk";
import type { Ink, Look } from "../../botsLook";
import type { BotsMinute } from "../../botsMinute";
import { activityRows, clock, hiddenLines, LINES_KEY, LINES_NAME, readLines, refusedRows, shownActivity, type ActivityLines, type ActivityRow, type LogTab } from "../../botsPanels";
import { cx } from "../../format";
import { useWidth } from "../ui";
import { CHIP } from "./look";
import { OrdersInFlight } from "./OrdersInFlight";

const GRID = "grid items-baseline gap-x-3 px-3 grid-cols-[calc(88px+7*var(--k-fs-step))_minmax(90px,170px)_minmax(0,1fr)_minmax(64px,110px)]";
const INK: Record<Ink, string> = { lime: "text-bid", sky: "text-side-sell", red: "text-ask", amber: "text-amber", dim: "text-fg", fg: "text-fg" };

/** A log narrower than this (a window of 855 px) gives the bot's name and the price less room, so that what happened stays on one line. */
const NARROW_PX = 600;
// (the time and the price grow with the base size, as in the wide grid: 62 px held "15:19:51" at 12 px and broke it in two at 15)
const GRID_NARROW = "grid items-baseline gap-x-3 px-3 grid-cols-[calc(62px+7*var(--k-fs-step))_86px_minmax(0,1fr)_calc(68px+5*var(--k-fs-step))]";

/** The choice of Activity's lines, kept in this browser: fills and refusals where a new browser starts, everything a press away. */
function useLines(): [ActivityLines, (lines: ActivityLines) => void] {
  const [lines, setLines] = useState<ActivityLines>(() => readLines(typeof localStorage === "undefined" ? null : localStorage.getItem(LINES_KEY)));
  return [
    lines,
    (next) => {
      setLines(next);
      try {
        localStorage.setItem(LINES_KEY, next);
      } catch {
        // a private window keeps nothing
      }
    },
  ];
}

/** The choice in the table's head, beside "What happened": two chips and, while lines are left out, how many (a press shows them). */
function LinesChoice({ lines, hidden, onLines }: { lines: ActivityLines; hidden: number; onLines: (lines: ActivityLines) => void }) {
  return (
    <span className="flex min-w-0 items-center gap-1" data-activity-lines={lines}>
      <span className="mr-1 shrink-0">What happened</span>
      <span className="flex shrink-0 items-center gap-0.5" role="radiogroup" aria-label="Lines of the log">
        {(["fills", "all"] as const).map((v) => (
          <button
            key={v}
            type="button"
            role="radio"
            aria-checked={lines === v}
            className={CHIP}
            title={v === "fills" ? "Fills, refusals, the exchange's rejections and the desk's events: what became of the bots' orders" : "The orders and cancels the bots sent as well: a quoting bot sends them every few seconds"}
            onClick={() => onLines(v)}
            data-activity-choice={v}
          >
            {LINES_NAME[v]}
          </button>
        ))}
      </span>
      {hidden > 0 && (
        <button type="button" className="min-w-0 cursor-pointer truncate bg-transparent font-sans text-read text-fg-faint underline decoration-ink-600 underline-offset-2 hover:text-fg" title="Shows every line" onClick={() => onLines("all")} data-activity-hidden={hidden}>
          {hiddenLines(hidden)}
        </button>
      )}
    </span>
  );
}

function Rows({ rows, chosen, onChoose, none, choice }: { rows: ActivityRow[]; chosen: number | null; onChoose: (id: number) => void; none: string; choice?: ReactNode }) {
  const [box, width] = useWidth<HTMLDivElement>(900);
  const grid = width < NARROW_PX ? GRID_NARROW : GRID;
  return (
    // a bot's name in a row is a cell of this table: it chooses the bot, as a row of the list does
    <div ref={box} className="bv-scroll min-h-0 flex-1 overflow-auto" data-bots-activity data-plain-press="a cell of the log's table">
      <div className={cx(grid, "sticky top-0 z-[1] h-[28px] !items-center bg-panel font-sans text-read text-fg-faint")}>
        <span className="whitespace-nowrap" title={deskTimeTip()}>{width < NARROW_PX ? deskZoneName() : deskTimeHead()}</span>
        <span>Bot</span>
        {choice ?? <span>What happened</span>}
        <span className="text-right">Price</span>
      </div>
      {rows.length === 0 && (
        <p className="px-3 py-2 font-sans text-value text-fg-faint" data-bots-activity-none>
          {none}
        </p>
      )}
      {rows.map((r, k) => (
        <div key={`${r.at}-${r.id}-${k}`} className={cx(grid, "min-h-[28px] py-[5px] font-sans text-value hover:bg-ink-800/60")} data-activity-row={r.refusal ? "refusal" : "event"} title={r.raw}>
          <span className="whitespace-nowrap text-fg-faint" data-activity-time>{clock(r.at)}</span>
          <button
            type="button"
            className={cx("min-w-0 cursor-pointer truncate bg-transparent text-left font-sans text-value hover:text-fg", chosen === r.id ? "text-fg" : "text-fg-dim")}
            title={`Show ${r.bot}'s card`}
            onClick={() => onChoose(r.id)}
          >
            {r.bot}
          </button>
          <span className="min-w-0 whitespace-normal [overflow-wrap:anywhere]">
            <span className={INK[r.ink]}>{r.what}</span>
            {/* the server's words of a refusal are a line of their own; a size stays beside its event */}
            {r.detail && <span className={cx("text-fg-faint", r.refusal && "block")}>{r.refusal ? r.detail : ` · ${r.detail}`}</span>}
          </span>
          <span className="text-right text-fg-dim">{r.price}</span>
        </div>
      ))}
    </div>
  );
}

export function BotsLog({
  rows,
  flight,
  minute,
  look,
  tab,
  motion,
  chosen,
  onChoose,
}: {
  rows: BotRow[];
  /** the rows of Orders in flight: the same bots, their resting orders held for a moment while a bot re-places them */
  flight: BotRow[];
  minute: BotsMinute;
  look: Look;
  tab: LogTab;
  motion: boolean;
  chosen: number | null;
  onChoose: (id: number) => void;
}) {
  useDeskZone();
  const activity = useMemo(() => activityRows(rows, look), [rows, look]);
  const [lines, setLines] = useLines();
  if (tab === "flight")
    return (
      <div className="bv-scroll flex min-h-0 flex-1 flex-col overflow-auto p-3" data-bots-flight>
        <OrdersInFlight rows={flight} motion={motion} look={look} minute={minute} />
      </div>
    );
  if (tab === "refused")
    return <Rows rows={refusedRows(activity)} chosen={chosen} onChoose={onChoose} none="No refusal in the bots' journals: nothing was held back at KERF." />;
  const shown = shownActivity(activity, lines);
  return (
    <Rows
      rows={shown.rows}
      chosen={chosen}
      onChoose={onChoose}
      none={shown.hidden > 0 ? "No fill and no refusal yet: the bots' orders are under Everything." : "Nothing yet: the orders, fills and refusals of the bots come here as they happen."}
      choice={<LinesChoice lines={lines} hidden={shown.hidden} onLines={setLines} />}
    />
  );
}
