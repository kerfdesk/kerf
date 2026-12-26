// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// What an entry among the bots' routes leaves the page with ("Start the sample": the desk's own bot sends orders at once). The bots' routes
// answer in their own JSON and go past `post` of src/store.ts, so they carry what `post` gives every entry themselves:
//  - the key (`X-Kerf-Request`): the same entry sent again after its answer was lost is done once by the core;
//  - what this window shows (`X-Kerf-Shows`): the core does nothing for a window that is behind the desk - a press made while the
//    window still says PAPER does not start anything on a desk that went LIVE meanwhile.
// Pure but for the key's random bytes (src/requestKey.ts), tested on its own (tests/v131-bots-entry.test.mjs).

import { REQUEST_KEY_HEADER, WINDOW_SHOWS_HEADER, keyFor, windowShows, type SentKey } from "./requestKey.ts";

export interface EntryLeaves {
  /** the headers the entry goes out with */
  headers: Record<string, string>;
  /** told what became of it: answered by the core, or lost on its way */
  key: SentKey;
}

/** The headers of one entry on its way and its key. `hello`: what the window has heard of the desk (null: nothing yet, and it says nothing). */
export function entryLeaves(path: string, body: unknown, hello: Parameters<typeof windowShows>[0], now: number = Date.now(), make?: () => string): EntryLeaves {
  const key = make ? keyFor(path, body, now, make) : keyFor(path, body, now);
  const headers: Record<string, string> = { [REQUEST_KEY_HEADER]: key.key };
  const shows = windowShows(hello);
  if (shows) headers[WINDOW_SHOWS_HEADER] = shows;
  return { headers, key };
}
