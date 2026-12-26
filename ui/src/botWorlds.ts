// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The bots of the gateway counted by world (pure: the tests import it).

export interface BotWorlds {
  live: number;
  paper: number;
  replay: number;
}

/** The bots of an answer counted by world. */
export function countWorlds(bots: readonly { mode?: string }[]): BotWorlds {
  const out: BotWorlds = { live: 0, paper: 0, replay: 0 };
  for (const bot of bots) {
    if (bot.mode === "live" || bot.mode === "paper" || bot.mode === "replay") out[bot.mode] += 1;
  }
  return out;
}

/** The line Desk Health writes: `4 live · 2 paper · 1 replay`, the worlds that have none left out; null for no bot. */
export function worldsText(w: BotWorlds | null): string | null {
  if (!w) return null;
  const parts = (["live", "paper", "replay"] as const).filter((k) => w[k] > 0).map((k) => `${w[k]} ${k}`);
  return parts.length > 0 ? parts.join(" · ") : null;
}
