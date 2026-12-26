// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// FLATTEN ALL ACCOUNTS: the emergency button of the Multi-Account Desk, its confirmation when the command palette asks for it, and
// the report of what each account did. The button is two clicks (the page's ConfirmButton: the first arms it for three seconds, the
// second sends); nothing is sent by the first. It cancels and flattens every desk of the group at once, each through its own guards,
// and stops the copy. One account that refuses or does not answer is a line of the report, and holds up nobody.

import { useEffect, useState } from "react";
import { flattenAccountsAsk, flattenAllAccounts, lastGroupReport, refreshCopyGroup, savedCopyAt } from "../deskActions";
import type { FlattenTarget } from "../multiDesk";
import { flattenListAsOf, flattenListAt, flattenWarning, outcomeLine, reportHeadline, targetLine } from "../multiDesk";
import { deskClock, deskZoneName } from "../deskTime";
import { useStore } from "../store";
import { cx } from "../format";
import { singleFlight } from "../order";
import type { GroupReport } from "../types";
import { ConfirmButton } from "./ui";
import { ConfirmModal } from "./header/Modal";

// the button and the palette's dialog send it once at a time, whoever asked
const flatten = singleFlight(flattenAllAccounts);

const clock = (ms: number): string => `${deskClock(ms)} ${deskZoneName(ms)}`;

/** As of when the list of accounts is (src/multiDesk.ts `flattenListAsOf`), read again every second: an old list says so as it ages. */
function useListAsOf(): ReturnType<typeof flattenListAsOf> & { heard: boolean } {
  const at = flattenListAt(savedCopyAt.use(), useStore((s) => s.desksAt));
  const heard = useStore((s) => s.link === "open");
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return { ...flattenListAsOf(at, Math.max(now, at ?? 0), clock, heard), heard };
}

export function FlattenAccountsButton(props: { targets: readonly FlattenTarget[]; onError: (message: string) => void }) {
  const [busy, setBusy] = useState(false);
  const count = props.targets.length;
  const asOf = useListAsOf();
  const title = `Stops copying, then cancels the resting orders and closes every perp position of ${count} account${count === 1 ? "" : "s"} at once, each through its own desk and guards (click twice):\n${props.targets.map(targetLine).join("\n")}\n${asOf.text}`;
  return (
    // the pointer or the keyboard comes to the button: the group is read again, so the list in its tooltip and the count in its question
    // are the group as it is now, not as it was when the tab opened. The read holds nothing: a press goes out at once.
    <span className="contents" data-flatten-accounts onPointerEnter={() => void refreshCopyGroup()} onFocusCapture={() => void refreshCopyGroup()}>
    {/* the button asks with its own second click and shows no list: a page that has lost KERF says beside it how old its list is */}
    {!asOf.heard && count > 0 && (
      <span className="num text-read text-amber" data-flatten-list-old title={asOf.text}>
        {asOf.short}
      </span>
    )}
    <ConfirmButton
      twice
      className="btn-sell px-3 font-bold tracking-wide"
      confirmLabel={`Confirm: flatten ${count} account${count === 1 ? "" : "s"}?`}
      title={title}
      busy={busy}
      busyLabel="Flattening…"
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
      Flatten all accounts
    </ConfirmButton>
    </span>
  );
}

/** The confirmation the command palette asks for (the DESKS tab shows it once it is open). */
export function FlattenAccountsAsked(props: { targets: readonly FlattenTarget[] }) {
  const asked = flattenAccountsAsk.use();
  const asOf = useListAsOf();
  // the question lists the group: it is read again as the question opens
  useEffect(() => {
    if (asked) void refreshCopyGroup();
  }, [asked]);
  if (!asked) return null;
  return (
    <ConfirmModal title="Flatten all accounts" confirmLabel="Flatten all accounts" danger onClose={() => flattenAccountsAsk.set(false)} onConfirm={() => flatten()}>
      <div data-flatten-accounts-dialog className="space-y-2">
        {flattenWarning(props.targets).map((line) => (
          <p key={line}>{line}</p>
        ))}
        <ul className="space-y-0.5 rounded-ctl border border-line-strong bg-input px-3 py-2 text-read text-fg">
          {props.targets.map((target) => (
            <li key={target.address}>{targetLine(target)}</li>
          ))}
        </ul>
        <p className={cx("text-read", asOf.old ? "text-amber" : "text-fg-faint")} data-flatten-list-at={asOf.old ? "old" : "fresh"}>
          {asOf.text}
        </p>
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
      <div className="text-read font-semibold text-fg-strong">{reportHeadline(report)}</div>
      <ul className="space-y-0.5 text-read">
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
