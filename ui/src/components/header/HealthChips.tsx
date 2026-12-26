// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The readouts that come back into the bar: a chip for each thing of Desk Health that is active or needs attention, the loudest first. Each
// is marked `data-chip`: a bar that is short of room (headerFit.ts) takes the last of them out, never the first, and the count on the Desk Health
// button still has them. A chip is a button: it opens the row of Desk Health it stands for, or the Setup control of its guard.

import { cx } from "../../format";
import { openSetupOn } from "../../setupTab";
import type { HealthChip, HealthTone } from "./health";

/** The three tones of a chip, one look for every chip of the bar (the chips of DeskChips.tsx and BotsChip.tsx use it too). */
export const CHIP_TONE: Record<HealthTone, string> = {
  info: "border-line-strong bg-ink-800 text-fg",
  warn: "border-amber/60 bg-amber/10 text-amber",
  // the tint of an alarm is a light one: red text on a stronger tint falls just under 4.5 to 1
  alarm: "border-ask/70 bg-ask/10 text-ask",
};

export function HealthChips(props: { chips: readonly HealthChip[]; onSetup: () => void; onOpenHealth: () => void }) {
  return (
    <>
      {props.chips.map((chip) => (
        <button
          key={chip.id}
          type="button"
          data-chip
          data-health-chip={chip.id}
          data-tone={chip.tone}
          // the selectors of the guards that had a badge of their own in the bar
          {...chip.attrs}
          className={cx("chip chip-act shrink-0 whitespace-nowrap", CHIP_TONE[chip.tone])}
          title={`${chip.title}\nClick for ${chip.setup ? "its setting" : "Desk Health"}.`}
          onClick={() => {
            if (!chip.setup) return props.onOpenHealth();
            openSetupOn(chip.setup.tab, chip.setup.control);
            props.onSetup();
          }}
        >
          {chip.tone === "alarm" && <i className="pulse h-1.5 w-1.5 shrink-0 rounded-full bg-ask" aria-hidden="true" />}
          <span className="num fit-long-1">{chip.label}</span>
          <span className="num fit-short-1">{chip.short}</span>
        </button>
      ))}
    </>
  );
}
