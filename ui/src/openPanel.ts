// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Where a name of the bottom panel leads (v1.3.1). The classic desk has a tab for each; on the new desk a tab may be a page of Review or Automation, a tab of the
// strip under the chart, or nothing of its own: then it opens in a window over the page (tabWindow, drawn by desk/TabWindow.tsx). The palette, the chips
// and the notices all come here, so no name of a panel is pressed and answers with nothing.

import { openFold } from "./components/page/fold";
import { automationPageOf, currentDesk, deskDrawer, enterDeskMode, saveDesk, type ReviewPage } from "./deskShell";
import { createCell, setBottomTab, type BottomTab } from "./prefs";
import { setTab, type Tab } from "./store";
import { setStripFolded } from "./stripFold";
import { addPanel } from "./workspace";
import { kindForMainTab } from "./workspaceTree";

/** The tabs of the classic desk that have no place on the new one. */
export type WindowTab = "alerts" | "desks" | "stress";
export const tabWindow = createCell<WindowTab | null>(null);

/** The fold of the AI assistant that holds what the page MCP & API was. */
export const DEVELOPERS_FOLD = "ai-dev";
/** The fold of Strategies with what the desk runs. */
export const RUNNING_FOLD = "script-running";

/** A page of Automation, by its name or by one it had before (`backtest`, `mcp`). */
export function openAutomation(id: string): void {
  if (id === "mcp") openFold(DEVELOPERS_FOLD);
  enterDeskMode("automation");
  saveDesk({ automation: automationPageOf(id) });
}

/** A page of Review by its name; a name Review does not have opens its first page (`saveDesk` keeps only a page that exists). */
export function openReview(id: string): void {
  enterDeskMode("review");
  saveDesk({ review: id as ReviewPage });
}

export function openBottomTab(tab: BottomTab): void {
  if (currentDesk().shell !== "modes") {
    setBottomTab(tab);
    return;
  }
  switch (tab) {
    case "analytics":
      enterDeskMode("review");
      saveDesk({ review: "analytics" });
      return;
    case "scripts":
      openAutomation("script");
      return;
    case "rules":
    case "basket":
      openAutomation(tab);
      return;
    case "proposals":
      openAutomation("agent");
      return;
    case "news":
      deskDrawer.set("news");
      return;
    case "alerts":
    case "desks":
    case "stress":
      tabWindow.set(tab);
      return;
    default:
      enterDeskMode("trading");
      setStripFolded(false);
      setBottomTab(tab);
      addPanel("positions");
  }
}

/** A main tab of the classic desk; on the new one its panel, on Trading. */
export function openMainTab(tab: Tab): void {
  if (currentDesk().shell === "modes") {
    enterDeskMode("trading");
    const kind = kindForMainTab(tab);
    if (kind) addPanel(kind);
  }
  setTab(tab);
}
