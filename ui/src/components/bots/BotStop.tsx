// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Stopping a bot and stopping them all, as the server carries it out (src/botsDesk.ts STOPS): the menu of the three ways, a second click
// for the two that leave a position without a stop or close it, and Stop all (the first way on every bot, after a second click). The same
// requests and the same guards as before v1.3.1; only where the buttons stand has changed (a bot's row and its card, the head of the list).

import { useState } from "react";
import { STOPS, stopReport, type BotRow } from "../../botsDesk";
import { botsApi } from "../../botsDeskApi";
import { counted } from "../../botsLook";
import { cx } from "../../format";
import { secondOfDouble } from "../../pressGuard";
import { useFloatMenu } from "../ticket/floatMenu";
import { BTN, BTN_ARMED, BTN_HEAD, ICON_BTN } from "./look";

export function StopMenu({
  row,
  onDone,
  compact,
}: {
  row: BotRow;
  onDone: (text: string, ok: boolean) => void;
  /** in a row of the list: a square for a button, the same menu */
  compact?: boolean;
}) {
  // over the page and by its button (a panel that scrolls would cut it off); a press outside it, Esc and a dialog that opens close it, as every menu (v1.3.1)
  const { open, setOpen, trigger, menu, style } = useFloatMenu(340);
  const [armed, setArmed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const toggle = () => {
    setOpen(!open);
    setArmed(null);
  };
  const run = async (id: string) => {
    const way = STOPS.find((s) => s.id === id)!;
    if (way.hold && armed !== id) {
      setArmed(id);
      return;
    }
    setBusy(true);
    try {
      const told = stopReport(await botsApi.stop(row.id, way.body), row.mode !== "live");
      // stopped, but the stop is not in the desk's file: said as a fault, with the desk's words
      onDone(told.notKept ? `${told.text}. ${told.notKept}` : told.text, told.ok && !told.notKept);
    } catch (e) {
      onDone((e as Error).message, false);
    } finally {
      setBusy(false);
      setOpen(false);
      setArmed(null);
    }
  };
  return (
    <span className="relative inline-flex" {...(compact ? { "data-row-stop": row.id } : { "data-stop-menu": row.id })}>
      <button
        ref={trigger}
        type="button"
        className={compact ? ICON_BTN : BTN}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={compact ? `Stop ${row.name}` : undefined}
        title={compact ? `Stop ${row.name}: three ways` : undefined}
        data-busy={busy || undefined}
        onClick={(e) => {
          e.stopPropagation();
          toggle();
        }}
      >
        {compact ? (
          <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
            <rect x="1.5" y="1.5" width="7" height="7" rx="1.2" fill="currentColor" />
          </svg>
        ) : (
          <>
            Stop
            <svg width="8" height="8" viewBox="0 0 8 8" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M1.5 3 4 5.5 6.5 3" />
            </svg>
          </>
        )}
      </button>
      {open && (
        <div ref={menu} role="menu" aria-label={`Stop ${row.name}`} data-overlay className="bv-modal fixed z-[60] p-1 shadow-lg" style={style} onClick={(e) => e.stopPropagation()}>
          {STOPS.map((way) => (
            <button
              key={way.id}
              type="button"
              role="menuitem"
              data-stop={way.id}
              className="flex w-full flex-col items-start gap-0.5 rounded-[8px] px-2 py-1.5 text-left hover:bg-ink-800"
              // the second click of a double click is not a press (N-1): "Click again" is read before it is answered, whatever Allow repeat clicks says
              onClick={(event) => !secondOfDouble(event, false) && void run(way.id)}
            >
              <span className={cx("text-value font-semibold", armed === way.id && "text-ask")}>{armed === way.id ? `Click again: ${way.label}` : way.label}</span>
              <span className="whitespace-normal text-read text-fg-faint">{way.what}</span>
            </button>
          ))}
        </div>
      )}
    </span>
  );
}

/** Stop all: the first way of Stop (orders off, stops kept) on every bot, after a second click. */
export function StopAll({ rows, onDone }: { rows: BotRow[]; onDone: (text: string, ok: boolean) => void }) {
  const [armed, setArmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const run = async () => {
    if (!armed) return setArmed(true);
    setArmed(false);
    setBusy(true);
    const way = STOPS[0];
    let bad = 0;
    const notKept: string[] = [];
    for (const row of rows) {
      try {
        const told = stopReport(await botsApi.stop(row.id, way.body), row.mode !== "live");
        if (!told.ok) bad += 1;
        else if (told.notKept) notKept.push(row.name);
      } catch {
        bad += 1;
      }
    }
    setBusy(false);
    const said = bad ? `${rows.length - bad} of ${counted(rows.length, "bot")} stopped; ${bad} not confirmed yet` : `${counted(rows.length, "bot")} stopped: orders off, stops kept`;
    onDone(notKept.length ? `${said}. NOT KEPT for ${notKept.join(", ")}: the stop could not be written, after a restart of KERF it trades again` : said, bad === 0 && notKept.length === 0);
  };
  return (
    <button
      type="button"
      className={cx(BTN_HEAD, armed && BTN_ARMED)}
      disabled={busy || rows.length === 0}
      onClick={(event) => !secondOfDouble(event, false) && void run()}
      onBlur={() => setArmed(false)}
      data-stop-all
      title={rows.length === 0 ? "No bot to stop yet" : STOPS[0].what}
    >
      {armed ? "Click again: stop all" : "Stop all"}
    </button>
  );
}
