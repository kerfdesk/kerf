// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

/** What firing the Dead Man's Switch does, said before it is turned on (Setup, Risk & Execution says it too). */
export const DMS_WARNING =
  "When scheduleCancel fires (KERF stops renewing it: a crash, a lost connection, a sleeping laptop), the exchange removes ALL open orders of the account, including your protective exchange stop-losses and take-profits, other apps' orders and every engine's resting orders. A leveraged position is then left open with no stop and can be liquidated.";
