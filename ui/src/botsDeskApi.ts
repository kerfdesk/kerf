// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The requests of the BOTS mode: the desk's bot routes answer in their own JSON (not `{ ok, data }`), so they go through the
// page's transport as they are - the sandbox's simulated core answers them as well. A refusal throws the server's words.

import { RepeatedPress, STILL_ON_ITS_WAY } from "./errors";
import { entryLeaves } from "./botsEntry";
import { admitEntry, isEntryRoute } from "./pressGuard";
import { getSnapshot, rawRequest } from "./store";
import {
  readBotAnswer,
  type BotRow,
  type GateDoor,
  type TapeStart,
  type World,
} from "./botsDesk";
import type { BotMade, SampleMade } from "./connectBot";

async function send<T>(
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  // an entry among the bots' routes ("Start the sample": the desk's own bot sends orders at once) goes out once a press, as every
  // entry of the page does through `post` (src/store.ts): the second click of a double starts nothing
  const entry = method === "POST" && isEntryRoute(path) ? admitEntry(path, body) : undefined;
  if (entry === null) throw new RepeatedPress();
  if (entry === "waiting") throw new Error(STILL_ON_ITS_WAY);
  // and it leaves as `post` sends an entry: under a key, and with what this window shows (src/botsEntry.ts). Taken after the guard let it
  // out: an entry that was not sent takes no key
  const leaves = entry ? entryLeaves(path, body, getSnapshot().hello) : undefined;
  const headers: Record<string, string> = { ...leaves?.headers };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const init: RequestInit = { method };
  if (Object.keys(headers).length > 0) init.headers = headers;
  if (body !== undefined) init.body = JSON.stringify(body);
  try {
    const answer = await rawRequest(path, init).catch((error: unknown) => {
      // no answer came: the same entry sent again goes under the same key, and the core does it once
      leaves?.key.lost();
      throw error;
    });
    // the core answered, done or refused: the entry is over
    leaves?.key.answered();
    return readBotAnswer<T>(answer.status, await answer.json().catch(() => ({})));
  } finally {
    if (entry) entry();
  }
}

export const botsApi = {
  /** Connect a bot's Create: the desk answers the bot it made and its address (shown once), or refuses in its words ({ code, msg }) */
  create: (body: unknown) => send<BotMade>("POST", "/api/bots", body),
  state: () =>
    send<{
      bots: BotRow[];
      now_ms: number;
      door?: { unknown_tokens_1m: number; gate?: GateDoor };
      demo?: boolean;
    }>("GET", "/api/bots/state"),
  startOver: (id: number) =>
    send<any>("POST", `/api/bots/${id}/checklist/reset`),
  newToken: (id: number) =>
    send<{ token: string; base_url: string }>("POST", `/api/bots/${id}/token`),
  stop: (id: number, how: { flatten: boolean; keep_reduce_only: boolean }) =>
    send<any>("POST", `/api/bots/${id}/stop`, how),
  resume: (id: number) => send<any>("POST", `/api/bots/${id}/resume`),
  world: (
    id: number,
    move: { world?: World; tape?: string; start?: TapeStart; latency?: string; run_in?: boolean },
  ) => send<any>("POST", `/api/bots/${id}/world`, move),
  options: (id: number, options: Record<string, unknown>) =>
    send<any>("POST", `/api/bots/${id}/options`, options),
  /** The bot's name on its card: a label for the person, nothing else about the bot changes (a desk without the route answers 404 or 405) */
  rename: (id: number, name: string) => send<{ bot: { name: string } }>("POST", `/api/bots/${id}/name`, { name }),
  remove: (id: number) => send<any>("DELETE", `/api/bots/${id}`),
  /** "Start the sample": the desk makes its own sample bot in Paper and runs it through the bots' address (a desk without it refuses) */
  sample: () => send<SampleMade>("POST", "/api/bots/sample", {}),
};
