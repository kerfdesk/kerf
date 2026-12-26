// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The core's alarms in a person's words (v1.3.1). The core writes for its log too: a code in capitals with underscores, the name of a button in
// capitals. On the screen a person reads what happened, what waits and what to press; the code goes in the alert's caption (`alertCode`), so a
// report of a trouble still names it. No DOM and no React in here: tests/plain-words.test.mjs.

/** The feed's silence, as the alarm says it and as the line says its end. */
export const PRICES_PAUSED = "Prices paused, reconnecting. Your bots and tools wait.";
export const PRICES_BACK = "Prices are back. Your bots and tools go on.";

const STALE_CODE = "STALE_FEED";

/** The first that fits says the whole message. */
const SENTENCES: readonly [RegExp, string][] = [
  [/^STALE_FEED over\b.*$/s, PRICES_BACK],
  // why a market cannot be traded this moment: it stands inside other sentences ("stale market data (...)")
  [/^STALE_FEED: waiting for\b.*$/s, "prices paused, reconnecting"],
  [/^STALE_FEED\b.*$/s, PRICES_PAUSED],
  [/^AGENT_INVALID\b.*$/s, "Your agent wallet expired or was replaced, so nothing is sent. Approve it again in Setup, Account."],
  [/^AGENT WALLET NOT VALID\b.*$/s, "Your agent wallet expired or was replaced, so KERF stopped sending. Approve it again in Setup, Account. Orders and stops on the exchange stay there."],
  [/^(.+?): PAUSE BOTS is on, holding (.+?) - press RESUME BOTS to let them work again$/s, "$1 paused your bots too: $2. Press Resume bots to let them work again."],
  [/^PAUSE BOTS: (\d+) automation task\(s\) held, new intents refused\. Why: (.+)$/s, "Your bots are paused, tasks on hold: $1. Why: $2"],
  [/^RESUME BOTS: .*$/s, "Your bots work again."],
];

/** Names in capitals inside a sentence, as the buttons say them. The longer name first. */
const NAMES: readonly [RegExp, string][] = [
  [/\bRESIDUAL POSITION REMAINS after ([^:]+):/g, "Still open after $1:"],
  [/\bGROUP DIRECTION DESYNC:/g, "Copying is out of step:"],
  [/\bwas cut short by STALE_FEED\b/g, "was cut short when prices paused"],
  [/\bFORCE FLATTEN \((\d+)% CAP\)/g, "Force flatten ($1% cap)"],
  [/\bFLATTEN ALL ACCOUNTS\b/g, "Flatten all accounts"],
  [/\bFORCE FLATTEN\b/g, "Force flatten"],
  [/\bFLATTEN ALL\b/g, "Flatten all"],
  [/\bCANCEL ALL\b/g, "Cancel all"],
  [/\bPAUSE BOTS\b/g, "Pause bots"],
  [/\bRESUME BOTS\b/g, "Resume bots"],
  [/\bCHASE EXIT\b/g, "Chase exit"],
  [/\bQUIT ENGINE\b/g, "Quit engine"],
  [/\bACTIVE SPOT \/ CARRY:/g, "Spot kept:"],
  [/\bthe position is STILL OPEN\b/g, "the position is still open"],
  [/^COPY:/, "Copy:"],
];

/** A code of the core at the start of a message: "STALE_FEED", "AGENT_INVALID"; null when it begins in words. */
export function alertCode(message: string): string | null {
  return /^([A-Z]+(?:_[A-Z]+)+)\b/.exec(message.trim())?.[1] ?? null;
}

/** A message of the core in a person's words; one that is in words already comes back as it is. */
export function plainWords(message: string): string {
  let text = message.trim();
  for (const [says, words] of SENTENCES) {
    if (says.test(text)) {
      text = text.replace(says, words);
      break;
    }
  }
  for (const [name, words] of NAMES) text = text.replace(name, words);
  // a code nobody has put in words yet is taken off a sentence that says it by itself
  return text.replace(/^[A-Z]+(?:_[A-Z]+)+:\s+(?=\S)/, "");
}

/** The alarm of a silent feed (not its end). */
export const isPricesPaused = (message: string): boolean => message.startsWith(STALE_CODE) && !message.startsWith(`${STALE_CODE} over`);

/** The feed gives prices again and nothing is held: the alarm of the silence can be answered with its end. */
export function pricesBack(state: { feed?: { connected: boolean; silent_ms: number } | null; feed_watchdog?: { state: string } | null; stale?: Record<string, string> } | null | undefined): boolean {
  if (!state?.feed?.connected || state.feed.silent_ms > 3_000) return false;
  return state.feed_watchdog?.state !== STALE_CODE && Object.keys(state.stale ?? {}).length === 0;
}
