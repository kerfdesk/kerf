// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// REVIEW and AUTOMATION of the v1.3 desk: each is a row of pages under the bar and one page at a time, on the whole window. REVIEW has four
// pages (Cost, Journal, Analytics, Replay Lab; src/components/review/); AUTOMATION has four
// (Rules, Strategies, AI assistant, Basket; src/components/automation/).

import { useState } from "react";
import { REVIEW_PAGES, saveDesk, useDesk, type AutomationPage as AutomationId, type ReviewPage as ReviewId } from "../../deskShell";
import { helpOfPage } from "../../helpCards";
import { BasketPanel } from "../BasketPanel";
import { PanelBoundary } from "../PanelBoundary";
import { AgentPage } from "../automation/AgentPage";
import { AutomationFrame, Body } from "../automation/frame";
import { RulesPage } from "../automation/RulesPage";
import { StrategiesPage } from "../automation/StrategiesPage";
import { AnalyticsPage } from "../review/AnalyticsPage";
import { CostPage } from "../review/CostPage";
import { JournalPage } from "../review/JournalPage";
import { ReplayLabDesk } from "../review/ReplayLabDesk";
import { PageTabs } from "../page/tabs";
import { ReviewSlot } from "../review/parts";

export function ReviewPage() {
  const desk = useDesk();
  const page = desk.review;
  const set = (id: ReviewId) => saveDesk({ review: id });
  // the element at the right of the bar of pages: the open page puts its range and its file buttons there
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  return (
    <main className="flex min-h-0 min-w-0 flex-1 flex-col" data-desk-review={page}>
      <PageTabs label="Review" pages={REVIEW_PAGES} value={page} onChange={set} slot={setSlot} help={helpOfPage("review", page)} />
      <ReviewSlot value={slot}>
        <PanelBoundary key={page} name={REVIEW_PAGES.find((p) => p.id === page)?.label ?? "Review"}>
          {page === "cost" && <CostPage />}
          {page === "journal" && <JournalPage />}
          {page === "analytics" && <AnalyticsPage />}
          {page === "replay" && <ReplayLabDesk />}
        </PanelBoundary>
      </ReviewSlot>
    </main>
  );
}

export function AutomationPage() {
  const desk = useDesk();
  const page = desk.automation;
  const set = (id: AutomationId) => saveDesk({ automation: id });
  return (
    <AutomationFrame page={page} onChange={set}>
      {page === "script" && (
        <Body name="Strategies">
          <StrategiesPage />
        </Body>
      )}
      {page === "rules" && (
        <Body name="Rules" night>
          <RulesPage />
        </Body>
      )}
      {page === "agent" && (
        <Body name="AI assistant" night>
          <AgentPage />
        </Body>
      )}
      {page === "basket" && (
        <Body name="Basket" sheet>
          <BasketPanel />
        </Body>
      )}
    </AutomationFrame>
  );}
