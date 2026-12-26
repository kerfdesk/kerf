// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The BOTS chip's side of the page that talks to the desk: the last `bots` push of the core, and the two requests of the chip
// (PAUSE BOTS / RESUME BOTS, cancel one task). The words and the rules of what shows are in botsView.ts.

import { createCell } from "./prefs";
import { onPush, post } from "./store";
import { parseBots, type BotsView } from "./botsView";

export * from "./botsView";

export const botsCell = createCell<BotsView | null>(null);

// the core says it when it changes, and to a page that just attached
onPush("bots", (message) => botsCell.set(parseBots(message)));

export function useBots(): BotsView | null {
  return botsCell.use();
}

/** PAUSE BOTS / RESUME BOTS. */
export async function setBotsPaused(paused: boolean): Promise<void> {
  await post(paused ? "/api/bots/pause" : "/api/bots/resume");
}

/** Cancels one task of a bot, by the desk's number. */
export function cancelBotTask(id: number): Promise<unknown> {
  return post("/api/bots/cancel", { id });
}
