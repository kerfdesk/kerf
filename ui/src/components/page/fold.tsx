// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// What a page folds (v1.3.1, "simple"): a page answers one question with a few figures and one main panel, and the rest waits in lines. A line has the
// name, one phrase with the result ("dearest 14:00 UTC, 6.2 bps", a real figure whenever there is one) and Show. Whether it is open is remembered on
// this computer under its id; `openFold` opens one from elsewhere (an old link, a command of the palette).

import { useSyncExternalStore, type ReactNode } from "react";
import { cx } from "../../format";
import { Arrow } from "../Rows";

type Data = Record<`data-${string}`, string | number | undefined>;

const KEY = "kerf.open.";
const listeners = new Set<() => void>();
/** what was chosen while the storage takes nothing (a private window): it holds until the page is left */
const here = new Map<string, boolean>();

function read(id: string): boolean | null {
  try {
    const saved = localStorage.getItem(KEY + id);
    if (saved !== null) return saved === "1";
  } catch {
    // no storage: the choice of this page
  }
  return here.get(id) ?? null;
}

/** Opens (or folds) a line by its id, whether its page is on screen or not. */
export function openFold(id: string, open = true): void {
  here.set(id, open);
  try {
    localStorage.setItem(KEY + id, open ? "1" : "0");
  } catch {
    // it holds for this page
  }
  listeners.forEach((listener) => listener());
}

function useFold(id: string, start: boolean): boolean {
  const saved = useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => read(id),
  );
  return saved ?? start;
}

function FoldHead(props: { id: string; title: string; summary?: ReactNode; open: boolean; className: string }) {
  return (
    <button
      type="button"
      className={props.className}
      aria-expanded={props.open}
      aria-controls={`fold-${props.id}`}
      onClick={() => openFold(props.id, !props.open)}
      title={typeof props.summary === "string" ? `${props.title}: ${props.summary}` : undefined}
      data-plain-press="the line is the button, Show at its right is drawn"
      data-fold-toggle={props.id}
    >
      <Arrow open={props.open} size={12} className="text-fg-faint" />
      <span className="shrink-0 font-semibold text-fg">{props.title}</span>
      <span className="min-w-0 flex-1 truncate text-read text-fg-faint" data-fold-summary>
        {props.summary}
      </span>
      <span className="btn shrink-0">{props.open ? "Hide" : "Show"}</span>
    </button>
  );
}

/** A panel that folds into a line. `start`: open until the person says otherwise (the first one of a page). */
export function Fold(props: {
  id: string;
  title: string;
  /** the result in one phrase, with a real figure when there is one */
  summary?: ReactNode;
  start?: boolean;
  children: ReactNode;
  /** the body has no padding: a table runs to the edges */
  flush?: boolean;
  className?: string;
  bodyClass?: string;
  data?: Data;
}) {
  const open = useFold(props.id, props.start === true);
  return (
    <section className={cx("pg-panel pg-fold", props.className)} aria-label={props.title} data-fold={props.id} data-fold-open={open ? "1" : "0"} {...props.data}>
      <FoldHead id={props.id} title={props.title} summary={props.summary} open={open} className="pg-fold-hd" />
      {open && (
        <div id={`fold-${props.id}`} className={cx("pg-body pg-fold-body bv-scroll", props.flush && "pg-flush", props.bodyClass)}>
          {props.children}
        </div>
      )}
    </section>
  );
}

/** The settings few people change, inside a panel: folded, the line lists what they are set to now. */
export function MoreSettings(props: {
  id: string;
  title?: string;
  /** each setting with its value now, in words: "Latency 100 ms" */
  now: readonly string[];
  children: ReactNode;
  data?: Data;
}) {
  const open = useFold(props.id, false);
  return (
    <div className="pg-more" data-fold={props.id} data-fold-open={open ? "1" : "0"} {...props.data}>
      <FoldHead id={props.id} title={props.title ?? "More settings"} summary={props.now.join(" · ")} open={open} className="pg-more-hd" />
      {open && (
        <div id={`fold-${props.id}`} className="pg-more-body">
          {props.children}
        </div>
      )}
    </div>
  );
}
