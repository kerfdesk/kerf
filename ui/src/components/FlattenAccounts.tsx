// FLATTEN ALL ACCOUNTS: the emergency button of the Multi-Account Desk, its confirmation when the command palette asks for it, and
// the report of what each account did. The button is two clicks (the page's ConfirmButton: the first arms it for three seconds, the
// second sends); nothing is sent by the first. It cancels and flattens every desk of the group at once, each through its own guards,
// and stops the copy. One account that refuses or does not answer is a line of the report, and holds up nobody.

import { useEffect, useState } from "react";
import { flattenAccountsAsk, flattenAllAccounts, lastGroupReport } from "../deskActions";
import type { FlattenTarget } from "../multiDesk";
import { flattenWarning, outcomeLine, reportHeadline, targetLine } from "../multiDesk";
import { cx } from "../format";
import { singleFlight } from "../order";
import type { GroupReport } from "../types";
import { ConfirmButton } from "./ui";
import { ConfirmModal } from "./header/Modal";

// the button and the palette's dialog send it once at a time, whoever asked
const flatten = singleFlight(flattenAllAccounts);

export function FlattenAccountsButton(props: { targets: readonly FlattenTarget[]; onError: (message: string) => void }) {
  const [busy, setBusy] = useState(false);
  const count = props.targets.length;
  const title = `Stops copying, then cancels every order and closes every position of ${count} account${count === 1 ? "" : "s"} at once, each through its own desk and guards (click twice):\n${props.targets.map(targetLine).join("\n")}`;
  return (
    <ConfirmButton
      className="btn-sell px-3 py-1 font-bold tracking-wide"
      confirmLabel={`Confirm: flatten ${count} account${count === 1 ? "" : "s"}?`}
      title={title}
      busy={busy}
      busyLabel="Flattening..."
      disabled={count === 0}
      onError={props.onError}
      onConfirm={async () => {
        setBusy(true);
        try {
          await flatten();
        } finally {
          setBusy(false);
        }
      }}
    >
      FLATTEN ALL ACCOUNTS
    </ConfirmButton>
  );
}

/** The confirmation the command palette asks for (the DESKS tab shows it once it is open). */
export function FlattenAccountsAsked(props: { targets: readonly FlattenTarget[] }) {
  const asked = flattenAccountsAsk.use();
  if (!asked) return null;
  return (
    <ConfirmModal title="Flatten all accounts" confirmLabel="Flatten all accounts" danger onClose={() => flattenAccountsAsk.set(false)} onConfirm={() => flatten()}>
      <div data-flatten-accounts-dialog className="space-y-2">
        {flattenWarning(props.targets).map((line) => (
          <p key={line}>{line}</p>
        ))}
        <ul className="space-y-0.5 rounded-ctl border border-line-strong bg-input px-3 py-2 text-xs text-fg">
          {props.targets.map((target) => (
            <li key={target.address}>{targetLine(target)}</li>
          ))}
        </ul>
      </div>
    </ConfirmModal>
  );
}

const TONE = { ok: "text-fg", warn: "text-amber", bad: "text-ask" } as const;

/** What a cancel / flatten of the group did, account by account: after FLATTEN ALL ACCOUNTS, and after a breached limit. */
export function GroupReportView(props: { report: GroupReport }) {
  const { report } = props;
  return (
    <div className="space-y-1 rounded-ctl border border-line-strong bg-input px-3 py-2" data-group-report>
      <div className="text-xs font-semibold text-fg-strong">{reportHeadline(report)}</div>
      <ul className="space-y-0.5 text-2xs">
        {report.accounts.map((account) => {
          const line = outcomeLine(account);
          return (
            <li key={account.address} className={cx("break-words", TONE[line.tone])} data-report-account={account.address} data-tone={line.tone}>
              {line.text}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** The report to show: the copy's own (a breach, or the button while a copy kept it), else the last one the button made. */
export function useShownReport(kept: GroupReport | null | undefined): GroupReport | null {
  const last = lastGroupReport.use();
  // a report older than the one the copy keeps is not shown beside it
  const [now, setNow] = useState(last);
  useEffect(() => setNow(last), [last]);
  if (kept && (!now || kept.t_ms >= now.t_ms)) return kept;
  return now;
}
