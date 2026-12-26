// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The screen that takes the place of the desk once the engine has quit on purpose (store: `engineStopped`). The v1.3 look: the mark in a ring that
// pulses once in a while, what the engine left on the exchange (read from the last state the page had; the engine cancelled only KERF's own
// resting orders, see the quit dialog), and the one button that looks for an engine again. Nothing here asks the engine for anything.
import { deskClock, deskZoneName } from "../../deskTime";
import { useEffect, useMemo, useState } from "react";
import { cx, dexOf, symbolOf } from "../../format";
import { share } from "../../shareMode";
import { reconnectNow, useStore } from "../../store";
import { NEW_SIGN_IN } from "../../signIn";
import { paperKeepsNothing } from "../../paperFresh";
import type { ExchangeStop, Order, Position } from "../../types";
import { partStop, partStopText } from "../../stopCover";
import { DexTag } from "../DexTag";
import { KerfMark } from "../KerfLogo";

interface Left {
  key: string;
  what: string;
  /** a position's market: its dex is said beside the symbol the words start with */
  coin?: string;
  /** the word on the right of the row */
  state: string;
  tone: "ok" | "warn" | "plain" | "dim";
}

/** A size without trailing zeros: 31.20 -> 31.2. */
const sizeText = (szi: string): string => {
  const n = Math.abs(Number(szi));
  if (!isFinite(n)) return szi;
  return String(Number(n.toFixed(8)));
};

/** The rows of "what is still on the exchange": every open position (with its stop and take-profit prices, or the plain words that it has none) and the orders placed by hand. */
export function leftOnExchange(positions: Position[], orders: Order[], paper: boolean, tasks: ExchangeStop[] = []): Left[] {
  const rows: Left[] = [];
  for (const p of positions) {
    const size = Number(p.szi);
    if (!(Math.abs(size) > 0)) continue;
    const mine = orders.filter((o) => o.coin === p.coin && o.trigger_px);
    const stops = mine.filter((o) => o.tpsl === "sl");
    const takes = mine.filter((o) => o.tpsl === "tp");
    // a stop that closes a part of the position says so: the rest of it has no stop while the desk is closed
    const part = partStop(p, orders, tasks);
    const legs = [stops.length > 0 ? `SL ${stops.map((o) => o.trigger_px).join(" / ")}${part ? `, for ${partStopText(part, 8, share.amount)}` : ""}` : "", takes.length > 0 ? `TP ${takes.map((o) => o.trigger_px).join(" / ")}` : ""].filter(Boolean);
    rows.push({
      key: `pos:${p.coin}`,
      coin: p.coin,
      what: [`${symbolOf(p.coin)} ${size > 0 ? "long" : "short"} ${share.amount(sizeText(p.szi))}`, ...legs].join(" · "),
      state: paper ? "simulated" : part ? "stop on a part" : stops.length > 0 ? "stop armed" : "no exchange stop",
      tone: paper ? "dim" : part ? "warn" : stops.length > 0 ? "ok" : "warn",
    });
  }
  // what the engine did not remove: the orders placed by hand, from the book or on the exchange
  const byHand = orders.filter((o) => o.owner === "manual" && !o.trigger_px);
  if (byHand.length > 0) {
    rows.push({ key: "by-hand", what: `${byHand.length} order${byHand.length === 1 ? "" : "s"} placed by hand`, state: paper ? "simulated" : "resting", tone: paper ? "dim" : "plain" });
  }
  return rows;
}

/** The longest a LIVE engine works on after QUIT ENGINE: it takes its own orders off and waits for the exchange to confirm (core_bot_quit.rs). */
export const TAKING_OFF_MS = 12_000;

/** The orders the engine takes off as it stops: its tasks' and its bots', not the ones placed by hand and no stop. None in PAPER: they end with the process. */
export const takenOff = (orders: Order[], paper: boolean): number => (paper ? 0 : orders.filter((o) => o.owner !== "manual" && !o.trigger_px).length);

const TONE: Record<Left["tone"], string> = { ok: "text-lime", warn: "text-amber", plain: "text-fg", dim: "text-fg-faint" };

const clock = (at: Date): string => `${deskClock(at.getTime())} ${deskZoneName(at.getTime())}`;

export function StoppedScreen() {
  const positions = useStore((s) => s.state?.positions);
  const orders = useStore((s) => s.state?.orders);
  const tasks = useStore((s) => s.state?.stops);
  const paper = useStore((s) => s.hello?.exec_mode === "paper");
  // a KERF runs again on this address and refuses this tab: it has a new sign-in (src/signIn.ts). The screen says that, not "stopped"
  const signIn = useStore((s) => s.engineSignIn);
  // the moment the page learned of it: the engine does not say when
  const [stoppedAt] = useState(() => new Date());
  const left = useMemo(() => leftOnExchange(positions ?? [], orders ?? [], paper, tasks ?? []), [positions, orders, paper, tasks]);

  // what the last state still had resting: until it is off the exchange the engine is stopping, and the page says what it waits for
  const [leaving, setLeaving] = useState(() => takenOff(orders ?? [], paper));
  useEffect(() => {
    if (leaving === 0) return undefined;
    const timer = setTimeout(() => setLeaving(0), TAKING_OFF_MS);
    return () => clearTimeout(timer);
  }, [leaving]);

  return (
    <div
      className="bv fixed inset-0 z-[80] flex items-center justify-center"
      style={{ background: "radial-gradient(ellipse 50% 45% at 50% 48%, rgba(var(--k-lime), 0.04), transparent 70%), radial-gradient(rgba(var(--k-fg), 0.025) 1px, transparent 1.2px) 0 0 / 18px 18px, rgb(var(--k-canvas))" }}
      role="status"
      data-stopped-screen
      data-stopped-state={signIn ? "signin" : leaving > 0 ? "stopping" : "stopped"}
    >
      <div className="w-[520px] max-w-full px-4 text-center">
        <div className="relative mx-auto mb-5 h-16 w-16">
          <span className="absolute inset-0 animate-[ping_2.4s_ease-out_infinite] rounded-full border border-lime motion-reduce:hidden" aria-hidden />
          <div className="absolute inset-0 flex items-center justify-center rounded-full border border-lime/30 bg-ink-900">
            <KerfMark size={28} />
          </div>
        </div>
        <h1 className="kerf-says text-hero text-fg-strong" data-stopped-title>
          {signIn ? "This tab is signed out" : leaving > 0 ? "KERF is stopping" : "KERF stopped"}
        </h1>
        <p className="mt-2.5 text-title leading-relaxed text-fg-dim" data-stopped-words>
          {signIn
            ? `${NEW_SIGN_IN}. This tab comes back by itself once this browser has the new sign-in.`
            : leaving > 0
            ? `It takes ${leaving === 1 ? "its resting order" : `its ${leaving} resting orders`} off and waits for the exchange to confirm: up to ${TAKING_OFF_MS / 1000} s. Leave the KERF process running until then.`
            : "Every task was stopped and the local engine exited. Start KERF again: this tab reconnects when you return to it."}
        </p>
        {/* what this tab last saw is the KERF before: the one that runs now has its own account of it, behind the new sign-in */}
        {!signIn && (left.length > 0 || paper) && (
          <div className="mt-5 rounded-[14px] inset px-4 py-3 text-left" data-stopped-left>
            <div className="bv-cap mb-1.5 uppercase">{paper ? "What was open in paper" : "What is still on the exchange"}</div>
            {/* PAPER keeps no account between starts (src/paperFresh.ts): said here, before the next start shows an empty desk */}
            {paper && (
              <div className="border-t border-line py-2 text-read leading-relaxed text-fg-dim" data-stopped-paper>
                {paperKeepsNothing(left.length > 0)}
              </div>
            )}
            {left.length === 0 && <div className="border-t border-line py-2 text-value text-fg-dim">Nothing was open.</div>}
            {left.map((row) => (
              <div key={row.key} className="mono flex items-baseline justify-between gap-4 border-t border-line py-1.5 text-value" data-stopped-row>
                <span className="min-w-0 truncate text-fg-dim">
                  {row.coin && dexOf(row.coin) ? (
                    <>
                      {symbolOf(row.coin)} <DexTag coin={row.coin} />
                      {row.what.slice(symbolOf(row.coin).length)}
                    </>
                  ) : (
                    row.what
                  )}
                </span>
                <span className={cx("shrink-0", TONE[row.tone])}>{row.tone === "warn" ? `! ${row.state}` : row.state}</span>
              </div>
            ))}
          </div>
        )}
        <div className="mt-5 flex justify-center">
          <button type="button" className="btn btn-lime" data-stopped-reconnect title={signIn ? "Try again with the sign-in this browser has now" : "Look for a running KERF engine now"} onClick={reconnectNow}>
            Reconnect
          </button>
        </div>
        <div className="mono mt-3.5 text-read text-fg-faint" data-stopped-at>
          stopped {clock(stoppedAt)}
        </div>
      </div>
    </div>
  );
}
