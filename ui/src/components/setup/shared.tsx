// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// What the tabs of Setup share: the card every topic sits in (its id is what the search scrolls to) with its name, one
// line of plain words, its switch or state on the right and a folded Details for the technical text; the switch, the
// on / off word, the line to copy, the one main button of a tab; the group heading that sets a handful of cards apart
// (Execution, Safety, Market Feeds...); and the rule that says whether Basic shows a control.
//
// The look (v1.3.1, clear-setup): a group has a heading with a rule and one frame (`.grp`); a setting is a row in it, parted from the next by a line: its
// name and one short sentence at the left, at the right its switch or control and the buttons that open what is folded (Advanced, Details). What a
// setting is set with goes under its row, across the group. A card that stands outside a group (`.set-card`) has the frame itself. What can be
// pressed is a button (`.btn`), a field is `.field`, a switch `.sw-on` / `.sw-off`: ../Rows.tsx and src/index.css.

import { copyOut } from "../../copyOut";
import { Children, createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { cx } from "../../format";
import { controlById, type SetupLevel } from "../../setupSearch";
import { setupFocus } from "../../setupTab";
import { toast } from "../../toast";
import { Arrow, DetailsButton, GroupHead } from "../Rows";

/** Whether a control shows: Basic hides the Advanced ones (the search still finds them, and turns Advanced on). */
export function shows(level: SetupLevel, id: string): boolean {
  return level === "advanced" || controlById(id)?.level !== "advanced";
}

/** The props every tab takes. */
export interface TabProps {
  level: SetupLevel;
  /** a failed action's reason, shown at the foot of Setup */
  onError: (message: string) => void;
  /** what the browser wallet answered: the notice at the foot of Setup */
  onBrowser: (notice: string) => void;
}

/** The level of the open Setup, for a card's own `Advanced` fold: open at once at the Advanced level, closed at Basic. */
const LevelContext = createContext<SetupLevel>("basic");
export const SetupLevelProvider = LevelContext.Provider;
export const useSetupLevel = (): SetupLevel => useContext(LevelContext);

// A control the search (or the palette) asked for can sit inside something folded: the fold opens for it. The request stays
// in its cell after it was answered, so what was shown once is remembered here: a fold closed by hand stays closed.
let shownFocus = 0;
/**
 * How long a request stays open after Setup scrolled to its control. The row of a control can be on the page before the
 * fold inside it is (a panel draws its Details once its own read of the desk has come back): closing the request at
 * once left such a fold shut whenever the read was slower than a frame.
 */
const SHOWN_AFTER_MS = 1500;

/** Setup scrolled to the control of this request: after a moment no fold opens for it again. */
export function focusShown(nonce: number): void {
  window.setTimeout(() => {
    shownFocus = Math.max(shownFocus, nonce);
  }, SHOWN_AFTER_MS);
}

/** Runs `open` when the search asks for one of `ids`: a folded card or a folded Details that holds the control unfolds. */
export function useFocusOpen(ids: readonly string[], open: () => void): void {
  const focus = setupFocus.use();
  const key = ids.join("|");
  useEffect(() => {
    if (focus && focus.nonce > shownFocus && ids.includes(focus.control)) open();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focus, key]);
}

/**
 * The technical text of a card, folded until it is asked for: nothing is lost, it just stops shouting. `holds` names the
 * controls of the search index inside it: a hit on one of them unfolds it. What it holds stays on the page while it is
 * folded (a panel inside keeps reading the desk); `lazy` draws it only once it is open. `inline`: the button stands in the row of a
 * setting and what it opens lies under the row, across it (Block).
 */
export function Details(props: { id?: string; label?: string; holds?: readonly string[]; lazy?: boolean; inline?: boolean; /** kept for the callers of the first screen: every disclosure is in sentence case now */ plain?: boolean; children: ReactNode; className?: string; bodyClassName?: string }) {
  const [open, setOpen] = useState(false);
  useFocusOpen(props.holds ?? [], () => setOpen(true));
  return (
    <div className={cx(props.inline && "contents", props.className)} data-details={props.id ?? ""} data-details-open={open ? "1" : "0"}>
      <DetailsButton open={open} icon={props.inline} label={props.label} onClick={() => setOpen(!open)} className={props.inline ? "order-4" : undefined} data={{ "data-details-toggle": "" }} />
      {(open || !props.lazy) && (
        <div hidden={!open} className={cx("space-y-2 text-read leading-relaxed text-fg-dim", props.inline ? "order-7 mt-3 w-full" : "mt-2.5", props.bodyClassName)} data-details-body>
          {props.children}
        </div>
      )}
    </div>
  );
}

/**
 * The rare, expert parameters of a card, under an `Advanced` fold inside it: closed in Basic, open at once in All settings, and a click on its button folds
 * or unfolds it either way. What it holds stays on the page while it is folded (the search and the palette still land on every control), and it
 * unfolds itself when one of `holds` is asked for.
 */
export function AdvancedFold(props: { id?: string; label?: string; holds?: readonly string[]; inline?: boolean; children: ReactNode; className?: string }) {
  const level = useSetupLevel();
  // what the person clicked wins over the level, until the level changes again
  const [picked, setPicked] = useState<{ level: SetupLevel; open: boolean } | null>(null);
  const open = picked && picked.level === level ? picked.open : level === "advanced";
  useFocusOpen(props.holds ?? [], () => setPicked({ level, open: true }));
  return (
    <div className={cx(props.inline && "contents", props.className)} data-advanced-fold={props.id ?? ""} data-advanced-open={open ? "1" : "0"}>
      <DetailsButton open={open} tall={props.inline} label={props.label ?? "Advanced"} onClick={() => setPicked({ level, open: !open })} className={props.inline ? "order-3" : undefined} data={{ "data-advanced-toggle": "" }} />
      <div hidden={!open} className={cx("space-y-3", props.inline ? "order-6 mt-3 w-full" : "mt-3")} data-advanced-body>
        {props.children}
      </div>
    </div>
  );
}

/** The word a card has for its state ("Unlocked"). The plain On and Off are said by the switch beside them; the word stays for a reader that does not see it. */
export function StateWord(props: { on: boolean; children?: ReactNode; warn?: boolean; className?: string }) {
  return (
    <span className={cx(props.children == null ? "sr-only" : "inline-flex items-center gap-1.5 whitespace-nowrap text-read font-medium", props.warn ? "text-amber" : props.on ? "text-fg-strong" : "text-fg-faint", props.className)} data-state={props.on ? "on" : "off"}>
      {props.children != null && <span aria-hidden="true" className={cx("h-1.5 w-1.5 shrink-0 rounded-full border border-current", (props.on || props.warn) && "bg-current")} />}
      {props.children ?? (props.on ? "On" : "Off")}
    </span>
  );
}

/** A switch on its own, for the right side of a card; `label` is what it switches, for its tooltip and for a reader that cannot see the card. */
export function Switch(props: { checked: boolean; onChange: (checked: boolean) => void; label: string; disabled?: boolean; title?: string }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={props.checked}
      aria-label={props.label}
      aria-disabled={props.disabled || undefined}
      title={props.title ?? `${props.label}: ${props.checked ? "on" : "off"}`}
      onClick={() => !props.disabled && props.onChange(!props.checked)}
      className={cx("group target-sm flex shrink-0 items-center rounded-full", props.disabled && "cursor-not-allowed")}
    >
      <span className={cx("flex h-[18px] w-8 items-center rounded-full border px-0.5 transition-colors", props.checked ? "sw-on justify-end" : "sw-off justify-start", props.disabled ? "!border-line !bg-ink-750" : !props.checked && "group-hover:border-fg-faint")}>
        <span className={cx("h-3 w-3 rounded-full", props.disabled ? "bg-ink-600" : props.checked ? "sw-knob-on" : "sw-knob-off")} />
      </span>
    </button>
  );
}

/** The class of one setting's card: an elevated block with a border you can see (`.set-card`, src/index.css). */
export const CARD = "set-card";
/** The name of a card: level 1, the brightest and boldest text of the card (`.set-card-title`). */
export const NAME = "set-card-title";
/** The one line of words under a name: level 2 (`.set-card-hint`). */
export const HINT = "set-card-hint";
/** The gap between the cards of a group (and between the parts of a tab that has no groups). */
export const CARD_GAP = "space-y-3";

/**
 * A group of settings under a heading (Execution, Safety, Market Feeds...): its name, a few grey words and a rule, then one frame with a row for each setting. A group none of whose settings shows (Basic hides the Advanced
 * ones) is not drawn.
 */
export function Group(props: { id: string; title: string; hint?: ReactNode; children: ReactNode; className?: string }) {
  if (Children.toArray(props.children).length === 0) return null;
  return (
    <section data-setup-group={props.id} aria-label={props.title} className={props.className}>
      <GroupHead as="h2" large note={props.hint} data={{ "data-setup-group-title": props.title }}>
        {props.title}
      </GroupHead>
      <div className="grp">{props.children}</div>
    </section>
  );
}

/** The groups of a tab: a wide gap between one group and the next. */
export const GROUPS_GAP = "space-y-[22px]";

/** The first sentence of a hint, and what follows it: under a name stands one short sentence, the rest is in the Details. */
export function splitHint(hint: ReactNode): { lead: ReactNode; rest: string | null } {
  if (typeof hint !== "string") return { lead: hint, rest: null };
  const stop = hint.search(/[a-z0-9)][.!?]\s+[A-Z]/);
  const at = stop < 0 ? -1 : stop + 2;
  return at < 0 ? { lead: hint, rest: null } : { lead: hint.slice(0, at), rest: hint.slice(at).trim() };
}

/**
 * One feature of Setup as a row: its name, one line of plain words, and on the right its state and its switch or control (`aside`).
 * `id` is the control's id in the index (src/setupSearch.ts): the search scrolls to the card that carries it. What the feature is set
 * with goes below the header (`children`); its rare expert parameters go in `advanced`, under an Advanced fold inside the card; the
 * technical text goes in `details`, folded.
 */
export function Block(props: {
  /** absent for a part of a feature that has no place of its own in the index */
  id?: string;
  title: string;
  /** the one line under the name */
  hint?: ReactNode;
  /** a short honest tag next to the name ("Experimental - off by default") */
  tag?: ReactNode;
  aside?: ReactNode;
  children?: ReactNode;
  /** the rare parameters of the card, under an Advanced fold inside it (open at once at the Advanced level) */
  advanced?: ReactNode;
  /** controls of the index inside the Advanced fold: a hit on one unfolds it */
  advancedHolds?: readonly string[];
  details?: ReactNode;
  detailsLabel?: string;
  /** controls of the index inside the Details: a hit on one unfolds it */
  holds?: readonly string[];
  /** a name for a card that has no id of the index (tests and styles find it by it) */
  row?: string;
  /** more data-* attributes of the card, by the part after "data-" */
  data?: Record<string, string>;
  /** a card that says something is wrong */
  tone?: "bad";
  /** a small glyph before the name */
  glyph?: ReactNode;
  className?: string;
}) {
  const data = Object.fromEntries(Object.entries(props.data ?? {}).map(([name, value]) => [`data-${name}`, value]));
  const { lead, rest } = splitHint(props.hint);
  const holds = props.id ? [props.id] : [];
  return (
    <section data-setup-control={props.id} data-setup-row={props.row} data-setting-card {...data} className={cx(CARD, "set-row", props.tone === "bad" && "!bg-ask/10", props.className)}>
      <div className="flex min-w-[240px] flex-1 items-center gap-3">
        {props.glyph && <span className="ico">{props.glyph}</span>}
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
            <h3 className={NAME} data-setting-name>
              {props.title}
            </h3>
            {props.tag}
          </div>
          {lead && (
            <p className={HINT} data-setting-hint>
              {lead}
            </p>
          )}
        </div>
      </div>
      {props.aside && <div className="flex shrink-0 flex-wrap items-center justify-end gap-2.5">{props.aside}</div>}
      {props.advanced && (
        <AdvancedFold inline id={props.id ?? props.row} holds={[...holds, ...(props.advancedHolds ?? [])]}>
          {props.advanced}
        </AdvancedFold>
      )}
      {(props.details || rest) && (
        <Details inline id={props.id ?? props.row} label={props.detailsLabel} holds={[...holds, ...(props.holds ?? [])]}>
          {rest && <Note>{rest}</Note>}
          {props.details}
        </Details>
      )}
      {props.children && <div className="order-5 mt-3 w-full space-y-3 text-read text-fg-dim empty:hidden">{props.children}</div>}
    </section>
  );
}

/**
 * A card that starts folded: its name and one line of what it holds; a click (or a search hit on its control) unfolds it. What it
 * holds is drawn only while it is open.
 */
export function Fold(props: { id: string; title: string; hint: ReactNode; aside?: ReactNode; holds?: readonly string[]; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  useFocusOpen([props.id, ...(props.holds ?? [])], () => setOpen(true));
  return (
    <section data-setup-control={props.id} data-fold-open={open ? "1" : "0"} data-setting-card className={CARD}>
      <button type="button" data-fold-toggle className="flex min-h-[52px] w-full items-center gap-3 px-3.5 py-3 text-left hover:bg-ink-750 focus-visible:-outline-offset-2" data-plain-press="the row is the button, the arrow at its right is drawn" aria-expanded={open} title={`${open ? "Fold" : "Unfold"}: ${props.title}`} onClick={() => setOpen(!open)}>
        <span className="min-w-0 flex-1">
          <span className={cx("block", NAME)} data-setting-name>
            {props.title}
          </span>
          <span className={cx("block", HINT)} data-setting-hint>
            {props.hint}
          </span>
        </span>
        {props.aside && <span className="flex shrink-0 items-center gap-2.5">{props.aside}</span>}
        <span className="btn btn-icon shrink-0" aria-hidden>
          <Arrow open={open} size={12} />
        </span>
      </button>
      {open && <div className="space-y-3 border-t border-line px-3.5 py-3.5 text-read text-fg-dim">{props.children}</div>}
    </section>
  );
}

const TAG_TONE = {
  amber: "border-amber/50 bg-amber/[0.08] text-amber",
  quiet: "border-line-strong text-fg-dim",
  /** verified, connected: the one quiet green tick */
  ok: "border-bid/50 bg-bid/10 text-bid",
  bad: "border-ask/60 bg-ask/10 text-ask",
};

/** A short tag next to a card's name. */
export function Tag(props: { children: ReactNode; title?: string; tone?: keyof typeof TAG_TONE; data?: string }) {
  return (
    <span className={cx("chip normal-case tracking-normal", TAG_TONE[props.tone ?? "quiet"])} title={props.title} data-tag={props.data}>
      {props.children}
    </span>
  );
}

/** The mark of a warning, in the colour of its words. The mark is a picture: a reader hears the words alone. */
export function WarnSign(props: { className?: string }) {
  return <span aria-hidden="true" data-sign="!" className={cx("inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full border border-current text-read font-bold leading-none before:content-[attr(data-sign)]", props.className)} />;
}

/**
 * A warning that must be seen, not folded away: an amber box with a mark, in the body of a card right by the switch it is about
 * (the dead man's switch, Instant Flatten, the plain-file key store). `data` names it for tests and styles.
 */
export function Callout(props: { children: ReactNode; data?: string; className?: string }) {
  return (
    <div role="note" className={cx("flex items-start gap-2.5 rounded-ctl border border-amber/50 bg-panel px-3 py-2.5 text-read leading-snug text-fg", props.className)} data-callout={props.data ?? "amber"}>
      <WarnSign className="mt-px text-amber" />
      <div className="min-w-0 flex-1">{props.children}</div>
    </div>
  );
}

/** A line of small print: the technical text of a Details. */
export function Note(props: { children: ReactNode; className?: string }) {
  return <p className={cx("text-read leading-relaxed text-fg-dim", props.className)}>{props.children}</p>;
}

/** A line to copy (a command, an address) with its Copy button. */
export function CopyLine(props: { text: string; what: string; className?: string; mark?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className={cx("flex items-center gap-2", props.className)}>
      <code className="num min-w-0 flex-1 truncate rounded-ctl border border-line-strong bg-input px-2 py-1.5 text-read text-fg-strong" title={props.text} data-copy-line={props.mark ?? ""}>
        {props.text}
      </code>
      <button
        type="button"
        className="btn shrink-0"
        title={`Copy the ${props.what} to the clipboard`}
        onClick={() =>
          void copyOut(props.text, `the ${props.what}`).then((ok) => {
            if (!ok) return;
            setCopied(true);
            toast(`${props.what[0].toUpperCase()}${props.what.slice(1)} copied`, "ok");
            setTimeout(() => setCopied(false), 2500);
          })
        }
      >
        {copied ? "Copied" : "Copy"}
      </button>
    </div>
  );
}

/** The one main button of a tab: the lime of the one primary action of a screen that has no market side. */
export const MAIN_BUTTON = "btn btn-lime px-5 text-read";

/** The other buttons of the first screen: graphite, the same `.btn` as every button of Setup. */
export const SOFT_BUTTON = "btn px-4";

/** A button inside a table row or a dense list: the same look, one step shorter. */
export const ROW_BUTTON = "btn btn-sm !px-2";

/** A path, an address or a token in a box of its own: an input's surface, never a card. */
export const CODE_BOX = "num rounded-ctl border border-line-strong bg-input px-2.5 py-1.5 text-read text-fg-strong";

/** One setting inside the body of a card: its name and a few words on the left, its control on the right (`lead` puts a switch before the name). */
export function Line(props: { label: ReactNode; hint?: ReactNode; lead?: ReactNode; error?: string | null; className?: string; /** the control on the right; a line that is only a switch and its words has none */ children?: ReactNode; /** width of the control column */ control?: string }) {
  return (
    <div className={cx("flex items-center gap-3 py-1.5", props.className)}>
      {props.lead}
      <div className="min-w-0 flex-1">
        <div className="text-read font-semibold text-fg" data-setting-name>
          {props.label}
        </div>
        {props.error ? <div className="text-read leading-snug text-ask">{props.error}</div> : props.hint && <div className="text-read leading-snug text-fg-faint" data-setting-hint>{props.hint}</div>}
      </div>
      {props.children != null && <div className={cx("shrink-0", props.control ?? "w-[150px]")}>{props.children}</div>}
    </div>
  );
}
