// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The one line a PAPER desk says after a start: its account is new, the trades of the ones before are in Review (src/paperFresh.ts).
import { useEffect } from "react";
import { fmtUsd } from "../format";
import { PAPER_FRESH_KEY, paperFreshDue, paperFreshLine } from "../paperFresh";
import { useStore } from "../store";
import { toast } from "../toast";

const read = (): string | null => {
  try {
    return localStorage.getItem(PAPER_FRESH_KEY);
  } catch {
    return null;
  }
};

/** Says the line once for each start of the desk, in the desk's own window (not in a pop-out: its page says it). */
export function usePaperFreshNote(): void {
  const account = useStore((s) => s.state?.tilt?.account ?? null);
  const since = account?.since_ms ?? null;
  const earlier = account?.earlier_trades === true;
  const equity = useStore((s) => s.state?.session.account_value ?? null);
  // the balance is read once it is known; its later moves say nothing new
  const known = equity !== null && equity > 0;
  useEffect(() => {
    if (since === null || !earlier || !known) return;
    const now = { since_ms: since, earlier_trades: earlier };
    if (!paperFreshDue(now, read())) return;
    const line = paperFreshLine(now, equity, (value) => fmtUsd(value, 0));
    if (!line) return;
    try {
      localStorage.setItem(PAPER_FRESH_KEY, String(since));
    } catch {
      // no storage: the line is said once for each load of the page
    }
    toast(line, "info");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [since, earlier, known]);
}
