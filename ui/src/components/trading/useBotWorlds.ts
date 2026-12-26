// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The bots of the gateway by world, for Desk Health: how many are LIVE, PAPER and REPLAY (the rows of the Bots screen,
// GET /api/bots/state), read when the panel opens and every ten seconds while the page is visible; null until the desk has answered,
// and on a core that has no bot routes.

import { useEffect, useState } from "react";
import { botsApi } from "../../botsDeskApi";
import { countWorlds, type BotWorlds } from "../../botWorlds";

export { worldsText } from "../../botWorlds";

const EVERY_MS = 10_000;

export function useBotWorlds(): BotWorlds | null {
  const [worlds, setWorlds] = useState<BotWorlds | null>(null);
  useEffect(() => {
    let alive = true;
    const read = () => {
      if (typeof document !== "undefined" && document.hidden) return;
      botsApi.state().then(
        (answer) => alive && setWorlds(Array.isArray(answer.bots) ? countWorlds(answer.bots) : null),
        () => alive && setWorlds(null),
      );
    };
    read();
    const timer = setInterval(read, EVERY_MS);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, []);
  return worlds;
}
