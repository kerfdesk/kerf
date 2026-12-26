// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The look of the BOTS screen's own parts (v1.3.1, look-131): one place for the classes of its buttons, chips, labels and rows, so the
// list, the card and the log read as one screen. Every colour is a token of the theme: a panel is `panel`, its head `elevated`, a button
// or a field `ink-800`, what is chosen `ink-700`, a line inside a panel `line`; the border of a panel is the theme's (`.bv-panel`).
// Words are Inter in ordinary letters with tabular figures; JetBrains Mono is for an address and a snippet of code only.

/** A button of a panel, in a row or at its end: the shared small button of the look (24 px), a surface with a line. Disabled, it is a pale surface with pale words. */
export const BTN = "btn btn-sm shrink-0 cursor-pointer whitespace-nowrap";

/** A button of a panel's head or at the end of a row (Edit, Remove): the same small button. */
export const BTN_QUIET = "btn btn-sm shrink-0 cursor-pointer whitespace-nowrap";

/** The one main button of the screen: the look's lime button, 28 px. */
export const BTN_LIME = "btn btn-lime shrink-0 cursor-pointer whitespace-nowrap";

/** A button of the list's head, beside the filters (Panels, Pause all, Stop all): the look's button, 28 px. */
export const BTN_HEAD = "btn shrink-0 cursor-pointer whitespace-nowrap";

/** A button that is about to stop something, after its first click: red words on a red tint. */
export const BTN_ARMED = "!bg-ask/15 !text-ask hover:!bg-ask/25";

/** An icon button of a panel's head or of a row: 23 x 24. Disabled, its sign is pale: nothing is faded by opacity. */
export const ICON_BTN =
  "inline-flex h-6 w-[23px] shrink-0 cursor-pointer items-center justify-center rounded-[5px] bg-transparent text-fg-faint transition-colors duration-150 hover:bg-ink-700 hover:text-fg disabled:cursor-default disabled:text-ink-500 disabled:hover:bg-transparent disabled:hover:text-ink-500";

/** A chip of a choice (a filter, a tab, a segment): the chosen one stands on `ink-700`. One that cannot be chosen is a pale surface with pale words. */
export const CHIP =
  "inline-flex h-[22px] shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-[6px] bg-transparent px-2 font-sans text-value font-medium text-fg-faint transition-colors duration-150 hover:text-fg aria-checked:bg-ink-700 aria-checked:text-fg aria-selected:bg-ink-700 aria-selected:text-fg disabled:cursor-default disabled:bg-ink-750 disabled:text-fg-faint disabled:hover:text-fg-faint disabled:aria-checked:bg-ink-750 disabled:aria-checked:text-fg-faint";

/** The ground of a row of segments. */
export const SEG_GROUP = "inline-flex items-center gap-0.5 rounded-[8px] bg-ink-800 p-[3px]";

/** A state in words (Demo data, Stale): a dot of 6 px and the word at 12 px. Live is lime, at work green, stopped red, waiting amber, the rest grey. */
export const STATE = "inline-flex shrink-0 items-center gap-1.5 font-sans text-read";
export const STATE_DOT = "h-[6px] w-[6px] shrink-0 rounded-full";

/** The name of a group of lines inside a panel. */
export const LABEL = "font-sans text-read text-fg-faint";

/** A line "name … value" of the card. */
export const KV = "flex items-baseline justify-between gap-3 py-[5px] font-sans text-value";

/** A thin line between the parts of a panel. */
export const PART = "border-t border-line pt-2.5";

// ---- what is pressed is seen as pressed (look-131, goal 0: "what can be pressed is seen") ----
// A button is a surface with a line around it, a field is dark with a line, plain text has neither. These are the classes of Connect a
// bot and of the empty BOTS screen. The buttons are the shared ones of the look (v131/look 7a99faa: `.btn`, `.btn-sm`, `.btn-lime`); a
// field of words, a box of code and a card of a choice are this screen's own.

/** A button: the shared button of the look (src/index.css `.btn`), a surface one step over what it stands on with a line around it. */
export const PRESS = "btn shrink-0 cursor-pointer whitespace-nowrap";

/** The same, smaller: a button at the end of a row. */
export const PRESS_SM = "btn btn-sm shrink-0 cursor-pointer whitespace-nowrap";

/** The one main button of a dialog or of a card: lime. */
export const PRESS_LIME = "btn btn-lime shrink-0 cursor-pointer whitespace-nowrap";

/** A field: dark, with a line; the line is stronger under the caret. */
export const FIELD =
  "h-[34px] w-full min-w-0 rounded-[8px] border border-line-strong bg-ink-900 px-3 font-sans text-value text-fg outline-none placeholder:text-fg-faint focus:border-ink-550";

/** Code, a file, an address: the code font on a dark ground with the frame's line. A long line breaks, nothing is cut. */
export const CODE = "bv-scroll overflow-auto whitespace-pre-wrap rounded-[9px] border border-frame bg-ink-900 px-3 py-2.5 font-code text-read leading-[18px] text-fg-dim [overflow-wrap:anywhere]";

/** A card of a choice, and a group of rows: the head's surface with the frame's line. */
export const CARD = "rounded-[10px] border border-frame bg-elevated";

/** The square a row's or a card's icon stands in. */
export const ICON_BOX = "grid h-7 w-7 shrink-0 place-items-center rounded-[7px] bg-ink-700 text-fg-dim";

/** The cut of the KERF sign at the right end of a bar: 3 px over the bar's 6 (the sign leans 7 in 16). */
export const CUT = "[clip-path:polygon(0_0,100%_0,calc(100%-3px)_100%,0_100%)]";
