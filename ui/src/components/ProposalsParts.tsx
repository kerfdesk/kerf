// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// What the toast and the PROPOSALS tab share: the Confirm and Reject buttons with their keys and their reasons, the PAPER / LIVE chip, the
// side word, the reason of an agent as text. The rules (when Confirm is blocked, the double confirm, the words) are src/proposals.ts.

import { cx } from "../format";
import { useBindings } from "../hotkeyBindings";
import { heldKey, secondOfDouble } from "../pressGuard";
import { READ_FIRST, confirmKeyState, confirmLabel, isArmed, keysOffNote, reasonView, sideWord, type Tone } from "../proposals";
import { confirmProposal, openSetupAt, rejectProposal, toggleReason, type ProposalView } from "../proposalsStore";
import { useStore } from "../store";
import type { Proposal } from "../types";

/** PAPER or LIVE, as the desk was when the agent proposed: graphite for PAPER, the soft amber of the header's own chip for LIVE. */
export function ModeChip(props: { mode: string | undefined }) {
  const live = props.mode === "live";
  return (
    <span className={cx("chip shrink-0 whitespace-nowrap", live ? "border-amber/35 bg-amber/10 text-amber" : "border-line-strong text-fg-dim")} data-proposal-mode={live ? "live" : "paper"} title={live ? "A Live desk: a confirmed proposal is a real order" : "A Paper desk: simulated fills, nothing is sent to the exchange"}>
      {live ? "Live" : "Paper"}
    </span>
  );
}

/** BUY in the colour of buying, SELL in the colour of selling: the one place the toast uses them. */
export function SideWord(props: { p: Pick<Proposal, "side"> }) {
  return <span className={cx("font-sans text-value font-bold uppercase tracking-[0.06em]", props.p.side === "buy" ? "text-bid" : "text-ask")}>{sideWord(props.p)}</span>;
}

const TONE: Record<Tone, string> = { ok: "text-fg-strong", warn: "text-amber", info: "text-fg-dim", error: "text-ask-soft" };
export const toneClass = (tone: Tone): string => TONE[tone];

/** A key as a small cap, the way the hotkey list prints it. */
export function KeyCap(props: { keys: string; dim?: boolean }) {
  return (
    <kbd className={cx("num rounded-[3px] border border-line-strong bg-input px-1 font-mono text-read font-normal normal-case tracking-normal", props.dim ? "text-fg-faint" : "text-fg-dim")} data-proposal-key>
      {props.keys.replace(/\+(?=.)/g, "+")}
    </kbd>
  );
}

/**
 * The agent's reason: text, never markup and never a link, clipped to a few lines with "more". Its whole text is in the tooltip (a short reason too: in a
 * narrow column three lines clip it before it is long enough for "more"). `plain`:
 * one line, for a row of the tab.
 */
export function Reason(props: { id: string; text: string | undefined; open: boolean; plain?: boolean }) {
  const view = reasonView(props.text);
  if (!view.full) return null;
  if (props.plain) {
    return (
      <span className="block min-w-0 max-w-full truncate text-fg-dim" title={view.full} data-proposal-reason>
        {view.full}
      </span>
    );
  }
  return (
    <p className="break-words text-read leading-snug text-fg-dim" data-proposal-reason data-open={props.open ? "1" : "0"} dir="auto" title={!props.open ? view.full : undefined}>
      <span className={cx("whitespace-pre-line", !props.open && "line-clamp-3")}>{props.open ? view.full : view.short}</span>
      {view.more && (
        <button type="button" className="link-btn !mb-0 !mt-1.5 !flex" aria-expanded={props.open} data-proposal-more onClick={() => toggleReason(props.id)}>
          {props.open ? "Less" : "More"}
        </button>
      )}
    </p>
  );
}

/**
 * Confirm and Reject, each with its key. Confirm is disabled, with the reason beside it, while the desk would refuse it anyway; a size
 * above the double-confirm limit is armed by the first press and the button says so. `block` is `confirmBlock`'s answer for this proposal.
 */
export function ProposalActions(props: { p: Proposal; view: ProposalView; block: string | null; wide?: boolean }) {
  const bindings = useBindings();
  const execOn = useStore((s) => s.execHotkeys);
  const { p, view } = props;
  const busy = view.busy.includes(p.id);
  // for a moment after it has come to its place neither button takes a press: the one aimed at the proposal that stood there is not for this one
  const fresh = props.block === READ_FIRST;
  const armed = isArmed(view.armed, p.id, Date.now());
  const confirmKey = confirmKeyState(bindings.proposal_confirm ?? "", execOn);
  const rejectKey = bindings.proposal_reject ?? "";
  // the key is on the button as a cap, and in its tooltip and its aria for where the cap is not drawn (a narrow panel drops it, index.css)
  const keyed = (words: string, key: string) => (key ? `${words} (${key})` : words);
  const shortcut = (key: string) => (key ? key.replace(/\bCtrl\b/g, "Control") : undefined);
  return (
    <div className="space-y-1">
      <div className={cx("proposal-pair grid gap-2", armed ? "grid-cols-[minmax(0,1fr)_auto]" : "grid-cols-2")}>
        <button
          type="button"
          className={cx("btn btn-strong flex-wrap justify-center whitespace-normal px-2 text-center leading-tight", armed && "!border-amber/70 !text-amber")}
          disabled={props.block !== null || busy}
          data-proposal-confirm
          data-armed={armed ? "1" : "0"}
          aria-label={armed ? `Press again to confirm ${confirmLabel(p, true, false)}` : "Confirm proposal"}
          aria-keyshortcuts={confirmKey.live ? shortcut(confirmKey.shown) : undefined}
          title={props.block ?? keyed(armed ? "Press again within 3 seconds to confirm" : p.needs_double_confirm ? "This size needs two presses: the first one arms it" : "Confirm: the desk starts this order", confirmKey.live ? confirmKey.shown : "")}
          // a key held down on the button is its first press, never the second one too
          onKeyDown={(event) => heldKey(event) && event.preventDefault()}
          // the second click of a double is never the second decision, however late a busy computer hands it over
          onClick={(event) => !secondOfDouble(event, false) && confirmProposal(p.id, "mouse")}
        >
          <span>{confirmLabel(p, armed, busy)}</span>
          {!armed && !busy && confirmKey.live && <KeyCap keys={confirmKey.shown} />}
        </button>
        <button type="button" className="btn flex-wrap justify-center px-2" disabled={busy || fresh} data-proposal-reject aria-label="Reject proposal" data-fresh={fresh || undefined} aria-keyshortcuts={shortcut(rejectKey)} title={keyed("Reject: nothing is sent", rejectKey)} onClick={() => rejectProposal(p.id)}>
          <span>Reject</span>
          {/* the caps are on both buttons or on neither: Confirm has its cap only while the desk's execution hotkeys are on, and one cap beside none put the two labels on different axes */}
          {rejectKey && confirmKey.live && !armed && !busy && <KeyCap keys={rejectKey} />}
        </button>
      </div>
      {props.block && !fresh && (
        <p className="text-read leading-snug text-amber" data-proposal-block>
          {props.block}
        </p>
      )}
      {(!props.block || fresh) && !confirmKey.live && !props.wide && (
        <p className="pt-1 text-read leading-snug text-fg-faint" data-proposal-keys-off>
          <button type="button" className="link-btn" title="Open Setup on the Execution hotkeys switch" onClick={() => openSetupAt("risk", "exec-hotkeys")}>
            {keysOffNote(bindings.proposal_confirm ?? "", execOn)}
          </button>
        </p>
      )}
      {view.notes[p.id] && (
        <p className={cx("text-read leading-snug", toneClass(view.notes[p.id].tone))} data-proposal-note role="status">
          {view.notes[p.id].text}
        </p>
      )}
    </div>
  );
}
