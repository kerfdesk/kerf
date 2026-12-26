// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The two controls of a bug report that sit wherever the desk offers help: "Report bug" (the repository's bug form in the system browser,
// with the version and the mode filled in) and "Copy diagnostics" (the report, sanitized, on the clipboard). Both are the desk's own
// actions (src/deskActions.ts); nothing is fetched until one is pressed, and the link carries no account, no error text and no report.

import { copyDiagnostics } from "../deskActions";
import { bugReportUrl, reportInputOf } from "../diagnostics.ts";
import { cx } from "../format";
import { useStore } from "../store";
import { toastError } from "../toast";
import { ExternalButton } from "./ExternalButton";

/** The address of the bug form for this desk: it follows the hello, so a switch of the mode is in the link the next time it is pressed. */
export function useBugReportUrl(): string {
  const hello = useStore((s) => s.hello);
  return bugReportUrl(reportInputOf(hello, navigator.userAgent));
}

export function ReportBugButton(props: { className?: string }) {
  const url = useBugReportUrl();
  return (
    <ExternalButton url={url} className={props.className} title="Opens the bug form on GitHub with the KERF version, the mode and your system filled in. Nothing else goes into the link: no account, no error text.">
      Report bug
    </ExternalButton>
  );
}

export function CopyDiagnosticsButton(props: { className?: string }) {
  return (
    <button
      type="button"
      className={cx("btn", props.className)}
      data-copy-diagnostics
      title="Copies a report to paste into the bug form: version, mode, connection state, the last errors. Never keys, addresses or balances."
      onClick={() => void copyDiagnostics().catch((error) => toastError("Diagnostics not copied", error))}
    >
      Copy diagnostics
    </button>
  );
}
