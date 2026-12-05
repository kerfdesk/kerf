// The Connect Wallet wizard: three steps from a first start to a connected, trade-only agent. Mounted once by App.tsx
// (`ConnectWizardHost`); opened through src/wizardStore.ts (the first start, the header's wallet chip, Setup).
//
//   1. Choose how to start: Paper at once (no wallet), or a Hyperliquid wallet for live trading.
//   2. Paste the public wallet address: checked while it is typed, looked up on Hyperliquid, saved as the account.
//   3. Approve the trading agent: the desk's own window has no wallet extension, so the core opens a one-time page in the
//      system browser where the two signatures are made; this window follows what happens there from the desk's own pushes
//      (`hello`) and closes itself into the working desk once both are in.
//
// A dialog by DESIGN.md: about 720 px wide, a header that says where you are, Back, Esc and a click on the veil close it (the desk
// stays in Paper, nothing is lost), `Open full Setup` for whoever wants every setting.

import { Fragment, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { WIZARD_STEPS, factsOfHello, isConnected, openStepFor, stepBefore, stepNumber, type OpenStep, type WizardStepId } from "../../connectWizard";
import { setupRequest } from "../../deskActions";
import { cx } from "../../format";
import { markWelcomed, openSetupOn } from "../../setupTab";
import { useStore } from "../../store";
import { closeConnectWizard, useConnectWizard, type WizardStep } from "../../wizardStore";
import { KerfMark } from "../KerfLogo";
import { AddressStep, ApproveStep, ConnectedStep, ModeStep } from "./steps";
import { CloseIcon } from "../header/icons";

/** How long "2 of 2  Builder fee approved" stays before it says Connected, and how long Connected stays before the wizard closes. */
export const COMPLETE_BEAT_MS = 800;
export const CONNECTED_BEAT_MS = 1200;

/** The header's row of steps: which one this is, which are behind. */
function Stepper(props: { at: number }) {
  return (
    <ol className="ml-auto flex items-center gap-2" aria-label="Steps" data-wizard-stepper>
      {WIZARD_STEPS.map((item, index) => {
        const n = index + 1;
        const state = n < props.at ? "done" : n === props.at ? "current" : "todo";
        return (
          <Fragment key={item.id}>
            {index > 0 && <li aria-hidden className={cx("h-px w-5", n <= props.at ? "bg-ink-500" : "bg-line-strong")} />}
            <li className="flex items-center gap-2" data-wizard-dot={item.id} data-state={state} aria-current={state === "current" ? "step" : undefined}>
              <span
                className={cx(
                  "num flex h-6 w-6 items-center justify-center rounded-full border text-2xs font-bold",
                  state === "current" && "border-accent bg-accent-soft text-fg-strong",
                  state === "done" && "border-ink-600 bg-ink-700 text-fg-strong",
                  state === "todo" && "border-line-strong text-fg-faint",
                )}
              >
                {state === "done" ? "✓" : n}
              </span>
              <span className={cx("hidden text-xs font-semibold sm:inline", state === "current" ? "text-fg-strong" : state === "done" ? "text-fg-dim" : "text-fg-faint")}>{item.title}</span>
            </li>
          </Fragment>
        );
      })}
    </ol>
  );
}

const FOCUSABLE = 'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href], [tabindex]:not([tabindex="-1"])';

/** The dialog: veil, header with the stepper and the close button, and the step's own body and foot. */
function Frame(props: { step: OpenStep; onClose: () => void; children: ReactNode }) {
  const panel = useRef<HTMLDivElement>(null);
  const latest = useRef(props.onClose);
  latest.current = props.onClose;

  // the focus goes into the dialog and comes back to what had it when it closes
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    return () => before?.focus?.();
  }, []);

  // each step puts the focus on what it asks for first (the cards, the field, the one main button)
  useEffect(() => {
    const frame = requestAnimationFrame(() => panel.current?.querySelector<HTMLElement>("[data-wizard-focus]")?.focus());
    return () => cancelAnimationFrame(frame);
  }, [props.step]);

  // Esc closes the wizard (a modal over it - the sandbox's lockdown - takes its own Esc first, in the capture phase)
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) latest.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // the focus stays inside: Tab and Shift+Tab go round the dialog's own controls
  const trap = (event: ReactKeyboardEvent) => {
    if (event.key !== "Tab") return;
    const items = Array.from(panel.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? []).filter((el) => el.offsetParent !== null);
    if (items.length === 0) return;
    const at = items.indexOf(document.activeElement as HTMLElement);
    const next = event.shiftKey ? (at <= 0 ? items.length - 1 : at - 1) : at < 0 || at === items.length - 1 ? 0 : at + 1;
    event.preventDefault();
    items[next].focus();
  };

  const at = props.step === "connected" ? WIZARD_STEPS.length + 1 : stepNumber(props.step);
  // a portal: the header of the desk is a size container, and a fixed box inside one is laid out against it
  return createPortal(
    <div
      data-overlay
      data-connect-wizard
      data-wizard-step={props.step}
      // the card hangs from one line at every step (its height changes, its top does not). On a tall screen that line is lower, so
      // the card stands in the upper middle and not under the window's edge: 40 px at 720, 112 at 864, 194 at 1080
      className="modal-veil z-[60] pb-6 pt-[clamp(5vh,calc(50vh-320px),18vh)]"
      onMouseDown={(event) => {
        // a click on the veil itself, not the end of a drag that began inside the dialog
        if (event.target === event.currentTarget) props.onClose();
      }}
    >
      <div ref={panel} className="modal pop-in max-h-full w-[720px]" role="dialog" aria-modal="true" aria-label="Connect wallet" onKeyDown={trap}>
        <div className="modal-hd">
          <KerfMark size={20} className="shrink-0" />
          <span className="modal-title">Connect wallet</span>
          <Stepper at={at} />
          <button type="button" className="btn btn-ghost -mr-1 h-7 w-7 shrink-0 !px-0" aria-label="Close" title="Close (Esc). The desk stays in Paper." data-wizard-close onClick={props.onClose}>
            <CloseIcon size={14} />
          </button>
        </div>
        {props.children}
      </div>
    </div>,
    document.body,
  );
}

/** Draws the wizard while `wizardStore` says it is open. */
export function ConnectWizardHost() {
  const state = useConnectWizard();
  const ready = useStore((s) => s.hello !== null);
  if (!state.open || !ready) return null;
  return <Wizard requested={state.step} />;
}

function Wizard(props: { requested: WizardStep }) {
  const hello = useStore((s) => s.hello);
  const sandbox = hello?.sandbox === true;
  const facts = hello ? factsOfHello(hello) : null;
  const connected = facts ? isConnected(facts) : false;
  // `mode` is what `openConnectWizard()` sends when nobody named a step: the wizard picks the first one that is not done
  const [step, setStep] = useState<OpenStep>(() => (props.requested !== "mode" ? props.requested : facts ? openStepFor(facts) : "mode"));
  // the wizard saw the approvals missing while it was on the approval step: when they come, it says Connected and closes itself
  const seenPending = useRef(false);
  const closing = useRef(false);
  if (step === "approve" && !connected) seenPending.current = true;

  // a step asked for while the wizard is open (Setup's own button, the header's chip)
  useEffect(() => {
    if (props.requested !== "mode") setStep(props.requested);
  }, [props.requested]);

  // both approvals are in: "2 of 2" for a moment, then Connected, then the wizard closes into the working desk
  useEffect(() => {
    if (step !== "approve" || !connected || !seenPending.current) return;
    const timer = window.setTimeout(() => {
      closing.current = true;
      setStep("connected");
    }, COMPLETE_BEAT_MS);
    return () => window.clearTimeout(timer);
  }, [step, connected]);
  useEffect(() => {
    if (step !== "connected" || !closing.current) return;
    const timer = window.setTimeout(closeConnectWizard, CONNECTED_BEAT_MS);
    return () => window.clearTimeout(timer);
  }, [step]);

  if (!hello || !facts) return null;

  const fullSetup = () => {
    openSetupOn("account");
    setupRequest.set(setupRequest.get() + 1);
    closeConnectWizard();
  };
  const back = (from: WizardStepId) => () => {
    const before = stepBefore(from);
    if (before) setStep(before);
  };
  const common = { onFullSetup: fullSetup };
  // the approval step of a desk that is connected already (nothing was missing when the wizard came to it) is the Connected view
  const view: OpenStep = step === "approve" && connected && !seenPending.current ? "connected" : step;

  return (
    <Frame step={view} onClose={closeConnectWizard}>
      {view === "mode" && (
        <ModeStep
          {...common}
          sandbox={sandbox}
          onPaper={() => {
            markWelcomed();
            closeConnectWizard();
          }}
          onWallet={() => setStep("address")}
          onClose={closeConnectWizard}
        />
      )}
      {view === "address" && <AddressStep {...common} saved={hello.account} sandbox={sandbox} onBack={back("address")} onSaved={() => setStep("approve")} />}
      {view === "approve" && <ApproveStep {...common} hello={hello} facts={facts} onBack={back("approve")} />}
      {view === "connected" && <ConnectedStep {...common} hello={hello} facts={facts} closing={closing.current} onDone={closeConnectWizard} onChange={() => setStep("address")} />}
    </Frame>
  );
}
