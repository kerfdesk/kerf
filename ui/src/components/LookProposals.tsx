// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The notice of a theme or a layout an agent proposed (v1.2.3), and the section of the PROPOSALS tab that lists them. A look is not an order: there is
// nothing to confirm and no key to press. A theme card shows its name and the colours that tell most, and has Preview (this page only, saves nothing, with a
// bar that says so and ends by itself), Apply (the desk writes the theme file, keeping the one you have as kerf-theme.toml.bak) and Reject. A layout card lists
// the panels it holds as this page's own import reads them, and has Apply (a new layout of its own, never over one of yours) and Reject. What an agent wrote
// (its name, the title, the reason) is drawn as text. The rules and the words are src/lookProposals.ts; the requests are src/lookProposalsStore.ts.

import { useEffect, useState } from "react";
import { cx, fmtClock } from "../format";
import { applyBlock, describe, kindName, LAYOUT_HINT, leftWords, panelsLine, previewTheme, previewWords, resultOf, reviewLayout, sourceOf, STATUS_WORD, THEME_HINT, themeNotes, type Leaving } from "../lookProposals";
import { applyLook, endPreview, previewLook, rejectLook, switchToLayout, undoLook, useLookCount, useLookLeaving, useLooks, usePreview, type LookView } from "../lookProposalsStore";
import { get } from "../store";
import { openBottomTab } from "../openPanel";
import type { LookProposal, LookStatus } from "../types";
import { toneClass } from "./ProposalsParts";

// ---- what the page reads of a proposal that waits: its payload, once

interface Payload {
  state: "loading" | "ready" | "gone";
  payload?: unknown;
}

const payloads = new Map<string, Payload>();
const waiters = new Set<() => void>();

/** The proposal's payload (a read of the desk; the push carries a description only), fetched once for a card and kept while the card is there. */
function usePayload(id: string): Payload {
  const [, tick] = useState(0);
  useEffect(() => {
    const wake = () => tick((n) => n + 1);
    waiters.add(wake);
    if (!payloads.has(id)) {
      payloads.set(id, { state: "loading" });
      get<{ payload: unknown }>(`/api/look-proposals/${encodeURIComponent(id)}`).then(
        (read) => {
          payloads.set(id, { state: "ready", payload: read.payload });
          waiters.forEach((w) => w());
        },
        () => {
          payloads.set(id, { state: "gone" });
          waiters.forEach((w) => w());
        },
      );
    }
    return () => {
      waiters.delete(wake);
    };
  }, [id]);
  // what is kept is what is on screen: a long session does not collect payloads
  if (payloads.size > 24) for (const key of [...payloads.keys()].slice(0, payloads.size - 24)) payloads.delete(key);
  return payloads.get(id) ?? { state: "loading" };
}

// ---- the parts of a card

/** The colours that tell most about a theme, as small squares: a swatch is drawn from a colour the page checked (`readLook`), never from text. */
function Swatches(props: { p: LookProposal }) {
  const swatches = props.p.summary.swatches ?? [];
  if (swatches.length === 0) return null;
  return (
    <span className="flex shrink-0 items-center gap-0.5" data-look-swatches aria-hidden="true">
      {swatches.map((s) => (
        <span key={s.token} className="h-4 w-4 rounded-ctl border border-line-strong" style={{ backgroundColor: s.color }} title={`${s.token} ${s.color}`} data-look-swatch={s.token} />
      ))}
    </span>
  );
}

function Notes(props: { p: LookProposal }) {
  const { p } = props;
  const read = usePayload(p.id);
  if (read.state !== "ready") return null;
  if (p.kind === "theme") {
    const notes = themeNotes(previewTheme(read.payload));
    return (
      <>
        {p.summary.background_image && (
          <p className="text-read leading-snug text-fg-dim" data-look-note="picture">
            It names a background picture from your config folder: the picture shows after Apply, not in the preview.
          </p>
        )}
        {notes.slice(0, 2).map((note) => (
          <p key={note} className="text-read leading-snug text-amber" data-look-note="page">
            {note}
          </p>
        ))}
        {notes.length > 2 && <p className="text-read leading-snug text-amber">and {notes.length - 2} more things this desk does not use of it.</p>}
      </>
    );
  }
  const review = reviewLayout(read.payload, p.title);
  if (!review.ok) {
    return (
      <p className="text-read leading-snug text-ask-soft" data-look-note="refused">
        This KERF's import refuses it: {review.error}. Reject it.
      </p>
    );
  }
  return (
    <>
      <p className="break-words text-read leading-snug text-fg" data-look-panels>
        {panelsLine(review.panels)}
      </p>
      {review.notes.slice(0, 3).map((note) => (
        <p key={note} className="break-words text-read leading-snug text-amber" data-look-note="page">
          {note}
        </p>
      ))}
    </>
  );
}

function Buttons(props: { p: LookProposal; view: LookView; preview: string | null }) {
  const { p, view } = props;
  const busy = view.busy.includes(p.id);
  const block = applyBlock(p, { now: view.now, viewOnly: view.viewOnly, busy });
  const previewing = props.preview === p.id;
  const fresh = view.fresh.includes(p.id);
  return (
    <div className="space-y-1">
      <div className={cx("grid gap-2", p.kind === "theme" ? "grid-cols-3" : "grid-cols-2")}>
        {p.kind === "theme" && (
          <button type="button" className="btn flex-wrap justify-center px-2" disabled={busy || previewing || p.status !== "pending"} data-look-preview aria-label={`Preview the theme ${p.title} on this page only`} title="Show it on this page only. Nothing is saved." onClick={() => void previewLook(p.id)}>
            {previewing ? "Previewing" : "Preview"}
          </button>
        )}
        <button type="button" className="btn btn-strong flex-wrap justify-center px-2" disabled={block !== null || fresh} data-look-apply aria-label={p.kind === "theme" ? `Apply the theme ${p.title}` : `Apply the layout ${p.title}: save it as a new layout`} title={block ?? (p.kind === "theme" ? "Write it as your theme file; the one you have now is kept as kerf-theme.toml.bak" : "Save it as a new layout of its own")} onClick={() => void applyLook(p.id)}>
          Apply
        </button>
        <button type="button" className="btn flex-wrap justify-center px-2" disabled={busy || fresh} data-fresh={fresh || undefined} data-look-reject aria-label={`Reject the ${p.kind} ${p.title}`} title="Reject: nothing is changed" onClick={() => void rejectLook(p.id)}>
          Reject
        </button>
      </div>
      {block && block !== "Working" && (
        <p className="text-read leading-snug text-amber" data-look-block>
          {block}
        </p>
      )}
      {view.notes[p.id] && (
        <p className={cx("text-read leading-snug", toneClass(view.notes[p.id].tone))} data-look-refusal role="status">
          {view.notes[p.id].text}
        </p>
      )}
    </div>
  );
}

/** One proposal that waits, as a card: what it is, what the agent says, what it will change, and what a click does. */
export function LookCard(props: { p: LookProposal; view: LookView; preview: string | null; first?: boolean }) {
  const { p, view } = props;
  const left = leftWords(p, view.now);
  const name = sourceOf(p);
  return (
    <article
      className={cx("toast-in pointer-events-auto relative flex overflow-hidden rounded-card border bg-elevated shadow-[0_12px_32px_rgba(var(--k-shadow),0.55)]", props.first ? "border-accent/60" : "border-line-strong")}
      data-look-card={p.id}
      data-look-kind={p.kind}
      data-status={p.status}
      aria-label={`${kindName(p)} proposal from ${name}: ${p.title}`}
    >
      <span className="w-[3px] shrink-0 bg-accent" />
      <div className="min-w-0 flex-1 space-y-1.5 px-3 py-2.5">
        <div className="flex items-center gap-2">
          <span className="label shrink-0" data-look-label>
            {kindName(p)}
          </span>
          <bdi className="min-w-0 flex-1 truncate text-read font-semibold text-fg-strong" title={name} data-look-source>
            {name}
          </bdi>
          <span className={cx("num shrink-0 text-read", left.ms < 10_000 ? "text-amber" : "text-fg-dim")} data-look-left>
            {left.text}
          </span>
        </div>
        <div className="flex items-center gap-2">
          {p.kind === "theme" && <Swatches p={p} />}
          <bdi className="min-w-0 flex-1 truncate text-value font-semibold text-fg-strong" title={p.title} data-look-title>
            {p.title}
          </bdi>
        </div>
        <p className="text-read leading-snug text-fg-dim" data-look-describe>
          {describe(p)}
        </p>
        {p.reason && (
          <p className="line-clamp-3 break-words text-read leading-snug text-fg-dim" title={p.reason} dir="auto" data-look-reason>
            {p.reason}
          </p>
        )}
        <Notes p={p} />
        <p className="text-read leading-snug text-fg-faint" data-look-hint>
          {p.kind === "theme" ? THEME_HINT : LAYOUT_HINT}
        </p>
        <Buttons p={p} view={view} preview={props.preview} />
      </div>
    </article>
  );
}

/** The line of a proposal that waits behind the full card. */
function WaitingLine(props: { p: LookProposal; view: LookView }) {
  const left = leftWords(props.p, props.view.now);
  return (
    <div className="toast-in pointer-events-auto flex items-center gap-2 overflow-hidden rounded-card border border-line-strong bg-elevated py-1.5 pr-3 shadow-[0_6px_18px_rgba(var(--k-shadow),0.5)]" data-look-line={props.p.id}>
      <span className="h-4 w-[3px] shrink-0 bg-accent" />
      <span className="label shrink-0">{kindName(props.p)}</span>
      <span className="min-w-0 flex-1 truncate text-read text-fg" title={`${props.p.title} · ${sourceOf(props.p)}`}>
        {props.p.title} · {sourceOf(props.p)}
      </span>
      <span className={cx("num shrink-0 text-read", left.ms < 10_000 ? "text-amber" : "text-fg-dim")}>{left.text}</span>
    </div>
  );
}

/** What became of a proposal that has just left: a line, with Undo for a theme that can be taken back and Switch for a layout that was saved. */
function ResultLine(props: { leaving: Leaving }) {
  const p = props.leaving.look;
  const result = resultOf(p);
  const undo = p.kind === "theme" && p.status === "applied" && p.can_undo === true;
  const switchTo = p.kind === "layout" && p.status === "applied" && p.applied?.saved_as;
  return (
    <div className="toast-in pointer-events-auto flex items-start gap-2 overflow-hidden rounded-card border border-line-strong bg-elevated py-1.5 pr-2 shadow-[0_6px_18px_rgba(var(--k-shadow),0.5)]" data-look-result={p.status} data-look-result-id={p.id} role="status">
      <span className={cx("mt-px h-4 w-[3px] shrink-0", result.tone === "ok" ? "bg-fg-strong" : result.tone === "error" ? "bg-ask" : result.tone === "warn" ? "bg-amber" : "bg-fg-faint")} />
      <span className={cx("min-w-0 flex-1 break-words text-read leading-snug", toneClass(result.tone))} title={result.text}>
        <span className="line-clamp-2">{result.text}</span>
      </span>
      {undo && (
        <button type="button" className="btn btn-sm shrink-0 px-2 text-read" data-look-undo title="Put the theme you had before back (one step)" onClick={() => void undoLook(p.id)}>
          Undo
        </button>
      )}
      {switchTo && (
        <button type="button" className="btn btn-sm shrink-0 px-2 text-read" data-look-switch title="Switch this page to the new layout" onClick={() => switchToLayout(p)}>
          Switch to it
        </button>
      )}
    </div>
  );
}

/** The bar that says a preview is on: whose theme, how long it lasts, Apply and Discard. It is there for as long as the preview is. */
function PreviewBar(props: { view: LookView }) {
  const preview = usePreview();
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!preview) return;
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, [preview]);
  // a preview ends with its proposal: decided in another window, expired, cancelled
  useEffect(() => {
    if (preview && !props.view.feed.pending.some((p) => p.id === preview.id)) endPreview(true);
  }, [preview, props.view.feed]);
  if (!preview) return null;
  const seconds = Math.max(0, Math.ceil((preview.until - now) / 1000));
  const p = props.view.feed.pending.find((look) => look.id === preview.id);
  const block = p ? applyBlock(p, { now: props.view.now, viewOnly: props.view.viewOnly, busy: props.view.busy.includes(p.id) }) : "Expired";
  return (
    <div className="toast-in pointer-events-auto flex items-center gap-2 rounded-card border border-accent/60 bg-elevated px-3 py-2 shadow-[0_12px_32px_rgba(var(--k-shadow),0.55)]" data-look-preview-bar={preview.id} role="status" aria-live="polite">
      <span className="min-w-0 flex-1 break-words text-read font-semibold leading-snug text-fg-strong" title={`${previewWords(preview)}: ${preview.title}`}>
        {previewWords(preview)}
      </span>
      <span className="num shrink-0 text-read text-fg-dim" title="The preview ends by itself">
        {seconds} s
      </span>
      <button type="button" className="btn btn-sm btn-strong shrink-0 px-2" disabled={block !== null} data-look-bar-apply title={block ?? "Apply this theme"} onClick={() => void applyLook(preview.id)}>
        Apply
      </button>
      <button type="button" className="btn btn-sm shrink-0 px-2" data-look-bar-discard title="Go back to your theme" onClick={() => endPreview(true)}>
        Discard
      </button>
    </div>
  );
}

/** Whether the stack has anything of the looks to show: the page keeps a place for it. */
export function useLooksShown(): boolean {
  const waiting = useLookCount();
  const leaving = useLookLeaving();
  const preview = usePreview();
  return waiting > 0 || leaving.length > 0 || preview !== null;
}

/** Inside the stack of the notices, after the orders': the preview bar, the oldest proposal as a card, the next ones as lines, and what has just left. */
export function LookCards() {
  const view = useLooks();
  const leaving = useLookLeaving();
  const preview = usePreview();
  const pending = view.feed.pending;
  const [full, ...rest] = pending;
  const lines = rest.slice(0, 2);
  const more = Math.max(0, rest.length - lines.length);
  return (
    <>
      <PreviewBar view={view} />
      {full && <LookCard p={full} view={view} preview={preview?.id ?? null} first={pending.length > 1} />}
      {lines.map((p) => (
        <WaitingLine key={p.id} p={p} view={view} />
      ))}
      {more > 0 && (
        <button type="button" className="btn pointer-events-auto justify-center text-read" data-look-more-waiting title="Open the PROPOSALS tab" onClick={() => openBottomTab("proposals")}>
          {more} more themes and layouts waiting
        </button>
      )}
      {leaving.slice(0, 2).map((l) => (
        <ResultLine key={l.id} leaving={l} />
      ))}
    </>
  );
}

// ---- the PROPOSALS tab

const STATUS_TONE: Record<LookStatus, string> = {
  pending: "border-accent/50 text-accent",
  applied: "border-ink-600 bg-ink-700 text-fg-strong",
  refused: "border-ask/50 text-ask-soft",
  rejected: "border-line-strong text-fg-dim",
  expired: "border-amber/40 text-amber",
  cancelled: "border-amber/40 text-amber",
};

function becameOf(p: LookProposal): string {
  if (p.status === "applied") return p.kind === "layout" ? `saved as "${p.applied?.saved_as ?? p.title}"` : p.applied?.undone_ms ? "applied, then taken back" : p.applied?.changed === false ? "already your theme" : p.applied?.backed_up ? "applied, the earlier theme kept as .bak" : "applied";
  return resultOf(p).text.replace(/^[A-Za-z]+ ".*?" /, "");
}

function HistoryRow(props: { p: LookProposal; view: LookView }) {
  const { p, view } = props;
  const undo = p.kind === "theme" && p.status === "applied" && p.can_undo === true;
  return (
    <tr data-look-history={p.id} data-status={p.status} data-look-kind={p.kind}>
      <td className="td num text-fg-dim">{fmtClock(p.created_ms)}</td>
      <td className="td max-w-[150px] truncate font-sans text-fg" title={sourceOf(p)}>
        <bdi>{sourceOf(p)}</bdi>
      </td>
      <td className="td font-sans text-fg">{kindName(p)}</td>
      <td className="td max-w-[220px] truncate font-sans font-semibold text-fg" title={p.title}>
        <bdi>{p.title}</bdi>
      </td>
      <td className="td">
        <span className={cx("chip whitespace-nowrap", STATUS_TONE[p.status])} data-look-status={p.status}>
          {STATUS_WORD[p.status]}
        </span>
      </td>
      <td className="td max-w-[320px] truncate font-sans text-fg-dim" title={becameOf(p)}>
        {becameOf(p)}
      </td>
      <td className="td">
        {undo && (
          <button type="button" className="btn btn-sm px-2" data-look-undo disabled={view.busy.includes(p.id)} title="Put the theme you had before back (one step)" onClick={() => void undoLook(p.id)}>
            Undo
          </button>
        )}
        {p.kind === "layout" && p.status === "applied" && p.applied?.saved_as && (
          <button type="button" className="btn btn-sm px-2" data-look-switch title="Switch this page to the new layout" onClick={() => switchToLayout(p)}>
            Switch to it
          </button>
        )}
      </td>
    </tr>
  );
}

/** What the PROPOSALS tab shows of the looks: the ones that wait, as cards with the same buttons, then what became of the ones decided. Null when there is nothing. */
export function LookSection() {
  const view = useLooks();
  const preview = usePreview();
  const { pending, finished } = view.feed;
  if (pending.length === 0 && finished.length === 0) return null;
  return (
    <section aria-label="Themes and layouts" data-looks-section data-looks-pending={pending.length}>
      <div className="flex items-center gap-2 px-3 pb-0.5 pt-2">
        <span className="label">Themes and layouts</span>
        <span className="num text-read text-fg-faint" data-looks-count>
          {pending.length} waiting · {finished.length} decided
        </span>
      </div>
      {pending.length > 0 && (
        <div className="grid gap-2 px-3 pb-2 [grid-template-columns:repeat(auto-fill,minmax(300px,1fr))]" data-looks-cards>
          {pending.map((p) => (
            <LookCard key={p.id} p={p} view={view} preview={preview?.id ?? null} />
          ))}
        </div>
      )}
      {finished.length > 0 && (
        <table className="w-full" data-looks-history-table>
          <thead>
            <tr>
              {["Time", "Agent", "Kind", "Title", "Outcome", "Became", ""].map((name) => (
                <th key={name || "actions"} className="th">
                  {name}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {finished.map((p) => (
              <HistoryRow key={p.id} p={p} view={view} />
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
