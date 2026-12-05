// The High RTT badge: shown next to the Shield chip and in the Smart Maker form while the core says the link to the exchange is
// too slow for Anti-Snipe and the Smart Maker to beat a CEX impulse (`state.rtt.high`).
// It blocks nothing: it only says what the numbers are. With no `rtt` in the state (an older core) it shows nothing.

import { cx } from "../format";
import { useStore } from "../store";

/** "High RTT ~980 ms", amber; the tooltip is the core's own sentence. Renders nothing while the link is fast enough. */
export function RttBadge(props: { className?: string }) {
  const rtt = useStore((s) => s.state?.rtt);
  if (!rtt?.high) return null;
  const shown = rtt.shown_ms != null ? ` ~${Math.round(rtt.shown_ms)} ms` : "";
  return (
    <span data-rtt-badge className={cx("chip shrink-0 whitespace-nowrap border-amber/70 bg-amber/10 normal-case tracking-normal text-amber", props.className)} title={rtt.text ?? "High RTT: Anti-Snipe & Smart Maker need a low-latency VPS (< 50 ms) to beat CEX impulses"}>
      High RTT{shown}
    </span>
  );
}
