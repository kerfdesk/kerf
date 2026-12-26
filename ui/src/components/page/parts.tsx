// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// What a page of REVIEW and AUTOMATION is built of (v1.3.1, one design for every screen; the rules are in design-130/DESIGN.md): the panel with the
// desk's own head, the strip of figures, a state, a notice and an empty place; the lines that fold are fold.tsx, the row of pages tabs.tsx, a button with a menu MenuButton.tsx. The look is page.css; every colour is a token of the theme.

import { createContext, useContext, type ReactNode } from "react";
import { cx } from "../../format";
import { inkClass, type Ink } from "../kit";
import { Arrow } from "../Rows";
import { PanelHead } from "../workspace/PanelHead";
import "./page.css";

/** True inside a page of AUTOMATION (automation/frame.tsx): a panel that also stands in a window of the desk (the script editor, the backtest, the basket)
 *  lays itself out in the page's panels here, and keeps its own compact layout there. */
export const OnPage = createContext(false);
export const useOnPage = () => useContext(OnPage);

type Data = Record<`data-${string}`, string | number | undefined>;

/** A panel of a page: the head of 36 px (its name, a few pale words, what acts on it at the right) and its body. */
export function PagePanel(props: {
  title: string;
  /** pale words after the name; cut with a tooltip when the head is narrow */
  sub?: ReactNode;
  /** controls that stand right after the name (a filter, a switch of views) */
  tools?: ReactNode;
  /** what acts on the panel, at the right end of the head */
  right?: ReactNode;
  children?: ReactNode;
  /** the body has no padding: a table or an editor runs to the edges */
  flush?: boolean;
  className?: string;
  bodyClass?: string;
  as?: "section" | "aside";
  data?: Data;
}) {
  const Tag = props.as ?? "section";
  return (
    <Tag className={cx("pg-panel", props.className)} aria-label={props.title} {...props.data}>
      <PanelHead title={props.title} help={props.right && <span className="flex items-center gap-2">{props.right}</span>}>
        {props.sub && (
          <span className="min-w-0 truncate text-read text-fg-faint" title={typeof props.sub === "string" ? props.sub : undefined}>
            {props.sub}
          </span>
        )}
        {props.tools}
      </PanelHead>
      <div className={cx("pg-body bv-scroll", props.flush && "pg-flush", props.bodyClass)}>{props.children}</div>
    </Tag>
  );
}

export interface Figure {
  id: string;
  label: string;
  value: ReactNode;
  note?: ReactNode;
  ink?: Ink;
  title?: string;
  data?: Data;
  /** the part is a button: what it opens */
  onOpen?: () => void;
}

/** The figures of a page, four at most, each named in plain words: one panel, a part for each, divided by a line. A part that opens something is a button with an arrow after its name. */
export function Figures(props: { items: readonly Figure[]; label: string; data?: Data }) {
  return (
    <section className="pg-panel pg-sum" aria-label={props.label} {...props.data}>
      {props.items.map((item) => {
        const inside = (
          <>
            <span className="flex min-w-0 items-center gap-1.5 text-read text-fg-faint" title={item.onOpen ? undefined : item.label}>
              <span className="truncate">{item.label}</span>
              {item.onOpen && (
                <span className="shrink-0" aria-hidden>
                  <Arrow size={10} className="-rotate-90" />
                </span>
              )}
            </span>
            <span className={cx("mono pg-fig block truncate", inkClass(item.ink))}>{item.value}</span>
            {item.note && (
              <span className="block truncate text-read text-fg-faint" title={!item.onOpen && typeof item.note === "string" ? item.note : undefined}>
                {item.note}
              </span>
            )}
          </>
        );
        return item.onOpen ? (
          <button key={item.id} type="button" aria-haspopup="dialog" title={item.title} onClick={item.onOpen} className="pg-sum-open" data-plain-press="a part of the strip of figures, the arrow after its name is drawn" data-kit-tile={item.id} {...item.data}>
            {inside}
          </button>
        ) : (
          <div key={item.id} title={item.title} data-kit-tile={item.id} {...item.data}>
            {inside}
          </div>
        );
      })}
    </section>
  );
}

/** How a thing stands: a dot and a word. `live` is lime, `ok` green, `wait` amber, `bad` red, `off` grey. */
export function State(props: { tone?: "live" | "ok" | "wait" | "bad" | "off"; children: ReactNode; title?: string; data?: Data }) {
  return (
    <span className="pg-state" data-tone={props.tone ?? "off"} title={props.title} {...props.data}>
      {props.children}
    </span>
  );
}

/** A warning (`warn`), a failure (`bad`) or a finding (`good`): a sign, ordinary words, a thin frame. */
export function Notice(props: { tone?: "warn" | "bad" | "good"; children: ReactNode; className?: string; role?: string; title?: string; data?: Data }) {
  return (
    <div className={cx("pg-notice", props.className)} data-tone={props.tone ?? "warn"} role={props.role} title={props.title} {...props.data}>
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        {props.tone === "good" ? (
          <>
            <circle cx="8" cy="8" r="6.3" />
            <path d="M8 4.6v4M8 11.2v.1" />
          </>
        ) : (
          <path d="M8 2.2 14.4 13.4H1.6zM8 6.6v3.2M8 11.6v.1" />
        )}
      </svg>
      <div className="min-w-0 flex-1">{props.children}</div>
    </div>
  );
}

/** An empty place: what is not here yet, one sentence on what will be, and the one thing to press. */
export function Empty(props: { title: string; children?: ReactNode; action?: ReactNode; data?: string }) {
  return (
    <div className="pg-empty" data-kit-empty={props.data ?? ""}>
      <div className="pg-cut" aria-hidden="true">
        <svg viewBox="0 0 200 184">
          <path d="M80.5 0h35.2L35.2 184H0zM164.8 0H200l-80.5 184H84.3z" />
        </svg>
      </div>
      <div className="text-value font-semibold text-fg">{props.title}</div>
      {props.children && <div className="whitespace-normal text-read text-fg-faint">{props.children}</div>}
      {props.action && <div className="mt-2 flex flex-wrap gap-2">{props.action}</div>}
    </div>
  );
}
