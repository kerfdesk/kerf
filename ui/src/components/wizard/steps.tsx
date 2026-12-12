// The steps of the Connect Wallet wizard (ConnectWizard.tsx draws the dialog around them). Each step is a body and a foot; the words
// and the rules (what is wrong with an address, what the progress says) are in ../../connectWizard.ts.

import { useEffect, useState, type ReactNode } from "react";
import { ADDRESS_HINT, GO_LIVE_HINT, GO_LIVE_LABEL, KEY_STAYS_CAPTION, MODE_HINT, checkAddress, checkWords, linkNotice, previewWords, NO_LINK_WORDS, type CheckWords, type ConnectFacts, type RunStatus, type SignatureKind } from "../../connectWizard";
import { blockInSandbox } from "../../demoLock";
import { explainError } from "../../errors";
import { cx, shortAddr } from "../../format";
import { checkApprovals, openWalletPage, sameAddress, walletLink } from "../../onboarding";
import { humanProblem, type Problem } from "../../setupSteps";
import { post } from "../../store";
import type { AccountPreview, ConnectLinkAnswer, Hello } from "../../types";
import { failureMessage, pageWallet, useOnboardingRun } from "../OnboardingFlow";
import { CopyButton, LockGlyph, PaperGlyph, SignatureCard, StepHeading, WalletGlyph, WizProblem, copyText } from "./parts";

/** How long the field rests after the last key before Hyperliquid is asked about the address. */
const PREVIEW_DELAY_MS = 350;

/** The link in the foot of every step: the full Setup, for whoever wants every setting. */
function FullSetupLink(props: { onClick: () => void }) {
  return (
    <button type="button" className="mr-auto rounded-ctl py-1 text-read font-semibold text-fg-dim underline decoration-ink-500 underline-offset-2 hover:text-fg-strong" data-wizard-full-setup onClick={props.onClick}>
      Open full Setup
    </button>
  );
}

// ---- step 1: choose how to start ----

function Choice(props: { id: "paper" | "wallet"; glyph: ReactNode; title: string; text: string; note: string; onClick: () => void; focus?: boolean }) {
  return (
    <button
      type="button"
      className="set-card group flex flex-col items-start gap-3 p-5 text-left transition-colors hover:border-accent"
      data-wizard-choice={props.id}
      data-wizard-focus={props.focus ? "" : undefined}
      onClick={props.onClick}
    >
      <span className="flex h-10 w-10 items-center justify-center rounded-full bg-ink-700 text-fg-strong">{props.glyph}</span>
      <span className="text-hero-sm font-semibold leading-tight text-fg-strong">{props.title}</span>
      <span className="text-value leading-snug text-fg-dim">{props.text}</span>
      <span className="mt-auto pt-1 text-read text-fg-faint">{props.note}</span>
    </button>
  );
}

export function ModeStep(props: { sandbox: boolean; onPaper: () => void; onWallet: () => void; onClose: () => void; onFullSetup: () => void }) {
  return (
    <>
      <div className="modal-body space-y-5 overflow-y-auto !px-6 !py-5" data-wizard-body>
        <StepHeading title="Choose how to start">You can change this at any time. Nothing is sent to the exchange until you go live.</StepHeading>
        <div className="grid grid-cols-2 gap-4">
          <Choice
            id="paper"
            focus
            glyph={<PaperGlyph />}
            title="Try Paper Mode Now"
            text={props.sandbox ? "Start instantly on a simulated market. No wallet needed." : "Start instantly on real market data. No wallet needed."}
            note="Nothing is sent to the exchange."
            onClick={props.onPaper}
          />
          <Choice
            id="wallet"
            glyph={<WalletGlyph />}
            title="Connect Hyperliquid Wallet"
            text="Trade live. It takes about 30 seconds: your address, then two signatures in your wallet."
            note="Your private key never leaves your wallet."
            onClick={() => {
              // the sandbox has no wallet: the lockdown modal says so and offers the download
              if (blockInSandbox("wallet")) return;
              props.onWallet();
            }}
          />
        </div>
      </div>
      <div className="modal-ft">
        <FullSetupLink onClick={props.onFullSetup} />
        <button type="button" className="btn px-4" data-wizard-dismiss onClick={props.onClose}>
          Close
        </button>
      </div>
    </>
  );
}

// ---- step 2: the public address ----

type Read = { address: string; status: "asking" } | { address: string; status: "done"; answer: AccountPreview } | { address: string; status: "failed"; error: string };

/** Asks Hyperliquid about a whole address a moment after the last key; the latest address asked is the one answered. */
function useAddressRead(address: string, whole: boolean): { read: Read | null; retry: () => void } {
  const [read, setRead] = useState<Read | null>(null);
  const [again, setAgain] = useState(0);
  useEffect(() => {
    if (!whole) {
      setRead(null);
      return;
    }
    let alive = true;
    setRead({ address, status: "asking" });
    const timer = window.setTimeout(() => {
      post<AccountPreview>("/api/accounts/preview", { address }).then(
        (answer) => alive && setRead({ address, status: "done", answer }),
        (failed) => alive && setRead({ address, status: "failed", error: explainError(failed).split("\n")[0] }),
      );
    }, PREVIEW_DELAY_MS);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [address, whole, again]);
  return { read, retry: () => setAgain((n) => n + 1) };
}

export function AddressStep(props: { saved: string | null; sandbox: boolean; onBack: () => void; onSaved: () => void; onFullSetup: () => void }) {
  const [text, setText] = useState(props.saved ?? "");
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  const check = checkAddress(text);
  const whole = check.kind === "ok";
  const { read, retry } = useAddressRead(check.address, whole);
  const words = read?.status === "done" ? previewWords(read.answer, props.sandbox) : null;
  const refused = words !== null && !words.usable;
  const settled = read?.status === "done" || read?.status === "failed";
  const replaces = whole && props.saved !== null && !sameAddress(check.address, props.saved);
  const ready = whole && settled && !refused && !saving;

  // what the line under the field says: a hint, what is wrong, what Hyperliquid answered
  let line: { state: string; tone: string; body: ReactNode };
  if (check.kind === "empty") line = { state: "empty", tone: "text-fg-faint", body: ADDRESS_HINT };
  else if (!whole) line = { state: "bad", tone: check.kind === "private-key" ? "font-semibold text-ask" : "text-amber", body: check.message };
  else if (!read || read.status === "asking") line = { state: "asking", tone: "pulse text-fg-dim", body: "Asking Hyperliquid about this address..." };
  else if (read.status === "failed")
    line = {
      state: "failed",
      tone: "text-fg-dim",
      body: (
        <>
          Hyperliquid could not be asked right now. The address is valid and can still be used.{" "}
          <button type="button" className="font-semibold text-fg underline decoration-ink-500 underline-offset-2" data-wizard-address-retry onClick={retry}>
            Ask again
          </button>
        </>
      ),
    };
  else
    line = {
      state: refused ? "refused" : "preview",
      tone: refused ? "font-semibold text-ask" : "text-fg",
      body: (
        <>
          {!refused && (
            <span className="mr-1.5 font-bold text-bid" aria-hidden>
              ✓
            </span>
          )}
          {words?.text}
          {replaces && !refused ? " · Replaces the saved account." : ""}
        </>
      ),
    };

  // why Continue is off, in one short line beside it
  const why = ready ? "" : check.kind === "empty" ? "Enter your address to continue." : !whole ? "Fix the address to continue." : refused ? "This address cannot trade." : saving ? "" : "Checking the address...";

  const save = async () => {
    if (!ready) return;
    setSaving(true);
    setProblem(null);
    try {
      // the account the desk trades already: nothing to save
      if (!sameAddress(check.address, props.saved)) await post("/api/onboarding/account", { address: check.address });
      props.onSaved();
    } catch (failed) {
      setProblem(humanProblem(explainError(failed)));
      setSaving(false);
    }
  };

  return (
    <>
      <div className="modal-body space-y-4 overflow-y-auto !px-6 !py-5" data-wizard-body>
        <StepHeading title="Paste your public wallet address">The 0x address of the Hyperliquid account you trade with. KERF reads its balance and trades through an agent you approve in the next step.</StepHeading>
        <div className="space-y-2">
          <input
            className={cx("field text-hero-sm", !whole && check.kind !== "empty" && "field-bad")}
            placeholder="0x..."
            aria-label="Public wallet address"
            aria-invalid={(!whole && check.kind !== "empty") || refused || undefined}
            spellCheck={false}
            autoComplete="off"
            data-wizard-address
            data-wizard-focus=""
            value={text}
            onChange={(event) => setText(event.target.value.trim())}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                void save();
              }
            }}
          />
          <div className={cx("min-h-[40px] text-value leading-snug", line.tone)} aria-live="polite" data-wizard-address-line={line.state}>
            {line.body}
          </div>
        </div>
        {problem && <WizProblem problem={problem} onRetry={() => void save()} />}
        <p className="flex items-center gap-1.5 text-read text-fg-faint" data-wizard-key-caption>
          <LockGlyph />
          {KEY_STAYS_CAPTION}
        </p>
      </div>
      <div className="modal-ft">
        <FullSetupLink onClick={props.onFullSetup} />
        <span className="text-read text-fg-faint" data-wizard-why>
          {why}
        </span>
        <button type="button" className="btn px-4" data-wizard-back onClick={props.onBack}>
          Back
        </button>
        <button type="button" className="btn btn-lime px-5" disabled={!ready} title={why || "Saves this address as the account the desk reads. Nothing is signed."} data-wizard-continue onClick={() => void save()}>
          {saving ? "Saving..." : "Continue"}
        </button>
      </div>
    </>
  );
}

// ---- step 3: approve the trading agent ----

/** The statuses of the flow's two approvals, for the list of signatures. */
function runOf(steps: { id: string; status: RunStatus }[] | null): Partial<Record<SignatureKind, RunStatus>> | null {
  if (!steps) return null;
  return { approveAgent: steps.find((step) => step.id === "approveAgent")?.status, approveBuilderFee: steps.find((step) => step.id === "approveFee")?.status };
}

export function ApproveStep(props: { hello: Hello; facts: ConnectFacts; onBack: () => void; onFullSetup: () => void }) {
  const { hello, facts } = props;
  const flow = useOnboardingRun();
  // a desk shown in a browser that has a wallet extension signs right here; the desk's own window has none: the core opens a page in the system browser
  const extension = pageWallet() !== undefined;
  const [opened, setOpened] = useState<ConnectLinkAnswer | null>(null);
  const [copied, setCopied] = useState<ConnectLinkAnswer | null>(null);
  const [busy, setBusy] = useState<"open" | "copy" | "check" | null>(null);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [found, setFound] = useState<CheckWords | null>(null);
  const total = facts.builder.active ? 2 : 1;

  const guard = async (what: "open" | "copy" | "check", work: () => Promise<void>) => {
    // the sandbox has no wallet and no system browser: the lockdown modal says so
    if (blockInSandbox("wallet")) return;
    setBusy(what);
    setProblem(null);
    try {
      await work();
    } catch (failed) {
      setProblem(humanProblem(explainError(failed)));
    } finally {
      setBusy(null);
    }
  };

  const openBrowser = () =>
    guard("open", async () => {
      setOpened(await openWalletPage(post, { open: true }));
    });
  const copyLink = () =>
    guard("copy", async () => {
      const answer = await walletLink(post);
      if (!answer.url) throw new Error(NO_LINK_WORDS);
      await copyText(answer.url);
      setCopied(answer);
    });
  const checkStatus = () =>
    guard("check", async () => {
      setFound(checkWords(await checkApprovals(post), facts.builder.active));
    });

  const failure = flow.failure && extension ? humanProblem(failureMessage(flow.failure)) : null;
  const shownProblem = problem ?? failure;
  const started = opened !== null || copied !== null || flow.running || flow.steps !== null;
  const note = copied ? `Link copied. Paste it into the browser that has your wallet. It works once, for ${Math.max(1, Math.round(copied.expires_s / 60))} minute${Math.round(copied.expires_s / 60) <= 1 ? "" : "s"}.` : opened ? linkNotice(opened.expires_s) : "";

  return (
    <>
      <div className="modal-body space-y-4 overflow-y-auto !px-6 !py-5" data-wizard-body>
        <StepHeading title="Approve the trading agent">
          {extension
            ? `Your wallet signs ${total === 1 ? "one thing" : "two things, in this order"}. Your private key never leaves it.`
            : "Your wallet extension lives in your browser, not in this window. KERF opens a one-time page there."}
        </StepHeading>

        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center gap-2.5">
            {extension ? (
              <button
                type="button"
                className="btn btn-lime px-5 text-value"
                disabled={flow.running}
                data-wizard-connect
                data-wizard-focus=""
                title={`Signed by your wallet, for ${hello.network.toUpperCase()}`}
                onClick={() => {
                  if (blockInSandbox("wallet")) return;
                  void flow.run();
                }}
              >
                {flow.running ? "Working..." : flow.failure ? `Retry: ${flow.failedLabel}` : "Connect wallet & approve"}
              </button>
            ) : (
              <>
                <button type="button" className="btn btn-lime px-5 text-value" disabled={busy !== null} data-wizard-open-browser data-wizard-focus="" title="Opens a one-time page in your normal browser, where your wallet extension lives" onClick={() => void openBrowser()}>
                  {busy === "open" ? "Opening..." : "Open in Chrome / Default Browser"}
                  <span aria-hidden> ↗</span>
                </button>
                <button type="button" className="btn px-4 text-value" disabled={busy !== null} data-wizard-copy-link title="Copies the one-time link, for when no browser opened. Paste it into the browser that has your wallet." onClick={() => void copyLink()}>
                  {busy === "copy" ? "Copying..." : "Copy Link"}
                </button>
              </>
            )}
          </div>
          <p className="min-h-[18px] text-read leading-snug text-fg-dim" aria-live="polite" data-wizard-link-note>
            {extension ? "" : note}
          </p>
        </div>

        {shownProblem && <WizProblem problem={shownProblem} data={problem ? "action" : "flow"} />}

        <SignatureCard facts={facts} run={extension ? runOf(flow.steps) : null} asking={!extension && opened !== null} started={started} connected={false} />

        <div className="space-y-1">
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-read">
            <button type="button" className="rounded-ctl py-0.5 font-semibold text-fg underline decoration-ink-500 underline-offset-2 hover:text-fg-strong disabled:opacity-40" disabled={busy !== null} data-wizard-check title="Reads the approvals from Hyperliquid now" onClick={() => void checkStatus()}>
              {busy === "check" ? "Checking..." : "Already approved? Check status"}
            </button>
            <span className="flex items-center gap-1 text-fg-dim" data-wizard-agent>
              Agent wallet
              {hello.agent ? (
                <>
                  <span className="num text-fg" title={hello.agent}>
                    {shortAddr(hello.agent)}
                  </span>
                  <CopyButton text={hello.agent} title={`Copy the agent address ${hello.agent}`} data="agent" />
                </>
              ) : (
                <span className="text-fg-faint">is made on this computer when you approve</span>
              )}
            </span>
          </div>
          <p
            className={cx("min-h-[18px] text-read leading-snug", found?.tone === "ok" ? "font-semibold text-bid" : found?.tone === "bad" ? "text-amber" : "text-fg")}
            aria-live="polite"
            data-wizard-check-result={found?.tone}
          >
            {found?.text ?? ""}
          </p>
        </div>

        <p className="border-t border-line pt-3 text-read leading-snug text-fg-dim" data-wizard-mode-hint>
          {MODE_HINT}
        </p>
      </div>
      <div className="modal-ft">
        <FullSetupLink onClick={props.onFullSetup} />
        <button type="button" className="btn px-4" data-wizard-back onClick={props.onBack}>
          Back
        </button>
      </div>
    </>
  );
}

// ---- connected ----

export function ConnectedStep(props: { hello: Hello; facts: ConnectFacts; closing: boolean; onDone: () => void; onChange: () => void; onGoLive: () => void; onFullSetup: () => void }) {
  const { hello, facts } = props;
  const live = (hello.mode ?? hello.exec_mode) === "live";
  return (
    <>
      <div className="modal-body space-y-5 overflow-y-auto !px-6 !py-5" data-wizard-body data-wizard-connected={props.closing ? "closing" : "shown"}>
        <div className="flex items-center gap-4">
          <span className="num flex h-12 w-12 shrink-0 items-center justify-center rounded-full border border-bid/50 bg-bid/[0.14] text-hero font-bold text-bid" aria-hidden>
            ✓
          </span>
          <StepHeading title="Connected ✓">
            Your account and its trading agent are approved on {hello.network === "mainnet" ? "Hyperliquid" : `Hyperliquid ${hello.network}`}.{" "}
            {live ? "The desk is LIVE." : "The desk is in PAPER: nothing is sent to the exchange until you go LIVE."}
          </StepHeading>
        </div>
        <dl className="set-card divide-y divide-line text-value" data-wizard-summary>
          <div className="flex items-center gap-3 px-4 py-3">
            <dt className="w-28 shrink-0 text-fg-dim">Account</dt>
            <dd className="flex min-w-0 flex-1 items-center gap-1">
              <span className="num text-fg-strong" title={facts.account ?? undefined}>
                {shortAddr(facts.account)}
              </span>
              {facts.account && <CopyButton text={facts.account} title={`Copy the account address ${facts.account}`} data="account" />}
            </dd>
          </div>
          <div className="flex items-center gap-3 px-4 py-3">
            <dt className="w-28 shrink-0 text-fg-dim">Trading agent</dt>
            <dd className="flex min-w-0 flex-1 items-center gap-1">
              <span className="num text-fg-strong" title={facts.agent ?? undefined}>
                {shortAddr(facts.agent)}
              </span>
              {facts.agent && <CopyButton text={facts.agent} title={`Copy the agent address ${facts.agent}`} data="agent" />}
              <span className="ml-1 text-read text-fg-dim">Can place and cancel orders. It can never withdraw.</span>
            </dd>
          </div>
        </dl>
        {!live && (
          <p className="text-read leading-snug text-fg-dim" data-wizard-go-live-hint>
            {GO_LIVE_HINT}
          </p>
        )}
        <p className="text-read leading-snug text-fg-dim" data-wizard-mode-hint>
          {MODE_HINT}
        </p>
      </div>
      <div className="modal-ft">
        <FullSetupLink onClick={props.onFullSetup} />
        {!props.closing && (
          <button type="button" className="btn px-4" data-wizard-change onClick={props.onChange}>
            Use another address
          </button>
        )}
        {!live && !props.closing && (
          <button type="button" className="btn btn-strong px-4" data-wizard-go-live title="Opens the last check before LIVE: your account and limits, two ticks and the word LIVE. Nothing is sent before you confirm." onClick={props.onGoLive}>
            {GO_LIVE_LABEL}
          </button>
        )}
        <button type="button" className="btn btn-lime px-5" data-wizard-done data-wizard-focus="" onClick={props.onDone}>
          Done
        </button>
      </div>
    </>
  );
}
