// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The BOTS chip of the top bar (Desk Health has a Bots row with the same two controls): there only while programs on this machine are trading
// through the desk's local automation API (a task they started is listed, PAUSE BOTS holds them, or the API is on in a headless engine). A click opens the list: each
// task with its market, how far it got and the bot's own id for it, and the two buttons that matter when something is wrong:
// PAUSE BOTS (they stop quoting, positions and exchange stops stay; RESUME BOTS brings them back) and the desk's FLATTEN ALL.

import { useEffect, useRef, useState } from "react";
import { useInsideWindow } from "../placeMenu";
import { botsChip, botsSummary, cancelBotTask, isActive, pauseWhy, setBotsPaused, taskRow, useBots, type BotTask } from "../bots";
import { cx } from "../format";
import { pauseHint } from "../botsDesk";
import { openConnectBot } from "../connectBot";
import { toast, toastError } from "../toast";
import { usePausePress } from "../usePausePress";
import { CHIP_TONE } from "./header/HealthChips";
import { requestFlatten } from "./RiskControls";

function TaskLine(props: { task: BotTask; busy: boolean; onCancel: (task: BotTask) => void }) {
  const { task } = props;
  const row = taskRow(task);
  const active = isActive(task);
  return (
    <li className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 border-t border-line px-3 py-1.5 text-read" data-bots-task={task.task_id} data-state={task.state} title={row.title}>
      <div className="min-w-0">
        <div className="flex items-baseline gap-1.5 whitespace-nowrap">
          <span className="font-semibold text-fg-strong">{row.name}</span>
          <span className="num text-fg">{row.market}</span>
          <span className={cx("uppercase tracking-wider", task.state === "working" ? "text-fg-dim" : task.state === "paused" || task.state === "failed" ? "text-amber" : "text-fg-faint")}>{task.state === "paused" ? "held" : task.state}</span>
        </div>
        <div className="mt-0.5 flex items-center gap-2">
          <span className="relative h-[3px] w-24 shrink-0 bg-ink-600" aria-hidden="true">
            <span className="absolute inset-y-0 left-0 bg-fg-dim" style={{ width: row.progress }} />
          </span>
          <span className="num text-fg-dim" data-bots-progress>
            {row.progress}
          </span>
          <span className="num text-fg-faint">{row.filled}</span>
          <span className="min-w-0 truncate text-fg-faint" data-bots-client>
            {row.client}
          </span>
        </div>
      </div>
      {active ? (
        <button type="button" className="btn btn-sm btn-ghost px-1.5 text-read text-fg-dim hover:text-ask" disabled={props.busy} title={`Cancel this task: its resting orders go, a position and its exchange stop stay${task.client_id ? ` (client id ${task.client_id})` : ""}`} onClick={() => props.onCancel(task)} data-bots-cancel={task.task_id}>
          Cancel
        </button>
      ) : (
        <span />
      )}
    </li>
  );
}

/** The chip and its list. Nothing at all while there is nothing to say. */
export function BotsChip() {
  const view = useBots();
  const chip = botsChip(view);
  const counts = usePausePress(view?.paused ?? false);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  useInsideWindow(open, panel);
  useEffect(() => {
    if (!open) return;
    const close = (event: MouseEvent) => {
      if (!ref.current?.contains(event.target as Node)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setOpen(false);
      trigger.current?.focus();
    };
    window.addEventListener("mousedown", close);
    window.addEventListener("keydown", escape);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("keydown", escape);
    };
  }, [open]);
  if (!view || !chip) return null;
  const run = async (what: string, action: () => Promise<unknown>, done?: string) => {
    setBusy(true);
    try {
      await action();
      if (done) toast(done, "ok");
    } catch (error) {
      toastError(what, error);
    } finally {
      setBusy(false);
    }
  };
  const amber = chip.tone === "amber";
  const why = pauseWhy(view);
  return (
    <div ref={ref} className="relative shrink-0" data-chip data-bots>
      <button
        ref={trigger}
        type="button"
        className={cx("chip chip-act shrink-0 whitespace-nowrap", amber ? CHIP_TONE.warn : CHIP_TONE.info)}
        title={chip.title}
        aria-haspopup="dialog"
        aria-expanded={open}
        data-bots-chip
        data-paused={view.paused ? "1" : "0"}
        onClick={() => setOpen(!open)}
      >
        <span className={cx("h-1.5 w-1.5 rounded-full", amber ? "bg-amber" : view.tasks.some(isActive) ? "pulse bg-fg-dim" : "bg-fg-faint")} />
        <span className="fit-long-1">{chip.label}</span>
        <span className="fit-short-1">{chip.short}</span>
      </button>
      {open && (
        <div ref={panel} data-overlay data-bots-panel role="dialog" aria-label="Bots" className="absolute right-0 top-full z-50 mt-2 w-[440px] max-w-[92vw] rounded-card border border-line-strong bg-elevated shadow-[0_16px_40px_rgba(var(--k-shadow),0.55)]">
          <div className="flex items-baseline justify-between gap-2 px-3 py-1.5">
            <span className="label">Bots · local automation API{view.headless ? " · headless engine" : ""}</span>
            <span className="num text-read text-fg-faint">{view.working} working</span>
          </div>
          <p className={cx("px-3 pb-1.5 text-read leading-snug", amber ? "text-amber" : "text-fg-dim")} data-bots-summary>
            {botsSummary(view)}
          </p>
          {why && (
            <p className="px-3 pb-1.5 text-read leading-snug text-fg" data-bots-why data-reason={view.pause?.reason}>
              <span className="font-semibold uppercase tracking-wider text-amber">Why ({why.name}):</span> {why.text}
            </p>
          )}
          {view.tasks.length > 0 ? (
            <ul className="max-h-[300px] overflow-y-auto" data-bots-list>
              {view.tasks.slice(0, 40).map((task) => (
                <TaskLine key={task.task_id} task={task} busy={busy} onCancel={(t) => run("Cancel", () => cancelBotTask(t.task_id), `Canceled ${t.client_id ?? `task ${t.task_id}`}`)} />
              ))}
            </ul>
          ) : (
            <div className="border-t border-line px-3 py-2 text-read text-fg-faint">No tasks yet. A bot places one with POST /api/ext/v1/intents (Setup, Feeds & MCP, Python starter client).</div>
          )}
          <div className="flex items-center justify-between gap-2 border-t border-line px-3 py-2">
            <button
              type="button"
              className={cx("btn px-2.5 text-read", view.paused ? "border-amber/70 text-amber" : "")}
              disabled={busy}
              data-bots-pause={view.paused ? "resume" : "pause"}
              title={pauseHint(view.paused)}
              onClick={(event) => counts(event) && run(view.paused ? "Resume bots" : "Pause bots", () => setBotsPaused(!view.paused), view.paused ? "Bots resumed" : "Bots paused: their orders are pulled, new intents are refused")}
            >
              {view.paused ? "Resume bots" : "Pause bots"}
            </button>
            <button
              type="button"
              className="btn px-2.5 text-read"
              data-bots-connect
              title="Make a token for a bot and copy the line that connects it: a bot written for the Python SDK changes one line"
              onClick={() => {
                setOpen(false);
                openConnectBot();
              }}
            >
              Connect a bot
            </button>
            <button
              type="button"
              className="btn px-2.5 text-read text-ask"
              data-bots-flatten
              title="FLATTEN ALL: cancel the resting orders, then close every perp position with reduce-only orders; their stops and targets go with them (asks first)"
              onClick={() => {
                setOpen(false);
                requestFlatten();
              }}
            >
              Flatten all
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
