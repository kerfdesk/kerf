// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Non-trading actions and the queue of the exchange (v1.3). On Hyperliquid an action that is not an order or a cancel (a leverage
// change, the referral code, an approval) puts every order and cancel of the account behind in the queue until it is committed, so
// a LIVE desk does not send one while its algorithms have working orders: it refuses with "<action> waits: N algorithm(s) ...".
// The person may let it through for half a minute (`POST /api/priority/allow`); this file reads that refusal.

/** The refusal's own words, without the hint for API clients at its end; null for any other error. */
export function nonTradingHold(message: string | null | undefined): string | null {
  if (!message) return null;
  const at = message.search(/\b[A-Za-z]+ waits: \d+ algorithms? with working orders/);
  if (at < 0) return null;
  return message
    .slice(at)
    .replace(/,? or allow it for \d+ s \(POST \/api\/priority\/allow\)\.?\s*$/, "")
    .replace(/^[A-Za-z]+ waits: /, "Not sent: ")
    .trim()
    .replace(/[.]?$/, ".");
}

export const SEND_ANYWAY_TITLE =
  "Send it now although algorithms have working orders: until the exchange commits it, their orders and cancels wait behind it. The desk lets such actions through for 30 s.";
