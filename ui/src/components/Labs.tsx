// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The parts of the page that speak for the Experimental / Labs switch (src/labs.ts): the strip that says a hidden module still has
// something running (with the one click that shows the modules), the placeholder a Labs panel of a saved layout shows while the switch
// is off, and the small `Labs` tag. Nothing here hides anything: what is hidden is decided where it is drawn.

import { useEffect, useMemo } from "react";
import { useDesk } from "../deskShell";
import { setupRequest } from "../deskActions";
import { LABS_NAME, LABS_PLACEHOLDER, labsRunning, labsRunningText, setLabs, useLabs } from "../labs";
import { strategiesCell } from "../scriptStore";
import { ensureRules, useStore } from "../store";
import { openSetupOn } from "../setupTab";
import { parsePop } from "../popout";

/** A small outlined `Labs` tag: the mark of something that belongs to a Labs module. */
export function LabsTag(props: { title?: string; className?: string }) {
  return (
    <span className={`chip shrink-0 normal-case tracking-normal border-line text-fg-dim ${props.className ?? ""}`} title={props.title ?? `A ${LABS_NAME} module`} data-labs-tag>
      Labs
    </span>
  );
}

/**
 * A hidden Labs module that still holds something running - an open pair or carry, a script strategy, an armed news rule - is said here,
 * under the header, with a button that shows the modules. Absent while the switch is on or nothing runs.
 */
export function LabsNotice() {
  const labs = useLabs();
  const pairs = useStore((s) => s.state?.pairs);
  const rules = useStore((s) => s.rules?.rules);
  // a strategy is not hidden on the new desk: its page (Automation, Strategies) is there whatever the switch says
  const modes = useDesk().shell === "modes";
  const all = strategiesCell.use().items;
  const strategies = useMemo(() => (modes ? [] : all), [modes, all]);
  // the rules are asked for once (the core pushes them, but a page that opened before the first push has none)
  useEffect(() => {
    if (!labs) ensureRules();
  }, [labs]);
  const running = useMemo(() => labsRunning({ pairs, strategies, rules }), [pairs, strategies, rules]);
  if (labs || running.length === 0) return null;
  return (
    <div className="banner-warn" role="status" data-labs-notice data-labs-running={running.map((item) => item.module).join(",")}>
      <LabsTag />
      <span className="min-w-0" data-labs-notice-text>
        {labsRunningText(running)}
      </span>
      <button type="button" className="btn btn-sm btn-amber" data-labs-show title={`Switch ${LABS_NAME} on: the hidden tabs and panels come back at once`} onClick={() => setLabs(true)}>
        Show Labs modules
      </button>
    </div>
  );
}

/** What a Labs panel of a saved workspace shows while the switch is off: one sentence and the button that turns it on. */
export function LabsPlaceholder(props: { name: string }) {
  // a pop-out window has no Setup: there the switch is the one button (the choice reaches the desk window at once)
  const popout = parsePop(location.search) !== null;
  return (
    <div className="empty-state gap-2" data-labs-placeholder={props.name}>
      <span className="empty-title">
        <span>{props.name}</span> <LabsTag />
      </span>
      <span className="empty-hint" data-labs-placeholder-text>
        {LABS_PLACEHOLDER}
      </span>
      <span className="mt-1 flex flex-wrap items-center justify-center gap-2">
        <button type="button" className="btn btn-strong" data-labs-enable title={`Switch ${LABS_NAME} on`} onClick={() => setLabs(true)}>
          Turn on Labs modules
        </button>
        {!popout && (
          <button
            type="button"
            className="btn"
            data-labs-open-setup
            title="Open Setup on the Workspace tab, at the switch"
            onClick={() => {
              openSetupOn("workspace", "labs");
              setupRequest.set(setupRequest.get() + 1);
            }}
          >
            Open Setup
          </button>
        )}
      </span>
    </div>
  );
}
