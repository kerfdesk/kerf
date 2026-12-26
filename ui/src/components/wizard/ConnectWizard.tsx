// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The Connect wallet wizard: three steps from a first start to a connected, trade-only agent. Mounted once by App.tsx
// (`ConnectWizardHost`); opened through src/wizardStore.ts (the first start, the header's wallet chip, Setup).
//
//   1. Choose how to start: Paper at once (no wallet), or a Hyperliquid wallet for live trading.
//   2. Connect the wallet: a desk with no account takes the address from the browser wallet (right here where the page has the extension, else on
//      a one-time page the core opens in the system browser). Or paste the public address: checked while it is typed, looked up, saved.
//   3. Approve the trading agent: the desk's own window has no wallet extension, so the core opens a one-time page in the
//      system browser where the two signatures are made; this window follows what happens there from the desk's own pushes
//      (`hello`) and closes itself into the working desk once both are in.
//
//   4. (Go LIVE, from the Connected view, or straight from the top bar's LIVE on a desk that is connected already) the last check before mainnet LIVE: the account, its
//      balance and the limits in force, two ticks and the word LIVE (./LiveCheck.tsx). It is a step of this window, not a dialog of its own.
//
// A dialog by DESIGN.md: about 720 px wide, a header that says where you are, Back, Esc and a click on the veil close it (the desk
// stays in Paper, nothing is lost), `Open full Setup` for whoever wants every setting.

import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { WIZARD_STEPS, factsOfHello, isConnected, openStepFor, stepBefore, stepNumber, type OpenStep, type WizardStepId } from "../../connectWizard";
import { blockInSandbox } from "../../demoLock";
import { setupRequest } from "../../deskActions";
import { requestGoLive } from "../../modeLine";
import { factsOf, liveSwitchClick } from "../../setupSteps";
import { markWelcomed, openLiveWay, openSetupOn } from "../../setupTab";
import { toast } from "../../toast";
import { useStore } from "../../store";
import { closeConnectWizard, useConnectWizard, type WizardStep } from "../../wizardStore";
import { AddressStep, ApproveStep, ConnectedStep, ModeStep, type HandedLink } from "./steps";
import { useWalletPick } from "./WalletPick";
import { LiveCheckStep } from "./LiveCheck";
import { FrameContext } from "./parts";
import { trapTab, useKillPass } from "../header/killPass";

/**
 * How long "2 of 2  Builder fee approved" stays before it says Connected, and how long Connected stays before the wizard closes. It closes
 * by itself only on a desk that is LIVE already; a PAPER desk stays on Connected, where Go LIVE and Done are the two ways on.
 */
export const COMPLETE_BEAT_MS = 800;
export const CONNECTED_BEAT_MS = 1200;

/** The dialog: veil, header with the stepper and the close button, and the step's own body and foot. */
function Frame(props: { step: OpenStep; watch: boolean; onClose: () => void; children: ReactNode }) {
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
        // a click on the veil itself: not the end of a drag that began inside the dialog, nor the second press of a double click on Live or Connect wallet
        if (event.target === event.currentTarget && event.detail < 2) props.onClose();
      }}
    >
      <div ref={panel} className="modal bv bv-modal pop-in max-h-full w-[660px]" role="dialog" aria-modal="true" aria-label="Connect wallet">
        <FrameContext.Provider value={{ at, watch: props.watch, onClose: props.onClose }}>{props.children}</FrameContext.Provider>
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
  // "Watch an address": step 2 only, the address is saved as the account to read and nothing is approved after it
  const [watch, setWatch] = useState(false);
  const [step, setStep] = useState<OpenStep>(() => (props.requested !== "mode" ? props.requested : facts ? openStepFor(facts) : "mode"));
  // the account the wallet gave (it outlives the change from step 2 to step 3), and the page or the link step 2 handed to the browser
  const pick = useWalletPick();
  const [link, setLink] = useState<HandedLink | null>(null);
  // the wizard saw the approvals missing while it was on the approval step: when they come, it says Connected and closes itself
  const seenPending = useRef(false);
  const closing = useRef(false);
  if (step === "approve" && !connected) seenPending.current = true;

  // a step asked for while the wizard is open (Setup's own button, the header's chip)
  useEffect(() => {
    if (props.requested !== "mode") setStep(props.requested);
  }, [props.requested]);

  // the page in the browser saved an account while this window stood on step 2 (Back was pressed, or the link was copied by hand): on to step 3
  const account = hello?.account ?? null;
  const hadAccount = useRef(account !== null);
  useEffect(() => {
    if (step === "address" && !watch && !hadAccount.current && account !== null) setStep("approve");
    hadAccount.current = account !== null;
  }, [step, watch, account]);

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
    <Frame step={view} watch={watch && view === "address"} onClose={closeConnectWizard}>
      {view === "mode" && (
        <ModeStep
          {...common}
          sandbox={sandbox}
          onPaper={() => {
            markWelcomed();
            closeConnectWizard();
          }}
          onWallet={() => {
            setWatch(false);
            setStep("address");
          }}
          onWatch={() => {
            setWatch(true);
            setStep("address");
          }}
          onClose={closeConnectWizard}
        />
      )}
      {view === "address" && (
        <AddressStep
          {...common}
          saved={hello.account}
          sandbox={sandbox}
          watch={watch}
          pick={pick}
          onLink={(next) => {
            setLink(next);
            setStep("approve");
          }}
          onPicked={() => setStep("approve")}
          onBack={back("address")}
          onSaved={() => {
            if (!watch) {
              setLink(null);
              return setStep("approve");
            }
            markWelcomed();
            toast("Watching this address: nothing is signed or sent", "ok");
            closeConnectWizard();
          }}
        />
      )}
      {view === "approve" && <ApproveStep {...common} hello={hello} facts={facts} pick={pick} link={link} onBack={back("approve")} onOpenDesk={closeConnectWizard} />}
      {view === "connected" && <ConnectedStep {...common} hello={hello} facts={facts} closing={closing.current} onDone={closeConnectWizard} onChange={() => setStep("address")} onGoLive={goLive} />}
      {view === "live" && <LiveCheckStep hello={hello} goLive={props.goLive} onBack={() => setStep("connected")} onClose={closeConnectWizard} onSetup={toSetup} />}
    </Frame>
  );
}
