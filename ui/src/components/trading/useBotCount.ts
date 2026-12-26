// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The number the header's BOTS tab carries: how many bots are connected to the desk (the rows of the Bots screen, GET /api/bots/state). It
// is read when the page starts and every ten seconds while the page is visible; null until the desk has answered, and on a core that has no
// bot routes (the tab then carries no number).

import { useEffect, useState } from "react";
import { botsApi } from "../../botsDeskApi";

const EVERY_MS = 10_000;

export function useBotCount(): number | null {
  const [count, setCount] = useState<number | null>(null);
  useEffect(() => {
    let alive = true;
    const read = () => {
      if (typeof document !== "undefined" && document.hidden) return;
      botsApi.state().then(
        (answer) => alive && setCount(Array.isArray(answer.bots) ? answer.bots.length : null),
        () => alive && setCount(null),
      );
    };
    read();
    const timer = setInterval(read, EVERY_MS);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, []);
  return count;
}
