// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The header's reminder that proposals are confirmed by themselves (v1.2.3): a permanent chip while "Auto-confirm in PAPER" is on and the desk is
// PAPER, so nobody forgets it. It stands in the left island beside the mode switch, which never gives way to a narrow window (header fit leaves
// the island alone). A LIVE desk never wears it: the core confirms nothing by itself there.

import { autoConfirmChipOn } from "../proposals";
import { openSetupAt } from "../proposalsStore";
import { useStore } from "../store";

export function AutoConfirmChip() {
  const active = useStore((s) => autoConfirmChipOn(s.state?.proposals, s.hello?.exec_mode));
  if (!active) return null;
  return (
    <button
      type="button"
      className="chip chip-act shrink-0 whitespace-nowrap border-amber/50 bg-amber/10 text-amber"
      data-auto-confirm-chip
      title="Auto-confirm in Paper is on: an AI agent's proposal is confirmed at once, with no one pressing anything. Simulated fills only. Click to open the setting."
      onClick={() => openSetupAt("feeds", "agent-proposals")}
    >
      <span className="h-1.5 w-1.5 rounded-full bg-amber" aria-hidden="true" />
      <span className="fit-long-1">Auto-confirm - Paper</span>
      <span className="fit-short-1">Auto-confirm</span>
    </button>
  );
}
