// What the tabs of Setup share: the card every topic sits in (its id is what the search scrolls to) with its name, one
// line of plain words, its switch or state on the right and a folded Details for the technical text; the switch, the
// on / off word, the line to copy, the one main button of a tab; the group heading that sets a handful of cards apart
// (Execution, Safety, Market Feeds...); and the rule that says whether Basic shows a control.
//
// The look (v1.2.1, DESIGN.md): a card is `.set-card` - an elevated block (a step lighter than the sheet of Setup, which is the
// panel) with a header (`.set-card-hd`: the name in level 1, one line of words in level 2), the controls under it, and the rare
// expert parameters under an `Advanced` fold inside the card. A card never holds another card. Fields are `.field`, switches
// `.sw-on` / `.sw-off`, buttons `.btn`: the same height, radius and focus ring everywhere.

import { Children, createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { explainError } from "../../errors";
import { cx } from "../../format";
import { controlById, type SetupLevel } from "../../setupSearch";
import { setupFocus } from "../../setupTab";
import { toast } from "../../toast";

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

/** The chevron of a disclosure: it turns a quarter when the fold is open. */
function Chevron(props: { open: boolean }) {
  return (
    <span className={cx("inline-block w-3 shrink-0 text-center text-xs leading-none text-fg-dim transition-transform", props.open && "rotate-90")} aria-hidden>
      ▸
    </span>
  );
}

/**
 * The technical text of a card, folded until it is asked for: nothing is lost, it just stops shouting. `holds` names the
 * controls of the search index inside it: a hit on one of them unfolds it. What it holds stays on the page while it is
 * folded (a panel inside keeps reading the desk); `lazy` draws it only once it is open.
 */
export function Details(props: { id?: string; label?: string; holds?: readonly string[]; lazy?: boolean; /** kept for the callers of the first screen: every disclosure is in sentence case now */ plain?: boolean; children: ReactNode; className?: string; bodyClassName?: string }) {
  const [open, setOpen] = useState(false);
  useFocusOpen(props.holds ?? [], () => setOpen(true));
  const label = props.label ?? "Details";
  return (
    <div className={props.className} data-details={props.id ?? ""} data-details-open={open ? "1" : "0"}>
      <button type="button" className="flex items-center gap-1.5 rounded-ctl py-0.5 text-xs font-medium text-fg-dim hover:text-fg-strong focus-visible:outline focus-visible:outline-1 focus-visible:outline-offset-2 focus-visible:outline-fg-faint" aria-expanded={open} title={`${open ? "Hide" : "Show"}: ${label}`} data-details-toggle onClick={() => setOpen(!open)}>
        <Chevron open={open} />
        {label}
      </button>
      {(open || !props.lazy) && (
        <div hidden={!open} className={cx("mt-2 space-y-2 text-xs leading-relaxed text-fg-dim", props.bodyClassName)} data-details-body>
          {props.children}
        </div>
      )}
    </div>
  );
}

/**
 * The rare, expert parameters of a card, under an `Advanced` fold inside it: closed at the Basic level, open at once at the Advanced
 * level, and a click on its name folds or unfolds it either way. What it holds stays on the page while it is folded (the search and the
 * palette still land on every control), and it unfolds itself when one of `holds` is asked for.
 */
export function AdvancedFold(props: { id?: string; label?: string; holds?: readonly string[]; children: ReactNode; className?: string }) {
  const level = useSetupLevel();
  // what the person clicked wins over the level, until the level changes again
  const [picked, setPicked] = useState<{ level: SetupLevel; open: boolean } | null>(null);
  const open = picked && picked.level === level ? picked.open : level === "advanced";
  useFocusOpen(props.holds ?? [], () => setPicked({ level, open: true }));
  const label = props.label ?? "Advanced";
  return (
    <div className={props.className} data-advanced-fold={props.id ?? ""} data-advanced-open={open ? "1" : "0"}>
      <button type="button" className="flex items-center gap-1.5 rounded-ctl py-0.5 text-xs font-medium text-fg-dim hover:text-fg-strong focus-visible:outline focus-visible:outline-1 focus-visible:outline-offset-2 focus-visible:outline-fg-faint" aria-expanded={open} title={`${open ? "Hide" : "Show"}: ${label}`} data-advanced-toggle onClick={() => setPicked({ level, open: !open })}>
        <Chevron open={open} />
        {label}
      </button>
      <div hidden={!open} className="mt-3 space-y-3" data-advanced-body>
        {props.children}
      </div>
    </div>
  );
}

/** ON or OFF (or the word a card has for its state), where the eye looks for it: bright when on, quiet when off. */
export function StateWord(props: { on: boolean; children?: ReactNode; warn?: boolean; className?: string }) {
  return (
    <span className={cx("whitespace-nowrap text-2xs font-bold uppercase tracking-[0.12em]", props.warn ? "text-amber" : props.on ? "text-fg-strong" : "text-fg-faint", props.className)} data-state={props.on ? "on" : "off"}>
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
      className={cx("group flex h-6 shrink-0 items-center rounded-full focus-visible:outline focus-visible:outline-1 focus-visible:outline-offset-2 focus-visible:outline-fg-faint", props.disabled && "cursor-not-allowed")}
    >
      <span className={cx("flex h-[18px] w-8 items-center rounded-full border px-0.5 transition-colors", props.checked ? "sw-on justify-end" : "sw-off justify-start", props.disabled ? "opacity-40" : !props.checked && "group-hover:border-fg-faint")}>
        <span className={cx("h-3 w-3 rounded-full", props.checked ? "sw-knob-on" : "sw-knob-off")} />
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

/** The stripe at the left edge of a card that says what kind it is: information, caution, danger, all is well. */
export type Stripe = "accent" | "amber" | "ask" | "bid";
/** The class of each stripe, written out so the stylesheet builder finds all four (a class made of pieces is never found). */
const STRIPE: Record<Stripe, string> = { accent: "stripe-accent", amber: "stripe-amber", ask: "stripe-ask", bid: "stripe-bid" };

/**
 * A group of settings under a subheading (Execution, Safety, Market Feeds...): the name in capitals with a rule after it, the cards
 * below it a clear gap apart, and a bigger gap to the next group. A group none of whose settings shows (Basic hides the Advanced
 * ones) is not drawn.
 */
export function Group(props: { id: string; title: string; hint?: ReactNode; children: ReactNode; className?: string }) {
  if (Children.toArray(props.children).length === 0) return null;
  return (
    <section data-setup-group={props.id} aria-label={props.title} className={props.className}>
      <div className="mb-3 flex items-center gap-3">
        <h2 className="shrink-0 text-[11px] font-bold uppercase leading-4 tracking-[0.16em] text-fg-dim" data-setup-group-title>
          {props.title}
        </h2>
        <span className="h-px min-w-4 flex-1 bg-line" aria-hidden />
        {props.hint && <span className="min-w-0 truncate text-xs text-fg-faint">{props.hint}</span>}
      </div>
      <div className={CARD_GAP}>{props.children}</div>
    </section>
  );
}

/** The groups of a tab: a wide gap between one group and the next. */
export const GROUPS_GAP = "space-y-7";

/**
 * One feature of Setup as a card: its name, one line of plain words, and on the right its state and its switch or control (`aside`).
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
  /** the kind of card: a stripe at its left edge */
  stripe?: Stripe;
  /** a small glyph before the name */
  glyph?: ReactNode;
  className?: string;
}) {
  const data = Object.fromEntries(Object.entries(props.data ?? {}).map(([name, value]) => [`data-${name}`, value]));
  return (
    <section data-setup-control={props.id} data-setup-row={props.row} data-setting-card {...data} className={cx(CARD, props.stripe && STRIPE[props.stripe], props.tone === "bad" && "!border-ask/60 stripe-ask", props.className)}>
      <div className="set-card-hd !items-center !border-b-0 min-h-[52px]">
        {props.glyph && <span className="shrink-0 text-fg-dim">{props.glyph}</span>}
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
            <h3 className={NAME} data-setting-name>
              {props.title}
            </h3>
            {props.tag}
          </div>
          {props.hint && (
            <p className={HINT} data-setting-hint>
              {props.hint}
            </p>
          )}
        </div>
        {props.aside && <div className="flex shrink-0 flex-wrap items-center justify-end gap-2.5">{props.aside}</div>}
      </div>
      {props.children && <div className="space-y-3 border-t border-line px-4 py-3.5 text-xs text-fg-dim empty:hidden">{props.children}</div>}
      {props.advanced && (
        <AdvancedFold id={props.id ?? props.row} holds={[...(props.id ? [props.id] : []), ...(props.advancedHolds ?? [])]} className="border-t border-line px-4 py-2">
          {props.advanced}
        </AdvancedFold>
      )}
      {props.details && (
        <Details id={props.id ?? props.row} label={props.detailsLabel} holds={[...(props.id ? [props.id] : []), ...(props.holds ?? [])]} className="border-t border-line px-4 py-2" bodyClassName="pb-1.5">
          {props.details}
        </Details>
      )}
    </section>
  );
}

/**
 * A card that starts folded: its name and one line of what it holds; a click (or a search hit on its control) unfolds it. What it
 * holds is drawn only while it is open.
 */
export function Fold(props: { id: string; title: string; hint: ReactNode; aside?: ReactNode; holds?: readonly string[]; children: ReactNode; stripe?: Stripe }) {
  const [open, setOpen] = useState(false);
  useFocusOpen([props.id, ...(props.holds ?? [])], () => setOpen(true));
  return (
    <section data-setup-control={props.id} data-fold-open={open ? "1" : "0"} data-setting-card className={cx(CARD, props.stripe && STRIPE[props.stripe])}>
      <button type="button" className="flex min-h-[52px] w-full items-center gap-3 rounded-card px-4 py-3 text-left hover:bg-ink-750 focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-2 focus-visible:outline-fg-faint" aria-expanded={open} title={`${open ? "Fold" : "Unfold"}: ${props.title}`} data-fold-toggle onClick={() => setOpen(!open)}>
        <Chevron open={open} />
        <span className="min-w-0 flex-1">
          <span className={cx("block", NAME)} data-setting-name>
            {props.title}
          </span>
          <span className={cx("block", HINT)} data-setting-hint>
            {props.hint}
          </span>
        </span>
        {props.aside && <span className="flex shrink-0 items-center gap-2.5">{props.aside}</span>}
      </button>
      {open && <div className="space-y-3 border-t border-line px-4 py-3.5 text-xs text-fg-dim">{props.children}</div>}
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

/**
 * A warning that must be seen, not folded away: an amber box with a mark, in the body of a card right by the switch it is about
 * (the dead man's switch, Instant Flatten, the plain-file key store). `data` names it for tests and styles.
 */
export function Callout(props: { children: ReactNode; data?: string; className?: string }) {
  return (
    <div role="note" className={cx("flex items-start gap-2.5 rounded-ctl border border-amber/50 bg-amber/10 px-3 py-2.5 text-xs leading-snug text-fg", props.className)} data-callout={props.data ?? "amber"}>
      <span className="mt-px inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full border border-amber/70 text-[10px] font-bold leading-none text-amber" aria-hidden>
        !
      </span>
      <div className="min-w-0 flex-1">{props.children}</div>
    </div>
  );
}

/** A line of small print: the technical text of a Details. */
export function Note(props: { children: ReactNode; className?: string }) {
  return <p className={cx("text-xs leading-relaxed text-fg-dim", props.className)}>{props.children}</p>;
}

/** A line to copy (a command, an address) with its Copy button. */
export function CopyLine(props: { text: string; what: string; className?: string; mark?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className={cx("flex items-center gap-2", props.className)}>
      <code className="num min-w-0 flex-1 truncate rounded-ctl border border-line-strong bg-input px-2 py-1.5 text-xs text-fg-strong" title={props.text} data-copy-line={props.mark ?? ""}>
        {props.text}
      </code>
      <button
        type="button"
        className="btn shrink-0"
        title={`Copy the ${props.what} to the clipboard`}
        onClick={() =>
          navigator.clipboard
            .writeText(props.text)
            .then(() => {
              setCopied(true);
              toast(`${props.what[0].toUpperCase()}${props.what.slice(1)} copied`, "ok");
              setTimeout(() => setCopied(false), 2500);
            })
            .catch((error) => toast(`The ${props.what} was not copied: ${explainError(error)}`, "warn"))
        }
      >
        {copied ? "Copied" : "Copy"}
      </button>
    </div>
  );
}

/** The one main button of a tab: the lime of the one primary action of a screen that has no market side. */
export const MAIN_BUTTON = "btn btn-lime px-5 py-2 text-xs";

/** The other buttons of the first screen: graphite, the same `.btn` as every button of Setup. */
export const SOFT_BUTTON = "btn px-4 py-2";

/** A button inside a table row or a dense list: the same look, one step shorter. */
export const ROW_BUTTON = "btn !px-2 !py-0.5";

/** A path, an address or a token in a box of its own: an input's surface, never a card. */
export const CODE_BOX = "num rounded-ctl border border-line-strong bg-input px-2.5 py-1.5 text-xs text-fg-strong";

/** One setting inside the body of a card: its name and a few words on the left, its control on the right (`lead` puts a switch before the name). */
export function Line(props: { label: ReactNode; hint?: ReactNode; lead?: ReactNode; error?: string | null; className?: string; /** the control on the right; a line that is only a switch and its words has none */ children?: ReactNode; /** width of the control column */ control?: string }) {
  return (
    <div className={cx("flex items-center gap-3 py-1.5", props.className)}>
      {props.lead}
      <div className="min-w-0 flex-1">
        <div className="text-xs font-semibold text-fg" data-setting-name>
          {props.label}
        </div>
        {props.error ? <div className="text-2xs leading-snug text-ask">{props.error}</div> : props.hint && <div className="text-2xs leading-snug text-fg-faint" data-setting-hint>{props.hint}</div>}
      </div>
      {props.children != null && <div className={cx("shrink-0", props.control ?? "w-[150px]")}>{props.children}</div>}
    </div>
  );
}
