// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// What the menus of the chart and of the workspace bar (Indicators, Draw, the timeframes, Layouts, Add panel) share: one surface, one
// row, one focus ring, one caret, and the keys of a menu (the arrows move, Home and End jump, Enter picks, Esc closes). A menu
// is a stand-alone list over the page: this file only says how it looks and how the keys move inside it.

import type { ReactNode } from "react";
import { useOpenFocus } from "../popFocus";

/** The surface of a menu: elevated, the stronger border, the radius of a control, a shadow that lifts it off the card behind it. */
export const MENU_PANEL = "rounded-ctl border border-line-strong bg-elevated shadow-[0_12px_32px_rgba(var(--k-shadow),0.55)]";

/** A row of a menu: level 1 text, a lighter surface on hover and a clear accent ring for the keyboard. Its alignment is the caller's. */
export const MENU_ITEM = "target-sm flex w-full px-3 py-1 text-left text-read text-fg hover:bg-ink-700 focus-visible:bg-ink-700 focus-visible:-outline-offset-2 aria-disabled:cursor-not-allowed aria-disabled:text-fg-faint aria-disabled:hover:bg-transparent";

/** A row of a menu with a mark or a glyph before its name. */
export const MENU_ROW = `${MENU_ITEM} items-center gap-2`;

/** A caption of a group of rows. */
export const MENU_CAPTION = "label px-3 pb-0.5 pt-1.5";

const ITEMS = '[role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], [data-menu-item]';

/** The rows of a menu that can take the keyboard now: in view, and not disabled. */
export function menuItemsOf(root: HTMLElement | null): HTMLElement[] {
  return [...(root?.querySelectorAll<HTMLElement>(ITEMS) ?? [])].filter((item) => item.getAttribute("aria-disabled") !== "true" && !(item as HTMLButtonElement).disabled && item.offsetParent !== null);
}

/**
 * The keys of a menu. The arrows move the focus from row to row (round the ends), Home and End go to the first and the last row;
 * a press on a row (Enter or Space) is the button's own. Returns whether the key was one of these.
 */
export function menuKey(root: HTMLElement | null, event: { key: string; target?: EventTarget | null; preventDefault(): void }): boolean {
  const items = menuItemsOf(root);
  if (items.length === 0) return false;
  const at = items.indexOf(document.activeElement as HTMLElement);
  // a field in the menu keeps Home and End for its own text
  const typing = event.target instanceof HTMLElement && event.target.closest("input, textarea, select") !== null;
  let next = -1;
  if (event.key === "ArrowDown") next = at < 0 ? 0 : (at + 1) % items.length;
  else if (event.key === "ArrowUp") next = at < 0 ? items.length - 1 : (at - 1 + items.length) % items.length;
  else if (event.key === "Home" && !typing) next = 0;
  else if (event.key === "End" && !typing) next = items.length - 1;
  if (next < 0) return false;
  event.preventDefault();
  items[next].focus({ preventScroll: false });
  return true;
}

/** Puts the keyboard on the first row of a menu when it opens (and gives it back to `anchor` when it closes: popFocus.ts). */
export function useMenuFocus(root: HTMLElement | null, anchor: HTMLElement | null) {
  useOpenFocus(root !== null, root, anchor, { first: (menu) => menuItemsOf(menu)[0] });
}

/** The caret of a menu button: a drawn triangle, so the button's text is its name alone. */
export function Caret(props: { className?: string }) {
  return (
    <svg width="8" height="8" viewBox="0 0 8 8" aria-hidden="true" className={props.className ?? "shrink-0 text-fg-faint"} fill="currentColor">
      <path d="M1 2.5h6L4 6z" />
    </svg>
  );
}

// ---- v1.3.1: what is pressed is seen (owner 23.12). The menus of the desk (Panels, Layout) are built of the shared parts of the look
// (src/index.css: `.menu-card`, `.grp-hd`, `.grp`, `.grp-row`, `.ico`, `.tile`, `.btn`, `.kbd`, `.tag-on`, `.grp-on`): groups with a bold name
// and a line to the right; a row in a common frame with a 28 px picture, its name, a grey line under it and its control at the right (a
// switch, "+", "Use", "Put back", a key); a button is a surface with a border, never bare text. These are the names the two menus use. ----

/** The surface of such a menu. */
export const KIT_MENU = "menu-card";

/** A button: a surface with a border. */
export const KIT_BTN = "btn shrink-0 cursor-pointer whitespace-nowrap focus-visible:-outline-offset-2";

/** The common frame of a group's rows; each row but the first has a line over it. */
export const KIT_BOX = "grp";
export const KIT_ROW = "grp-row";
/** A choice that stands alone (a tile of a panel to add, a card of a layout). */
export const KIT_TILE = "tile";

/** The name of a group: bold, with a grey word after it and a line to the right. Groups stand 20 px apart. */
export function KitGroup(props: { title: string; hint?: string; first?: boolean; children: ReactNode; data?: string }) {
  return (
    <section className={props.first ? undefined : "mt-5"} data-kit-group={props.data ?? props.title}>
      <div className="grp-hd grp-hd-lg">
        <span className="shrink-0" data-kit-title>
          {props.title}
        </span>
        {props.hint && <small>{props.hint}</small>}
      </div>
      {props.children}
    </section>
  );
}

/** The picture of a row: 28 px, pale when what it stands for is off. */
export function KitIcon(props: { children: ReactNode; pale?: boolean }) {
  return (
    <span aria-hidden="true" className={props.pale ? "ico ico-off" : "ico"}>
      {props.children}
    </span>
  );
}

/** The track and knob of a switch (the app's own: `sw-on` is the green of "on", the size is the one of Setup's switch). The button around it carries the role and the press. */
export function KitTrack(props: { on: boolean }) {
  return (
    <span aria-hidden="true" className={`flex h-[18px] w-8 shrink-0 items-center rounded-full border px-0.5 motion-safe:transition-colors ${props.on ? "sw-on justify-end" : "sw-off justify-start"}`}>
      <span className={`h-3 w-3 rounded-full ${props.on ? "sw-knob-on" : "sw-knob-off"}`} />
    </span>
  );
}
