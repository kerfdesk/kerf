// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The small parts the Connect wallet wizard (ConnectWizard.tsx) and the page of the system browser (../ConnectWalletPage.tsx) share:
// the heading of a step, the one problem block, the list of the two signatures with the progress above it, a copy button and the
// glyphs. The look is DESIGN.md: an elevated card holds the signatures, level 1 for what is happening, level 2 for why, level 3 only
// for what is said elsewhere too.

import { copyOut } from "../../copyOut";
import { Fragment, createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { CONNECTED_WORDS, SIGNATURE_STATE_WORDS, WATCH_STEP_TITLE, WIZARD_STEPS, approvalProgress, idleWords, signatureStates, waitWords, type ConnectFacts, type RunStatus, type SignatureKind, type SignatureState, type WaitFor } from "../../connectWizard";
import { cx } from "../../format";
import type { Problem } from "../../setupSteps";
import { useStore } from "../../store";
import { CloseIcon } from "../header/icons";

/**
 * Copies text to the clipboard: the page's one way (src/copyOut.ts). True: it is there. False: the window keeps the clipboard closed, and
 * the desk's dialog is open with the text selected, to copy by hand. Never rejects.
 */
export function copyText(text: string, what = "the text", secret = false): Promise<boolean> {
  return copyOut(text, what, { secret });
}

/** A small text button that copies `text` and says "Copied" for a moment. */
export function CopyButton(props: { text: string; label?: string; title?: string; data?: string; /** the text in a few words, for the dialog of a clipboard that is closed */ what?: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef(0);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  return (
    <button
      type="button"
      className="link-btn"
      title={props.title ?? `Copy ${props.text}`}
      data-wizard-copy={props.data}
      onClick={() =>
        void copyText(props.text, props.what ?? "the address").then((ok) => {
          if (!ok) return;
          setCopied(true);
          window.clearTimeout(timer.current);
          timer.current = window.setTimeout(() => setCopied(false), 2200);
        })
      }
    >
      {copied ? "Copied" : (props.label ?? "Copy")}
    </button>
  );
}

/**
 * What the dialog of the wizard tells its heading: which step of the three this is and how to close it. The Frame (ConnectWizard.tsx) provides it;
 * a heading drawn without one (the page of the system browser has its own header) is the plain title and line.
 */
export interface FrameInfo {
  /** 1..3 for the steps of the header; one past the last for Connected and the last check */
  at: number;
  /** step 2 is an address to watch, no wallet takes part */
  watch?: boolean;
  onClose: () => void;
}
export const FrameContext = createContext<FrameInfo | null>(null);

/** The header's row of steps: a ring with the number, the name after it; a step behind is ticked, the last one is filled while it is the one asked for. */
export function Stepper(props: { at: number; watch?: boolean }) {
  return (
    <ol className="flex items-center gap-4" aria-label="Steps" data-wizard-stepper>
      {WIZARD_STEPS.map((item, index) => {
        const n = index + 1;
        const state = n < props.at ? "done" : n === props.at ? "current" : "todo";
        const filled = state === "current" && n === WIZARD_STEPS.length;
        return (
          <Fragment key={item.id}>
            <li className={cx("mono flex items-center gap-1.5 text-value", state === "todo" ? "text-fg-faint" : "text-lime")} data-wizard-dot={item.id} data-state={state} aria-current={state === "current" ? "step" : undefined}>
              <span className={cx("flex h-5 w-5 items-center justify-center rounded-full border text-caption", state === "todo" ? "border-line-strong" : "border-lime", filled && "bg-lime text-canvas")}>
                {state === "done" ? "✓" : n}
              </span>
              <span className="hidden sm:inline">{props.watch && item.id === "address" ? WATCH_STEP_TITLE : item.title}</span>
            </li>
          </Fragment>
        );
      })}
    </ol>
  );
}

/**
 * The top of a step: inside the dialog it is the header (the cap line with the step, the title, the steps, the close button) and under its rule
 * the one sentence of why, all of it the step's heading; outside a dialog it is the title and the sentence.
 */
export function StepHeading(props: { title: string; /** the line above the title: "CONNECT WALLET", with the step after it */ cap?: string; children: ReactNode }) {
  const frame = useContext(FrameContext);
  if (!frame) {
    return (
      <div data-wizard-heading>
        <h2 className="text-hero font-semibold leading-tight text-fg-strong">{props.title}</h2>
        <p className="mt-1.5 text-value leading-relaxed text-fg-dim">{props.children}</p>
      </div>
    );
  }
  return (
    <div data-wizard-heading>
      <div className="modal-hd !gap-4 !px-6 !py-4">
        {/* the title comes first in the page (a reader says it before the cap line), and the cap line stands above it; a title that wraps is balanced, never a lone last word */}
        <div className="flex min-w-0 flex-1 flex-col-reverse gap-1">
          <h2 className="text-balance text-hero font-semibold leading-tight text-fg-strong">{props.title}</h2>
          <div className="bv-cap" data-wizard-cap>
            {props.cap ?? "Connect wallet"}
          </div>
        </div>
        <Stepper at={frame.at} watch={frame.watch} />
        <button type="button" className="btn btn-icon btn-ghost -mr-1 shrink-0" aria-label="Close" title="Close (Esc). The desk stays in Paper." data-wizard-close onClick={frame.onClose}>
          <CloseIcon size={14} />
        </button>
      </div>
      <p className="px-6 pt-3.5 text-title leading-snug text-fg-dim">{props.children}</p>
    </div>
  );
}

/**
 * What went wrong, said once: what happened (level 1, red), the one thing to do (level 2), the source's own words in small print when
 * they add something. A tinted block, not a box in a box; `onRetry` puts a Retry beside it when trying again is the fix.
 */
export function WizProblem(props: { problem: Problem; onRetry?: () => void; className?: string; data?: string }) {
  const { problem } = props;
  return (
    <div className={cx("flex items-start gap-3 rounded-card border border-ask/30 bg-ask/[0.08] px-4 py-3", props.className)} role="alert" data-wizard-problem={props.data ?? problem.kind}>
      <span className="mt-px shrink-0 text-value font-bold leading-snug text-ask" aria-hidden>
        !
      </span>
      <div className="min-w-0 flex-1 space-y-0.5">
        <p className="text-value font-semibold leading-snug text-ask" data-wizard-problem-title>
          {problem.title}
        </p>
        <p className="text-read leading-snug text-fg" data-wizard-problem-fix>
          {problem.fix}
        </p>
        {problem.detail && (
          <p className="break-words text-read leading-snug text-fg-faint" data-wizard-problem-detail>
            {problem.detail}
          </p>
        )}
      </div>
      {problem.retry && props.onRetry && (
        <button type="button" className="btn shrink-0 px-3" data-wizard-problem-retry onClick={props.onRetry}>
          Retry
        </button>
      )}
    </div>
  );
}

const MARK: Record<SignatureState, string> = {
  done: "✓",
  sign: "",
  waiting: "",
  failed: "×",
};

/** One signature: its ring (ticked when signed), what it is, the mono line of what it asks and why, and where it stands. */
function SignatureItem(props: { kind: SignatureKind; n: number; of: number; title: string; reason: string; state: SignatureState }) {
  const { state } = props;
  return (
    <li className="flex items-center gap-3 border-t border-line py-2" data-wizard-signature={props.kind} data-state={state}>
      <span
        className={cx(
          "mono flex h-6 w-6 shrink-0 items-center justify-center rounded-full border text-read font-semibold",
          state === "done" && "border-bid bg-bid text-canvas",
          state === "sign" && "border-amber text-amber",
          state === "waiting" && "border-line-strong text-fg-faint",
          state === "failed" && "border-ask text-ask",
        )}
        aria-hidden
      >
        {MARK[state] || props.n}
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-x-2.5">
          <span className="text-title font-semibold text-fg-strong">{props.title}</span>
          <span className="mono text-read text-fg-faint" data-wizard-signature-count>
            {props.n} of {props.of}
          </span>
          <span className="flex-1" />
          {/* the sign of an ask and of a refusal is a mark of its own: a warning is never the colour alone */}
          {(state === "sign" || state === "failed") && (
            <span className={cx("mono text-value", state === "sign" ? "text-amber" : "text-ask")} aria-hidden>
              {state === "sign" ? "!" : "✕"}
            </span>
          )}
          <span
            className={cx("mono shrink-0 whitespace-nowrap text-value", state === "done" && "text-bid", state === "sign" && "text-amber", state === "waiting" && "text-fg-faint", state === "failed" && "text-ask")}
            data-wizard-signature-state
          >
            {state === "done" ? "Done ✓" : SIGNATURE_STATE_WORDS[state]}
          </span>
        </div>
        <p className="mono mt-0.5 text-read leading-snug text-fg-faint">
          <span>{props.kind}</span> ·{" "}
          <span className="font-sans text-fg-dim" data-wizard-signature-reason>
            {props.reason}
          </span>
        </p>
      </div>
    </li>
  );
}

/**
 * The two signatures (one when this build charges no builder fee) under one line of progress: "Waiting for your wallet...", then
 * "1 of 2  Agent approved", then "2 of 2  Builder fee approved", then "Connected ✓". Before the wallet page was opened the line says
 * how many signatures are asked, not that something is waited for. The signature rows follow what Hyperliquid shows (the desk's
 * `hello`) and what this page's own run of the flow is doing (`run`).
 */
export function SignatureCard(props: { facts: ConnectFacts; run: Partial<Record<SignatureKind, RunStatus>> | null; asking: boolean; started: boolean; connected: boolean }) {
  const progress = approvalProgress(props.facts);
  const rows = signatureStates(props.facts, props.run, props.asking);
  const idle = progress.phase === "waiting" && !props.started;
  const phase = props.connected ? "connected" : idle ? "idle" : progress.phase;
  return (
    <div data-wizard-signatures>
      <div className="flex items-center gap-2.5 pb-2">
        <span className="text-read font-semibold text-fg-strong">{rows.length === 1 ? "One signature in your wallet" : "Two signatures in your wallet"}</span>
        <span className="flex-1" />
        <span className="flex items-center gap-2.5" role="status" aria-live="polite" data-wizard-progress data-phase={phase}>
          {props.connected ? (
            <span className="mono text-value font-semibold text-bid">{CONNECTED_WORDS}</span>
          ) : idle ? (
            <span className="mono text-value text-fg-faint">{idleWords(rows.filter(({ state }) => state !== "done").length)}</span>
          ) : progress.phase === "waiting" ? (
            <>
              <span className="pulse h-1.5 w-1.5 shrink-0 rounded-full bg-amber" aria-hidden />
              {/* both are signed and Hyperliquid does not show them yet: the wallet is not what is waited for */}
              <span className="mono text-value text-amber">{rows.every(({ state }) => state === "done") ? idleWords(0) : progress.words}</span>
            </>
          ) : (
            <>
              <span className="mono rounded-full border border-bid/40 px-2 text-read font-semibold text-bid">{progress.count}</span>
              <span className="mono text-value text-fg">{progress.label}</span>
            </>
          )}
        </span>
      </div>
      <ol>
        {rows.map(({ row, state }) => (
          <SignatureItem key={row.kind} kind={row.kind} n={row.n} of={row.of} title={row.title} reason={row.reason} state={state} />
        ))}
      </ol>
    </div>
  );
}

/**
 * What the page waits for, once that takes a second, and after five why it does and a Retry where one more question can help. Its place is kept from the
 * first moment of a wait, so nothing moves under the pointer when the words come. `said`: what is waited for stands on the screen already, and only the
 * reason comes here. A Retry starts the wait again: the next one is offered five seconds later.
 */
export function WaitLine(props: { on: WaitFor | null; said?: boolean; onRetry?: () => void }) {
  const { on } = props;
  const line = useStore((s) => (on === null ? null : (s.state?.rate_guard?.ip_429?.waiting ?? null)));
  const [round, setRound] = useState(0);
  // the time belongs to its own wait: a step that begins never shows the seconds of the one before it, not for one frame
  const wait = `${on}:${round}`;
  const [passed, setPassed] = useState({ wait, ms: 0 });
  useEffect(() => {
    if (on === null) return;
    const from = performance.now();
    const timer = window.setInterval(() => setPassed({ wait, ms: performance.now() - from }), 250);
    return () => window.clearInterval(timer);
  }, [on, wait]);
  if (on === null) return null;
  const words = waitWords(on, passed.wait === wait ? passed.ms : 0, line);
  if (props.said && !words?.why) return null;
  return (
    <div className={cx("flex items-start gap-3", !props.said && "min-h-[44px]")} data-wait-line={on}>
      {words && (
        <>
          {!props.said && <span className="pulse mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-amber" aria-hidden />}
          <div className="min-w-0 flex-1 text-value leading-snug">
            {!props.said && (
              <p className="text-fg" role="status" data-wait-what>
                {words.what}
              </p>
            )}
            {words.why && (
              <p className="text-read leading-snug text-fg-dim" data-wait-why>
                {words.why}
              </p>
            )}
          </div>
          {words.retry && props.onRetry && (
            <button
              type="button"
              className="btn shrink-0"
              title="Asks Hyperliquid once more now"
              data-wait-retry
              onClick={() => {
                props.onRetry?.();
                setRound((n) => n + 1);
              }}
            >
              Retry
            </button>
          )}
        </>
      )}
    </div>
  );
}

/** What the trade-only key can and cannot do: two small cards side by side, the first in the colour of a thing that is allowed, the second in the colour of a refusal. */
const KEY_CAN = ["place, change and cancel orders", "set leverage on your markets", "arm stops on the exchange"] as const;
// what only the main wallet signs (approveAgent, usdSend, spotSend, usdClassTransfer, withdraw3, approveBuilderFee): an agent key signs L1 actions only
const KEY_CANNOT = ["withdraw or send funds", "move funds between spot and perps", "approve another key"] as const;

export function KeyScope() {
  return (
    <>
      {/* a window shorter than 780 px has no room for the two cards beside the rest of the step: the same two things in one line */}
      <p className="hidden text-value leading-snug text-fg-dim [@media(max-height:780px)]:block" data-wizard-key-line>
        The key can place, change and cancel orders and set leverage. It can never withdraw or send funds.
      </p>
      <div className="grid grid-cols-2 gap-2.5 [@media(max-height:780px)]:hidden" data-wizard-key-scope>
        <div className="grp px-3.5 py-2.5" data-wizard-key-can>
          <div className="mb-1.5 text-read font-semibold text-fg-strong">The key can</div>
          {KEY_CAN.map((text) => (
            <div key={text} className="flex gap-2 py-0.5 text-value text-fg-dim">
              <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden className="mt-0.5 shrink-0 text-bid">
                <path d="M2 7.5L5.5 11L12 3.5" stroke="currentColor" strokeWidth="1.8" fill="none" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
              {text}
            </div>
          ))}
        </div>
        <div className="grp px-3.5 py-2.5" data-wizard-key-cannot>
          <div className="mb-1.5 text-read font-semibold text-fg-strong">The key cannot</div>
          {KEY_CANNOT.map((text) => (
            <div key={text} className="flex gap-2 py-0.5 text-value text-fg-dim">
              <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden className="mt-0.5 shrink-0 text-ask">
                <path d="M3 3l8 8M11 3l-8 8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
              </svg>
              {text}
            </div>
          ))}
        </div>
      </div>
    </>
  );
}

/** A small paper sheet: the Paper card. */
export function PaperGlyph(props: { className?: string }) {
  return (
    <svg viewBox="0 0 20 20" width="20" height="20" className={props.className} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M5.5 2.75h6.25L15 6v11.25H5.5z" />
      <path d="M11.5 2.75V6H15M7.75 10h4.5M7.75 13h4.5" />
    </svg>
  );
}

/** A small wallet: the wallet card. */
export function WalletGlyph(props: { className?: string }) {
  return (
    <svg viewBox="0 0 20 20" width="20" height="20" className={props.className} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M3.5 6.25A2 2 0 0 1 5.5 4.25h8.75a1 1 0 0 1 1 1V7" />
      <rect x="3.5" y="6.25" width="13" height="9.5" rx="2" />
      <circle cx="13" cy="11" r=".8" fill="currentColor" />
    </svg>
  );
}

/** A small padlock: what the caption about the private key starts with. */
export function LockGlyph(props: { className?: string }) {
  return (
    <svg viewBox="0 0 16 16" width="12" height="12" className={cx("shrink-0", props.className)} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="3.25" y="7" width="9.5" height="6.75" rx="1.5" />
      <path d="M5.5 7V5.25a2.5 2.5 0 0 1 5 0V7" />
    </svg>
  );
}
