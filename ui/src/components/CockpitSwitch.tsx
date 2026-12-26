// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The three-way switch of the cockpit modes (CLEAN, SCALPER, ORDERFLOW) next to Layouts in the main tab
// bar. A mode is a built-in workspace of panels the desk puts over yours: the active segment again goes
// back to the layout you had. See src/cockpit.ts and src/workspaceTree.ts.

import { MODES } from "../cockpit";
import { cockpitPref } from "../deskPrefs";
import { cx } from "../format";
import { clickMode } from "../layoutStore";

export function CockpitSwitch() {
  const mode = cockpitPref.use();
  return (
    <span className="seg-group seg-group-sm shrink-0 grid-flow-col" role="group" aria-label="Cockpit mode" data-cockpit-switch data-cockpit={mode}>
      {MODES.map((spec) => (
        <button
          key={spec.id}
          type="button"
          aria-pressed={mode === spec.id}
          data-cockpit-mode={spec.id}
          className={cx("seg px-1.5", mode === spec.id && "seg-on")}
          title={mode === spec.id ? `${spec.label}: ${spec.hint} Click again to go back to your own layout.` : `${spec.label}: ${spec.hint} Your layout comes back when you leave the mode.`}
          onClick={() => clickMode(spec.id)}
        >
          {spec.label}
        </button>
      ))}
    </span>
  );
}
