// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Account-wide risk: the position status of the top bar (flat, or the net exposure of every open position), and the two emergency actions.

import { useState, useSyncExternalStore } from "react";
import { carryWarning, flattenAsked, flattenClosesText, flattenFoundNote, flattenSpotAsk, flattenSpotNote, flattenTitle, flattenTookOff, restingStops, unhedgedLine, type FlattenFoundAnswer, type FlattenSpotAnswer } from "../carry";
import { cx, fmtCompact, fmtUsd } from "../format";
import { singleFlight } from "../order";
import { createCell } from "../prefs";
import { play } from "../sound";
import { getSnapshot, post, useStore } from "../store";
import { toast, toastError } from "../toast";
import { useKeyTip } from "../hotkeyBindings";
import { Check } from "./Check";
import { ActionButton, ConfirmButton } from "./ui";
import { ConfirmModal } from "./header/Modal";

/** "+$1,240" / "-$310"; compact from a million, so the status keeps its width. */
function signedUsd(value: number): string {
  if (Math.abs(value) < 0.5) return "$0";
  const abs = Math.abs(value);
  const text = abs >= 1e6 ? `$${fmtCompact(abs)}` : fmtUsd(abs, 0);
  return `${value > 0 ? "+" : "−"}${text}`;
}

/**
 * The position status of the middle island: `Flat` while nothing is open, else `Net +$1,240` (green long, red short). The long and short
 * split, the gross and the number of positions are in the tooltip.
 */
export function PositionStatus(props: { className?: string }) {
  const exposure = useStore((s) => s.state?.exposure);
  if (!exposure) return null;
  const net = exposure.net_usd;
  const flat = exposure.positions === 0;
  return (
    <div
      className={cx("flex shrink-0 items-baseline gap-1.5 whitespace-nowrap text-read", props.className)}
      title={`Open positions: ${exposure.positions} · gross $${fmtCompact(exposure.gross_usd)} · long $${fmtCompact(exposure.long_usd)} / short $${fmtCompact(exposure.short_usd)}`}
      data-exposure
      data-position-state={flat ? "flat" : "open"}
    >
      {flat ? (
        <span className="font-semibold text-fg-dim">Flat</span>
      ) : (
        <>
          <span className="text-fg-dim">Net</span>
          <span className={cx("num font-bold", net > 0.5 ? "text-bid" : net < -0.5 ? "text-ask" : "text-fg-dim")}>{signedUsd(net)}</span>
        </>
      )}
    </div>
  );
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

// The two kill switches are sent from several places (the header's buttons, Ctrl+Shift+X, the command
// palette). Each goes out once at a time whoever asks, and the header's button shows the request
// on its way wherever it came from.
const busyListeners = new Set<() => void>();
const busyChanged = () => busyListeners.forEach((listener) => listener());
const subscribeBusy = (listener: () => void) => {
  busyListeners.add(listener);
  return () => busyListeners.delete(listener);
};

const sendCancelAll = singleFlight(() => post<{ engines: number; orders: number }>("/api/cancel-all"), busyChanged);
const sendFlattenAll = singleFlight((body: { sell_spot?: boolean }) => post<{ engines: number; orders: number; pairs_closing: number } & FlattenSpotAnswer & FlattenFoundAnswer>("/api/flatten-all", body), busyChanged);

/**
 * CANCEL ALL, from wherever it is asked: one request at a time, and a toast with what it did or
 * why it failed. Resolves either way: the caller has nothing left to report.
 */
export function cancelAll(): Promise<void> {
  return sendCancelAll().then(
    (result) => toast(`Cancel all: ${plural(result.engines, "engine")} stopped, ${plural(result.orders, "other order")} canceled`, "ok"),
    (error) => toastError("Cancel all failed", error),
  );
}

/**
 * FLATTEN ALL: one request at a time. The request leaves first: the alarm's first start (it opens the audio device) can take a moment, and nothing may stand before this request.
 * `body.sell_spot` absent: the core applies the saved default (Setup, Risk & Execution, Unwind spot carry legs).
 */
function flattenAll(body: { sell_spot?: boolean }): Promise<void> {
  const first = !sendFlattenAll.busy();
  const stops = restingStops(getSnapshot().state);
  const sent = sendFlattenAll(body);
  if (first) play("alarm");
  return sent.then((result) => {
    // what was cancelled, then what the run found on the account (v1.2.2): never "ok" while the account is unread
    const found = flattenFoundNote(result);
    toast(`Flatten all: ${flattenTookOff(result, stops)}, ${found.text}${flattenSpotNote(body.sell_spot, result)}`, found.tone);
  });
}

/** FLATTEN ALL's confirmation, asked for from outside the header (the command palette). */
const flattenAsk = createCell<boolean>(false);

/** Opens FLATTEN ALL's confirmation: the command palette never sends it without one. */
export function requestFlatten() {
  flattenAsk.set(true);
}

/**
 * FLATTEN ALL at once, with no confirmation: what the Ctrl+Shift+F key does when Instant Flatten is on in Setup (off by default;
 * for a crash). It sends no choice about the spot: the core applies the saved default (Unwind spot carry legs, on unless switched off).
 * The on-screen button and the palette still ask.
 */
export function flattenNow(): void {
  flattenAll({}).catch((error) => toastError("Flatten all failed", error));
}

/** What the confirmation starts its checkbox with: the saved default (on when the core sends none). */
const savedUnwind = (state: ReturnType<typeof getSnapshot>["state"]): boolean => state?.flatten?.unwind_spot ?? true;

/** The red alert that stands in the dialog while the one checkbox is off: closing the perps alone would leave the carry's spot unhedged. Text only: the checkbox above is the one control. */
function NakedSpotWarning(props: { legs: number | null }) {
  return (
    <div role="alert" className="rounded-ctl border-2 border-ask bg-ask/10 px-3 py-2.5" data-flatten-spot-warning>
      {/* a safety alert, not a note: a heavy frame and words clearly bigger than the dialog's body text */}
      <p className="text-hero-sm font-bold leading-snug text-ask">{carryWarning(props.legs)}</p>
    </div>
  );
}

/**
 * FLATTEN ALL's confirmation. The core says what it would do with spot (`state.flatten.spot_plan`): it sells only the spot legs of active
 * Cash & Carry pairs opened in KERF, and never spot held outside a pair. So the dialog has exactly ONE checkbox, Unwind spot carry legs (N)
 * (starting from the saved default), and only while there is a carry leg; while it is off, a text-only red alert says what stays unhedged.
 * Spot outside a pair is an information line with no control. An older core sends no plan: the old detection decides and the one checkbox stays.
 * Two short lines say what happens, the spot choice is one tidy row, Cancel is on the left of the red main button.
 */
function FlattenAllDialog(props: { positions: number; onClose: () => void }) {
  const saved = useStore((s) => savedUnwind(s.state));
  const plan = useStore((s) => s.state?.flatten?.spot_plan);
  const pairs = useStore((s) => s.state?.pairs);
  const spot = useStore((s) => s.state?.spot);
  const ask = flattenSpotAsk(plan, pairs, spot);
  const unhedged = unhedgedLine(ask.unhedged);
  const [sellSpot, setSellSpot] = useState(saved);
  return (
    <ConfirmModal title="Flatten all" confirmLabel="Flatten all" danger onClose={props.onClose} onConfirm={() => flattenAll(ask.body(sellSpot))} dataAttr="data-flatten-dialog" killSwitches={false}>
      <div className="space-y-1" data-flatten-lines>
        <p className="text-value font-medium leading-snug text-fg">{flattenClosesText(props.positions)}</p>
        <p className="text-read leading-snug text-fg-dim">Engines stop and the Anti-Snipe Shield pauses until you resume it.</p>
      </div>
      {ask.checkbox && (
        <Check top tone="accent" className="gap-3 rounded-ctl border border-line-strong bg-input px-3 py-2.5 text-fg" textClass="text-read font-medium" checked={sellSpot} onChange={setSellSpot} data={{ "flatten-unwind-spot": true }}>
          Unwind spot carry legs{ask.legs !== null && <span data-flatten-legs> ({ask.legs})</span>}
          <span className="mt-0.5 block font-normal text-fg-dim">{sellSpot ? "The spot leg is sold with a capped IOC order (no builder fee) and the perp short is bought back." : "Only the perps are closed: the spot stays in your wallet."}</span>
        </Check>
      )}
      {ask.checkbox && !sellSpot && <NakedSpotWarning legs={ask.legs} />}
      {unhedged && (
        <p className="rounded-ctl border border-line bg-ink-900 px-3 py-2 text-read text-fg-dim" data-flatten-unhedged>
          {unhedged}
        </p>
      )}
    </ConfirmModal>
  );
}

function FlattenAsked() {
  const positions = useStore((s) => s.state?.exposure.positions) ?? 0;
  return <FlattenAllDialog positions={positions} onClose={() => flattenAsk.set(false)} />;
}

/** The confirmation a command asks for; mounted once on every page that has a palette. It reads the desk only while it is open. */
export function FlattenHost() {
  return flattenAsk.use() ? <FlattenAsked /> : null;
}

/** How long FLATTEN ALL is held before it confirms by itself (the v1.3 bar). */
export const FLATTEN_HOLD_MS = 500;

/**
 * FLATTEN ALL as a button, the same wherever it stands (the header, a pop-out, the banner of a stuck exit): two clicks, or its dialog while the core has
 * spot to say something about.
 */
export function FlattenAllButton(props: { className?: string; hold?: boolean }) {
  const positions = useStore((s) => s.state?.exposure.positions) ?? 0;
  const asked = useStore((s) => flattenAsked(s.state?.flatten?.spot_plan, s.state?.pairs, s.state?.spot));
  const flattening = useSyncExternalStore(subscribeBusy, sendFlattenAll.busy);
  const [asking, setAsking] = useState(false);
  const title = flattenTitle(positions, asked ? " (it asks first: there is spot to decide about)" : props.hold ? " (hold for half a second, or click twice)" : " (click twice)");
  return (
    <>
      {asked ? (
        <button type="button" data-asks-first className={cx("btn btn-sell whitespace-nowrap", props.className)} title={title} disabled={flattening} onClick={() => setAsking(true)}>
          {flattening ? "Flattening…" : "Flatten all"}
        </button>
      ) : (
        <ConfirmButton
          twice
          className={cx("btn-sell", props.className)}
          confirmLabel="Confirm flatten?"
          title={title}
          busy={flattening}
          busyLabel="Flattening…"
          holdMs={props.hold ? FLATTEN_HOLD_MS : undefined}
          onError={(message) => message && toast(`Flatten all failed: ${message}`, "error")}
          onConfirm={() => flattenAll({})}
        >
          Flatten all
        </ConfirmButton>
      )}
      {asking && <FlattenAllDialog positions={positions} onClose={() => setAsking(false)} />}
    </>
  );
}

/**
 * CANCEL ALL (one click, Ctrl+Shift+X) and FLATTEN ALL (two clicks). The two never shorten, hide or move: they keep a width of their own
 * (the question of the second click, "Confirm flatten?", is the longest word either of them says) so nothing around them shifts. Each button
 * shows its request on its way before the core answers and takes no second press until it has. FLATTEN ALL is the red one. While the core has
 * spot to say something about (a carry leg of a KERF pair, or spot outside a pair under an open perp short) FLATTEN ALL is never the plain
 * two-click button: it opens an in-page dialog that says so (and asks whether the carry's spot legs are sold too).
 */
export function KillSwitches(props: { compact?: boolean; /** v1.3: FLATTEN ALL held for half a second confirms by itself; two presses still do */ hold?: boolean; /** the Night header: the pair at the width the bar has for it */ lean?: boolean } = {}) {
  // `compact`: the pair in the header of a pop-out window where orders are sent (same words, colours and confirms, a smaller button)
  const compact = props.compact === true;
  const cancelKey = useKeyTip("cancel_all");
  const canceling = useSyncExternalStore(subscribeBusy, sendCancelAll.busy);
  return (
    <div className={cx("flex shrink-0 items-center", compact ? "gap-1.5" : "gap-2")} data-kill-switches>
      <ActionButton className={cx("whitespace-nowrap", props.lean ? "btn-kill-quiet min-w-[88px] px-3" : "btn-strong", compact ? "btn-sm min-w-[88px] px-2 text-read" : !props.lean && "min-w-[104px] px-3")} title={`Cancel the resting orders and pause your bots, if any are connected: engines stop quoting, positions and their exchange stops stay${cancelKey}`} busy={canceling} busyLabel="Canceling…" onClick={cancelAll}>
        Cancel all
      </ActionButton>
      <FlattenAllButton hold={props.hold} className={compact ? "btn-sm min-w-[112px] px-2 text-read" : props.lean ? "btn-kill-tint min-w-[108px] px-3" : "min-w-[144px] px-3"} />
    </div>
  );
}
