// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The menus of TRADING (Indicators, Draw, the layers, Tools): what can be pressed looks like it, and what is on is seen without reading (v1.3.1).
// A group has a bold name with a line to its right; a row stands in a frame with its sign, its name, a few words in grey and its switch; a tile is
// the same for a tool that is picked. Off: a pale sign and an empty switch. The surfaces, frames and lines are the shared classes of index.css
// (.menu-card, .grp-hd, .grp, .grp-row, .ico, .tile), the same as in Setup and the dialogs; a row here is a step lower, a menu of the chart is long.

import type { ReactNode } from "react";
import { cx } from "../../format";
import { ToolSign, type SignId } from "./signs";

/** The box of a menu: a step darker than the rows in it. */
export const MENU_BOX = "menu-card";

/** A group of a menu: its name, a word beside it, a line to the end. */
export function MenuGroup(props: { name: string; note?: ReactNode; children: ReactNode; first?: boolean; data?: Record<string, string> }) {
  return (
    <div className={cx(!props.first && "mt-4")} role="group" aria-label={props.name} {...props.data}>
      <div className="grp-hd">
        <span className="shrink-0">{props.name}</span>
        {props.note !== undefined && <small>{props.note}</small>}
      </div>
      {props.children}
    </div>
  );
}

/** Rows of a group in one frame, a line between them. */
export const MenuFrame = (props: { children: ReactNode }) => <div className="grp divide-y divide-line">{props.children}</div>;

/** The picture of a switch: green with its knob at the right, or empty. The row it stands in is what is pressed. */
export const SwitchSign = (props: { on: boolean }) => (
  <span className={cx("flex h-[18px] w-8 shrink-0 items-center rounded-full border px-0.5", props.on ? "sw-on justify-end" : "sw-off justify-start")} aria-hidden="true">
    <span className={cx("h-3 w-3 rounded-full", props.on ? "sw-knob-on" : "sw-knob-off")} />
  </span>
);

const SIGN_BOX = (on: boolean) => cx("ico", on ? "!text-fg" : "ico-off");
/** a row: lower than one of Setup */
const ROW = "grp-row !min-h-0 !gap-2.5 !py-1.5 !pl-2";

interface LineProps {
  sign: SignId;
  name: string;
  /** a short sentence in grey */
  note?: string;
  title?: string;
  on: boolean;
  onPress: () => void;
  /** what the row is for the keyboard and a reader: a row of a menu, one of several, or a switch of a card */
  role?: "menuitemcheckbox" | "menuitemradio" | "switch";
  data?: Record<string, string>;
  buttonRef?: (element: HTMLButtonElement | null) => void;
  /** it cannot be turned now: `note` says why */
  off?: boolean;
  /** at the right of the switch: the row's own settings */
  extra?: ReactNode;
}

/** A row that is on or off: the whole of it is the switch. */
export function SwitchLine(props: LineProps & { /** stands on its own, with a frame around it, and not in a MenuFrame */ tile?: boolean }) {
  return (
    <div className={cx("flex min-w-0 items-stretch", props.tile && "grp", props.tile && props.on && "grp-on")}>
      <button
        ref={props.buttonRef}
        type="button"
        role={props.role ?? "menuitemcheckbox"}
        aria-checked={props.on}
        aria-disabled={props.off || undefined}
        aria-label={props.name}
        title={props.title}
        className={cx(ROW, "target-sm min-w-0 flex-1 focus-visible:-outline-offset-2")}
        onClick={props.onPress}
        {...props.data}
      >
        <span className={SIGN_BOX(props.on)}>
          <ToolSign id={props.sign} />
        </span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className={cx("truncate font-medium", props.on ? "text-fg-strong" : "text-fg")}>{props.name}</span>
          {props.note && <span className={cx("truncate", props.off ? "text-amber" : props.tile && props.on ? "text-fg-dim" : "text-fg-faint")}>{props.note}</span>}
        </span>
        <SwitchSign on={props.on} />
      </button>
      {props.extra}
    </div>
  );
}

/** A tool that is picked for the next click on the chart: a tile, green while it is armed. */
export function PickTile(props: { sign: SignId; name: string; title?: string; on: boolean; onPress: () => void; data?: Record<string, string> }) {
  return (
    <button
      type="button"
      role="menuitemcheckbox"
      aria-checked={props.on}
      title={props.title}
      className={cx(
        "tile min-w-0 !py-1 focus-visible:-outline-offset-2",
        props.on && "grp-on text-fg-strong",
      )}
      onClick={props.onPress}
      {...props.data}
    >
      <span className={SIGN_BOX(true)}>
        <ToolSign id={props.sign} />
      </span>
      <span className="min-w-0 leading-4">{props.name}</span>
    </button>
  );
}

/** A row that holds a control of its own at the right: a button that opens a list, a choice of several. */
export function ControlLine(props: { sign: SignId; name: string; note?: string; title?: string; on?: boolean; tile?: boolean; children: ReactNode }) {
  return (
    <div className={cx(ROW, "min-w-0", props.tile && "grp")} title={props.title}>
      <span className={SIGN_BOX(props.on !== false)}>
        <ToolSign id={props.sign} />
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate font-medium text-fg">{props.name}</span>
        {props.note && <span className="truncate text-fg-faint">{props.note}</span>}
      </span>
      <span className="flex shrink-0 items-center gap-1">{props.children}</span>
    </div>
  );
}
