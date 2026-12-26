// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The words of a stop and a target. The new desk says "Stop" and "Target" everywhere, as its ticket, its buttons and its chart do; the classic
// desk keeps the "SL" and "TP" of v1.2.3. Told by src/deskShell.ts, which knows the desk; no imports, so the plain modules can say them too.

export interface StopWords {
  sl: string;
  tp: string;
  /** the stop that rests on Hyperliquid, inside a sentence and at its start */
  exchange: string;
  /** ... on a badge */
  badge: string;
}

const CLASSIC: StopWords = { sl: "SL", tp: "TP", exchange: "Exchange SL", badge: "EXCHANGE SL" };
const MODES: StopWords = { sl: "Stop", tp: "Target", exchange: "Exchange stop", badge: "Exchange stop" };

let words = CLASSIC;

export const tellStopWords = (modes: boolean): void => void (words = modes ? MODES : CLASSIC);

export const stopWord = (): StopWords => words;
