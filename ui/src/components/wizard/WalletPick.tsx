// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The account taken from the browser wallet, for a desk that has none yet: on the page of the system browser (../ConnectWalletPage.tsx) and on
// step 3 of the wizard in a browser with the extension (./steps.tsx). First the wallet is asked for its account, then its address and what
// Hyperliquid says of it stand here, and only the next press saves it and asks for the signatures. The rules are ../../walletPick.ts.

import { useCallback, useEffect, useRef, useState } from "react";
import { NEW_ACCOUNT } from "../../connectWizard";
import { explainError } from "../../errors";
import { KERF_REFERRAL_URL } from "../../feeTierRule";
import { cx } from "../../format";
import { sameAddress } from "../../onboarding";
import { humanProblem, type Problem } from "../../setupSteps";
import { getSnapshot, post } from "../../store";
import { TRUSTED_WORDS, accountsOf, askAccounts, chooseAnother, pickVerdict, trustsPage, type PickVerdict, type WalletAccounts } from "../../walletPick";
import type { AccountPreview } from "../../types";
import { pageWallet, type OnboardingRun } from "../OnboardingFlow";
import { ExternalLink } from "../setup/look";
import { WaitLine, WizProblem } from "./parts";

const NO_LIST: Problem = { kind: "other", title: "Switch the account in the wallet itself", fix: "This wallet shows no list of accounts to a page. Choose another one in the extension, then press Use another account again.", detail: null, retry: false };

/** The wallet's account as this page holds it: null until the person connected, then the address and Hyperliquid's word on it (null while it is asked). */
export function useWalletPick() {
  const [picked, setPicked] = useState<WalletAccounts | null>(null);
  const [verdict, setVerdict] = useState<PickVerdict | null>(null);
  const [asking, setAsking] = useState(false);
  // the wallet gave the account without a window of its own: it knows this page from before
  const [trusted, setTrusted] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  // the last account shown is the one whose answer counts
  const seq = useRef(0);
  const latest = useRef<WalletAccounts | null>(null);

  const take = useCallback((next: WalletAccounts) => {
    const mine = ++seq.current;
    latest.current = next;
    setPicked(next);
    setVerdict(null);
    setProblem(null);
    post<AccountPreview>("/api/accounts/preview", { address: next.address }).then(
      (answer) => mine === seq.current && setVerdict(pickVerdict(answer)),
      () => mine === seq.current && setVerdict(pickVerdict(null)),
    );
  }, []);

  /** Asks the wallet for its account (its own window asks the person the first time). True: an account is shown. */
  const connect = useCallback(async (): Promise<boolean> => {
    const ethereum = pageWallet();
    if (!ethereum) return false;
    setAsking(true);
    setProblem(null);
    try {
      const known = await trustsPage(ethereum);
      take(await askAccounts(ethereum));
      setTrusted(known);
      return true;
    } catch (failed) {
      setProblem(humanProblem(explainError(failed)));
      return false;
    } finally {
      setAsking(false);
    }
  }, [take]);

  const another = useCallback(async () => {
    const ethereum = pageWallet();
    if (!ethereum) return;
    setAsking(true);
    setProblem(null);
    try {
      const answer = await chooseAnother(ethereum);
      if (answer.what === "chosen") {
        setTrusted(false);
        take(answer.accounts);
      }
      else if (answer.what === "none") {
        // it may have been switched in the extension already
        const now = await askAccounts(ethereum);
        if (sameAddress(now.address, latest.current?.address)) setProblem(NO_LIST);
        else take(now);
      }
    } catch (failed) {
      setProblem(humanProblem(explainError(failed)));
    } finally {
      setAsking(false);
    }
  }, [take]);

  // the account is switched in the wallet while the page is open: the page follows, before anything is saved
  const has = picked !== null;
  useEffect(() => {
    const ethereum = pageWallet();
    if (!has || !ethereum?.on) return;
    const changed = (value: unknown) => {
      try {
        const next = accountsOf(value);
        if (!sameAddress(next.address, latest.current?.address)) take(next);
      } catch {
        // the person took the page's access back: nothing is held any more
        seq.current += 1;
        latest.current = null;
        setPicked(null);
        setVerdict(null);
      }
    };
    ethereum.on("accountsChanged", changed);
    return () => void ethereum.removeListener?.("accountsChanged", changed);
  }, [has, take]);

  /** shows the account the wallet is on when it is another one than the page's; asks nothing of the person */
  const follow = useCallback(async () => {
    try {
      const now = accountsOf(await pageWallet()?.request({ method: "eth_accounts" }));
      if (!sameAddress(now.address, latest.current?.address)) take(now);
    } catch {
      // the page keeps what it shows; the next press asks the wallet again
    }
  }, [take]);

  return { picked, verdict, trusted, asking, problem, connect, another, follow, again: () => latest.current && take(latest.current) };
}

export type WalletPick = ReturnType<typeof useWalletPick>;

/** The press: the flow with the address on the screen. When it stopped because the wallet is on another account, that one is shown (a wallet without events says nothing of it). */
export async function approvePicked(flow: OnboardingRun, pick: WalletPick, address: string): Promise<void> {
  if (await flow.run(undefined, address)) return;
  if (!getSnapshot().hello?.account) await pick.follow();
}

/**
 * The account and its buttons. `onApprove` gets the address that stands on the screen: the flow saves that one and asks its two signatures, or
 * stops when the wallet is on another by then. `running`: the flow is on its way.
 */
export function WalletPickCard(props: { pick: WalletPick; running: boolean; signatures: number; mainnet: boolean; onApprove: (address: string) => void }) {
  const { pick, running } = props;
  const { picked, verdict } = pick;
  const off = running || pick.asking;
  const wait = pick.asking ? (
    <p className="text-read leading-snug text-fg-dim" data-pick-wait>
      Answer in your wallet. If you see no window of it, press the wallet's icon in the browser's toolbar.
    </p>
  ) : null;
  if (!picked) {
    return (
      <div className="space-y-2" data-wallet-pick="none">
        <button type="button" className="btn btn-lime" disabled={off} data-pick-connect data-wizard-focus="" title="Your wallet asks which account to share with this page. Nothing is signed by it." onClick={() => void pick.connect()}>
          {pick.asking ? "Waiting for your wallet…" : "Connect wallet"}
        </button>
        {wait}
        {pick.problem && <WizProblem problem={pick.problem} data="pick" />}
      </div>
    );
  }
  const blocked = verdict?.kind === "refused" || verdict?.kind === "empty";
  return (
    <div className="space-y-2.5" data-wallet-pick={verdict?.kind ?? "asking"}>
      <div className="rounded-[10px] inset px-3 py-2.5" data-pick-account={picked.address}>
        <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
          <span className="text-read text-fg-dim">Account from your wallet</span>
          <button type="button" className="link-btn" disabled={off} data-pick-another title="Opens the wallet's own list of accounts" onClick={() => void pick.another()}>
            Use another account
          </button>
        </div>
        <p className="font-code mt-1 break-all text-value text-fg-strong">{picked.address}</p>
        <p className={cx("mt-1 text-value leading-snug", !verdict ? "pulse text-fg-dim" : blocked ? "font-semibold text-amber" : verdict.kind === "unread" ? "text-fg-dim" : "text-fg")} aria-live="polite" data-pick-line>
          {verdict?.kind === "ok" && (
            <span className="mr-1.5 font-bold text-bid" aria-hidden>
              ✓
            </span>
          )}
          {verdict ? verdict.text : "Asking Hyperliquid about this address…"}
        </p>
        <WaitLine on={verdict ? null : "preview"} said onRetry={pick.again} />
        {verdict && verdict.fix !== "" && (
          <p className="mt-0.5 text-read leading-snug text-fg-dim" data-pick-fix>
            {verdict.fix}
          </p>
        )}
        {pick.trusted && (
          <p className="mt-0.5 text-read leading-snug text-fg-dim" data-pick-trusted>
            {TRUSTED_WORDS}
          </p>
        )}
        {picked.others > 0 && (
          <p className="mt-0.5 text-read leading-snug text-fg-dim" data-pick-others>
            Your wallet shares {picked.others + 1} accounts with this page. This is the one it is on.
          </p>
        )}
      </div>
      {verdict?.kind === "empty" && props.mainnet && (
        <p className="text-read leading-snug text-fg-dim">
          {NEW_ACCOUNT.ask} <ExternalLink url={KERF_REFERRAL_URL}>{NEW_ACCOUNT.link}</ExternalLink> {NEW_ACCOUNT.terms}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2.5">
        {blocked ? (
          <>
            <button type="button" className="btn btn-lime" disabled={off} data-pick-again title="Asks Hyperliquid about this address once more" onClick={pick.again}>
              Check again
            </button>
            {verdict.kind === "empty" && (
              <button type="button" className="btn" disabled={off} data-pick-anyway title="For an account whose money is in another coin or on a HIP-3 exchange" onClick={() => props.onApprove(picked.address)}>
                {running ? "Working…" : "Approve anyway"}
              </button>
            )}
          </>
        ) : (
          <button type="button" className="btn btn-lime" disabled={off || !verdict} data-pick-approve data-wizard-focus="" title={`Makes this the account KERF trades for. Then your wallet asks ${props.signatures === 1 ? "one signature" : "two signatures"}.`} onClick={() => props.onApprove(picked.address)}>
            {running ? "Working…" : !verdict ? "Checking the account…" : "Approve with this account"}
          </button>
        )}
        {verdict?.kind === "unread" && (
          <button type="button" className="btn" disabled={off} data-pick-again onClick={pick.again}>
            Ask again
          </button>
        )}
      </div>
      {wait}
      {pick.problem && <WizProblem problem={pick.problem} data="pick" />}
    </div>
  );
}
