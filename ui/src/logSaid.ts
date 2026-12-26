// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The Execution log of the new desk says a line in words (v1.3.1, K.9), with the phrases it shares with the Journal (src/logWords.ts: `happened`,
// `resultWords`, `sourceName`, `exactLine`). What is the strip's own is here: the ack in the line's tooltip, and the width of the sentence.
// No DOM and no React in here. Erasable TypeScript only.

import { fmtMs } from "./format.ts";
import { exactLine } from "./logWords.ts";
import type { ExecLog } from "./types.ts";

/** The kinds of line that are a request to the exchange: they have an ack time, or none in PAPER. */
export const LOG_SENT_KINDS: readonly string[] = ["place", "ioc", "modify", "cancel", "batch", "cancels", "trigger"];

/**
 * The tooltip of a line said in words: the line as the log has it (its kind and whose it is, the order as it was sent with Ioc, Gtc and the oid, the
 * answer as it came), and the time the exchange took to acknowledge it. One part a line. `detail` and `result` come through `share.text` first.
 */
export function logHint(entry: Pick<ExecLog, "kind" | "owner" | "detail" | "result" | "ack_ms" | "paper">): string {
  const ack = entry.ack_ms != null ? `ack ${fmtMs(entry.ack_ms)}` : entry.paper && LOG_SENT_KINDS.includes(entry.kind) ? "paper: nothing was sent, so no ack" : null;
  return ack ? `${exactLine(entry)}\n${ack}` : exactLine(entry);
}

/**
 * WHAT HAPPENED's width on the new desk: what the fixed columns and RESULT leave. RESULT takes a third of the free room, never under the 170 px
 * that read "filled at market · fee $0.22" on one line and never over 300; the sentence, the longer of the two texts, has the rest (120 px at least).
 */
export function logLeanDetailWidth(tableWidth: number, fixed: readonly number[]): number {
  const free = Math.max(0, tableWidth - fixed.reduce((sum, w) => sum + w, 0));
  const result = Math.max(170, Math.min(300, free / 3));
  return Math.round(Math.max(120, free - result));
}
