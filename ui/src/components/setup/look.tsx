// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The look of Setup's first screen, in a few small parts: a status pill (one word, one tone), the single plain block that
// says what went wrong and the one thing to do about it, a link that leaves the desk, and two small drawings. Quiet by
// design: soft contrast, sentence case, no box inside a box. Lime is not here: the one primary button of a screen has it
// (MAIN_BUTTON in ./shared.tsx); green and red are only for a verified or a refused state.

import type { ReactNode } from "react";
import { openExternal } from "../../external";
import { cx } from "../../format";
import { STEP_ORDER, type StepState } from "../../onboarding";
import type { Problem, StepStatus } from "../../setupSteps";
import { RUNNING } from "../OnboardingFlow";
import { Icon } from "../Rows";

const PILL_TONE: Record<StepStatus, string> = {
  ready: "bg-bid/[0.14] text-bid",
  action: "bg-amber/[0.14] text-amber",
  locked: "bg-ink-800 text-fg-faint",
  checking: "bg-ink-800 text-fg-dim",
};
const PILL_GLYPH: Record<StepStatus, string> = { ready: "✓", action: "●", locked: "○", checking: "…" };

/** One status as a pill: a glyph and a word, so it reads without the colour too. */
export function StatusPill(props: { status: StepStatus; word: string; data?: Record<string, string> }) {
  const data = Object.fromEntries(Object.entries(props.data ?? {}).map(([name, value]) => [`data-${name}`, value]));
  return (
    <span className={cx("inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-read font-semibold leading-4", PILL_TONE[props.status], props.status === "checking" && "pulse")} data-pill={props.status} {...data}>
      <span aria-hidden>{PILL_GLYPH[props.status]}</span>
      {props.word}
    </span>
  );
}

/**
 * What went wrong, said once: one plain sentence for what happened, one for what to do, the exact words of the source in
 * small print when they add something, and a Retry when trying again is the fix. A tinted block, not a box in a box.
 */
export function ProblemBlock(props: { problem: Problem; onRetry?: () => void; retryLabel?: string; className?: string }) {
  const { problem } = props;
  return (
    <div className={cx("flex items-start gap-3 rounded-card bg-ask/[0.07] px-4 py-3", props.className)} role="alert" data-problem={problem.kind}>
      <div className="min-w-0 flex-1 space-y-0.5">
        <p className="text-read font-semibold leading-snug text-ask" data-problem-title>
          {problem.title}
        </p>
        <p className="text-read leading-snug text-fg" data-problem-fix>
          {problem.fix}
        </p>
        {problem.detail && (
          <p className="break-words text-read leading-snug text-fg-faint" data-problem-detail>
            {problem.detail}
          </p>
        )}
      </div>
      {problem.retry && props.onRetry && (
        <button type="button" className="btn shrink-0 px-3 normal-case tracking-normal" data-problem-retry onClick={props.onRetry}>
          {props.retryLabel ?? "Retry"}
        </button>
      )}
    </div>
  );
}

/**
 * What a run of the one-click flow is waiting for, in one line while it runs (the words of the person who has to act): no row of
 * marks, so a step that is done and a step that failed are never drawn side by side. A failed run is the step's one problem block.
 * `upTo`: the last step this button runs (step 1 of Setup ends with the saved account).
 */
export function RunWords(props: { steps: StepState[]; upTo?: StepState["id"] }) {
  const last = props.upTo ? STEP_ORDER.indexOf(props.upTo) : STEP_ORDER.length - 1;
  const running = props.steps.find((step) => step.status === "running" && STEP_ORDER.indexOf(step.id) <= last);
  if (!running) return null;
  return (
    <p className="flex items-center gap-2 text-read text-fg" role="status" data-run-line>
      <span className="pulse text-fg-dim" aria-hidden>
        …
      </span>
      <span className="min-w-0 flex-1" data-run-words>
        {RUNNING[running.id]}
      </span>
    </p>
  );
}

/** A link out of the desk, a small button with the sign of leaving: it has no href, so nothing in the page points the webview at the outside host (src/external.ts). */
export function ExternalLink(props: { url: string; children: ReactNode; title?: string; className?: string }) {
  return (
    <button type="button" className={cx("link-btn", props.className)} title={`${props.title ?? "Opens in your browser"}\n${props.url}`} data-external-link={props.url} onClick={() => openExternal(props.url)}>
      {props.children}
      <Icon name="out" size={11} />
    </button>
  );
}

/** A small padlock: what the value strip says first. */
export function LockGlyph(props: { className?: string }) {
  return (
    <svg viewBox="0 0 16 16" width="12" height="12" className={cx("shrink-0", props.className)} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="3.25" y="7" width="9.5" height="6.75" rx="1.5" />
      <path d="M5.5 7V5.25a2.5 2.5 0 0 1 5 0V7" />
    </svg>
  );
}

/** A small wallet, for the browser-wallet option. */
export function WalletGlyph(props: { className?: string }) {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" className={cx("shrink-0", props.className)} fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M2.5 4.75A1.75 1.75 0 0 1 4.25 3h7.5a1 1 0 0 1 1 1v1.5" />
      <rect x="2.5" y="4.75" width="11" height="8.25" rx="1.75" />
      <circle cx="10.75" cy="8.9" r=".6" fill="currentColor" />
    </svg>
  );
}

/** A small address tag, for the paste option. */
export function AddressGlyph(props: { className?: string }) {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" className={cx("shrink-0", props.className)} fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="2.25" y="3.5" width="11.5" height="9" rx="1.75" />
      <path d="M5 7.25h6M5 9.75h3.5" />
    </svg>
  );
}
