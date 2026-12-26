// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Setup, Account & Mode, step 2: the trade-only agent and the builder fee, as one status. Verified, it is one green
// "Verified ✓" with a line of what the agent can and cannot do; the hex addresses, the rates and the long explanations are
// under Technical details. Not yet, it is one button that runs what is missing in order (the agent key on this machine, the
// agent's approval, the builder fee's approval, the wait for Hyperliquid to show both), says which signature is waited for
// and resumes from the step that failed; what goes wrong is one plain block with the fix. The desk's own window has no wallet
// extension: there the same button has the desk open its one-time wallet page in the system browser.

import { useState, type ReactNode } from "react";
import { blockInSandbox } from "../../demoLock";
import { explainError } from "../../errors";
import { rateLine, useFeeTier } from "../../feeTier";
import { cx, shortAddr } from "../../format";
import { openWalletPage, walletPageNotice } from "../../onboarding";
import { feeOk, humanProblem, mainLabel, type AgentKind, type Wizard, type WizardFacts, type WalletPlace } from "../../setupSteps";
import { post, useStore } from "../../store";
import { toast } from "../../toast";
import type { Hello } from "../../types";
import { failureMessage, type OnboardingRun } from "../OnboardingFlow";
import { ActionButton } from "../ui";
import { ProblemBlock, RunWords } from "./look";
import { Callout, CopyLine, Details, MAIN_BUTTON, Note } from "./shared";

const siteOf = (hello: Hello): string => (hello.network === "mainnet" ? "app.hyperliquid.xyz" : "app.hyperliquid-testnet.xyz");

/** One thing the step needs, with where it stands: done, still to do, being read, or not needed. */
function Need(props: { state: "done" | "todo" | "checking" | "skip"; children: ReactNode; id: string }) {
  const { state } = props;
  return (
    <li className={cx("flex items-baseline gap-2.5", state === "done" ? "text-fg" : state === "skip" ? "text-fg-faint" : "text-fg-dim")} data-agent-need={props.id} data-need-state={state}>
      <span className={cx("w-3.5 shrink-0 text-center", state === "done" ? "font-bold text-bid" : state === "checking" ? "pulse text-fg-dim" : "text-fg-faint")} aria-hidden>
        {state === "done" ? "✓" : state === "checking" ? "…" : state === "todo" ? "○" : "–"}
      </span>
      <span className="min-w-0">{props.children}</span>
    </li>
  );
}

/**
 * The agent key sits in a plain file on this computer (the core says so: `agent_key_encrypted` is false, an older core says nothing): whoever can
 * read that file can trade the account. An explicit warning, not a folded note.
 */
function PlainKeyWarning(props: { hello: Hello }) {
  const { hello } = props;
  if (!hello.agent || hello.agent_key_encrypted !== false) return null;
  return (
    <Callout data="plain-key">
      <span className="font-bold text-amber">The agent key is in a plain file{hello.agent_key_store ? ` (${hello.agent_key_store})` : ""}, not in the OS keystore. </span>
      Anyone or any program that can read that file can trade your account. Move the key to the OS credential store (or set KERF_VAULT_PASSWORD to encrypt it) and restart, or run KERF on an isolated VPS (<span className="num">--headless</span>).
    </Callout>
  );
}

/** The raw facts of the agent and the fee, for whoever wants them. */
function Technical(props: { hello: Hello; signer: string | null; onError: (message: string) => void }) {
  const { hello, signer } = props;
  const fees = hello.builder;
  const tier = useFeeTier();
  const approvedBps = (fees.approved_tenths ?? 0) / 10;
  const site = siteOf(hello);
  const [builder, setBuilder] = useState(fees.overridden ? (fees.address ?? "") : "");
  const builderBad = builder.length !== 0 && builder.length !== 42;
  return (
    <Details plain id="agent-details" label="Technical details" holds={["builder-fee"]} className="border-t border-line pt-3">
      <div className="space-y-1.5" data-agent-technical>
        <div className="text-read font-semibold text-fg">Agent wallet</div>
        {hello.agent ? (
          <CopyLine text={hello.agent} what="agent address" mark="agent" />
        ) : (
          <div className="flex items-center gap-2">
            <span className="min-w-0 flex-1 text-read text-fg-dim">No agent key on this machine yet. The button above makes one; you can also make it alone and approve it by hand.</span>
            <ActionButton className="shrink-0" disabled={!hello.account} title={hello.account ? "Makes the trade-only key on this machine. Nothing is signed." : "Connect a wallet first"} onError={props.onError} onClick={() => post("/api/onboarding/agent", {})}>
              Generate agent key
            </ActionButton>
          </div>
        )}
        <Note>
          It can place and cancel orders for {signer ? shortAddr(signer) : "your account"} and can never withdraw or transfer. Withdrawals are impossible at the exchange level, but a compromised agent key is still dangerous (an attacker can drain the deposit through trades on illiquid markets): keep the key in the OS keystore or on an isolated VPS (--headless). Its approval is a readable "ApproveAgent" message named "kerf": free, and revocable at {site}/API.
        </Note>
        {hello.agent && hello.agent_key_store && (
          <Note>
            The key is kept in: <span className={hello.agent_key_encrypted ? "text-fg-dim" : "text-amber"}>{hello.agent_key_store}</span>
            {!hello.agent_key_encrypted && " - set a credential store or KERF_VAULT_PASSWORD and restart to encrypt it"}
          </Note>
        )}
        <Note>
          Without a wallet extension: paste the agent address at {site}/API (Authorize API Wallet). This page shows it as approved a few seconds later. The builder fee has no such page: it needs one signature of a wallet.
        </Note>
      </div>
      <div className="space-y-1.5 border-t border-line pt-2.5" data-setup-control="builder-fee">
        <div className="text-read font-semibold text-fg">Builder fee ({fees.max_fee_rate} max)</div>
        <Note>
          Only on a Passive TWAP and on an order your bot asks KERF to fill; your other orders pay KERF $0.{" "}
          {tier ? `${rateLine(tier)} It follows your VIP tier (the VIP Fee Tier card below); ` : `${fees.nominal_bps_growth.toFixed(1)} bps on HIP-3 growth-mode markets, ${fees.nominal_bps_standard.toFixed(1)} bps elsewhere; `}a maker fill stays cheaper than a taker fill. Every savings number is net of it.
        </Note>
        <Note>
          {!fees.active ? "Not needed in this build: no fee is charged." : fees.approved_tenths == null ? "Approved rate: not read yet." : feeOk({ active: fees.active, approved_tenths: fees.approved_tenths, max_fee_bps: fees.max_fee_bps }) ? `Approved rate: ${approvedBps.toFixed(1)} bps.` : `Approved rate: ${approvedBps.toFixed(1)} of ${fees.max_fee_bps} bps - not enough yet.`}
        </Note>
        {fees.override_allowed ? (
          // Developer builds only: release builds have no way to change the builder address.
          <div className="space-y-1">
            <div className="num text-read text-fg-dim">
              builder address (developer build): <span className="text-fg">{fees.address ?? "none"}</span> {fees.overridden ? "(override from kerf.toml)" : fees.default_compiled ? "(compiled-in)" : "(no default)"}
            </div>
            <div className="flex gap-2">
              <input className={cx("field", builderBad && "field-bad")} placeholder="override builder address 0x... (empty = the compiled-in one)" aria-label="Builder address override" value={builder} onChange={(e) => setBuilder(e.target.value.trim())} />
              <ActionButton className="shrink-0" disabled={builderBad} onError={props.onError} onClick={() => post("/api/onboarding/builder", { address: builder })}>
                Save
              </ActionButton>
            </div>
            {builderBad && <div className="text-read text-ask">An address is 0x followed by 40 hex digits ({builder.length} characters now).</div>}
          </div>
        ) : fees.default_compiled ? (
          <div className="num text-read text-fg-dim" title="Release builds always use the publisher's builder address and the published rates; see docs/fees.md (Fee transparency).">
            builder address <span className="break-all text-fg">{fees.address ?? "none"}</span> · fixed in this release build
          </div>
        ) : (
          <div className="text-read text-amber" title="Built with the developer feature dev-allow-empty-builder (scripts/build.ps1 without an address). Paper mode still charges the published rates in its estimates.">
            Local test build: no builder address compiled in. Not for distribution.
          </div>
        )}
      </div>
    </Details>
  );
}

export function AgentStep(props: { wizard: Wizard; facts: WizardFacts; place: WalletPlace; main: boolean; flow: OnboardingRun; blockers: string[] }) {
  const hello = useStore((s) => s.hello);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  if (!hello) return null;
  const { facts, place, flow } = props;
  const kind: AgentKind = props.wizard.agent;
  // approvals belong to the account that owns the agent: the master of a sub-account
  const signer = facts.role.kind === "sub" ? facts.role.master : facts.account;
  const sandbox = hello.sandbox === true;

  if (kind === "verified") {
    return (
      <div className="space-y-3.5">
        <div className="flex flex-wrap items-center gap-x-3.5 gap-y-1.5">
          <span className="inline-flex items-center rounded-full bg-bid/[0.14] px-3 py-1 text-read font-semibold text-bid" data-agent-verified>
            Verified ✓
          </span>
          <p className="min-w-0 flex-1 text-read leading-snug text-fg-dim">The Trade-only agent and its fees are confirmed by Hyperliquid. It can place and cancel orders for this account and cannot withdraw; a leaked key can still lose funds through trades.</p>
        </div>
        <PlainKeyWarning hello={hello} />
        {sandbox && (
          <p className="text-read text-amber" data-agent-simulated>
            Simulated: the sandbox signs nothing and keeps no key. On the desk this step is one click and two signatures in your wallet.
          </p>
        )}
        <Technical hello={hello} signer={signer} onError={setError} />
        {error && <ProblemBlock problem={humanProblem(error)} />}
      </div>
    );
  }

  const fee = facts.fee;
  const approve = async () => {
    setError("");
    // the sandbox signs nothing and has no wallet: the lockdown modal says so
    if (blockInSandbox("wallet")) return;
    if (place === "native") {
      const text = walletPageNotice(await openWalletPage(post));
      setNotice(text);
      toast(text, "ok");
      return;
    }
    if (place === "none") {
      await post("/api/window/browser", { page: "setup" });
      toast("Setup opened in your system browser", "ok");
      return;
    }
    if (await flow.run()) toast(`Trade-only agent and fees verified on ${hello.network}. Next: go live (step 3), or stay in Paper`, "ok");
  };
  const checking = kind === "approval-unknown" || kind === "fee-unknown";
  // one block: what an action reported, else what the last run of the flow stopped at
  const problem = error ? humanProblem(error) : flow.failure && place === "extension" ? humanProblem(failureMessage(flow.failure)) : null;
  const retry = () => void approve().catch((failed) => setError(explainError(failed)));
  return (
    <div className="space-y-3.5">
      <ul className="space-y-1.5 text-read" data-agent-needs>
        <Need id="key" state={hello.agent ? "done" : "todo"}>
          Agent key on this machine
        </Need>
        <Need id="agent" state={hello.agent_approved === true ? "done" : hello.agent && hello.agent_approved === null ? "checking" : "todo"}>
          Agent approved by {signer ? shortAddr(signer) : "your account"}
          {facts.role.kind === "sub" && " (the master of this sub-account)"}
        </Need>
        <Need id="fee" state={!fee.active ? "skip" : feeOk(fee) ? "done" : fee.approved_tenths === null && hello.agent ? "checking" : "todo"}>
          {fee.active ? `Builder fee approved (${hello.builder.max_fee_rate} max)` : "Builder fee: not needed in this build"}
        </Need>
      </ul>
      <PlainKeyWarning hello={hello} />
      {props.blockers.map((text) => (
        <p key={text} className="rounded-ctl border border-amber/40 bg-amber/10 px-3 py-2 text-read text-amber" data-step-blocker>
          {text}
        </p>
      ))}
      {facts.role.kind === "sub" && place !== "none" && (
        <p className="rounded-ctl bg-panel px-3 py-2 text-read text-fg" data-agent-signer>
          Both signatures are asked of the master account {shortAddr(facts.role.master)}: switch your wallet to it before you press the button.
        </p>
      )}
      {place === "native" && <p className="text-read leading-snug text-fg-dim">Your wallet extension lives in your browser, not in this window: the button opens a one-time wallet page there (the link works once, for 10 minutes), and this card follows what happens.</p>}
      {place === "none" && (
        <p className="text-read leading-snug text-fg" data-no-wallet>
          No wallet extension in this browser. Open Setup in the browser that has MetaMask or Rabby, or approve by hand (Technical details).
        </p>
      )}
      {flow.steps && place === "extension" && <RunWords steps={flow.steps} />}
      {notice && (
        <p className="rounded-ctl bg-panel px-3 py-2 text-read font-semibold text-fg" data-connect-notice>
          {notice}
        </p>
      )}
      {problem && <ProblemBlock problem={problem} onRetry={retry} />}
      {props.main ? (
        <ActionButton className={MAIN_BUTTON} disabled={flow.running || checking} busyLabel="Working…" onError={setError} title={place === "extension" ? `Signed by ${signer ?? "your account"} in your wallet, for ${hello.network.toUpperCase()}` : place === "native" ? "Opens the wallet page in your system browser, where your wallet extension lives" : "Opens this page in your system browser"} onClick={approve}>
          {checking ? mainLabel("wait", facts, place) : flow.failure && flow.failedLabel && place === "extension" ? `Retry: ${flow.failedLabel}` : mainLabel("approve", facts, place)}
        </ActionButton>
      ) : null}
      <Technical hello={hello} signer={signer} onError={setError} />
    </div>
  );
}
