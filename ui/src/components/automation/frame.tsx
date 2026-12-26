// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The frame of the AUTOMATION mode on the Night layout (owner 19.12, v130/design/automation-rules, automation-agent-mcp): the row of pages
// with the count of what is in each (the rules, what waits for you), and at its right edge what acts on the page shown (the rules' counts and
// Pause all rules, or the line "an agent proposes, you confirm"); then the page's body. A page puts its part of the bar there with <BarRight>.

import {
  createContext,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import {
  AUTOMATION_PAGES,
  type AutomationPage as PageId,
} from "../../deskShell";
import { cx } from "../../format";
import { helpOfPage } from "../../helpCards";
import { usePendingCount } from "../../proposalsStore";
import { ensureRules, useStore } from "../../store";
import { HelpDot } from "../HelpDot";
import { PanelBoundary } from "../PanelBoundary";
import { TabLabel } from "../TabLabel";
import { OnPage } from "../page/parts";

const Slot = createContext<HTMLElement | null>(null);

/** What a page puts at the right edge of the row of pages. */
export function BarRight(props: { children: ReactNode }) {
  const slot = useContext(Slot);
  return slot ? createPortal(props.children, slot) : null;
}

function Count(props: { children: ReactNode; lime?: boolean }) {
  return (
    <span
      className={cx(
        "mono ml-1.5 text-read font-normal",
        props.lime ? "bv-ink-lime" : "bv-ink-dim",
      )}
      data-desk-page-count
    >
      {props.children}
    </span>
  );
}

export function AutomationFrame(props: {
  page: PageId;
  onChange: (id: PageId) => void;
  children: ReactNode;
}) {
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  // the count on the Rules tab is known before that page is opened
  useEffect(() => ensureRules(), []);
  const rules = useStore((s) => s.rules?.rules.length ?? 0);
  const waiting = usePendingCount();
  return (
    <Slot.Provider value={slot}>
      <main
        className="flex min-h-0 min-w-0 flex-1 flex-col"
        data-desk-automation={props.page}
      >
        <div
          className="bv desk-pages-row h-[44px] shrink-0"
          data-desk-pages-bar
        >
          <div className="pg-bar box-border flex h-full w-full items-center gap-3 whitespace-nowrap">
          <div
            role="tablist"
            aria-label="Automation"
            className="flex items-stretch gap-0 self-stretch"
            data-desk-pages
          >
            {AUTOMATION_PAGES.map((page) => (
              <button
                key={page.id}
                type="button"
                role="tab"
                aria-selected={props.page === page.id}
                data-desk-page={page.id}
                title={page.what}
                className={cx(
                  "bv-tab bv-page-tab whitespace-nowrap py-0",
                  props.page === page.id && "font-semibold",
                )}
                onClick={() => props.onChange(page.id)}
              >
                <TabLabel text={page.label} />
                {page.id === "rules" && rules > 0 && <Count>{rules}</Count>}
                {page.labs && (
                  <span
                    className="ml-1.5 text-read font-normal text-fg-faint"
                    title="A Labs page: it is newer than the rest of the desk and may still change"
                    data-desk-page-labs
                  >
                    Labs
                  </span>
                )}
                {page.id === "agent" && waiting > 0 && (
                  <Count lime>{waiting}</Count>
                )}
              </button>
            ))}
          </div>
          <span className="flex-1" />
          <div
            ref={setSlot}
            className="flex min-w-0 items-center gap-3"
            data-desk-pages-right
          />
          <HelpDot id={helpOfPage("automation", props.page)} />
          </div>
        </div>
        {props.children}
      </main>
    </Slot.Provider>
  );
}

/** The pages that are as high as the window: what is long scrolls inside its own panel. The AI assistant is taller and scrolls whole; Strategies has its own rule in page.css. */
const FIT = new Set(["Rules", "Basket"]);

/** The body of a page: its panels on the canvas, 6 px around and between them, as wide as the window (page/page.css), as in Review. */
export function Body(props: {
  name: string;
  children: ReactNode;
  night?: boolean;
  scroll?: boolean;
  sheet?: boolean;
}) {
  return (
    <div
      className="bv bv-scroll min-h-0 flex-1 overflow-auto"
      data-desk-page-body
    >
      <PanelBoundary key={props.name} name={props.name}>
        <div
          className={cx("pg", FIT.has(props.name) && "pg-fit")}
        >
          <OnPage.Provider value={true}>{props.children}</OnPage.Provider>
        </div>
      </PanelBoundary>
    </div>
  );
}
