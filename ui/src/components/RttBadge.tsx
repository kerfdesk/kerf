// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The High RTT badge: shown next to the Shield chip and in the Smart Maker form while the core says the link to the exchange is
// too slow for Anti-Snipe and the Smart Maker to beat a CEX impulse (`state.rtt.high`): from 600 ms "High RTT", from 1000 ms "Slow"
// (src/rttLevel.ts). 250-400 ms is a normal link outside Asia and shows nothing.
// It blocks nothing: it only says what the numbers are. With no `rtt` in the state (an older core) it shows nothing.

import { cx } from "../format";
import { rttLevel, rttWord } from "../rttLevel";
import { useStore } from "../store";

/** "High RTT ~640 ms" or "Slow ~1250 ms", amber; the tooltip is the core's own sentence. Renders nothing while the link is neutral. */
export function RttBadge(props: { className?: string }) {
  const rtt = useStore((s) => s.state?.rtt);
  const level = rttLevel(rtt);
  if (!rtt || level === "ok") return null;
  const word = rttWord(level);
  const shown = rtt.shown_ms != null ? ` ~${Math.round(rtt.shown_ms)} ms` : "";
  return (
    <span data-rtt-badge data-rtt-level={level} className={cx("chip shrink-0 whitespace-nowrap border-amber/70 bg-amber/10 normal-case tracking-normal text-amber", props.className)} title={rtt.text ?? `${word}: Anti-Snipe & Smart Maker need a low-latency VPS (< 50 ms) to beat CEX impulses`}>
      {word}
      {shown}
    </span>
  );
}
