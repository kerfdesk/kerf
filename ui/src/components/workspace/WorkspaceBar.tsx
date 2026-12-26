// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The controls of the workspace at the top of the work area: the three cockpit modes, the Layouts
// menu and the Add Panel button. On CLASSIC they sit at the end of the main tab bar, as they always
// did; on a free workspace this bar takes the place of the tab bar and says which workspace it is.

import { useEffect } from "react";
import { cockpitPref } from "../../deskPrefs";
import { shownName, workspaceCell } from "../../workspace";
import { panelCount, presetOfWorkspace } from "../../workspaceTree";
import { CockpitSwitch } from "../CockpitSwitch";
import { LayoutsMenu } from "../LayoutsMenu";
import { AddPanelMenu } from "./AddPanelMenu";

/** `compact`: the controls at the end of the main tab bar, which shortens the Add Panel button on a narrow window. */
export function WorkspaceControls(props: { compact?: boolean }) {
  return (
    <>
      {/* the three presets are one control of equal segments, whatever their words */}
      <span className="contents [&>[data-cockpit-switch]]:auto-cols-fr">
        <CockpitSwitch />
      </span>
      <LayoutsMenu />
      <AddPanelMenu compact={props.compact} />
    </>
  );
}

export function WorkspaceBar() {
  const state = workspaceCell.use();
  const { ws, dirty } = state;
  const count = panelCount(ws);
  // a screen that is a built-in workspace by its tree goes by that name, and its mode is lit, whatever the stored name says (none, or lost with a change
  // of a panel's own state): "Custom" is for an arrangement the person made
  const name = shownName(state);
  const mode = presetOfWorkspace(ws);
  const lit = cockpitPref.use();
  // a screen with no stored name has the mode its tree is, lit with it (and none once the person has rearranged it); one a mode or a layout was applied
  // to keeps what that applying lit
  const unnamed = state.name === null;
  useEffect(() => {
    if (unnamed && lit !== (mode ?? "none")) cockpitPref.soft(mode ?? "none");
  }, [unnamed, mode, lit]);
  // "changed" says the stored name's workspace was changed since it was applied: a screen that is only recognised by its tree has no such name
  const changed = dirty && !unnamed;
  return (
    <div className="panel flex shrink-0 items-center gap-3 px-2 py-1" data-workspace-bar>
      <span className="label">Workspace</span>
      <span className="num min-w-0 truncate text-value font-semibold text-fg-strong" data-workspace-name={name ?? ""} data-workspace-mode={mode ?? ""} title={name ? `${name}${changed ? ", changed since it was applied" : ""}` : "your own arrangement: Layouts > Save the current layout keeps it"}>
        {name ?? "Custom"}
        {name && changed && <span className="font-normal text-fg-faint"> · changed</span>}
      </span>
      <span className="num shrink-0 text-read text-fg-faint">
        {count} panel{count === 1 ? "" : "s"}
      </span>
      <span className="min-w-0 flex-1" />
      <div className="flex shrink-0 items-center gap-2">
        <WorkspaceControls />
      </div>
    </div>
  );
}
