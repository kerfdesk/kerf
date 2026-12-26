// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The card of a working ladder under the ticket (the Night layout): the grid's name and where it rests, a row for each level (side, size,
// price, state) with its own Cancel, a line of progress (how many levels and how many dollars have filled) and PULL, which takes every level
// that is still resting off the book in one request. Everything is the ladder's own (`state.ladders`, src/ladder.ts); the take-profits of the
// grid and a move that is on its way keep their buttons (Cancel TPs, Cancel move), and a finished grid says how it ended with a Dismiss.
// It is the ticket's card for a ladder (the ticket's list of working tasks, ChasePanel's WorkingList, draws it in place of the classic card
// when the desk is the Night layout); the cards of the other tasks (Smart Maker, TWAP, Iceberg ...) stay as they were.

import { useState } from "react";
import { cx, fmtSizeUsd, pxText } from "../../format";
import { chainText, endNote, type LadderRow } from "../../ladder";
import { explain } from "../../errors";
import { post } from "../../store";
import { toast } from "../../toast";
import type { Ladder, LadderLevel, OrderState } from "../../types";
import { StatusLabel, type Tone } from "../kit";
import { ActionButton } from "../ui";

const STATE_WORD: Record<OrderState, string> = {
  pending: "placing",
  resting: "resting",
  filled: "filled",
  canceled: "canceled",
  rejected: "rejected",
};
const STATE_TONE: Record<OrderState, string> = {
  pending: "text-fg-faint",
  resting: "text-fg-faint",
  filled: "text-bid",
  canceled: "text-fg-faint",
  rejected: "text-ask",
};

/** The phase of a grid as the chip at the card's head says it. */
function phaseChip(ladder: Ladder): { tone: Tone; text: string } {
  switch (ladder.phase) {
    case "placing":
      return { tone: "quiet", text: "PLACING" };
    case "working":
      return { tone: "ok", text: "ON EXCHANGE" };
    case "take-profit":
      return { tone: "ok", text: "TAKE-PROFIT" };
    case "settling":
      return { tone: "warn", text: "SETTLING" };
    case "failed":
      return { tone: "bad", text: "FAILED" };
    case "pulled":
      return { tone: "quiet", text: "PULLED" };
    default:
      return { tone: "quiet", text: "DONE" };
  }
}

function LevelRow(props: {
  ladder: Ladder;
  level: LadderLevel;
  index: number;
}) {
  const { ladder, level } = props;
  const open =
    (level.state === "resting" || level.state === "pending") &&
    level.oid != null;
  const partial = level.state !== "filled" && Number(level.filled) > 0;
  return (
    <div
      className="num flex items-center justify-between gap-2 border-t border-line py-1 text-value"
      data-ladder-level={props.index}
      data-level-state={level.state}
      title={level.message ? explain(level.message) : undefined}
    >
      {/* at least 68 px, more when the text is larger or the size longer: the side and size never run into the price */}
      <span
        className={cx(
          "min-w-[68px] shrink-0 whitespace-nowrap",
          ladder.is_buy ? "text-bid" : "text-side-sell",
        )}
      >
        {ladder.is_buy ? "buy" : "sell"} {level.sz}
      </span>
      <span className="min-w-0 flex-1 text-fg">{pxText(level.px)}</span>
      <span
        className={cx("shrink-0 whitespace-nowrap", STATE_TONE[level.state])}
      >
        {STATE_WORD[level.state]}
        {partial && <span className="ml-1 text-bid">{level.filled}</span>}
      </span>
      <span className="w-[62px] shrink-0 text-right">
        {open && (
          <ActionButton
            className="btn btn-sm"
            title="Cancel this level; the others stay on the book"
            onError={(message) =>
              message &&
              toast(
                `${ladder.coin} level ${pxText(level.px)} not canceled: ${message}`,
                "error",
              )
            }
            onClick={() =>
              post("/api/orders/cancel", { coin: ladder.coin, oid: level.oid })
            }
            data={{ "ladder-level-cancel": String(props.index) }}
          >
            Cancel
          </ActionButton>
        )}
      </span>
    </div>
  );
}

/** The card of one grid (a row of src/ladder.ts: the current grid of a chain and the chain's ids). */
export function NightLadderCard(props: { row: LadderRow }) {
  const { ladder } = props.row;
  const [error, setError] = useState("");
  // the levels are listed whole in a window that has the room; in a short one the card is its head and its progress line until its "+" is pressed
  // (the ticket above it then keeps its Urgency row on screen)
  const [open, setOpen] = useState(() => typeof window === "undefined" || window.innerHeight >= 840);
  const active = !ladder.finished_ms;
  const entriesOpen = ladder.levels.some(
    (l) => l.state === "resting" || l.state === "pending",
  );
  const tpsOpen = ladder.tps.some(
    (t) => t.state === "resting" || t.state === "pending",
  );
  const chip = phaseChip(ladder);
  const chain = chainText(props.row);
  const filledPct =
    ladder.total_usd > 0
      ? Math.min(1, ladder.filled_usd / ladder.total_usd)
      : 0;
  const working = ladder.phase === "working" || ladder.phase === "take-profit";
  return (
    <section
      className={cx(
        "rounded-[12px] border bg-panel px-3 py-[11px]",
        active ? "border-bid/25" : "border-line",
      )}
      data-ladder-card={ladder.id}
      data-ladder-chain={props.row.chain.join(",")}
      data-ladder-phase={ladder.phase}
    >
      <div className="mb-2 flex items-center gap-2">
        <span
          aria-hidden="true"
          className={cx("bv-dot", working ? "bv-pulse bg-lime" : "bg-ink-550")}
        />
        <span className="min-w-0 truncate text-value font-semibold text-fg-strong">
          {ladder.is_buy ? "Buy" : "Sell"} ladder #{ladder.id} · {ladder.coin}
        </span>
        <span className="ml-auto flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            className="inline-flex h-6 w-6 items-center justify-center rounded-ctl text-fg-faint hover:text-fg"
            aria-expanded={open}
            aria-label={`${open ? "Fold" : "Show"} the levels of ladder #${ladder.id}`}
            title={open ? "Fold the levels" : "Show the levels"}
            data-ladder-fold
            onClick={() => setOpen(!open)}
          >
            {open ? "−" : "+"}
          </button>
          <StatusLabel
            tone={chip.tone}
            title={ladder.reason ? explain(ladder.reason) : undefined}
          >
            {chip.text}
          </StatusLabel>
        </span>
      </div>
      {chain && (
        <div
          className="mb-1 text-read text-fg-faint"
          data-ladder-chain-note
          title="A move of the grid pulls its open entries and lays the rest out again under a new id: it is the same task, and every button here acts on the grid that is current"
        >
          {chain}
        </div>
      )}
      {open && (
        <div className="max-h-[190px] overflow-y-auto" data-ladder-levels>
          {ladder.levels.map((level, i) => (
            <LevelRow key={i} ladder={ladder} level={level} index={i} />
          ))}
        </div>
      )}
      {ladder.reason && !active && (
        <div
          className={cx(
            "mt-1 whitespace-pre-line text-read",
            ladder.phase === "failed" ? "text-ask" : "text-fg-dim",
          )}
        >
          {explain(ladder.reason)}
        </div>
      )}
      <div className={cx("flex items-center gap-2", open && "mt-2")} data-ladder-progress>
        <span className="bv-bar min-w-[24px]" aria-hidden="true">
          <span style={{ width: `${filledPct * 100}%` }} />
        </span>
        <span className="num shrink-0 whitespace-nowrap text-read text-fg-dim">
          {ladder.filled_levels} of {ladder.levels.length} ·{" "}
          {fmtSizeUsd(ladder.filled_usd)} of {fmtSizeUsd(ladder.total_usd)}
        </span>
        {props.row.pending && (
          <ActionButton
            className="btn btn-sm"
            onError={setError}
            title="The grid was moved and its new levels are not up yet: this cancels the move, and no new grid will start"
            onClick={async () => {
              const answer = await post<{
                id: number;
                asked?: number;
                move_dropped?: boolean;
              }>("/api/ladder/cancel", { id: ladder.id });
              toast(endNote(answer, "canceled"), "info");
            }}
          >
            Cancel move
          </ActionButton>
        )}
        {tpsOpen && (
          <ActionButton
            className="btn btn-sm"
            onError={setError}
            title="Cancel the take-profits of the grid too"
            onClick={async () => {
              const answer = await post<{
                id: number;
                asked?: number;
                move_dropped?: boolean;
              }>("/api/ladder/cancel", { id: ladder.id });
              if (
                answer?.move_dropped ||
                (answer?.asked != null && answer.asked !== answer.id)
              )
                toast(endNote(answer, "canceled"), "info");
            }}
          >
            Cancel TPs
          </ActionButton>
        )}
        {entriesOpen && (
          <ActionButton
            className="btn btn-sm !border-ask/30 !text-ask"
            onError={setError}
            title="Pull the ladder: cancel every level that still rests, in one request; take-profits keep working"
            onClick={async () => {
              const answer = await post<{
                id: number;
                asked?: number;
                move_dropped?: boolean;
              }>("/api/ladder/pull", { id: ladder.id });
              if (
                answer?.move_dropped ||
                (answer?.asked != null && answer.asked !== answer.id)
              )
                toast(endNote(answer, "pulled"), "info");
            }}
          >
            Pull
          </ActionButton>
        )}
        {!active && (
          <ActionButton
            className="btn btn-sm"
            onError={setError}
            title="Take the finished ladder off the list"
            onClick={async () => {
              // the earlier grids of the chain were this task too: they go with it
              for (const id of props.row.chain)
                await post("/api/dismiss", { id }).catch(() => {});
            }}
          >
            Dismiss
          </ActionButton>
        )}
      </div>
      {error && (
        <div
          role="status"
          className="mt-1 whitespace-pre-line text-read text-ask"
        >
          {error}
        </div>
      )}
    </section>
  );
}
