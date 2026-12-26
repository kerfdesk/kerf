// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The row of the pages of a mode (REVIEW, AUTOMATION): the pages as tabs at the left, at the right what acts on the page that is open and its "?".

import type { ReactNode } from "react";
import type { HelpId } from "../../helpCards";
import { HelpDot } from "../HelpDot";
import { TabLabel } from "../TabLabel";
import "./page.css";

export interface PageTab<T extends string> {
  id: T;
  label: string;
  /** what the page is for: the tooltip */
  what: string;
  /** after the name: how many (rules, proposals that wait), or a pale word (Labs) */
  after?: ReactNode;
}

export function PageTabs<T extends string>(props: {
  label: string;
  pages: readonly PageTab<T>[];
  value: T;
  onChange: (id: T) => void;
  /** the element at the right: a page draws its controls into it */
  slot: (element: HTMLElement | null) => void;
  help?: HelpId;
}) {
  return (
    <div className="bv desk-pages-row h-[44px] shrink-0" data-desk-pages data-desk-pages-bar>
      <div className="pg-bar box-border flex h-full w-full items-stretch gap-3 whitespace-nowrap">
        <div role="tablist" aria-label={props.label} className="flex items-stretch gap-0">
          {props.pages.map((page) => (
            <button key={page.id} type="button" role="tab" aria-selected={props.value === page.id} data-desk-page={page.id} title={page.what} className="bv-tab bv-page-tab whitespace-nowrap py-0 aria-selected:font-semibold" onClick={() => props.onChange(page.id)}>
              <TabLabel text={page.label} />
              {page.after}
            </button>
          ))}
        </div>
        <div ref={props.slot} className="ml-auto flex min-w-0 items-center gap-2" data-desk-pages-right data-review-slot />
        {props.help && <HelpDot id={props.help} />}
      </div>
    </div>
  );
}
