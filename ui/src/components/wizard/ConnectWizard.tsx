// The Connect Wallet wizard: three steps from a first start to a connected, trade-only agent. Mounted once by App.tsx
// (`ConnectWizardHost`); opened through src/wizardStore.ts (the first start, the header's wallet chip, Setup).
//
//   1. Choose how to start: Paper at once (no wallet), or a Hyperliquid wallet for live trading.
//   2. Paste the public wallet address: checked while it is typed, looked up on Hyperliquid, saved as the account.
//   3. Approve the trading agent: the desk's own window has no wallet extension, so the core opens a one-time page in the
//      system browser where the two signatures are made; this window follows what happens there from the desk's own pushes
//      (`hello`) and closes itself into the working desk once both are in.
//
//   4. (Go LIVE, from the Connected view, or straight from the top bar's LIVE on a desk that is connected already) the last check before mainnet LIVE: the account, its
//      balance and the limits in force, two ticks and the word LIVE (./LiveCheck.tsx). It is a step of this window, not a dialog of its own.
//
// A dialog by DESIGN.md: about 720 px wide, a header that says where you are, Back, Esc and a click on the veil close it (the desk
// stays in Paper, nothing is lost), `Open full Setup` for whoever wants every setting.

import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { WIZARD_STEPS, factsOfHello, isConnected, openStepFor, stepBefore, stepNumber, type OpenStep, type WizardStepId } from "../../connectWizard";
import { blockInSandbox } from "../../demoLock";
import { setupRequest } from "../../deskActions";
import { cx } from "../../format";
import { requestGoLive } from "../../modeLine";
import { factsOf, liveSwitchClick } from "../../setupSteps";
import { markWelcomed, openLiveWay, openSetupOn } from "../../setupTab";
import { useStore } from "../../store";
import { closeConnectWizard, useConnectWizard, type WizardStep } from "../../wizardStore";
import { KerfMark } from "../KerfLogo";
import { AddressStep, ApproveStep, ConnectedStep, ModeStep } from "./steps";
import { LiveCheckStep } from "./LiveCheck";
import { CloseIcon } from "../header/icons";
import { trapTab, useKillPass } from "../header/killPass";

/**
 * How long "2 of 2  Builder fee approved" stays before it says Connected, and how long Connected stays before the wizard closes. It closes
 * by itself only on a desk that is LIVE already; a PAPER desk stays on Connected, where Go LIVE and Done are the two ways on.
 */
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
                  "num flex h-6 w-6 items-center justify-center rounded-full border text-read font-bold",
                  state === "current" && "border-accent bg-accent-soft text-fg-strong",
                  state === "done" && "border-ink-600 bg-ink-700 text-fg-strong",
                  state === "todo" && "border-line-strong text-fg-faint",
                )}
              >
                {state === "done" ? "✓" : n}
              </span>
              <span className={cx("hidden text-read font-semibold sm:inline", state === "current" ? "text-fg-strong" : state === "done" ? "text-fg-dim" : "text-fg-faint")}>{item.title}</span>
            </li>
          </Fragment>
        );
      })}
    </ol>
  );
}

/** The dialog: veil, header with the stepper and the close button, and the step's own body and foot. */
function Frame(props: { step: OpenStep; onClose: () => void; children: ReactNode }) {
  const panel = useRef<HTMLDivElement>(null);
  const veil = useRef<HTMLDivElement>(null);
  const latest = useRef(props.onClose);
  latest.current = props.onClose;
  // CANCEL ALL and FLATTEN ALL of the desk stay open over the veil (header/killPass.ts)
  useKillPass(veil);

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

  // the focus stays inside: Tab and Shift+Tab go round the dialog's own controls and then CANCEL ALL and FLATTEN ALL of the desk behind it (a modal over the
  // wizard, the sandbox's lockdown, takes its own Tab first and says so with preventDefault)
  useEffect(() => {
    const onTab = (event: KeyboardEvent) => {
      if (event.key === "Tab" && !event.defaultPrevented) trapTab(event, panel.current, true);
    };
    window.addEventListener("keydown", onTab);
    return () => window.removeEventListener("keydown", onTab);
  }, []);

  const at = props.step === "connected" || props.step === "live" ? WIZARD_STEPS.length + 1 : stepNumber(props.step);
  // a portal: the header of the desk is a size container, and a fixed box inside one is laid out against it
  return createPortal(
    <div
      ref={veil}
      data-overlay
      data-connect-wizard
      data-wizard-step={props.step}
      // the card hangs from one line at every step (its height changes, its top does not). On a tall screen that line is lower, so
      // the card stands in the upper middle and not under the window's edge: 40 px at 720 (the bar's two kill switches end at 40: the hole in the veil stops there), 112 at 864, 194 at 1080
      className="modal-veil z-[60] pb-6 pt-[clamp(5vh,calc(50vh-320px),18vh)]"
      onMouseDown={(event) => {
        // a click on the veil itself, not the end of a drag that began inside the dialog
        if (event.target === event.currentTarget) props.onClose();
      }}
    >
      <div ref={panel} className="modal pop-in max-h-full w-[720px]" role="dialog" aria-modal="true" aria-label="Connect wallet">
        <div className="modal-hd">
          <KerfMark size={20} className="shrink-0" />
          <span className="modal-title">Connect wallet</span>
          <Stepper at={at} />
          <button type="button" className="btn btn-icon btn-ghost -mr-1 shrink-0" aria-label="Close" title="Close (Esc). The desk stays in Paper." data-wizard-close onClick={props.onClose}>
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
  return <Wizard requested={state.step} goLive={state.goLive} />;
}

function Wizard(props: { requested: WizardStep; goLive: boolean }) {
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

  // both approvals are in: "2 of 2" for a moment, then Connected (and, on a desk that is LIVE already, the wizard closes into the working desk)
  const isLive = (hello?.mode ?? hello?.exec_mode) === "live";
  useEffect(() => {
    if (step !== "approve" || !connected || !seenPending.current) return;
    const timer = window.setTimeout(() => {
      closing.current = isLive;
      setStep("connected");
    }, COMPLETE_BEAT_MS);
    return () => window.clearTimeout(timer);
  }, [step, connected, isLive]);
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
  // The limits of the last check link to their settings: Setup opens on the one named and the wizard closes.
  const toSetup = (tab: "risk" | "feeds" | "account", control: string) => {
    openSetupOn(tab, control);
    setupRequest.set(setupRequest.get() + 1);
    closeConnectWizard();
  };
  // Go LIVE asks the last question: the last step of this window when the mainnet lock is all that is left, the plain confirmation of the top bar when nothing is,
  // Setup on the step that needs something else. What is signed or sent is that place's, unchanged.
  const goLive = () => {
    if (blockInSandbox("live")) return;
    const way = liveSwitchClick(factsOf(hello));
    if (way === "unlock") {
      setStep("live");
      return;
    }
    closeConnectWizard();
    if (way === "switch") requestGoLive();
    else {
      openLiveWay(way);
      setupRequest.set(setupRequest.get() + 1);
    }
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
      {view === "connected" && <ConnectedStep {...common} hello={hello} facts={facts} closing={closing.current} onDone={closeConnectWizard} onChange={() => setStep("address")} onGoLive={goLive} />}
      {view === "live" && <LiveCheckStep hello={hello} goLive={props.goLive} onBack={() => setStep("connected")} onClose={closeConnectWizard} onSetup={toSetup} />}
    </Frame>
  );
}
