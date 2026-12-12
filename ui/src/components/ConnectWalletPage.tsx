// The page the desk opens in the system browser when the wallet has to sign (`/#connect-wallet`): the desk's own window has no
// wallet extension, the browser has. It is the Connect Wallet wizard's third step on a page of its own, in the same look: the KERF
// mark and the network, ONE button (Connect wallet & approve), the two signatures with the one line that says why each is asked
// and where each stands (waiting / sign in your wallet / done), one plain block when something goes wrong with what to do, and at
// the end "Connected ✓ - return to KERF; you can close this tab." The flow itself is ../onboarding.ts (the hook is OnboardingFlow's).
// The desk is not in this page: its window follows what happens here from the desk's own pushes.

import { useEffect, useState } from "react";
import { factsOfHello, type RunStatus, type SignatureKind } from "../connectWizard";
import { DEMO_LOCK_TEXT, downloadUrl, inSandbox } from "../demoLock";
import { humanProblem } from "../setupSteps";
import { useStore } from "../store";
import { LinkLostBar } from "./DeskChrome";
import { ExternalButton } from "./ExternalButton";
import { KerfMark } from "./KerfLogo";
import { failureMessage, pageWallet, useOnboardingRun, useSetUp } from "./OnboardingFlow";
import { ActionButton, NetworkBadge } from "./ui";
import { SignatureCard, WizProblem } from "./wizard/parts";

/** The last words of the page: the state, then what to do (two sentences, no glue between them). */
export const CONNECT_DONE_TITLE = "Connected ✓";
export const CONNECT_DONE_NEXT = "Return to KERF. You can close this tab.";

/** What the page says in a browser that has no wallet extension: what is missing and what to install. */
const NO_WALLET_TITLE = "No wallet found in this browser";
const NO_WALLET_FIX = "Install MetaMask or Rabby in this browser and reload this page. Or go back to KERF, press Copy Link and paste the link into the browser that has your wallet.";

export function ConnectWalletPage() {
  const hello = useStore((s) => s.hello);
  const link = useStore((s) => s.link);
  const ready = useSetUp();
  const flow = useOnboardingRun();
  const [error, setError] = useState("");

  useEffect(() => {
    document.title = "Connect wallet | KERF";
  }, []);

  const sandbox = inSandbox(hello);
  // the sandbox never asks the page for a wallet (pageWallet answers nothing there)
  const ethereum = pageWallet();
  const { steps, failure, finished, failedLabel } = flow;
  const done = finished || (ready && !steps);
  const facts = hello ? factsOfHello(hello) : null;
  const run: Partial<Record<SignatureKind, RunStatus>> | null = steps ? { approveAgent: steps.find((step) => step.id === "approveAgent")?.status, approveBuilderFee: steps.find((step) => step.id === "approveFee")?.status } : null;

  let body;
  if (!hello || !facts) {
    body = <p className="text-value text-fg-dim">{link === "closed" ? "KERF is not running. Start it again, then press Connect Wallet in its window." : "Connecting to KERF..."}</p>;
  } else if (sandbox) {
    body = (
      <div className="space-y-4" data-demo-lock-page>
        <p className="text-value leading-relaxed text-fg">{DEMO_LOCK_TEXT}</p>
        <ExternalButton url={downloadUrl(hello)} title="The latest KERF release: the native binary, with your own wallet" className="btn-lime">
          Download KERF
        </ExternalButton>
      </div>
    );
  } else if (done) {
    body = (
      <>
        <div className="flex items-center gap-4">
          <span className="flex h-12 w-12 shrink-0 items-center justify-center rounded-full border border-bid/50 bg-bid/[0.14] text-hero font-bold text-bid" aria-hidden>
            ✓
          </span>
          <div className="min-w-0">
            <div data-connect-done>
              <p className="text-hero-sm font-semibold leading-snug text-fg-strong">{CONNECT_DONE_TITLE}</p>
              <p className="mt-0.5 text-value font-semibold leading-snug text-fg">{CONNECT_DONE_NEXT}</p>
            </div>
            <p className="mt-1 text-value leading-snug text-fg-dim">
              The account, the trading agent and the builder fee are set up on {hello.network}. Your private key stayed in your wallet.
            </p>
          </div>
        </div>
        <SignatureCard facts={facts} run={run} asking={false} started connected={false} />
      </>
    );
  } else if (!ethereum) {
    body = (
      <div data-no-wallet>
        <WizProblem problem={{ kind: "no-wallet", title: NO_WALLET_TITLE, fix: NO_WALLET_FIX, detail: null, retry: false }} />
      </div>
    );
  } else {
    body = (
      <>
        <p className="text-value leading-relaxed text-fg-dim">
          Connect your wallet and approve {facts.builder.active ? "two things" : "one thing"}, in this order. Your private key never leaves your wallet.
        </p>
        <SignatureCard facts={facts} run={run} asking={false} started={flow.running || steps !== null} connected={false} />
        {failure && failedLabel && <WizProblem problem={humanProblem(failureMessage(failure))} />}
        <ActionButton
          className="btn-lime w-full text-value"
          onError={setError}
          busyLabel="Working..."
          onClick={flow.run}
          title={`Signed by your wallet, for ${hello.network.toUpperCase()}`}
        >
          {failure && failedLabel ? `Retry: ${failedLabel}` : "Connect wallet & approve"}
        </ActionButton>
        {error && <WizProblem problem={humanProblem(error)} />}
      </>
    );
  }

  return (
    <div className="flex h-full flex-col bg-canvas" data-connect-wallet>
      <LinkLostBar />
      <div className="flex min-h-0 flex-1 items-center justify-center overflow-y-auto px-4 py-8">
        <div className="modal w-[600px] max-w-full">
          <div className="modal-hd">
            <KerfMark size={26} className="shrink-0" />
            <div className="min-w-0 flex-1 leading-tight">
              <div className="text-hero-sm font-extrabold tracking-[0.28em] text-fg">KERF</div>
              <div className="text-caption font-medium uppercase tracking-[0.16em] text-fg-dim">Connect wallet</div>
            </div>
            {hello && <NetworkBadge network={hello.network} />}
          </div>
          <div className="space-y-4 px-6 py-6">{body}</div>
        </div>
      </div>
    </div>
  );
}
