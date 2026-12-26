// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The one-click wallet flow as Setup's steps and the wallet page show it (the flow itself is ../onboarding.ts): the hook that
// runs it against this page's wallet and keeps where it is and where it stopped, the row of marks with one line that says
// what is waited for, and the page's wallet. Step 1 of Setup (Wallet) runs it up to the saved account, step 2 (Trade-Only
// Agent) runs what is missing after that; the wallet page (ConnectWalletPage) runs all of it. The desk's own window has no
// wallet extension: there the buttons have the desk open the wallet page in the system browser, and the window follows what
// happens there from the desk's own pushes.

import { useEffect, useRef, useState } from "react";
import { checkApprovals, feeApproved, newMemory, runOnboarding, STEP_LABELS, STEP_ORDER, type Ethereum, type OnboardingMemory, type OnboardingResult, type StepId, type StepState } from "../onboarding";
import { blockInSandbox, inSandbox } from "../demoLock";
import { cx } from "../format";
import { getSnapshot, post, useStore } from "../store";

/** What is waited for while a step runs, in the words of the person who has to do it. */
export const RUNNING: Record<StepId, string> = {
  connect: "Approve the connection in your browser wallet",
  account: "Saving the account",
  agent: "Making the agent key on this machine",
  approveAgent: "Sign in your browser wallet (1 of 2, the agent). The agent can trade but cannot withdraw; a leaked agent key can still lose funds through trades.",
  approveFee: "Sign in your browser wallet (2 of 2, the builder fee)",
  confirm: "Waiting for Hyperliquid to show both approvals",
};

const GLYPH: Record<StepState["status"], string> = { pending: "○", running: "…", done: "✓", skipped: "✓", failed: "×" };

/** The steps of a run as a list: what each did, or why it was not needed (the wallet page shows it whole). */
export function Stepper(props: { steps: StepState[] }) {
  return (
    <ol className="space-y-0.5" data-onboarding-steps>
      {props.steps.map((step) => (
        <li key={step.id} data-step={step.id} data-status={step.status} className="flex items-baseline gap-2">
          <span className={cx("w-3 shrink-0 text-center font-bold", step.status === "done" && "text-fg-strong", step.status === "skipped" && "text-fg-faint", step.status === "failed" && "text-ask", step.status === "pending" && "text-fg-faint", step.status === "running" && "pulse text-fg")}>
            {GLYPH[step.status]}
          </span>
          <span className={cx("w-[172px] shrink-0", step.status === "pending" ? "text-fg-faint" : step.status === "failed" ? "text-ask" : "text-fg")}>{step.label}</span>
          <span className={cx("num min-w-0 flex-1 truncate text-read", step.status === "failed" ? "text-ask" : "text-fg-faint")} title={step.detail ?? undefined}>
            {step.status === "running" ? RUNNING[step.id] : step.status === "skipped" && step.detail ? `already done · ${step.detail}` : (step.detail ?? "")}
          </span>
        </li>
      ))}
    </ol>
  );
}

/**
 * A run in one line, for a step of Setup: a mark per step of the flow (done, running, failed, to come) and, in words, what
 * is waited for now. `upTo`: the last step this button runs (step 1 of Setup ends with the saved account).
 */
export function RunLine(props: { steps: StepState[]; upTo?: StepId }) {
  const last = props.upTo ? STEP_ORDER.indexOf(props.upTo) : STEP_ORDER.length - 1;
  const shown = props.steps.filter((step) => STEP_ORDER.indexOf(step.id) <= last);
  const running = shown.find((step) => step.status === "running");
  return (
    <div className="flex items-center gap-3 rounded-ctl border border-line bg-ink-950 px-3 py-2" role="status" data-run-line>
      <ol className="flex shrink-0 items-center gap-1" data-onboarding-steps>
        {shown.map((step) => (
          <li
            key={step.id}
            data-step={step.id}
            data-status={step.status}
            title={`${step.label}: ${step.status === "running" ? "running" : step.status === "skipped" ? `already done${step.detail ? ` (${step.detail})` : ""}` : step.status === "done" ? (step.detail ?? "done") : step.status === "failed" ? "failed" : "to come"}`}
            className={cx(
              "flex h-4 w-4 items-center justify-center rounded-full border text-read font-bold leading-none",
              step.status === "done" || step.status === "skipped" ? "border-bid/60 bg-bid/15 text-bid" : step.status === "running" ? "pulse border-fg text-fg" : step.status === "failed" ? "border-ask/70 bg-ask/15 text-ask" : "border-ink-600 text-fg-faint",
            )}
          >
            {GLYPH[step.status] === "○" ? "" : GLYPH[step.status]}
          </li>
        ))}
      </ol>
      <span className="min-w-0 flex-1 text-read text-fg" data-run-words>
        {running ? RUNNING[running.id] : shown.some((step) => step.status === "failed") ? "Stopped: the reason is below. The button resumes from this step." : shown.every((step) => step.status === "done" || step.status === "skipped") ? "Done" : "Starting"}
      </span>
    </div>
  );
}

/**
 * The wallet extension of this page, if there is one. The browser sandbox (the website's /demo) never touches it: before the core
 * has said what it is, and for ever in the sandbox, `window.ethereum` is not even read (a real desk's hello comes at once).
 */
export const pageWallet = (): Ethereum | undefined => {
  const hello = getSnapshot().hello;
  if (!hello || inSandbox(hello)) return undefined;
  return (window as unknown as { ethereum?: Ethereum }).ethereum;
};

/**
 * Runs the onboarding flow against this page's wallet and keeps what a screen shows of it: the
 * steps, the step that failed and whether everything went through. A retry resumes from the step
 * that failed (the flow's memory is kept from one press to the next). `run(stopAfter)` ends the flow
 * after that step; `chosen` is the wallet's account the person saw before the press (useWalletPick): the flow goes on with no other.
 */
export function useOnboardingRun() {
  const hello = useStore((s) => s.hello);
  const [steps, setSteps] = useState<StepState[] | null>(null);
  const [failure, setFailure] = useState<Extract<OnboardingResult, { ok: false }> | null>(null);
  const [finished, setFinished] = useState(false);
  const [running, setRunning] = useState(false);
  const memory = useRef<OnboardingMemory>(newMemory());
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const run = async (stopAfter?: StepId, chosen?: string): Promise<boolean> => {
    if (!hello) return false;
    // the sandbox has no wallet to run it against: the lockdown modal says so
    if (blockInSandbox("wallet")) return false;
    setFailure(null);
    setFinished(false);
    setRunning(true);
    const result = await runOnboarding(
      {
        ethereum: pageWallet(),
        post,
        hello: () => getSnapshot().hello,
        network: hello.network,
        progress: (next) => {
          if (mounted.current) setSteps(next);
        },
        stopped: () => !mounted.current,
        stopAfter,
        chosen,
      },
      memory.current,
    );
    if (!mounted.current) return false;
    setRunning(false);
    if (result.ok) setFinished(stopAfter === undefined);
    else setFailure(result);
    return result.ok;
  };

  /** the step that is on its way, which is what the screen waits for */
  const waits = running ? (steps?.find((step) => step.status === "running")?.id ?? null) : null;
  /** asks the core to look at Hyperliquid once more; the run itself reads the answer in the desk's own state */
  const look = () => void checkApprovals(post).catch(() => {});

  return { steps, failure, finished, running, waits, look, run, failedLabel: failure ? STEP_LABELS[failure.step] : null };
}

export type OnboardingRun = ReturnType<typeof useOnboardingRun>;

/** The line under a run that failed: which part of it and why (Setup has steps of its own, so the parts are named, not numbered). */
export function failureMessage(failure: Extract<OnboardingResult, { ok: false }>): string {
  return `${STEP_LABELS[failure.step]}: ${failure.message}`;
}

/** The desk has an account, a trade-only agent and the builder fee, all confirmed by Hyperliquid. */
export function useSetUp(): boolean {
  return useStore((s) => {
    const hello = s.hello;
    if (!hello) return false;
    const role = hello.account_role;
    return !!hello.account && (role.kind === "master" || role.kind === "sub") && !!hello.agent && hello.agent_approved === true && feeApproved(hello.builder);
  });
}
