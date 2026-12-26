// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The "+ Add Panel" button next to the layouts control: a menu of the fifteen kinds of panel, a mark on
// the ones that are open. A kind that may be open once and is open is shown where it is; the chart can
// be opened up to four times. On CLASSIC, the fixed page, a panel turns the page into a free workspace
// of its content as panels, with the one asked for added.

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { cx } from "../../format";
import { modesShell } from "../../deskShell";
import { panelHintFor, panelKindsFor, useLabs } from "../../labs";
import { addPanel, PANEL_KINDS, workspaceCell } from "../../workspace";
import { isClassic, MAX_CHART_PANELS, maxOpen, PANEL_HINTS, panelName, panelsOfKind } from "../../workspaceTree";
import { MENU_ITEM, MENU_PANEL, menuKey } from "./menuKit";

function Menu(props: { anchor: HTMLElement | null; onClose: () => void }) {
  const { ws } = workspaceCell.use();
  const labs = useLabs();
  const root = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState<{ top: number; right: number } | null>(null);
  const classic = isClassic(ws);
  const { anchor, onClose } = props;

  useLayoutEffect(() => {
    const box = anchor?.getBoundingClientRect();
    if (box) setAt({ top: box.bottom + 4, right: Math.max(8, window.innerWidth - box.right) });
  }, [anchor]);
  useEffect(() => {
    if (at) root.current?.querySelector<HTMLElement>("[data-add-kind]")?.focus();
  }, [at]);
  // gone, however it was closed: the keyboard goes back to the button that opened it, unless it went somewhere else
  useEffect(
    () => () => {
      const now = document.activeElement;
      if (anchor?.isConnected && (!now || now === document.body)) anchor.focus({ preventScroll: true });
    },
    [anchor],
  );
  useEffect(() => {
    const outside = (event: MouseEvent) => {
      const target = event.target as Node;
      if (!root.current?.contains(target) && !anchor?.contains(target)) onClose();
    };
    // Esc closes it wherever the keyboard is
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || document.querySelector('[aria-modal="true"]')) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    window.addEventListener("mousedown", outside);
    window.addEventListener("keydown", key, true);
    window.addEventListener("resize", onClose);
    return () => {
      window.removeEventListener("mousedown", outside);
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("resize", onClose);
    };
  }, [anchor, onClose]);

  if (!at) return null;
  return createPortal(
    <div
      ref={root}
      data-overlay
      data-add-panel-menu
      role="menu"
      aria-label="Add panel"
      className={cx("pop-in fixed z-[55] w-[340px] max-w-[calc(100vw-16px)] overflow-y-auto py-1", MENU_PANEL)}
      style={{ top: at.top, right: at.right, maxHeight: `calc(100vh - ${Math.round(at.top) + 12}px)` }}
      onKeyDown={(event) => menuKey(root.current, event)}
    >
      {panelKindsFor(PANEL_KINDS, labs).map((kind) => {
        const open = panelsOfKind(ws, kind).length;
        const full = open >= maxOpen(kind);
        const title = panelName(kind, labs, modesShell());
        const hint = panelHintFor(kind, PANEL_HINTS[kind], labs);
        // the same words on the row and on its hint, which the row's width can cut: hovering the cut part says the whole of it
        const tip = `${title}: ${hint}${open > 0 ? (full ? ". Open: shows it." : `. ${open} open of ${MAX_CHART_PANELS}: adds another.`) : "."}`;
        return (
          <button
            key={kind}
            type="button"
            role="menuitem"
            data-add-kind={kind}
            data-open={open > 0 ? open : undefined}
            title={tip}
            className={cx(MENU_ITEM, "items-baseline gap-2")}
            onClick={() => {
              onClose();
              addPanel(kind);
            }}
          >
            <span className={cx("w-3 shrink-0 text-center", open > 0 ? "text-accent" : "text-ink-500")} aria-hidden="true">
              {open > 0 ? "✓" : "+"}
            </span>
            <span className="shrink-0 font-semibold text-fg-strong">{title}</span>
            {kind === "chart" && open > 0 && <span className="num shrink-0 text-read text-fg-dim">{open}/{MAX_CHART_PANELS}</span>}
            <span className="min-w-0 truncate text-read text-fg-faint" title={tip}>
              {hint}
            </span>
          </button>
        );
      })}
      {classic && <div className="border-t border-line px-3 py-1.5 text-read text-fg-dim">CLASSIC is the fixed page. A panel added here turns it into a free workspace: the page's content as panels, and the new one with them.</div>}
    </div>,
    document.body,
  );
}

/** `compact`: a narrow tab bar has no room for the whole name on its button. */
export function AddPanelMenu(props: { compact?: boolean }) {
  const [open, setOpen] = useState(false);
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  return (
    <>
      <button
        ref={setAnchor}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        data-add-panel
        className={cx("btn btn-sm btn-ghost shrink-0 whitespace-nowrap px-2 text-read", open && "btn-strong")}
        aria-label="Add panel"
        title="Add panel: open a panel of the workspace (a panel that is open is shown where it is)"
        onClick={() => setOpen((was) => !was)}
      >
        {props.compact ? (
          <>
            <span className="max-[1400px]:hidden">+ Add panel</span>
            <span className="hidden max-[1400px]:inline">+ Panel</span>
          </>
        ) : (
          <>
            <span aria-hidden="true" className="text-fg-faint">
              +
            </span>
            Add panel
          </>
        )}
      </button>
      {open && <Menu anchor={anchor} onClose={() => setOpen(false)} />}
    </>
  );
}
