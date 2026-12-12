// The small parts the Connect Wallet wizard (ConnectWizard.tsx) and the page of the system browser (../ConnectWalletPage.tsx) share:
// the heading of a step, the one problem block, the list of the two signatures with the progress above it, a copy button and the
// glyphs. The look is DESIGN.md: an elevated card holds the signatures, level 1 for what is happening, level 2 for why, level 3 only
// for what is said elsewhere too.

import { useEffect, useRef, useState, type ReactNode } from "react";
import { CONNECTED_WORDS, SIGNATURE_STATE_WORDS, approvalProgress, idleWords, signatureStates, type ConnectFacts, type RunStatus, type SignatureKind, type SignatureState } from "../../connectWizard";
import { cx } from "../../format";
import type { Problem } from "../../setupSteps";

/**
 * Whether the page's Permissions-Policy lets it use the asynchronous clipboard. The website's /demo switches it off (`clipboard-write=()`), and
 * a call the policy refuses is logged by the browser as an error: there the selection copy goes first and the call is not made.
 */
function asyncClipboardAllowed(): boolean {
  type Policy = { allowsFeature(name: string): boolean };
  const page = document as unknown as { permissionsPolicy?: Policy; featurePolicy?: Policy };
  const policy = page.permissionsPolicy ?? page.featurePolicy;
  try {
    return policy ? policy.allowsFeature("clipboard-write") : true;
  } catch {
    return true;
  }
}

/** Copies text to the clipboard; a window that does not let the page use it falls back to the selection copy. Rejects when neither works. */
export async function copyText(text: string): Promise<void> {
  if (asyncClipboardAllowed()) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // no clipboard permission here: the selection copy below
    }
  }
  const area = document.createElement("textarea");
  area.value = text;
  area.setAttribute("readonly", "");
  area.style.position = "fixed";
  area.style.opacity = "0";
  document.body.appendChild(area);
  area.select();
  const copied = document.execCommand("copy");
  area.remove();
  if (!copied) throw new Error("The browser did not allow copying. Select the text and copy it by hand.");
}

/** A small text button that copies `text` and says "Copied" for a moment. */
export function CopyButton(props: { text: string; label?: string; title?: string; data?: string; onError?: (message: string) => void }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef(0);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  return (
    <button
      type="button"
      className="rounded-ctl px-1.5 text-read font-semibold text-fg-dim underline decoration-ink-500 underline-offset-2 hover:text-fg-strong"
      title={props.title ?? `Copy ${props.text}`}
      data-wizard-copy={props.data}
      onClick={() =>
        copyText(props.text).then(
          () => {
            setCopied(true);
            window.clearTimeout(timer.current);
            timer.current = window.setTimeout(() => setCopied(false), 2200);
          },
          (failed) => props.onError?.(failed instanceof Error ? failed.message : String(failed)),
        )
      }
    >
      {copied ? "Copied" : (props.label ?? "Copy")}
    </button>
  );
}

/** The heading of a step: what it is for in level 1, one sentence of why in level 2. */
export function StepHeading(props: { title: string; children: ReactNode }) {
  return (
    <div data-wizard-heading>
      <h2 className="text-hero font-semibold leading-tight text-fg-strong">{props.title}</h2>
      <p className="mt-1.5 text-value leading-relaxed text-fg-dim">{props.children}</p>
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

const MARK: Record<SignatureState, string> = { done: "✓", sign: "", waiting: "", failed: "×" };

/** One signature: its number, what it is, the one line that says why, and where it stands. */
function SignatureItem(props: { kind: SignatureKind; n: number; of: number; title: string; reason: string; state: SignatureState }) {
  const { state } = props;
  return (
    <li className="flex items-start gap-3.5 px-4 py-2.5" data-wizard-signature={props.kind} data-state={state}>
      <span
        className={cx(
          "num mt-px flex h-7 w-7 shrink-0 items-center justify-center rounded-full border text-read font-bold",
          state === "done" && "border-bid/50 bg-bid/[0.14] text-bid",
          state === "sign" && "border-accent bg-accent-soft text-fg-strong",
          state === "waiting" && "border-line-strong text-fg-dim",
          state === "failed" && "border-ask/60 bg-ask/[0.12] text-ask",
        )}
        aria-hidden
      >
        {MARK[state] || props.n}
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-baseline gap-x-2.5">
          <span className="text-value font-semibold text-fg-strong">{props.title}</span>
          <span className="num text-read text-fg-faint" data-wizard-signature-count>
            {props.n} of {props.of}
          </span>
        </div>
        <p className="mt-0.5 text-read leading-snug text-fg-dim" data-wizard-signature-reason>
          {props.reason}
        </p>
      </div>
      <span
        className={cx("shrink-0 whitespace-nowrap pt-0.5 text-read font-semibold", state === "done" && "text-bid", state === "sign" && "text-accent", state === "waiting" && "text-fg-faint", state === "failed" && "text-ask")}
        data-wizard-signature-state
      >
        {state === "done" ? "Done ✓" : SIGNATURE_STATE_WORDS[state]}
      </span>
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
    <div className="set-card overflow-hidden" data-wizard-signatures>
      <div className="flex min-h-[44px] items-center gap-2.5 border-b border-line px-4 py-2.5" role="status" aria-live="polite" data-wizard-progress data-phase={phase}>
        {props.connected ? (
          <span className="text-value font-semibold text-bid">{CONNECTED_WORDS}</span>
        ) : idle ? (
          <span className="text-value font-semibold text-fg-dim">{idleWords(progress.total)}</span>
        ) : progress.phase === "waiting" ? (
          <>
            <span className="pulse h-2 w-2 shrink-0 rounded-full bg-accent" aria-hidden />
            <span className="text-value font-semibold text-fg-strong">{progress.words}</span>
          </>
        ) : (
          <>
            <span className="num rounded-full bg-accent-soft px-2 py-0.5 text-read font-bold text-fg-strong">{progress.count}</span>
            <span className="text-value font-semibold text-fg-strong">{progress.label}</span>
          </>
        )}
      </div>
      <ol className="divide-y divide-line">
        {rows.map(({ row, state }) => (
          <SignatureItem key={row.kind} kind={row.kind} n={row.n} of={row.of} title={row.title} reason={row.reason} state={state} />
        ))}
      </ol>
    </div>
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
