// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The steps of the Connect wallet wizard (ConnectWizard.tsx draws the dialog around them). Each step is a body and a foot; the words
// and the rules (what is wrong with an address, what the progress says) are in ../../connectWizard.ts.

import { useEffect, useState, type ReactNode } from "react";
import { ADDRESS_HINT, ADDRESS_OTHER_HINT, GO_LIVE_HINT, GO_LIVE_LABEL, KEY_STAYS_CAPTION, MODE_HINT, NEW_ACCOUNT, checkAddress, checkWords, isConnected, linkNotice, previewWords, LINK_EXPIRED, NO_LINK_WORDS, type CheckWords, type ConnectFacts, type RunStatus, type SignatureKind } from "../../connectWizard";
import { KERF_REFERRAL_URL } from "../../feeTierRule";
import { blockInSandbox } from "../../demoLock";
import { explainError } from "../../errors";
import { cx, fmtUsd, shortAddr } from "../../format";
import { checkApprovals, openWalletPage, sameAddress, walletLink } from "../../onboarding";
import { humanProblem, type Problem } from "../../setupSteps";
import { post } from "../../store";
import type { AccountPreview, ConnectLinkAnswer, Hello } from "../../types";
import { failureMessage, pageWallet, useOnboardingRun } from "../OnboardingFlow";
import { ExternalLink } from "../setup/look";
import { useAvailable } from "../setup/WalletStep";
import { CopyButton, KeyScope, LockGlyph, SignatureCard, WaitLine, StepHeading, WizProblem, copyText } from "./parts";
import { WalletPickCard, approvePicked, type WalletPick } from "./WalletPick";
import { Arrow, Icon, IconTile, type IconName } from "../Rows";

/** The foot of a step: a band a step darker than the dialog. */
const FOOT = "modal-ft";

/** How long the field rests after the last key before Hyperliquid is asked about the address. */
const PREVIEW_DELAY_MS = 350;

/** The link in the foot of every step: the full Setup, for whoever wants every setting. */
function FullSetupLink(props: { onClick: () => void }) {
  return (
    <button type="button" className="link-btn mr-auto" data-wizard-full-setup onClick={props.onClick}>
      Open full Setup
    </button>
  );
}

// ---- step 1: choose how to start ----

/** One way to start: its icon, its name, a small tag (what it needs, how long it takes) and one line of what it does. `first`: the choice that leads (owner 20.12: connecting a wallet), its tile in lime, focused on open (Enter takes it). */
function Option(props: { id: "paper" | "wallet" | "watch"; icon: IconName; title: string; tag: string; text: string; onClick: () => void; first?: boolean }) {
  return (
    <button type="button" className={cx("grp-row !gap-3.5 !px-3.5 !py-3.5", props.first && "nav-row-on !border-0")} data-wizard-choice={props.id} data-wizard-focus={props.first ? "" : undefined} onClick={props.onClick}>
      <IconTile icon={props.icon} />
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-2.5">
          <span className="text-title font-semibold text-fg-strong">{props.title}</span>
          <span className="chip border-line-strong text-fg-dim">{props.tag}</span>
        </span>
        <span className="mt-0.5 block text-value leading-relaxed text-fg-dim">{props.text}</span>
      </span>
      <Arrow open={false} className="-rotate-90 text-fg-dim" />
    </button>
  );
}

export function ModeStep(props: { sandbox: boolean; onPaper: () => void; onWallet: () => void; onWatch: () => void; onClose: () => void; onFullSetup: () => void }) {
  // the sandbox has no wallet and keeps no account: the lockdown modal says so and offers the download
  const needsWallet = (go: () => void) => () => {
    if (blockInSandbox("wallet")) return;
    go();
  };
  return (
    <>
      <StepHeading title="Choose how to start">Change it any time. Nothing reaches the exchange until you go live.</StepHeading>
      <div className="modal-body space-y-3 overflow-y-auto !px-6 !pb-5 !pt-4" data-wizard-body>
        <div className="grp">
        <Option id="wallet" icon="wallet" first title="Connect a Hyperliquid wallet" tag="~30 s" text="Your address, then two signatures in your wallet. The private key never leaves the wallet." onClick={needsWallet(props.onWallet)} />
        <Option id="watch" icon="account" title="Watch an address" tag="Read only" text="Paste any public address: positions, fills and costs, nothing signed or sent." onClick={needsWallet(props.onWatch)} />
        <Option
          id="paper"
          icon="docs"
          title="Try Paper now"
          tag="No wallet"
          text={props.sandbox ? "A simulated market and simulated fills. Every window works, including Bots." : "The live Hyperliquid book, simulated fills. Every window works, including Bots."}
          onClick={props.onPaper}
        />
        </div>
        <div className="mono flex flex-wrap gap-x-4 gap-y-1 pt-1 text-read text-fg-faint" data-wizard-facts>
          <span>Local engine</span>
          <span>No telemetry</span>
          <span>Trade-only agent: cannot withdraw</span>
        </div>
      </div>
      <div className={FOOT}>
        <FullSetupLink onClick={props.onFullSetup} />
        <button type="button" className="btn" data-wizard-dismiss onClick={props.onClose}>
          Close
        </button>
      </div>
    </>
  );
}

// ---- the one-time page in the system browser ----

/** What the desk handed over: the page it opened itself, or the link it put on the clipboard. */
export type HandedLink = { opened: ConnectLinkAnswer | null; copied: ConnectLinkAnswer | null };

const askOpen = (): Promise<ConnectLinkAnswer> => openWalletPage(post, { open: true });

/** The link on the clipboard; null: the window keeps the clipboard closed, and the desk's dialog shows the link to copy by hand. */
async function askCopy(): Promise<ConnectLinkAnswer | null> {
  const answer = await walletLink(post);
  if (!answer.url) throw new Error(NO_LINK_WORDS);
  // a one-time link: a clipboard that is closed gets it in the desk's dialog, drawn as dots
  return (await copyText(answer.url, "the link", true)) ? answer : null;
}

/**
 * Step 2 while the desk has no account: the wallet gives the address. In a browser with the extension the wallet is asked right here; the
 * desk's own window has none, so a one-time page opens in the system browser and step 3 follows what happens there.
 */
function ByWallet(props: { pick: WalletPick; onLink: (link: HandedLink) => void; onPicked: () => void }) {
  const extension = pageWallet() !== undefined;
  const [busy, setBusy] = useState<"open" | "copy" | null>(null);
  const [problem, setProblem] = useState<Problem | null>(null);
  const hand = async (what: "open" | "copy") => {
    if (blockInSandbox("wallet")) return;
    setBusy(what);
    setProblem(null);
    try {
      if (what === "open") props.onLink({ opened: await askOpen(), copied: null });
      else {
        const copied = await askCopy();
        if (copied) props.onLink({ opened: null, copied });
      }
    } catch (failed) {
      setProblem(humanProblem(explainError(failed)));
    } finally {
      setBusy(null);
    }
  };
  const here = async () => {
    if (await props.pick.connect()) props.onPicked();
  };
  const shown = problem ?? props.pick.problem;
  return (
    <div className="space-y-2" data-wizard-by-wallet={extension ? "here" : "browser"}>
      <div className="flex flex-wrap items-center gap-2.5">
        {extension ? (
          <button type="button" className="btn btn-lime" disabled={props.pick.asking} data-wizard-connect data-wizard-focus="" title="Your wallet asks which account to share. Nothing is signed by it." onClick={() => void here()}>
            {props.pick.asking ? "Waiting for your wallet…" : "Connect wallet"}
          </button>
        ) : (
          <>
            <button type="button" className="btn btn-lime" disabled={busy !== null} data-wizard-open-browser data-wizard-focus="" title="Opens a one-time page in your normal browser, where your wallet extension lives" onClick={() => void hand("open")}>
              {busy === "open" ? "Opening…" : "Connect in my browser"}
              <Icon name="out" size={12} />
            </button>
            <button type="button" className="btn" disabled={busy !== null} data-wizard-copy-link title="Copies the one-time link. Paste it into the browser that has your wallet." onClick={() => void hand("copy")}>
              {busy === "copy" ? "Copying…" : "Copy link"}
            </button>
          </>
        )}
      </div>
      <p className="text-read leading-snug text-fg-dim" aria-live="polite">
        {!extension ? "Nothing to type. Copy link is for another browser on this computer." : props.pick.asking ? "Answer in your wallet. If you see no window of it, press the wallet's icon in the browser's toolbar." : "Nothing to type. Your wallet asks which account to share."}
      </p>
      {shown && <WizProblem problem={shown} data="wallet" />}
    </div>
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

export function AddressStep(props: { saved: string | null; sandbox: boolean; /** only watching: the address is saved as the account to read, nothing is approved after it */ watch?: boolean; pick: WalletPick; onLink: (link: HandedLink) => void; onPicked: () => void; onBack: () => void; onSaved: () => void; onFullSetup: () => void }) {
  // no account yet and not only watching: the wallet leads, the field is the other way in
  const byWallet = !props.watch && props.saved === null;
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
  if (check.kind === "empty") line = { state: "empty", tone: "text-fg-faint", body: byWallet ? ADDRESS_OTHER_HINT : ADDRESS_HINT };
  else if (!whole) line = { state: "bad", tone: check.kind === "private-key" ? "font-semibold text-ask" : "text-amber", body: check.message };
  else if (!read || read.status === "asking") line = { state: "asking", tone: "pulse text-fg-dim", body: "Asking Hyperliquid about this address…" };
  else if (read.status === "failed")
    line = {
      state: "failed",
      tone: "text-fg-dim",
      body: (
        <>
          Hyperliquid could not be asked right now. The address is valid and can still be used.{" "}
          <button type="button" className="link-btn" data-wizard-address-retry onClick={retry}>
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

  // Continue belongs to the field: while the wallet leads and nothing is typed it is not there
  const typing = !byWallet || check.kind !== "empty";
  // why Continue is off, in one short line beside it
  const why = ready ? "" : check.kind === "empty" ? "Enter your address to continue." : !whole ? "Fix the address to continue." : refused ? "This address cannot trade." : saving ? "" : "Checking the address…";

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
      <StepHeading title={props.watch ? "Watch an address" : byWallet ? "Connect your wallet" : "Paste your public wallet address"} cap={props.watch ? "Connect wallet · read only" : "Connect wallet · step 2 of 3"}>
        {props.watch
          ? "Any public 0x address on Hyperliquid: KERF reads its positions, fills and costs. Nothing is signed or sent, and no key is made."
          : byWallet
            ? pageWallet()
              ? "KERF takes the address from the wallet in this browser, and you approve the trading key there."
              : "KERF opens your browser, takes the address from MetaMask or Rabby, and you approve the trading key there."
            : "The 0x address of the Hyperliquid account you trade with. KERF reads its balance and trades through an agent you approve in the next step."}
      </StepHeading>
      <div className="modal-body space-y-4 overflow-y-auto !px-6 !pb-5 !pt-4" data-wizard-body>
        {byWallet && <ByWallet pick={props.pick} onLink={props.onLink} onPicked={props.onPicked} />}
        <div className={cx("space-y-2", byWallet && "border-t border-line pt-4")}>
          {byWallet && <h3 className="text-value font-semibold text-fg">Or paste the address</h3>}
          <input
            className={cx("field", byWallet ? "text-value" : "text-hero-sm", !whole && check.kind !== "empty" && "field-bad")}
            placeholder="0x"
            aria-label="Public wallet address"
            aria-invalid={(!whole && check.kind !== "empty") || refused || undefined}
            spellCheck={false}
            autoComplete="off"
            data-wizard-address
            data-wizard-focus={byWallet ? undefined : ""}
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
        {!props.watch && (
          <p className="text-read leading-snug text-fg-dim" data-wizard-new-account>
            {NEW_ACCOUNT.ask}{" "}
            <ExternalLink url={KERF_REFERRAL_URL}>{NEW_ACCOUNT.link}</ExternalLink>{" "}
            {NEW_ACCOUNT.terms}
          </p>
        )}
        <p className="flex items-center gap-1.5 text-read text-fg-faint" data-wizard-key-caption>
          <LockGlyph />
          {KEY_STAYS_CAPTION}
        </p>
      </div>
      <div className={FOOT}>
        <FullSetupLink onClick={props.onFullSetup} />
        {typing && (
          <span className="mono text-read text-fg-faint" data-wizard-why>
            {why}
          </span>
        )}
        <button type="button" className="btn" data-wizard-back onClick={props.onBack}>
          Back
        </button>
        {typing && (
          <button type="button" className="btn btn-lime" disabled={!ready} title={why || "Saves this address as the account the desk reads. Nothing is signed."} data-wizard-continue onClick={() => void save()}>
            {saving ? "Saving…" : props.watch ? "Watch this address" : "Continue"}
          </button>
        )}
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

export function ApproveStep(props: { hello: Hello; facts: ConnectFacts; pick: WalletPick; /** what step 2 handed to the browser already */ link: HandedLink | null; onBack: () => void; onOpenDesk: () => void; onFullSetup: () => void }) {
  const { hello, facts } = props;
  const balance = useAvailable(facts.account ?? "");
  const flow = useOnboardingRun();
  // a desk shown in a browser that has a wallet extension signs right here; the desk's own window has none: the core opens a page in the system browser
  const extension = pageWallet() !== undefined;
  const [opened, setOpened] = useState<ConnectLinkAnswer | null>(props.link?.opened ?? null);
  const [copied, setCopied] = useState<ConnectLinkAnswer | null>(props.link?.copied ?? null);
  const [expired, setExpired] = useState(false);
  const [busy, setBusy] = useState<"open" | "copy" | "check" | null>(null);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [found, setFound] = useState<CheckWords | null>(null);
  const total = facts.builder.active ? 2 : 1;
  const known = facts.account !== null;

  // no address has come from the page and the link's time is over: it says so instead of asking to go on with it
  const link = copied ?? opened;
  useEffect(() => {
    setExpired(false);
    if (known || !link) return;
    const timer = window.setTimeout(() => setExpired(true), link.expires_s * 1000);
    return () => window.clearTimeout(timer);
  }, [known, link]);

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
      setOpened(await askOpen());
      setCopied(null);
    });
  const copyLink = () =>
    guard("copy", async () => {
      const answer = await askCopy();
      if (answer) setCopied(answer);
    });
  const checkStatus = () =>
    guard("check", async () => {
      setFound(checkWords(await checkApprovals(post), facts.builder.active));
    });

  const failure = flow.failure && extension ? humanProblem(failureMessage(flow.failure)) : null;
  const shownProblem = problem ?? failure;
  // (a run that failed asks the wallet for nothing: it waits for the button)
  const started = opened !== null || copied !== null || flow.running || (flow.steps !== null && !flow.failure);
  const note = expired ? LINK_EXPIRED : copied ? `Link copied. Paste it into the browser that has your wallet. It works once, for ${Math.max(1, Math.round(copied.expires_s / 60))} minute${Math.round(copied.expires_s / 60) <= 1 ? "" : "s"}.` : opened ? linkNotice(opened.expires_s) : "";

  return (
    <>
      <StepHeading title="Approve a trade-only key" cap="Connect wallet · step 3 of 3">
        {extension
          ? `Your wallet signs ${total === 1 ? "one thing" : "two things, in this order"}. Your private key never leaves it.`
          : known
            ? "Your wallet is in your browser, not in this window: KERF opens a one-time page there."
            : "Go on in your browser: the page there takes the address from your wallet and asks for the approval. This window follows."}
      </StepHeading>
      <div className="modal-body space-y-3 overflow-y-auto !px-6 !pb-4 !pt-3.5 [@media(max-height:780px)]:space-y-2 [@media(max-height:780px)]:!pb-2.5 [@media(max-height:780px)]:!pt-2.5" data-wizard-body>
        {(known || !extension) && (
          <div className={cx("mono flex items-center gap-2.5 rounded-[10px] inset px-3 py-2.5 text-value", known && !props.link && "[@media(max-height:780px)]:hidden")} data-wizard-account={known ? "known" : "waiting"}>
            <span className="text-fg-faint">account</span>
            <span className={cx(known ? "font-code text-fg" : "text-fg-dim")} title={facts.account ?? undefined}>
              {known ? shortAddr(facts.account) : "from your wallet"}
            </span>
            <span className="flex-1" />
            <span className="text-fg-faint">equity</span>
            <span className="text-fg">{!known || balance.collateral === null ? "—" : fmtUsd(balance.collateral)}</span>
          </div>
        )}
        {!known && extension && <WalletPickCard pick={props.pick} running={flow.running} signatures={total} mainnet={hello.network === "mainnet"} onApprove={(address) => void approvePicked(flow, props.pick, address)} />}

        <KeyScope />

        {(known || !extension) && (
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center gap-2.5">
              {extension ? (
                <button
                  type="button"
                  className="btn btn-lime"
                  disabled={flow.running}
                  data-wizard-connect
                  data-wizard-focus=""
                  title={`Signed by your wallet, for ${hello.network.toUpperCase()}`}
                  onClick={() => {
                    if (blockInSandbox("wallet")) return;
                    void flow.run();
                  }}
                >
                  {flow.running ? "Working…" : flow.failure ? `Retry: ${flow.failedLabel}` : "Connect wallet & approve"}
                </button>
              ) : (
                <>
                  <button type="button" className="btn btn-lime" disabled={busy !== null} data-wizard-open-browser data-wizard-focus="" title="Opens a one-time page in your normal browser, where your wallet extension lives" onClick={() => void openBrowser()}>
                    {busy === "open" ? "Opening…" : "Open in Chrome / Default Browser"}
                    <Icon name="out" size={12} />
                  </button>
                  <button type="button" className="btn" disabled={busy !== null} data-wizard-copy-link title="Copies the one-time link, for when no browser opened. Paste it into the browser that has your wallet." onClick={() => void copyLink()}>
                    {busy === "copy" ? "Copying…" : "Copy link"}
                  </button>
                </>
              )}
            </div>
            <p className="text-read leading-snug text-fg-dim empty:hidden" aria-live="polite" data-wizard-link-note>
              {extension ? "" : note}
            </p>
          </div>
        )}

        {shownProblem && <WizProblem problem={shownProblem} data={problem ? "action" : "flow"} />}

        <SignatureCard facts={facts} run={extension ? runOf(flow.steps) : null} asking={!extension && known && (opened !== null || props.link !== null)} started={started} connected={false} />
        {extension && <WaitLine on={flow.waits} onRetry={flow.look} />}

        <div className="space-y-1">
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-read">
            <button type="button" className="link-btn" disabled={busy !== null} data-wizard-check title="Reads the approvals from Hyperliquid now" onClick={() => void checkStatus()}>
              {busy === "check" ? "Checking…" : "Already approved? Check status"}
            </button>
            <span className="flex items-center gap-1 text-fg-dim" data-wizard-agent>
              Agent wallet
              {hello.agent ? (
                <>
                  <span className="font-code text-fg" title={hello.agent}>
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
            className={cx("text-read leading-snug empty:hidden", found?.tone === "ok" ? "font-semibold text-bid" : found?.tone === "bad" ? "text-amber" : "text-fg")}
            aria-live="polite"
            data-wizard-check-result={found?.tone}
          >
            {found?.text ?? ""}
          </p>
        </div>

        <div className="space-y-1 border-t border-line pt-2.5 text-read leading-snug text-fg-faint">
          <p className="[@media(max-height:780px)]:hidden" data-wizard-leak-note>A leaked key can still lose money through trades. Keep this machine yours; revoke the key on Hyperliquid any time.</p>
          <p data-wizard-mode-hint>{MODE_HINT}</p>
        </div>
      </div>
      <div className={FOOT}>
        <FullSetupLink onClick={props.onFullSetup} />
        <button type="button" className="btn" data-wizard-back onClick={props.onBack}>
          Back
        </button>
        <button type="button" className={cx("btn", isConnected(facts) && "btn-lime")} disabled={!isConnected(facts)} title={isConnected(facts) ? "Both signatures are in: the desk is ready" : "Opens once both signatures are in"} data-wizard-open-desk onClick={props.onOpenDesk}>
          Open the desk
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
      <StepHeading title="Connected ✓" cap="Connect wallet · done">
        Your account and its trading agent are approved on {hello.network === "mainnet" ? "Hyperliquid" : `Hyperliquid ${hello.network}`}.{" "}
        {live ? "The desk is Live." : "The desk is in Paper: nothing is sent to the exchange until you go live."}
      </StepHeading>
      <div className="modal-body space-y-4 overflow-y-auto !px-6 !pb-5 !pt-4" data-wizard-body data-wizard-connected={props.closing ? "closing" : "shown"}>
        <dl className="divide-y divide-line rounded-[12px] inset text-value" data-wizard-summary>
          <div className="flex items-center gap-3 px-4 py-3">
            <dt className="w-28 shrink-0 text-fg-dim">Account</dt>
            <dd className="flex min-w-0 flex-1 items-center gap-1">
              <span className="font-code text-fg-strong" title={facts.account ?? undefined}>
                {shortAddr(facts.account)}
              </span>
              {facts.account && <CopyButton text={facts.account} title={`Copy the account address ${facts.account}`} data="account" />}
            </dd>
          </div>
          <div className="flex items-center gap-3 px-4 py-3">
            <dt className="w-28 shrink-0 text-fg-dim">Trading agent</dt>
            <dd className="flex min-w-0 flex-1 items-center gap-1">
              <span className="font-code text-fg-strong" title={facts.agent ?? undefined}>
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
      <div className={FOOT}>
        <FullSetupLink onClick={props.onFullSetup} />
        {!props.closing && (
          <button type="button" className="btn" data-wizard-change onClick={props.onChange}>
            Use another address
          </button>
        )}
        {!live && !props.closing && (
          <button type="button" className="btn" data-wizard-go-live title="Opens the last check before Live: your account and limits, two ticks and the word LIVE. Nothing is sent before you confirm." onClick={props.onGoLive}>
            {GO_LIVE_LABEL}
          </button>
        )}
        <button type="button" className="btn btn-lime" data-wizard-done data-wizard-focus="" onClick={props.onDone}>
          Done
        </button>
      </div>
    </>
  );
}
