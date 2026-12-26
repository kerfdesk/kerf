// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// What a menu, Setup and a dialog are built of (v1.3.1, owner 23.12: "what can be pressed must look it"). One look for all of them, the classes are in
// src/index.css:
//   <GroupHead>      the heading of a group: its name, a few grey words, a rule to the right
//   <Rows>           the frame of a group; the rows inside are parted by a line
//   <Row>            a row: the tile of an icon, a name with one grey sentence under it, and its control at the right (a switch, a button, a key).
//                    With `onClick` the whole row is the button; a row that holds a control of its own is not one
//   <Tile>           one thing to add or to open: an icon, its name and a "+" (or what `end` says)
//   <IconTile>       the tile of an icon: 28 px, pale for what is off
//   <DetailsButton>  the button that opens what is folded in a row: a word and an arrow
//   <LinkOut>        a link out of the desk: a button with the sign of leaving; it has no address in the page (src/external.ts)
//   <Kbd>            a key          <OnNow>  the green "On now" of the choice in use
// The switch of a row is <Switch> (setup/shared.tsx) or <Toggle> (ui.tsx). Nothing here knows what a row is about: the words and the actions are given.

import type { ReactNode } from "react";
import { cx } from "../format";
import { openExternal } from "../external";

type Data = Record<string, string | undefined>;

// ---- the drawn icons: one stroke, the colour of the text they stand in

const PATHS = {
  account: <><circle cx="8" cy="5.5" r="2.5" /><path d="M3 13.5c0-3 2-4.5 5-4.5s5 1.5 5 4.5" /></>,
  alert: <path d="M8 2.5 14 13H2zM8 6.5v3M8 11.2v.1" />,
  back: <path d="M3 8a5 5 0 1 0 1.5-3.5M3 2.5v3h3" />,
  bars: <path d="M2 13h12M4 11V6M8 9V3M12 11V6" />,
  bell: <path d="M4 11V7a4 4 0 0 1 8 0v4l1 1.5H3zM6.8 14.2h2.4" />,
  book: <path d="M2 4h9M2 7h6M2 10h10M2 13h4" />,
  bug: <><rect x="5" y="5" width="6" height="8" rx="3" /><path d="M5.5 5a2.5 2.5 0 0 1 5 0M2.5 9H5M11 9h2.5M3 5l2 1.5M13 5l-2 1.5M3 13l2-1.5M13 13l-2-1.5" /></>,
  bot: <><rect x="3" y="5.5" width="10" height="7.5" rx="2" /><path d="M8 5.5V3M6 9v.6M10 9v.6" /></>,
  clock: <><circle cx="8" cy="8" r="5.5" /><path d="M8 4.8V8l2.2 1.5" /></>,
  coin: <><circle cx="8" cy="8" r="5.5" /><path d="M10 6.2C9.6 5.5 8.9 5.2 8 5.2c-1.1 0-2 .5-2 1.4 0 2 4 .9 4 2.9 0 .9-.9 1.4-2 1.4-.9 0-1.7-.4-2.1-1.1M8 4v8" /></>,
  copy: <><rect x="5.5" y="5.5" width="8" height="8" rx="1.5" /><path d="M10.5 5.5v-2a1 1 0 0 0-1-1h-6a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2" /></>,
  docs: <><path d="M3.5 2.5h6l3 3v8h-9z" /><path d="M9.5 2.5v3h3M5.5 8.5h5M5.5 11h3.5" /></>,
  download: <path d="M8 2.5v7M5 7l3 3 3-3M3 13h10" />,
  eye: <><path d="M1.5 8C3 5 5.3 3.6 8 3.6S13 5 14.5 8c-1.5 3-3.8 4.4-6.5 4.4S3 11 1.5 8z" /><circle cx="8" cy="8" r="2" /></>,
  feed: <path d="M3 13a10 10 0 0 1 10-10M3 13a6 6 0 0 1 6-6M3.5 12.5h.1" />,
  flow: <path d="M8 2v4M8 6 4 10v3M8 6l4 4v3" />,
  gear: <><circle cx="8" cy="8" r="2.2" /><path d="M8 1.6v1.6M8 12.8v1.6M1.6 8h1.6M12.8 8h1.6M3.5 3.5l1.1 1.1M11.4 11.4l1.1 1.1M12.5 3.5l-1.1 1.1M4.6 11.4l-1.1 1.1" /></>,
  globe: <><circle cx="8" cy="8" r="5.5" /><path d="M2.5 8h11M8 2.5c3 3 3 8 0 11M8 2.5c-3 3-3 8 0 11" /></>,
  grid: <><rect x="2.5" y="2.5" width="4" height="4" /><rect x="9.5" y="2.5" width="4" height="4" /><rect x="2.5" y="9.5" width="4" height="4" /><rect x="9.5" y="9.5" width="4" height="4" /></>,
  key: <><circle cx="5.5" cy="10.5" r="2.5" /><path d="m7.5 8.5 5-5M10.5 5.5l2 2" /></>,
  keyboard: <><rect x="1.5" y="4" width="13" height="8" rx="1.5" /><path d="M4 7h.1M7 7h.1M10 7h.1M5 9.7h6" /></>,
  layout: <><rect x="2" y="3" width="12" height="10" rx="1.5" /><path d="M2 6h12M7 6v7" /></>,
  line: <path d="m2 12 4-4 3 2 5-6" />,
  link: <path d="M6.5 9.5 9.5 6.5M7 4.5 8.5 3a3 3 0 0 1 4.3 4.3L11.3 8.8M9 11.5 7.5 13a3 3 0 0 1-4.3-4.3l1.5-1.5" />,
  list: <path d="M2 4h12M2 8h12M2 12h8" />,
  news: <><rect x="2.5" y="3" width="11" height="10" rx="1.5" /><path d="M5 6h6M5 9h4" /></>,
  out: <path d="M9 2.5h4.5V7M13.5 2.5l-6 6M12 10v3.5H2.5V4H6" />,
  pairs: <path d="M2.5 6h9L9 3.5M13.5 10h-9L7 12.5" />,
  pause: <path d="M5.8 3.5v9M10.2 3.5v9" />,
  plus: <><rect x="2.5" y="2.5" width="11" height="11" rx="2" /><path d="M8 5.5v5M5.5 8h5" /></>,
  power: <><path d="M8 1.8v6" /><path d="M4.6 4.2a5 5 0 1 0 6.8 0" /></>,
  pulse: <path d="M1.5 8.5h3l1.6-4.5 3 8 1.9-5.5 1 2h2.5" />,
  radar: <><circle cx="8" cy="8" r="5.5" /><path d="M8 8 12 4" /></>,
  search: <><circle cx="7" cy="7" r="4.3" /><path d="m10.3 10.3 3.2 3.2" /></>,
  shield: <path d="m8 2 5 2v4c0 3-2 5-5 6-3-1-5-3-5-6V4z" />,
  sound: <><path d="M2.5 6v4h2.5l3.5 3V3L5 6z" /><path d="M11 6a3 3 0 0 1 0 4" /></>,
  star: <path d="m8 2 1.8 3.8 4.2.5-3.1 2.9.8 4.1L8 11.3l-3.7 2 .8-4.1L2 6.3l4.2-.5z" />,
  tour: <><circle cx="8" cy="8" r="5.5" /><path d="m10.2 5.8-1.3 3.1-3.1 1.3 1.3-3.1z" /></>,
  wallet: <><path d="M2.5 4.75A1.75 1.75 0 0 1 4.25 3h7.5a1 1 0 0 1 1 1v1" /><rect x="2.5" y="4.75" width="11" height="8.25" rx="1.75" /><path d="M10.7 8.9h.1" /></>,
} as const;

export type IconName = keyof typeof PATHS;

/** A drawn icon of the set. */
export function Icon(props: { name: IconName; size?: number; className?: string }) {
  const size = props.size ?? 15;
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={cx("shrink-0", props.className)}>
      {PATHS[props.name]}
    </svg>
  );
}

/** The arrow of a button that opens something: down, up when it is open. */
export function Arrow(props: { open?: boolean; size?: number; className?: string }) {
  return (
    <svg width={props.size ?? 9} height={props.size ?? 9} viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={cx("shrink-0 transition-transform", props.open && "rotate-180", props.className)}>
      <path d="m2 3.5 3 3 3-3" />
    </svg>
  );
}

/** The tile of an icon at the left of a row. `off`: pale. */
export function IconTile(props: { icon: IconName | ReactNode; off?: boolean }) {
  return (
    <span className={cx("ico", props.off && "ico-off")} aria-hidden="true">
      {typeof props.icon === "string" && props.icon in PATHS ? <Icon name={props.icon as IconName} /> : props.icon}
    </span>
  );
}

/** The heading of a group. `large`: a page's group (Setup), not a menu's. */
export function GroupHead(props: { children: ReactNode; note?: ReactNode; large?: boolean; as?: "h2" | "h3" | "div"; className?: string; data?: Data }) {
  const As = props.as ?? "div";
  return (
    <As className={cx("grp-hd", props.large && "grp-hd-lg", props.className)} {...props.data}>
      <span className="shrink-0">{props.children}</span>
      {props.note && <small>{props.note}</small>}
    </As>
  );
}

/** The frame of a group of rows. `on`: what it holds is the choice in use. */
export function Rows(props: { children: ReactNode; on?: boolean; className?: string; label?: string; data?: Data }) {
  return (
    <div className={cx("grp", props.on && "grp-on", props.className)} role={props.label ? "group" : undefined} aria-label={props.label} {...props.data}>
      {props.children}
    </div>
  );
}

export interface RowProps {
  icon?: IconName | ReactNode;
  name: ReactNode;
  /** one short sentence */
  hint?: ReactNode;
  /** what stands at the right: a switch, a button, a key, a word */
  end?: ReactNode;
  /** what it is about is off: the tile of its icon is pale */
  off?: boolean;
  onClick?: () => void;
  disabled?: boolean;
  role?: string;
  checked?: boolean;
  title?: string;
  className?: string;
  data?: Data;
}

/**
 * A row of a group. With `onClick` the whole row is one button (`role` for a menu: menuitem, menuitemcheckbox...); then what stands at its `end` is
 * drawn, never pressed. Without it the row is a line and the control at its `end` is what is pressed.
 */
export function Row(props: RowProps) {
  const body = (
    <>
      {props.icon != null && <IconTile icon={props.icon} off={props.off} />}
      <span className="min-w-0 flex-1">
        <span className="grp-name">{props.name}</span>
        {props.hint && <span className="grp-hint">{props.hint}</span>}
      </span>
      {props.end != null && <span className="flex shrink-0 items-center gap-2">{props.end}</span>}
    </>
  );
  if (!props.onClick)
    return (
      <div className={cx("grp-row", props.className)} title={props.title} {...props.data}>
        {body}
      </div>
    );
  return (
    <button
      type="button"
      role={props.role}
      aria-checked={props.checked}
      aria-disabled={props.disabled || undefined}
      className={cx("grp-row", props.className)}
      title={props.title}
      onClick={() => !props.disabled && props.onClick?.()}
      {...props.data}
    >
      {body}
    </button>
  );
}

/** One thing to add or to open. */
export function Tile(props: { icon: IconName | ReactNode; children: ReactNode; onClick: () => void; end?: ReactNode; title?: string; className?: string; role?: string; data?: Data }) {
  return (
    <button type="button" role={props.role} className={cx("tile", props.className)} title={props.title} onClick={props.onClick} {...props.data}>
      <IconTile icon={props.icon} />
      <span className="min-w-0 flex-1 truncate">{props.children}</span>
      {props.end ?? (
        <span className="text-title font-normal leading-none text-bid" aria-hidden="true">
          +
        </span>
      )}
    </button>
  );
}

/** The button that opens what is folded. `icon`: the arrow alone, for the end of a row (the word is in its hint and for a screen reader): a list of rows does not say "Details" in each. */
export function DetailsButton(props: { open: boolean; onClick: () => void; label?: string; icon?: boolean; /** the normal height, beside an arrow of the same row */ tall?: boolean; title?: string; className?: string; controls?: string; data?: Data }) {
  const label = props.label ?? "Details";
  return (
    <button type="button" className={cx("btn shrink-0", props.icon ? "btn-icon" : !props.tall && "btn-sm", props.className)} aria-expanded={props.open} aria-controls={props.controls} aria-label={props.icon ? label : undefined} title={props.title ?? (props.icon ? label : `${props.open ? "Hide" : "Show"}: ${label}`)} onClick={props.onClick} {...props.data}>
      {!props.icon && label}
      <Arrow open={props.open} size={props.icon ? 12 : 9} />
    </button>
  );
}

/** A link out of the desk. */
export function LinkOut(props: { url: string; children: ReactNode; title?: string; className?: string; data?: Data }) {
  return (
    <button type="button" className={cx("btn btn-sm", props.className)} title={props.title ?? "Opens in your browser"} data-external-link={props.url} onClick={() => openExternal(props.url)} {...props.data}>
      {props.children}
      <Icon name="out" size={12} />
    </button>
  );
}

export const Kbd = (props: { children: ReactNode; className?: string }) => <kbd className={cx("kbd", props.className)}>{props.children}</kbd>;

export const OnNow = (props: { children?: ReactNode }) => <span className="tag-on">{props.children ?? "On now"}</span>;
