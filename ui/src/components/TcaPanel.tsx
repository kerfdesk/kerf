// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The Execution Leak Audit (TCA) section of the ANALYTICS tab: one sentence that names the main leak
// of the range, and under it four small cards (fees, adverse selection, funding, slippage and stop
// overrun) with a bar each that compares the costs on one scale. Read from the core's
// `GET /api/analytics/tca`; the words and the numbers are made in ../tca.ts. The section folds to its
// sentence and remembers whether it is open, one answer for the compact tab and one for the larger window.

import { useEffect, useId, useRef, useState } from "react";
import { bottomHeightPref } from "../deskPrefs";
import { currentDesk } from "../deskShell";
import { explainError } from "../errors";
import { useFeeTier } from "../feeTier";
import { cx } from "../format";
import { createPref } from "../prefs";
import { get, useStore } from "../store";
import { captionOf, readTca, tcaCards, tcaUrl, TCA_HINT, TCA_NOTES, TCA_TITLE, verdictOf, type TcaCard, type TcaRow, type TcaView } from "../tca";
import type { Tone } from "../analytics";
import type { JournalRange } from "../types";
import { EmptyState } from "./ui";

export type TcaLayout = "dock" | "full";

const POLL_MS = 10_000;

type Fold = "open" | "closed";

const isFold = (value: string): value is Fold => value === "open" || value === "closed";

/** The larger window opens the audit when the screen is tall enough to keep the curve in view beside it. */
const tallScreen = typeof window !== "undefined" && window.innerHeight >= 860;

const folds = {
  dock: createPref<Fold>("kerf.analytics.tca.dock", "closed", isFold),
  full: createPref<Fold>("kerf.analytics.tca.full", tallScreen ? "open" : "closed", isFold),
};

/** The audit grew the bottom panel when it opened: it gives the height back when it folds. */
let grewPanel = false;

/** Opens or folds the audit. In the bottom panel at its standard height the four cards do not fit, so opening takes the tall height and folding gives it back. */
function toggleFold(layout: TcaLayout, open: boolean, from: HTMLElement) {
  if (layout === "dock") {
    if (!open && from.closest('[data-bottom-panel="standard"]')) {
      bottomHeightPref.set("tall");
      grewPanel = true;
    } else if (open && grewPanel && from.closest('[data-bottom-panel="tall"]')) {
      bottomHeightPref.set("standard");
      grewPanel = false;
    }
  }
  folds[layout].set(open ? "closed" : "open");
}

/** Whether the audit is open in this layout (the tab makes room for it). */
export function useTcaOpen(layout: TcaLayout): boolean {
  return folds[layout].use() === "open";
}

const TONE_CLASS: Record<Tone, string> = { pos: "text-bid", neg: "text-ask", flat: "text-fg-dim", none: "text-fg" };
const BAR_CLASS: Record<Tone, string> = { pos: "bg-bid", neg: "bg-ask", flat: "bg-fg-faint", none: "bg-fg-faint" };

/**
 * `GET /api/analytics/tca` for a range: at once, again when the range changes, when the session's fill
 * count moves and every 10 s while the page is visible. An error is reported and the last answer stays.
 */
function useTca(range: JournalRange): { view: TcaView | null; error: string } {
  const [view, setView] = useState<TcaView | null>(null);
  const [error, setError] = useState("");
  const [bump, setBump] = useState(0);
  const fills = useStore((s) => s.state?.session.fills ?? 0);
  const seen = useRef(fills);
  useEffect(() => {
    if (seen.current === fills) return;
    seen.current = fills;
    // the analytics ask at 400 ms; the audit a moment later, so the two answers describe the same fills
    const timer = setTimeout(() => setBump((n) => n + 1), 500);
    return () => clearTimeout(timer);
  }, [fills]);
  useEffect(() => {
    let alive = true;
    let busy = false;
    const load = async () => {
      if (busy) return;
      busy = true;
      try {
        const next = readTca(await get<unknown>(tcaUrl(range, currentDesk().dayStartH)));
        if (!alive) return;
        if (next) setView(next);
        setError(next ? "" : "the answer is not an audit");
      } catch (e) {
        if (alive) setError(explainError(e));
      } finally {
        busy = false;
      }
    };
    void load();
    const timer = setInterval(() => {
      if (!document.hidden) void load();
    }, POLL_MS);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [range, bump]);
  return { view, error };
}

// the sentence

function Sentence(props: { view: TcaView | null; error: string }) {
  const { view, error } = props;
  if (!view) {
    return (
      <span className="min-w-[13rem] flex-1 text-read text-fg-faint" title={error ? `The audit is not loaded: ${error}` : "Reading the fills of this range"}>
        <span data-tca-verdict="loading">{error ? "Execution audit not loaded" : "Reading the audit…"}</span>
      </span>
    );
  }
  const verdict = verdictOf(view);
  // the sentence is whole: in a tab too narrow for it beside the title it goes under the title, and wraps if it must
  return (
    <span className="min-w-[13rem] flex-1 text-read" title={verdict.text}>
      {verdict.kind === "leak" ? (
        <span data-tca-verdict="leak" data-tca-key={verdict.key}>
          <span className="text-fg-dim">{verdict.lead}</span>
          <span className="font-semibold text-fg-strong">{verdict.phrase}</span>
          {verdict.amount && (
            <>
              <span className="text-fg-dim">, </span>
              <span className="num font-semibold text-ask">{verdict.amount}</span>
            </>
          )}
        </span>
      ) : (
        <span data-tca-verdict={verdict.kind} className={verdict.kind === "clean" ? "text-fg-dim" : "text-fg-faint"}>
          {verdict.text}
        </span>
      )}
    </span>
  );
}

// the tiles: what this range cost, in one look (the cards under them keep the detail)

/** The tiles in the order a trader reads a cost: what was paid, what slippage and the markout took, how much was passive, what holding cost. */
const TILES: { id: string; label: string }[] = [
  { id: "fees_paid", label: "Fees paid" },
  { id: "slippage", label: "Slippage vs arrival" },
  { id: "adverse_30s", label: "Markout 30 s" },
  { id: "maker_share", label: "Maker share" },
  { id: "funding_net", label: "Funding" },
  { id: "stop_overrun", label: "Stop overrun" },
];

function Tiles(props: { cards: TcaCard[] }) {
  const rows = new Map(props.cards.flatMap((card) => card.rows).map((row) => [row.id, row]));
  return (
    <div className="mb-2 grid grid-cols-3 gap-2 min-[920px]:grid-cols-6" data-tca-tiles>
      {TILES.map((tile) => {
        const row = rows.get(tile.id);
        if (!row) return null;
        return (
          <div key={tile.id} className="min-w-0 rounded-ctl inset px-2.5 py-1.5" title={`${tile.label}. ${row.hint}`} data-tca-tile={tile.id} data-missing={row.missing ? "1" : "0"}>
            <div className="truncate text-caption font-medium uppercase tracking-[0.08em] text-fg-faint">{tile.label}</div>
            <div className="flex min-w-0 items-baseline gap-1.5">
              <span className={cx("num truncate text-value font-semibold", row.missing ? "text-fg-faint" : TONE_CLASS[row.tone])} data-tca-tile-value>
                {row.value}
              </span>
              {row.bps && !row.missing && <span className="num shrink-0 text-read text-fg-faint">{row.bps}</span>}
            </div>
          </div>
        );
      })}
    </div>
  );
}

// the cards

function RowView(props: { row: TcaRow }) {
  const { row } = props;
  return (
    <div className="min-w-0" title={row.hint} data-tca-row={row.id} data-missing={row.missing ? "1" : "0"}>
      <div className="flex min-w-0 items-baseline justify-between gap-2">
        <div className="flex min-w-0 items-baseline gap-1.5">
          <span className="min-w-0 truncate text-caption uppercase tracking-wider text-fg-faint" title={row.hint}>
            {row.label}
          </span>
          {row.scope && (
            <span className="shrink-0 text-read text-fg-faint" data-tca-scope>
              {row.scope}
            </span>
          )}
        </div>
        <span className={cx("num min-w-0 truncate text-right text-read font-semibold", TONE_CLASS[row.tone])} aria-label={row.missing ? `${row.label}: not recorded` : undefined} data-tca-value>
          {row.value}
        </span>
      </div>
      {(row.bar || (row.missing && row.bps !== null)) && (
        <div className="flex items-center gap-2" data-tca-bar-row>
          <div className="h-1 min-w-0 flex-1 overflow-hidden rounded-full bg-ink-800" aria-hidden>
            {row.bar && row.bar.fraction > 0 && <div className={cx("h-full rounded-full", BAR_CLASS[row.bar.tone])} style={{ width: `${(row.bar.fraction * 100).toFixed(1)}%` }} data-tca-bar={row.bar.fraction.toFixed(3)} />}
          </div>
          {row.missing ? (
            <span className="shrink-0 text-read text-fg-faint" data-tca-missing>
              not recorded
            </span>
          ) : (
            <span className={cx("num shrink-0 text-read", TONE_CLASS[row.tone])}>{row.bps}</span>
          )}
        </div>
      )}
    </div>
  );
}

function CardView(props: { card: TcaCard }) {
  const { card } = props;
  return (
    <div className={cx("flex min-w-0 flex-col gap-1 rounded-ctl border bg-ink-900 px-2.5 py-1.5", card.main ? "border-ask/50" : "border-line")} data-tca-card={card.key} data-tca-main={card.main ? "1" : "0"}>
      <div className="flex min-w-0 items-center gap-1.5">
        <span className="min-w-0 flex-1 truncate text-caption font-semibold uppercase tracking-[0.08em] text-fg-strong" title={`${card.title}: ${card.question}`}>
          {card.title}
        </span>
        {card.main && (
          <span className="chip shrink-0 border-ask/60 py-0 text-ask" title="The biggest cost of this range">
            Main leak
          </span>
        )}
      </div>
      <div className="-mt-0.5 truncate text-read text-fg-faint" title={card.question} data-tca-gist>
        {card.gist}
      </div>
      {card.rows.map((row) => (
        <RowView key={row.id} row={row} />
      ))}
      {card.caption && (
        <div className="truncate text-read text-fg-faint" title={card.captionHint ?? card.caption} data-tca-caption>
          {card.caption}
        </div>
      )}
      {card.advice && (
        <div className="text-read leading-[14px] text-fg-dim" data-tca-advice>
          {card.advice}
        </div>
      )}
    </div>
  );
}

function Notes() {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <div className="mt-1.5" data-tca-notes>
      <button type="button" className="flex items-center gap-1.5 py-0.5 text-caption font-semibold uppercase tracking-[0.1em] text-fg-faint hover:text-fg" aria-expanded={open} aria-controls={id} title={`${open ? "Hide" : "Show"}: how each number is computed`} data-tca-notes-toggle onClick={() => setOpen(!open)}>
        <span className={cx("inline-block w-2 leading-none transition-transform", open && "rotate-90")} aria-hidden>
          ▸
        </span>
        How these numbers are computed
      </button>
      {open && (
        <dl id={id} className="mt-1 grid gap-x-4 gap-y-1 text-read text-fg-dim min-[920px]:grid-cols-2" data-tca-notes-body>
          {TCA_NOTES.map((note) => (
            <div key={note.title} className="min-w-0">
              <dt className="inline font-semibold text-fg">{note.title}. </dt>
              <dd className="inline">{note.text}</dd>
            </div>
          ))}
        </dl>
      )}
    </div>
  );
}

// the section

export function TcaSection(props: { layout: TcaLayout; range: JournalRange; /** the audit is the page (REVIEW): it is open whatever the fold says */ always?: boolean }) {
  const { layout, range } = props;
  const folded = folds[layout].use() !== "open";
  const open = props.always === true || !folded;
  const answer = useTca(range);
  const { error } = answer;
  // an answer for another range is kept (dimmed) while the next one loads; if the next one fails it is not shown as this range's
  const outdated = answer.view !== null && answer.view.range !== range;
  const view = outdated && error ? null : answer.view;
  const tier = useFeeTier();
  const bodyId = useId();
  const cards = view && view.fills > 0 ? tcaCards(view, tier?.tier ?? null) : null;
  return (
    <section className={cx("shrink-0 border-b border-line", outdated && "opacity-50")} aria-label={TCA_TITLE} data-tca data-tca-open={open ? "1" : "0"} data-tca-layout={layout} data-tca-range={view?.range ?? ""}>
      <div className="flex items-center gap-2 px-3">
        <button
          type="button"
          className="-ml-1 flex min-h-[24px] min-w-0 flex-1 flex-wrap items-center gap-x-2 rounded-ctl px-1 py-[3px] text-left hover:bg-ink-800/70"
          aria-expanded={open}
          aria-controls={bodyId}
          title={`${open ? "Fold" : "Unfold"} the ${TCA_TITLE}. ${TCA_HINT}`}
          data-tca-toggle
          onClick={(event) => toggleFold(layout, open, event.currentTarget)}
        >
          <span className={cx("inline-block w-2 shrink-0 text-read leading-none text-fg-dim transition-transform", open && "rotate-90")} aria-hidden>
            ▸
          </span>
          <span className="label shrink-0 whitespace-nowrap">{TCA_TITLE}</span>
          <Sentence view={view} error={error} />
        </button>
        {open && view && (
          <span className="num hidden min-w-0 shrink truncate text-read text-fg-faint min-[1100px]:block" title="The range, the fills read and the volume they traded" data-tca-caption-range>
            {captionOf(view, range)}
            {error && <span className="text-amber" title={`Not refreshed: ${error}`}> · not refreshed</span>}
          </span>
        )}
      </div>
      <div id={bodyId} hidden={!open} className="px-3 pb-2 pt-0.5" data-tca-body>
        {open && (cards ? (
          <>
            <Tiles cards={cards} />
            <div className="grid grid-cols-1 gap-2 min-[560px]:grid-cols-2 min-[920px]:grid-cols-4" data-tca-cards>
              {cards.map((card) => (
                <CardView key={card.key} card={card} />
              ))}
            </div>
            <Notes />
          </>
        ) : (
          <div className="rounded-ctl border border-dashed border-line" data-tca-empty>
            {view ? (
              <EmptyState name="tca" className="min-h-0 py-3" title="No fills in this range yet" hint="Each fill adds its fees, slippage against arrival, markout and maker share." />
            ) : (
              <EmptyState name="tca" className="min-h-0 py-3" title={error ? "The audit is not available" : "Reading the audit"} hint={error || undefined} />
            )}
          </div>
        ))}
      </div>
    </section>
  );
}
