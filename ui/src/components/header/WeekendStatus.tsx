// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The weekend countdown of the HIP-3 Guard (`Weekend strict in 3h 12m` / `Weekend strict - ends in 41m`), there only while the mode is AUTO. It is a chip of
// the bar like the others: the first of them, so a bar short of room drops every other chip before it (headerFit.ts), and its row in Desk Health says the same.
// A click opens the Guard tab. The same words as the old readout in two lines, a label over the time.

import { setTab, useStore } from "../../store";
import { weekendCountdown, weekendTitle } from "../../weekend";

export function WeekendStatus() {
  // the text is the selector's answer: the chip draws again when it changes (once a minute, in the last hour once a second), not on every frame
  const text = useStore((s) => weekendCountdown(s.state?.guard.weekend, s.state?.now));
  const title = useStore((s) => weekendTitle(s.state?.guard.weekend));
  if (!text) return null;
  return (
    <button
      type="button"
      data-chip
      data-weekend-countdown
      aria-label={text}
      className="shrink-0 rounded-ctl border border-line-strong bg-ink-800 px-2 py-0.5 text-left leading-tight hover:bg-ink-750"
      title={`${text}. ${title}`}
      onClick={() => setTab("guard")}
    >
      <div className="label whitespace-nowrap">Weekend strict</div>
      <div className="num whitespace-nowrap text-read text-fg">{text.replace(/^Weekend strict( - )?/, "")}</div>
    </button>
  );
}
