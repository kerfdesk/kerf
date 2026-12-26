// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The one place the top bar reads what Desk Health knows: the chips that may stand in the bar now, and the count and tone of the dot on
// the Desk Health button. The popover's rows read their own readouts; this hook only decides what is loud enough for the bar.

import { botsChip, useBots } from "../../bots";
import { useCrashMode, crashTitle } from "../../crashMode";
import { tiltChip, tiltRoom } from "../../tilt";
import { useTilt, useTiltNow } from "../../tiltStore";
import { useStore } from "../../store";
import { attentionCount, healthChips, loudest, type HealthChip, type HealthTone } from "./health";

export interface Health {
  chips: HealthChip[];
  /** what the Desk Health button counts, the bots that are held included */
  count: number;
  /** the dot's colour: the loudest thing counted; null when nothing is */
  tone: HealthTone | null;
}

export function useHealth(): Health {
  const state = useStore((s) => s.state);
  const sandbox = useStore((s) => s.hello?.sandbox === true);
  const crash = useCrashMode();
  const tilt = useTilt();
  const now = useTiltNow();
  const bots = botsChip(useBots());
  const chips = healthChips({
    dms: state?.dms,
    crash: { on: crash.on, title: crashTitle(crash), by: crash.by },
    rateGuard: state?.rate_guard,
    session: state?.session,
    watchdog: state?.feed_watchdog,
    panic: state?.panic,
    recording: state?.recording,
    awake: state?.keep_awake,
    sandbox,
    tiltChip: tiltChip(tilt, now),
    tiltRoom: tiltRoom(tilt, now),
    now: Date.now(),
  });
  // PAUSE BOTS holds the automation API: that is something to look at
  const botsHeld = bots?.tone === "amber" ? 1 : 0;
  return { chips, count: attentionCount(chips, botsHeld), tone: loudest(chips, botsHeld ? "warn" : null) };
}
