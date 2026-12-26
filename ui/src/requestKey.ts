// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// One press, one order, also when the answer is lost (the core has the order, the page says "no answer, try again", the person presses again). Every
// entry goes out under a key in `X-Kerf-Request`. The core remembers a key for two minutes: the first request under it is done, and a second one under
// it is answered with the first answer and does nothing (crates/kerf/src/request_key.rs). So the page sends the same key when the same entry is sent
// again after it got no answer, and a new key for every other press: an entry the core answered - done or refused - is over, and the next one like it
// is another order. Pure but for the random key, tested on its own (tests/request-key.test.mjs).

/** The header the key goes in. */
export const REQUEST_KEY_HEADER = "X-Kerf-Request";
/** How long the core remembers a key, ms, counted from the first time it was sent. */
export const KEY_KEEP_MS = 120_000;

/** An entry that got no answer: the key it was sent under, and when it was first sent. */
interface Unanswered {
  key: string;
  first: number;
}
const unanswered = new Map<string, Unanswered>();

function randomKey(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** The key of one entry on its way. */
export interface SentKey {
  key: string;
  /** the core answered: the entry is over, done or refused */
  answered(): void;
  /** no answer came (the connection broke, the core hangs): the same entry sent again goes under the same key */
  lost(): void;
}

/**
 * The key an entry goes out under. The same route and the same body as an entry that got no answer within the last two minutes: that entry's key, so
 * that the core does it once. Anything else: a new key.
 */
export function keyFor(path: string, body: unknown, now: number = Date.now(), make: () => string = randomKey): SentKey {
  const name = JSON.stringify([path, body ?? {}]);
  for (const [other, one] of unanswered) if (now - one.first >= KEY_KEEP_MS) unanswered.delete(other);
  const before = unanswered.get(name);
  const key = before?.key ?? make();
  const first = before?.first ?? now;
  return {
    key,
    answered: () => {
      if (unanswered.get(name)?.key === key) unanswered.delete(name);
    },
    lost: () => {
      // of two that were lost the first stays: the core counts its two minutes from that one
      if (!unanswered.has(name)) unanswered.set(name, { key, first });
    },
  };
}

/**
 * The header a window says what it shows with, on every entry. A window can be behind the desk: a ticket in a window of its own, pressed while the desk
 * goes from Paper to Live, waits for the switch and would be done with real money. The core holds an entry to this header and refuses one whose window
 * shows another mode, network or account ("This window shows PAPER, the desk is LIVE now. Nothing was sent."). Cancels, closes and stops carry none.
 */
export const WINDOW_SHOWS_HEADER = "X-Kerf-Shows";

/** What a window shows, in the header's words: mode, network, account (`-`: none). Null: the window has not heard the desk yet and says nothing. */
export function windowShows(hello: { exec_mode: string; network: string; account: string | null } | null | undefined): string | null {
  if (!hello) return null;
  return `${hello.exec_mode} ${hello.network} ${hello.account ?? "-"}`;
}

/** Whether an error of a request is the core's own answer (a refusal in its words), and not the lack of one. */
export function answeredByCore(error: unknown): boolean {
  return (error as { raw?: unknown } | null)?.raw !== undefined;
}
