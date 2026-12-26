// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The VIP Fee Tier card of Setup, Account & Mode: KERF's own fee by the account's 14-day volume, calm and short. The tier and
// what KERF's fee is now, the progress scale to $25M and $100M, the state of the referral code KERF with one click to bind it
// (offered while the account has no code), the link to bind it on Hyperliquid itself, and the rules in human words behind a
// disclosure. Everything on it is what the core read from Hyperliquid (`GET /api/fee-tier`); the page decides nothing. In a
// PAPER session the core refuses to bind the code and says why: that is shown as it comes.

import { useState } from "react";
import { blockInSandbox } from "../../demoLock";
import { explainError } from "../../errors";
import { applyReferralCode, KERF_REFERRAL_CODE, KERF_REFERRAL_URL, REFERRAL_PERK, RULE_LINES, TIER_NAMES, rateLine, referralWords, scaleOf, useFeeTier, volumeLine, type FeeTierView } from "../../feeTier";
import { cx } from "../../format";
import { refusalProblem, type Problem } from "../../setupSteps";
import { toast } from "../../toast";
import { Details, SOFT_BUTTON } from "./shared";
import { ExternalLink, ProblemBlock, StatusPill } from "./look";

/** The two ticks and the fill of the scale: the first half of the bar is $0 to $25M, the second $25M to $100M. */
function ScaleBar(props: { view: FeeTierView }) {
  const scale = scaleOf(props.view.vol_14d_usd);
  return (
    <div data-fee-scale-bar>
      <div className="relative h-1.5 rounded-full bg-input" role="progressbar" aria-label="14-day volume towards the next VIP tier" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(scale.pct)}>
        <div className="h-full rounded-full bg-fg" style={{ width: `${scale.pct}%` }} data-fee-fill={scale.pct.toFixed(1)} />
        {scale.marks.map((mark) => (
          <span key={mark.at} className="absolute top-1/2 h-3 w-px -translate-y-1/2 bg-ink-600" style={{ left: `${mark.at}%`, marginLeft: mark.at === 100 ? -1 : 0 }} aria-hidden />
        ))}
      </div>
      <div className="relative mt-1.5 h-4 text-read text-fg-dim">
        <span className="absolute left-0">$0</span>
        {scale.marks.map((mark) => (
          <span key={mark.at} className={cx("absolute whitespace-nowrap", mark.at === 100 ? "right-0" : "-translate-x-1/2")} style={mark.at === 100 ? undefined : { left: `${mark.at}%` }} data-fee-mark={mark.tier}>
            {mark.label} · {TIER_NAMES[mark.tier]}
          </span>
        ))}
      </div>
    </div>
  );
}

/** What a refused binding says: the core's own words, first line as the fix. */
const refusal = (error: unknown): Problem => refusalProblem(`The code ${KERF_REFERRAL_CODE} was not bound`, explainError(error));

export function FeeTierCard() {
  const view = useFeeTier();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  // not read yet (or a desk that has no such route): the control stays on the page, hidden
  if (!view) return <span hidden data-setup-control="vip-tier" />;
  const referral = referralWords(view);
  const apply = async () => {
    // binding the code is a signature of the agent: the sandbox has none and no way to LIVE, so its modal says so (nothing is sent)
    if (blockInSandbox("wallet")) return;
    setBusy(true);
    setProblem(null);
    try {
      await applyReferralCode();
      toast(`The code ${KERF_REFERRAL_CODE} is bound to this account`, "ok");
    } catch (failed) {
      setProblem(refusal(failed));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section data-setup-control="vip-tier" data-fee-tier-card data-tier={view.tier} data-referral={referral.state} data-source={view.source} data-simulated={view.simulated === true ? "1" : undefined} className="set-card space-y-3.5 px-5 py-4" data-setting-card>
      <header className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <h3 className="set-card-title" data-setting-name>VIP Fee Tier</h3>
          <p className="set-card-hint" data-fee-rate data-setting-hint>
            {rateLine(view)}
          </p>
        </div>
        <span className="shrink-0 rounded-full bg-panel px-2.5 py-0.5 text-read font-semibold text-fg-strong" data-fee-tier={view.tier}>
          {TIER_NAMES[view.tier]}
        </span>
      </header>
      <div className="space-y-1.5">
        <p className="text-read text-fg" data-fee-volume>
          {volumeLine(view)}
          {view.stale && view.simulated !== true && <span className="text-fg-dim"> The last read is old: the numbers may be behind.</span>}
        </p>
        {/* a simulated volume is no progress toward a tier: no bar */}
        {view.simulated !== true && <ScaleBar view={view} />}
      </div>
      <div className="flex items-center gap-3 border-t border-line pt-3.5" data-fee-referral={referral.state}>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-read font-semibold text-fg">Referral code {KERF_REFERRAL_CODE}</span>
            <StatusPill status={referral.good ? "ready" : referral.state === "none" || referral.state === "paper" ? "locked" : "action"} word={referral.badge} data={{ "referral-badge": referral.state }} />
          </div>
          <p className="mt-0.5 text-read leading-snug text-fg-dim" data-referral-text>
            {referral.text}
          </p>
        </div>
        {view.can_set_referrer && (
          <button type="button" className={cx(SOFT_BUTTON, "shrink-0")} disabled={busy} title={`Binds the code ${KERF_REFERRAL_CODE} to this account (one signature by your agent, free). It cannot be changed afterwards.`} data-apply-code onClick={() => void apply()}>
            {busy ? "Binding…" : `Apply Code ${KERF_REFERRAL_CODE}`}
          </button>
        )}
      </div>
      {problem && <ProblemBlock problem={problem} />}
      <p className="text-read leading-snug text-fg-dim" data-referral-link>
        Or bind it on Hyperliquid itself: <ExternalLink url={KERF_REFERRAL_URL}>{KERF_REFERRAL_URL}</ExternalLink>. <span data-public="prices">{REFERRAL_PERK}</span>
      </p>
      <Details plain id="fee-rules" label="How the fee works" className="border-t border-line pt-2" bodyClassName="space-y-1.5">
        <ul className="list-disc space-y-1 pl-4 leading-snug" data-fee-rules data-public="prices">
          {RULE_LINES.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      </Details>
    </section>
  );
}
