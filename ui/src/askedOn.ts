// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// A question that holds an order ("Buy at $90?", "Place long", "Reverse HYPE") is of the desk it was asked on (v1.3.1). While it was open another
// window could take the desk from Paper to Live, or to another account: the button then sent the order that was made up for the first desk to the
// second one, with real money, and the core let it through, because the window shows Live by then (src/requestKey.ts). Such a question is over: it
// closes, says why, and nothing goes. No DOM and no React in here (tests/asked-on.test.mjs).

/**
 * Why a question asked on one desk does not hold on another, or null when it is the same one. Both in the words of `windowShows`: mode, network,
 * account. A window that has not heard the desk (`null`) holds nothing against the question.
 */
export function deskMoved(asked: string | null, now: string | null): string | null {
  if (asked === null || now === null || asked === now) return null;
  const [mode, network] = asked.split(" ");
  const [modeNow, networkNow] = now.split(" ");
  const what = modeNow !== mode ? `is ${modeNow === "live" ? "Live" : "Paper"}` : networkNow !== network ? `is on ${networkNow}` : "is on another account";
  return `the desk ${what} now, nothing was sent`;
}
