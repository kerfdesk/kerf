// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Setup, Account & Mode: what the first screen shows. On top ONE card for getting in (design review DR-14): its button opens the Connect wallet wizard (the quick
// way in), under it one quiet line of what KERF is (a local Rust engine, zero telemetry, a trade-only agent that cannot withdraw), a fold with the ways the wizard does
// not cover (a browser wallet in one click, a pasted public address: ./WalletStep ManualConnect; only the public address is needed; Explore in PAPER Mode). The fold is
// shut until it is asked for, and so is the one under the card with the network and the steps (owner 23.12);
// with an account connected the card is only the wizard's button. Under the card the network card and the full path in three steps, 1. Wallet → 2. Trade-only agent
// → 3. Go Live, each with one status badge (src/setupSteps.ts decides them); under that the card of the step that is selected - the first one that is not Ready, or
// the one clicked - with exactly one primary button, the action of that step (with no account the first step's card IS the top card, so none is drawn twice). A step that
// waits for an earlier one is dimmed and says what unlocks it. Once an account is connected the VIP Fee Tier card follows. Advanced adds the folded sections of
// ./AccountAdvanced below.

import { Fragment, useEffect, useState, type ReactNode } from "react";
import { postSession } from "../../deskActions";
import { explainError } from "../../errors";
import { cx } from "../../format";
import { Arrow } from "../Rows";
import { STEP_CONTROL, factsOf, railCaption, statusWord, wizardOf, type Step, type StepId, type WalletPlace, type Wizard, type WizardFacts } from "../../setupSteps";
import { useStore } from "../../store";
import type { Network } from "../../types";
import { perpsEmptyNote } from "../../unifiedAccount";
import { openConnectWizard } from "../../wizardStore";
import { useModeFacts } from "../ModeNotice";
import { pageWallet, useOnboardingRun } from "../OnboardingFlow";
import { ConfirmDialog } from "../ui";
import { AccountAdvanced } from "./AccountAdvanced";
import { AgentStep } from "./AgentStep";
import { FeeTierCard } from "./FeeTierCard";
import { LiveStep } from "./LiveStep";
import { LockGlyph, StatusPill, WalletGlyph } from "./look";
import { CARD, HINT, NAME, shows, useFocusOpen, type TabProps } from "./shared";
import { ConnectFoot, ManualConnect, WalletStep } from "./WalletStep";

/** What the strip says, in one line. */
export const TRUST_STRIP = "Local engine · No telemetry · Trade-only agent (cannot withdraw; a leaked key can still lose funds through trades)";
const TRUST_TITLE = "KERF runs on this computer as a Rust engine. It sends no telemetry and talks to Hyperliquid only. The agent key on this machine can place and cancel orders - it cannot withdraw, but a leaked key can still lose funds through trades (an attacker can drain the deposit by trading illiquid markets). Keep the key in the OS keystore or on an isolated VPS (--headless).";

/** The controls of the search index inside each step's card: a hit on one of them selects the step. */
const HOLDS: Record<StepId, readonly string[]> = { wallet: ["connect-wallet", "account", "account-mode"], agent: ["agent", "builder-fee"], live: ["mode"] };

/** The one quiet line of what KERF is, at the foot of the first card. */
function ValueStrip() {
  return (
    <p className="flex min-w-0 items-center gap-2 text-read text-fg-dim" title={TRUST_TITLE} data-trust-strip>
      <LockGlyph className="text-fg-faint" />
      <span className="min-w-0">{TRUST_STRIP}</span>
    </p>
  );
}

/**
 * The way in that takes thirty seconds: the Connect wallet wizard. Setup closes and the wizard opens (it is the host's, src/wizardStore.ts). With no account it is the one
 * entry card of the tab and its button is the lime one (the one primary action of the screen) wherever a wallet can be reached; without a wallet to reach (the sandbox, a
 * page with no extension) the wizard has nothing to connect and the address form in the fold is the main thing, so the wizard's button is the graphite one. With an
 * account the card is the wizard again, graphite: the lime button of the tab is the action of the step that is next.
 */
function WizardCard(props: { connected: boolean; close: () => void; lime: boolean; entry: ReactNode | null; manualOpen: boolean; onManual: (open: boolean) => void; stepSelected: boolean }) {
  // with no account the Wallet step's card is this fold: it is the step on show (a `section` of `data-step`, as the card of any other step is) while the rail has that step selected
  const Way = props.stepSelected ? "section" : "div";
  return (
    <section className={CARD} data-setting-card data-wizard-card data-setup-control={props.entry ? STEP_CONTROL.wallet : undefined}>
      <div className="set-card-hd !items-center !border-b-0">
        <span className="ico" aria-hidden>
          <WalletGlyph />
        </span>
        <div className="min-w-0 flex-1">
          <h3 className={NAME} data-setting-name>
            {props.connected ? "Connect wallet wizard" : "Connect your wallet"}
          </h3>
          <p className={HINT} data-setting-hint>
            {props.connected ? "Walk through the wallet, the trade-only agent and the Live switch again, step by step." : "The quick way in: your account, then the trade-only agent, in about thirty seconds."}
          </p>
        </div>
        <button
          type="button"
          className={cx("btn shrink-0", props.lime ? "btn-lime" : "btn-strong")}
          data-open-wizard
          title="Closes Setup and opens the guided wizard. The steps below are the same path, one by one."
          onClick={() => {
            props.close();
            openConnectWizard();
          }}
        >
          Open the Connect wallet wizard
        </button>
      </div>
      <div className="border-t border-line px-4 py-2.5">
        <ValueStrip />
      </div>
      {props.entry && (
        <Way className="border-t border-line px-4 py-2" {...(props.stepSelected ? { "data-step": "wallet", "data-status": "action", "data-step-open": "1" } : {})} data-manual-way data-manual-open={props.manualOpen ? "1" : "0"}>
          <button
            type="button"
            className="btn btn-sm"
            aria-expanded={props.manualOpen}
            title={`${props.manualOpen ? "Hide" : "Show"}: connecting without the wizard`}
            data-manual-toggle
            onClick={() => props.onManual(!props.manualOpen)}
          >
            Without the wizard: a browser wallet or a public address
            <Arrow open={props.manualOpen} />
          </button>
          {/* what is in it stays on the page while it is folded (the search and the palette land on its controls, a typed address is kept) */}
          <div hidden={!props.manualOpen} className="mt-3 space-y-3" data-manual-body>
            {props.entry}
            <ConnectFoot close={props.close} />
          </div>
        </Way>
      )}
    </section>
  );
}

/** The wizard: the three steps in a row, each with its one status; a click shows the step's card. */
function StepRail(props: { steps: Step[]; selected: StepId; sandbox: boolean; facts: WizardFacts; accountName: string | null; onPick: (id: StepId) => void }) {
  return (
    <ol className="flex items-stretch" data-step-rail aria-label="Setup steps">
      {props.steps.map((step, index) => {
        const caption = railCaption(step, props.facts, props.accountName);
        const chosen = props.selected === step.id;
        return (
          <Fragment key={step.id}>
            {index > 0 && (
              <li className="flex shrink-0 items-center px-2 text-read text-fg-faint" aria-hidden>
                →
              </li>
            )}
            <li className="min-w-0 flex-1">
              <button
                type="button"
                aria-current={chosen ? "step" : undefined}
                className={cx("flex h-full w-full flex-col gap-1.5 rounded-card border px-3.5 py-2.5 text-left transition-colors", chosen ? "border-ink-550 bg-ink-700" : "border-frame bg-elevated hover:bg-ink-800")}
                title={`Step ${step.n}, ${step.title}: ${statusWord(step.id, step.status, props.sandbox)}. ${step.line}`}
                data-rail-step={step.id}
                data-status={step.status}
                onClick={() => props.onPick(step.id)}
              >
                <span className={cx("block text-value font-semibold leading-snug", step.status === "locked" ? "text-fg-dim" : "text-fg-strong")}>
                  {step.n}. {step.title}
                </span>
                <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                  <StatusPill status={props.sandbox && step.status === "action" ? "locked" : step.status} word={statusWord(step.id, step.status, props.sandbox)} data={{ "step-status": step.status }} />
                  <span className="min-w-0 truncate text-read text-fg-dim" data-rail-caption>
                    {caption}
                  </span>
                </span>
              </button>
            </li>
          </Fragment>
        );
      })}
    </ol>
  );
}

/**
 * A standard account whose perps wallet is empty while its USDC sits in spot: the balance reads $0 and the money is there, in the wallet that does not pay for
 * perps. Says so in words (a unified account has no such problem: its spot USDC is its collateral). Nothing is drawn otherwise.
 */
function PerpsEmptyNote() {
  const note = useStore((s) => perpsEmptyNote(s.state?.account, s.state?.spot?.usdc?.available));
  if (!note) return null;
  return (
    <p role="note" className="rounded-card border border-amber/40 bg-amber/10 px-3 py-2 text-read leading-snug text-amber" data-perps-empty>
      {note}
    </p>
  );
}

/** What the sandbox's strip says of itself, and of the two networks it cannot reach. */
export const SANDBOX_NETWORK_TITLE = "A simulated core on simulated market data: nothing here reaches Hyperliquid.";
const SANDBOX_NETWORK_OFF = "Not available in the sandbox: it runs a simulated core on simulated market data, nothing here reaches Hyperliquid. Download KERF to use a real network.";

/** With no account, the network and the path in three steps, folded (owner 23.12: the wizard is the one way in, the rest is a press away). What it holds stays on the page. */
function PathFold(props: { open: boolean; onOpen: (open: boolean) => void; network: string; children: ReactNode }) {
  return (
    <section className={CARD} data-setting-card data-path-fold data-fold-open={props.open ? "1" : "0"}>
      <button type="button" data-fold-toggle="setup-path" aria-expanded={props.open} data-plain-press="the row is the button, the arrow at its right is drawn" className="flex min-h-[52px] w-full items-center gap-3 px-3.5 py-3 text-left hover:bg-ink-750 focus-visible:-outline-offset-2" onClick={() => props.onOpen(!props.open)}>
        <span className="min-w-0 flex-1">
          <span className={cx("block", NAME)} data-setting-name>
            Step by step, and the network
          </span>
          <span className={cx("block", HINT)} data-setting-hint>
            The wallet, the trade-only agent and going live, one by one. Network now: {props.network}.
          </span>
        </span>
        <span className="btn btn-icon shrink-0" aria-hidden>
          <Arrow open={props.open} size={12} />
        </span>
      </button>
      <div hidden={!props.open} className="space-y-4 border-t border-line px-3.5 py-3.5" data-path-body>
        {props.children}
      </div>
    </section>
  );
}

/** The card of the network: its name, where the data and the orders go, and TESTNET | MAINNET at the right. Mainnet asks first. On the sandbox neither is true: a third, highlighted, inert SANDBOX stands there. */
function NetworkSwitch(props: TabProps) {
  const hello = useStore((s) => s.hello);
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  if (!hello) return null;
  const network = hello.network;
  // in PAPER no order leaves this computer: the network is where the prices come from
  const goes = (where: string) => (hello.exec_mode === "paper" ? `Market data comes from Hyperliquid ${where}. In Paper orders stay on this computer.` : `Market data and orders go to Hyperliquid ${where}.`);
  const send = async (next: Network) => {
    setBusy(true);
    try {
      await postSession({ network: next });
      props.onError("");
    } catch (error) {
      props.onError(explainError(error));
    } finally {
      setBusy(false);
    }
  };
  // a PAPER start is always on mainnet market data (v1.2.3); only a LIVE start follows kerf.toml and the last choice here
  const saved = "\nNext start without --network: Paper on mainnet market data; Live on the network in kerf.toml.";
  const head = (hint: string, control: ReactNode) => (
    <div className="set-card-hd !items-center !border-b-0">
      <div className="min-w-0 flex-1">
        <h3 className={NAME} data-setting-name>
          Network
        </h3>
        <p className={HINT} data-setting-hint>
          {hint}
        </p>
      </div>
      {control}
    </div>
  );
  // a simulated core is on no network: nothing is pressed or highlighted but its own name, and the two real networks cannot be asked for
  if (hello.sandbox === true) {
    return (
      <section className={CARD} data-setup-control="network" data-network-switch="sandbox" data-setting-card>
        {head(
          "Nothing here reaches Hyperliquid.",
          <div className="seg-group seg-even shrink-0" role="group" aria-label="Network">
            {(["testnet", "mainnet"] as const).map((value) => (
              <button key={value} type="button" disabled aria-pressed={false} title={SANDBOX_NETWORK_OFF} className="seg cursor-not-allowed px-3 !text-fg-faint">
                {value}
              </button>
            ))}
            <button type="button" aria-pressed aria-disabled title={SANDBOX_NETWORK_TITLE} data-network-sandbox className="seg seg-on cursor-default px-3">
              sandbox
            </button>
          </div>,
        )}
      </section>
    );
  }
  return (
    <section className={CARD} data-setup-control="network" data-network-switch={network} data-setting-card>
      {head(
        `${goes(network)} Switching to mainnet asks first.`,
        <div className={cx("seg-group seg-even shrink-0", busy && "opacity-50")} role="group" aria-label="Network">
          {(["testnet", "mainnet"] as const).map((value) => (
            <button
              key={value}
              type="button"
              aria-pressed={value === network}
              title={`${value === network ? `${goes(value)} The streams restart when it changes.` : `Switch to Hyperliquid ${value}${value === "mainnet" ? " (asks first)" : ""}`}${saved}`}
              className={cx("seg px-3", value === network && (value === "mainnet" ? "border-amber/60 bg-amber/15 text-amber hover:text-amber" : "seg-on"))}
              onClick={() => {
                if (busy || value === network) return;
                if (value === "mainnet") setAsking(true);
                else void send(value);
              }}
            >
              {value}
            </button>
          ))}
        </div>,
      )}
      {asking && (
        <ConfirmDialog title="Switch to mainnet" confirmLabel="Switch network" network="mainnet" onClose={() => setAsking(false)} onConfirm={() => send("mainnet")}>
          <p>
            Market data will come from <span className="font-semibold text-amber">Mainnet</span>.
          </p>
          <p>Execution stays in Paper until you go live in step 3.</p>
        </ConfirmDialog>
      )}
    </section>
  );
}

/** The card of the selected step: one border, no card inside it. A locked step says what unlocks it and holds nothing else. */
function StepPanel(props: { step: Step; heading: string; lead?: string; children: ReactNode }) {
  const { step } = props;
  const locked = step.status === "locked";
  const control = STEP_CONTROL[step.id];
  // what a locked step would hold is not drawn: the search still finds a place for each control of the index
  const anchors = HOLDS[step.id].filter((id) => id !== control).map((id) => <span key={id} hidden data-setup-control={id} />);
  return (
    <section data-setup-control={control} data-step={step.id} data-status={step.status} data-step-open="1" className={cx(CARD, "px-5 py-5")} data-setting-card>
      <div className="mb-4">
        <h2 className="text-value font-semibold leading-snug text-fg-strong" data-step-heading>
          {props.heading}
        </h2>
        {(locked || props.lead) && (
          <p className="mt-1 text-read leading-snug text-fg-dim" data-step-line>
            {locked ? step.line : props.lead}
          </p>
        )}
      </div>
      {locked ? anchors : <div data-step-body>{props.children}</div>}
    </section>
  );
}

/** The heading and the lead of each step's card, in the words of the state it is in. */
function wordsOf(step: Step, wizard: Wizard, facts: WizardFacts): { heading: string; lead?: string } {
  if (step.id === "wallet") return { heading: "Your account", lead: "The account KERF reads and trades for. Switch to another saved account or add one." };
  if (step.id === "agent") return wizard.agent === "verified" ? { heading: "Trade-only agent", lead: "Approved once in your wallet and checked on Hyperliquid." } : { heading: "Approve your Trade-only agent", lead: "KERF trades with a key that lives only on this computer. You approve it once in your wallet: it can place and cancel orders, and it cannot withdraw. A leaked agent key can still lose funds through trades on illiquid markets, so keep it in the OS keystore or on an isolated VPS (--headless)." };
  if (wizard.live === "live") return { heading: `You are live on ${facts.network}`, lead: "Every order is real. Lock back to Paper in one click." };
  return { heading: "Go live when you are ready", lead: "Paper trades real market data with simulated fills. Nothing is sent to the exchange until you go live." };
}

export function AccountTab(props: TabProps & { close: () => void }) {
  const hello = useStore((s) => s.hello);
  const { facts: modeNow } = useModeFacts();
  const flow = useOnboardingRun();
  // the step the user picked; it goes back to the rule (the first step that is not Ready) when the current step changes
  const [picked, setPicked] = useState<StepId | null>(null);
  // the fold of the ways that are not the wizard: what the person chose, or null for the rule (open where there is no wallet to press, shut where there is)
  const [manual, setManual] = useState<boolean | null>(null);
  // the network and the steps are folded while no account is connected
  const [path, setPath] = useState(false);
  useFocusOpen(["network", ...HOLDS.agent, ...HOLDS.live], () => setPath(true));
  const facts = hello ? factsOf(hello, { mode: modeNow?.mode, blockers: modeNow?.blockers }) : null;
  const wizard = facts ? wizardOf(facts) : null;
  const current = wizard?.current ?? null;
  useEffect(() => setPicked(null), [current]);
  // a hit of the search inside a step's card shows that step
  useFocusOpen(HOLDS.wallet, () => (setPicked("wallet"), setManual(true)));
  useFocusOpen(HOLDS.agent, () => setPicked("agent"));
  useFocusOpen(HOLDS.live, () => setPicked("live"));
  // the VIP Fee Tier card is for a connected account: without one a hit on it shows the Wallet step
  useFocusOpen(["vip-tier"], () => {
    if (!document.querySelector("[data-fee-tier-card]")) setPicked("wallet");
  });
  if (!hello || !facts || !wizard) return null;

  const place: WalletPlace = hello.window?.shown === "native" ? "native" : pageWallet() ? "extension" : "none";
  // the card of the current step; with all three Ready it is the last, where LIVE and its lock are
  const front = wizard.actionStep;
  const selected = picked ?? front;
  const accountName = facts.account ? (hello.accounts.find((account) => account.address.toLowerCase() === facts.account?.toLowerCase())?.name ?? null) : null;
  const step = wizard.steps.find((item) => item.id === selected) ?? wizard.steps[0];
  const words = wordsOf(step, wizard, facts);
  const pick = (id: StepId) => {
    setPicked(id);
    // with no account the first step's card is the top card: its fold opens
    if (id === "wallet" && wizard.wallet === "none") setManual(true);
    requestAnimationFrame(() => document.querySelector(`[data-setup-body] [data-step="${id}"]`)?.scrollIntoView({ block: "nearest" }));
  };
  const connected = wizard.wallet !== "none";
  const main = selected === front;
  // with no account the way in is the top card, which is always on the page: the manual path is its fold. A failed run of the wallet flow opens the fold to say so.
  const entry = !connected;
  const manualOpen = manual ?? (Boolean(flow.failure) && place === "extension");
  const manualPath = entry ? <ManualConnect facts={facts} place={place} main={place === "none" && manualOpen} flow={flow} /> : null;

  // one lime button: the wizard, until the address form is unfolded where no wallet can be reached (its own button is the way on then)
  const lime = entry && !(manualOpen && place === "none");
  const steps = (
    <>
      {shows(props.level, "network") && <NetworkSwitch {...props} />}
      <StepRail steps={wizard.steps} selected={selected} facts={facts} accountName={accountName} sandbox={hello.sandbox === true} onPick={pick} />
      <PerpsEmptyNote />
      {/* with no account the card of the Wallet step is the top card (its fold): it is not drawn twice */}
      {!(entry && step.id === "wallet") && (
        <StepPanel step={step} heading={words.heading} lead={words.lead}>
          {step.id === "wallet" && <WalletStep facts={facts} main={main} />}
          {step.id === "agent" && <AgentStep wizard={wizard} facts={facts} place={place} main={main} flow={flow} blockers={step.blockers} />}
          {step.id === "live" && <LiveStep wizard={wizard} facts={facts} main={main} blockers={step.blockers} />}
        </StepPanel>
      )}
    </>
  );
  return (
    <div className="space-y-4" data-setup-tab="account" data-wizard-current={current ?? "done"} data-wizard-action={wizard.action}>
      <WizardCard connected={connected} close={props.close} lime={lime} entry={manualPath} manualOpen={manualOpen} onManual={setManual} stepSelected={selected === "wallet"} />
      {entry ? (
        <PathFold open={path} onOpen={setPath} network={hello.sandbox === true ? "sandbox" : hello.network}>
          {steps}
        </PathFold>
      ) : (
        steps
      )}
      {/* the controls of the steps that are not shown stay on the page, hidden: the search and the index know where each one is */}
      {wizard.steps.filter((item) => item.id !== step.id && !(entry && item.id === "wallet")).flatMap((item) => HOLDS[item.id].map((id) => <span key={id} hidden data-setup-control={id} />))}
      {props.level === "advanced" && <AccountAdvanced {...props} />}
      {/* the last one: it comes when the desk has read the tier, and above other rows it carried them 289 px away from under a click */}
      {shows(props.level, "vip-tier") && (wizard.steps[0].status === "ready" ? <FeeTierCard /> : <span hidden data-setup-control="vip-tier" />)}
    </div>
  );
}
