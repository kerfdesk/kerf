// The pieces every section of the Docs page is built from: a section and a sub-section with an anchor, a code block with a Copy
// button, a table that turns into cards on a phone, numbered steps, a warning, the keys of a hotkey, and the mini markup of the
// texts (`code` between backticks). No router, no markdown library, nothing that asks the network for anything.

import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";

export function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(" ");
}

/** An outbound link: a plain anchor, no opener. The site it leads to is told this website's origin and nothing more (`Referrer-Policy` in `public/_headers`). */
export function Ext(props: { href: string; className?: string; children: ReactNode }) {
  return (
    <a href={props.href} rel="noopener" className={props.className ?? "link"}>
      {props.children}
    </a>
  );
}

/** A text with `code` between backticks: the code is drawn as code, the rest as it is. An odd backtick is left as text. */
export function Rich(props: { text: string }) {
  const parts = props.text.split("`");
  if (parts.length % 2 === 0) return <>{props.text}</>;
  return (
    <>
      {parts.map((part, index) =>
        index % 2 === 1 ? (
          <code key={index} className={part.length <= 36 ? "code whitespace-nowrap" : "code break-words"}>
            {part}
          </code>
        ) : (
          <Fragment key={index}>{part}</Fragment>
        ),
      )}
    </>
  );
}

// ---- the clipboard ----

/**
 * Puts a text on the clipboard. The site's Permissions-Policy (public/_headers) switches the asynchronous clipboard off for this
 * document (clipboard-write=()), so `navigator.clipboard` refuses here and the selection copy does the work; where the policy is
 * not sent (a dev server) the asynchronous one goes first. Resolves with whether the text was copied.
 */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // refused or absent: the selection copy below
  }
  const before = document.activeElement as HTMLElement | null;
  const area = document.createElement("textarea");
  area.value = text;
  area.setAttribute("readonly", "");
  area.setAttribute("aria-hidden", "true");
  area.tabIndex = -1;
  area.className = "fixed left-0 top-0 h-px w-px opacity-0";
  document.body.appendChild(area);
  area.focus({ preventScroll: true });
  area.select();
  let copied = false;
  try {
    copied = document.execCommand("copy");
  } catch {
    copied = false;
  }
  area.remove();
  before?.focus?.({ preventScroll: true });
  return copied;
}

const COPY_BUTTON = "shrink-0 rounded-[3px] border border-line bg-ink-850 px-2 py-0.5 font-sans text-2xs font-semibold uppercase tracking-[0.08em] text-fg-dim hover:border-ink-600 hover:text-fg-strong";

/** A small Copy button. It says Copied for a moment, or Copy failed when the browser would not let the page copy. */
export function CopyButton(props: { text: string; what?: string; className?: string }) {
  const [state, setState] = useState<"idle" | "done" | "failed">("idle");
  const timer = useRef(0);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  return (
    <button
      type="button"
      data-doc-copy
      className={cx(COPY_BUTTON, props.className)}
      aria-label={props.what ? `Copy ${props.what}` : "Copy"}
      onClick={() => {
        void copyText(props.text).then((copied) => {
          setState(copied ? "done" : "failed");
          window.clearTimeout(timer.current);
          timer.current = window.setTimeout(() => setState("idle"), 1800);
        });
      }}
    >
      {state === "done" ? "Copied" : state === "failed" ? "Copy failed" : "Copy"}
    </button>
  );
}

/** A command or a config block, character for character: a language tag and Copy above it, sideways scroll inside it, never in the page. */
export function Code(props: { code: string; lang?: string; className?: string }) {
  return (
    <div className={cx("min-w-0 overflow-hidden rounded-ctl border border-line bg-ink-900", props.className)} data-doc-code>
      <div className="flex items-center justify-between gap-2 border-b border-line bg-ink-800 px-2.5 py-1">
        <span className="font-mono text-2xs uppercase tracking-[0.1em] text-fg-faint">{props.lang ?? "text"}</span>
        <CopyButton text={props.code} />
      </div>
      {/* focusable, so that the keyboard can scroll a long line */}
      <pre tabIndex={0} className="overflow-x-auto p-3 font-mono text-[13px] leading-5 text-fg-dim">
        <code>{props.code}</code>
      </pre>
    </div>
  );
}

// ---- keys ----

/** One keycap. */
export function Kbd(props: { children: ReactNode }) {
  return <kbd className="num rounded-[3px] border border-ink-600 bg-ink-800 px-1.5 py-px text-[12px] leading-[18px] text-fg">{props.children}</kbd>;
}

/** One key combination as keycaps: `Ctrl+Alt+B` is three of them. */
function Combo(props: { combo: string }) {
  const keys = props.combo.split("+");
  return (
    <span className="inline-flex flex-wrap items-center gap-1">
      {keys.map((key, index) => (
        <Fragment key={index}>
          {index > 0 && (
            <span className="text-fg-faint" aria-hidden="true">
              +
            </span>
          )}
          <Kbd>{key}</Kbd>
        </Fragment>
      ))}
    </span>
  );
}

/** The default key of a hotkey as keycaps; "A to B" is a range; an empty text is "none". */
export function Keys(props: { keys: string }) {
  if (!props.keys) return <span className="text-fg-faint">none</span>;
  const ends = props.keys.split(" to ");
  return (
    <span className="inline-flex flex-wrap items-center gap-x-1.5 gap-y-1">
      {ends.map((end, index) => (
        <Fragment key={index}>
          {index > 0 && <span className="text-fg-faint">to</span>}
          <Combo combo={end} />
        </Fragment>
      ))}
    </span>
  );
}

// ---- sections and anchors ----

/** The small glyph next to a heading: a link to that heading. It follows the anchor, and the address then names it. */
export function AnchorGlyph(props: { target: string; label: string }) {
  return (
    <a href={`#${props.target}`} aria-label={`Link to ${props.label}`} className="shrink-0 rounded-ctl px-1 font-mono text-[0.7em] font-normal text-fg-faint hover:text-fg-strong">
      #
    </a>
  );
}

/** A section of the page: a heading with its anchor, a lead, then the content. */
export function DocSection(props: { id: string; title: string; lead?: ReactNode; children: ReactNode }) {
  return (
    <section id={props.id} aria-labelledby={`${props.id}-title`} data-doc-section={props.id} className="scroll-mt-4 border-t border-line py-10 first:border-t-0 first:pt-2 sm:py-12">
      <h2 id={`${props.id}-title`} className="flex items-baseline gap-1 text-[26px] font-semibold leading-tight tracking-[-0.01em] text-fg-strong sm:text-[30px]">
        {props.title}
        <AnchorGlyph target={props.id} label={props.title} />
      </h2>
      {props.lead && <div className="mt-3 max-w-[68ch] text-[15px] leading-6 text-fg-dim">{props.lead}</div>}
      <div className="mt-7 space-y-9">{props.children}</div>
    </section>
  );
}

/** A sub-section: a smaller heading with its own anchor, an optional lead. */
export function Sub(props: { id: string; title: string; lead?: ReactNode; children?: ReactNode }) {
  return (
    <div id={props.id} data-doc-sub={props.id} className="min-w-0 scroll-mt-4">
      <h3 className="flex items-baseline gap-1 text-[18px] font-semibold leading-snug text-fg-strong">
        {props.title}
        <AnchorGlyph target={props.id} label={props.title} />
      </h3>
      {props.lead && <div className="mt-1.5 max-w-[68ch] text-[14px] leading-6 text-fg-dim">{props.lead}</div>}
      {props.children && <div className="mt-4 space-y-4">{props.children}</div>}
    </div>
  );
}

// ---- steps and notes ----

export interface StepItem {
  /** the number it has in its list: a filtered list keeps the numbers the whole list has */
  n: number;
  id?: string;
  children: ReactNode;
}

/** Numbered steps. Each is an entry of the filter (`data-doc-unit`), unless `unit` is false (the steps inside a function's entry). */
export function Steps(props: { items: StepItem[]; unit?: boolean }) {
  return (
    <ol className="space-y-4">
      {props.items.map((item) => (
        <li key={item.n} id={item.id} value={item.n} data-doc-unit={props.unit === false ? undefined : ""} className="flex min-w-0 scroll-mt-4 gap-3">
          <span className="num mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full border border-ink-600 bg-ink-800 text-xs font-semibold text-fg" aria-hidden="true">
            {item.n}
          </span>
          <div className="min-w-0 flex-1 space-y-2.5 text-[15px] leading-6 text-fg-dim">{item.children}</div>
        </li>
      ))}
    </ol>
  );
}

/** A warning that stays true, in the warning tone. `unit`: it is an entry of the filter. */
export function Note(props: { children: ReactNode; label?: string; unit?: boolean }) {
  return (
    <aside data-doc-note data-doc-unit={props.unit ? "" : undefined} className="max-w-[84ch] rounded-card border border-amber/30 bg-amber/[0.06] px-3.5 py-3 text-[14px] leading-6 text-fg-dim">
      <span className="mr-2 font-mono text-xs font-semibold uppercase tracking-[0.1em] text-amber">{props.label ?? "Note"}</span>
      {props.children}
    </aside>
  );
}

// ---- tables ----

export interface TableColumn {
  label: string;
  className?: string;
  /** on a phone, where a row is a card, this cell has no label of its own (its words say what it is) */
  bare?: boolean;
}

export interface TableRow {
  id: string;
  cells: ReactNode[];
}

const CELL_LABEL =
  "max-md:before:mb-0.5 max-md:before:block max-md:before:font-sans max-md:before:text-2xs max-md:before:font-medium max-md:before:uppercase max-md:before:tracking-[0.1em] max-md:before:text-fg-faint max-md:before:content-[attr(data-label)]";

/**
 * A real table with a header row. From 768 px up it scrolls sideways inside its own box when it is wider than the page; below that
 * each row becomes a card, its first cell the title and the others labelled with their column. Each row is an entry of the filter.
 */
export function DocTable(props: { caption: string; columns: TableColumn[]; rows: TableRow[] }) {
  return (
    <div className="min-w-0 md:overflow-x-auto md:rounded-card md:border md:border-line md:bg-ink-850" data-doc-table>
      <table className="w-full text-left max-md:block">
        <caption className="sr-only">{props.caption}</caption>
        <thead className="max-md:sr-only">
          <tr className="bg-ink-800">
            {props.columns.map((column) => (
              <th key={column.label} scope="col" className={cx("th", column.className)}>
                {column.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="max-md:block">
          {props.rows.map((row) => (
            <tr key={row.id} id={row.id} data-doc-unit className="scroll-mt-4 max-md:mb-2.5 max-md:block max-md:rounded-card max-md:border max-md:border-line max-md:bg-ink-850 max-md:p-3.5">
              {row.cells.map((cell, index) => (
                <td
                  key={index}
                  data-label={props.columns[index]?.label}
                  className={cx(
                    "min-w-0 break-words text-[14px] leading-6 text-fg-dim md:border-t md:border-line/60 md:px-3 md:py-2.5 md:align-top max-md:block max-md:py-1",
                    index === 0 ? "text-fg max-md:pb-1.5" : props.columns[index]?.bare ? "" : CELL_LABEL,
                    props.columns[index]?.className,
                  )}
                >
                  {cell}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** A small label such as a method or an auth kind. */
export function Tag(props: { children: ReactNode; className?: string }) {
  return <span className={cx("chip whitespace-nowrap", props.className)}>{props.children}</span>;
}

// ---- a list of blocks: sentences, code and links, in the order they are read ----

export type Block = string | { code: string; lang?: string } | { link: string; label: string; external?: boolean };

/** The texts of the blocks, for the filter (a code block counts, a link counts by its label). */
export function blocksText(blocks: readonly Block[]): string[] {
  return blocks.map((block) => (typeof block === "string" ? block : "code" in block ? block.code : block.label));
}

/** Sentences as paragraphs (with `code`), code as a code block, a link as a line with an arrow. */
export function Blocks(props: { blocks: readonly Block[] }) {
  return (
    <>
      {props.blocks.map((block, index) => {
        if (typeof block === "string") return <p key={index} className="max-w-[68ch]"><Rich text={block} /></p>;
        if ("code" in block) return <Code key={index} code={block.code} lang={block.lang} />;
        return (
          <p key={index} className="max-w-[68ch]">
            {block.external ? (
              <Ext href={block.link} className="link">
                {block.label} <span aria-hidden="true">&#8599;</span>
              </Ext>
            ) : (
              <a href={block.link} className="link">
                {block.label}
              </a>
            )}
          </p>
        );
      })}
    </>
  );
}
