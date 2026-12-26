// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The tabs of the classic desk that have no place of their own on the new one (price alerts, the desks of several accounts, the stress test), each in a window
// over the page. What opens one is src/openPanel.ts.

import { tabWindow, type WindowTab } from "../../openPanel";
import { AlertsTab } from "../AlertsTab";
import { DesksPanel } from "../DesksPanel";
import { StressPanel } from "../StressPanel";
import { Modal } from "../ui";

const ABOUT: Record<WindowTab, { title: string; sub: string }> = {
  alerts: { title: "Price alerts", sub: "KERF tells you when a market reaches a price" },
  desks: { title: "Desks", sub: "One per account, and copy trading between them" },
  stress: { title: "Stress test", sub: "What your positions lose if every price moves at once" },
};

export function TabWindow() {
  const tab = tabWindow.use();
  if (!tab) return null;
  return (
    <Modal title={ABOUT[tab].title} sub={ABOUT[tab].sub} label={ABOUT[tab].title} width={960} onClose={() => tabWindow.set(null)} data={{ "tab-window": tab }}>
      <div className="-mx-1 min-h-[320px]">
        {tab === "alerts" && <AlertsTab />}
        {tab === "desks" && <DesksPanel />}
        {tab === "stress" && <StressPanel />}
      </div>
    </Modal>
  );
}
