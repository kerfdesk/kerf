// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// "How KERF earns" (owner, 23.12): what costs nothing at the left, the three things KERF earns on at the right, at the top what was paid to KERF today (the
// same count as the Cost page of Review). One way in, from anywhere: `openEarns()`. The host stands in the desk and in a window of its own (App, Popout).

import { useDesk } from "../deskShell";
import { EARNS_TITLE, earnsRateText, earnsText, earnsUsd, FEES_DOC_URL, FREE_WORK, PAID_WORK, PER_TEXT, REFERRAL_TEXT } from "../earns";
import { useFeeTier } from "../feeTier";
import { fmtUsd } from "../format";
import { createCell } from "../prefs";
import { useStore } from "../store";
import { useLeaks } from "./LeakAuditPage";
import { IconTile, LinkOut, type IconName } from "./Rows";
import { Modal } from "./ui";

const openCell = createCell(false);

/** Opens the window over whatever is on screen. */
export const openEarns = (): void => openCell.set(true);

const ICONS: Record<string, IconName> = { twap: "clock", "bot-algo": "bot" };

function Earns(props: { icon: IconName; name: string; text: string; sum: string; note: string; id: string }) {
  return (
    <li className="grp-row !gap-3 !px-3.5 !py-3" data-earns={props.id}>
      <span className="earns-ico">
        <IconTile icon={props.icon} />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-value font-semibold text-fg-strong">{props.name}</span>
        <span className="block text-read leading-snug text-fg-dim">{props.text}</span>
      </span>
      <span className="shrink-0 text-right">
        <b className="num block text-title font-semibold text-fg-strong" data-earns-sum>
          {props.sum}
        </b>
        <span className="block text-read text-fg-faint">{props.note}</span>
      </span>
    </li>
  );
}

/** What KERF's fee came to today; a dash while the count has not been read. */
function PaidToday() {
  const { leaks, error } = useLeaks("today", useDesk().dayStartH);
  const paper = useStore((s) => s.hello?.exec_mode !== "live");
  return (
    <span className="block shrink-0 text-right" title={error || "The same count as KERF fee on the Cost page of Review"}>
      <span className="block text-read text-fg-faint">{paper ? "KERF fee today, Paper" : "You paid KERF today"}</span>
      <b className="num block text-title font-semibold text-fg-strong" data-earns-today>
        {leaks ? fmtUsd(leaks.total.kerf_fee_usd) : "—"}
      </b>
    </span>
  );
}

function EarnsWindow(props: { onClose: () => void }) {
  const tier = useFeeTier();
  return (
    <Modal
      title={EARNS_TITLE}
      sub="No subscription. Most of what you do here costs nothing on top of Hyperliquid's own fee."
      aside={<PaidToday />}
      onClose={props.onClose}
      width={820}
      layer="z-[75]"
      data={{ "how-kerf-earns": "" }}
      footer={
        <>
          <span className="min-w-0 flex-1 text-read text-fg-faint" data-earns-rate data-public="prices">
            {earnsRateText(tier)}
          </span>
          <LinkOut url={FEES_DOC_URL} className="!min-h-[var(--ctl-h)] shrink-0 !px-3">
            All the rates
          </LinkOut>
        </>
      }
    >
      {/* a price list: Share mode hides what the person has paid (at the top), not what things cost */}
      <div data-public="prices" className="grid grid-cols-[minmax(0,5fr)_minmax(0,8fr)] gap-4 max-[760px]:grid-cols-1">
        <section className="grp px-3.5 pb-1.5 pt-3">
          <h3 className="pb-2 text-value font-semibold text-fg-strong">You pay KERF nothing</h3>
          <ul>
            {FREE_WORK.map((work) => (
              <li key={work.id} className="flex items-center gap-2 border-b border-line py-[7px] text-value text-fg last:border-0" data-earns-free={work.id}>
                <svg width="10" height="9" viewBox="0 0 9 8" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className="shrink-0 text-bid" aria-hidden="true">
                  <path d="m1 4 2.4 2.4L8 1.2" />
                </svg>
                <span className="min-w-0 flex-1">{work.name}</span>
                <b className="num font-semibold text-bid">{earnsText(earnsUsd(work, tier))}</b>
              </li>
            ))}
          </ul>
        </section>
        <section className="grp pt-3">
          <h3 className="px-3.5 pb-2 text-value font-semibold text-fg-strong">KERF earns here</h3>
          <ul>
            {PAID_WORK.map((work) => (
              <Earns key={work.id} id={work.id} icon={ICONS[work.id]} name={work.name} text={work.text} sum={earnsText(earnsUsd(work, tier))} note={PER_TEXT} />
            ))}
            <Earns id="referral" icon="link" name="You joined Hyperliquid with code KERF" text={REFERRAL_TEXT} sum="$0" note="from you" />
          </ul>
        </section>
      </div>
    </Modal>
  );
}

/** Where the window is drawn. */
export function EarnsHost() {
  return openCell.use() ? <EarnsWindow onClose={() => openCell.set(false)} /> : null;
}
