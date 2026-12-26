// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The notice of an agent's proposal (v1.2.3), on the desk page's main window: a stack at the bottom right (on the classic desk under the header) that holds the orders AI agents proposed
// and that wait for you. The oldest one is a full card (what the order is, in what size, what the agent says, what it costs, how long it waits,
// and Confirm and Reject with their keys); the next ones are a line each, and "N more" opens the PROPOSALS tab. The keys act on the full card:
// new proposals join at the bottom, so nothing moves under the pointer while a person is about to press a button. An outcome (started, refused,
// rejected, expired, cancelled by PAUSE BOTS...) stays as a short line for a few seconds after the proposal has left the queue.
//
// The stack lies on nothing that can be pressed (src/proposals.ts `placeStack`), and is itself a zone the ordinary toasts keep off
// (`data-toast-keepout`). A pop-out window shows no proposals: the keys and the cards are the desk page's.

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { cx, fmtSizeUsd } from "../format";
import { deskLayer } from "../deskLayer";
import { useDesk } from "../deskShell";
import { countdownOf, estimateTitle, estimateWords, kindWord, liveEdgeOf, methodHint, methodWords, placeStack, resultOf, sourceName, stopWords, NO_STOP, urgencyWords, STACK_WIDTH, type Rect } from "../proposals";
import { showWhatItBecame, startProposalWatch, useProposalDeck, type ProposalView } from "../proposalsStore";
import { openBottomTab } from "../openPanel";
import type { Leaving } from "../proposals";
import type { Proposal } from "../types";
import { startLookWatch } from "../lookProposalsStore";
import { LookCards, useLooksShown } from "./LookProposals";
import { ModeChip, ProposalActions, Reason, SideWord, toneClass } from "./ProposalsParts";

const KILL_SWITCH = /^(cancel all|canceling|flatten all|confirm flatten|flattening)/i;
/** The tab strips of the page (the main tabs and every panel's own): never covered by the stack. */
const NEEDED = 'nav[aria-label="Main tabs"], [role="tablist"]';
const INTERACTIVE = 'button, a[href], input, select, textarea, [role="button"], [role="tab"], [role="link"], [role="switch"]';

const boxOf = (el: Element): Rect | null => {
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0 ? { left: r.left, top: r.top, right: r.right, bottom: r.bottom } : null;
};

/**
 * The dialogs, popovers and menus that are open (`[data-overlay]`): their cards, and the controls in them. A veil (a box fixed over the whole window:
 * the shared dialog shells, Setup, the palette, the wizard) holds its cards as its children; a popover or a menu is its own card. `modal`: there is a
 * veil, so the page under it takes no press.
 */
function readOverlays(own: Element | null): { cards: Rect[]; controls: Rect[]; modal: boolean } {
  const cards: Rect[] = [];
  const controls: Rect[] = [];
  let modal = false;
  document.querySelectorAll<HTMLElement>("[data-overlay]").forEach((el) => {
    if (own?.contains(el) || el.closest("[data-toast-host]")) return;
    const box = boxOf(el);
    if (!box) return;
    const veil = getComputedStyle(el).position === "fixed" && box.right - box.left >= window.innerWidth - 2 && box.bottom - box.top >= window.innerHeight - 2;
    if (veil) modal = true;
    for (const card of veil ? Array.from(el.children) : [el]) {
      const at = boxOf(card);
      if (!at) continue;
      cards.push(at);
      card.querySelectorAll(INTERACTIVE).forEach((control) => {
        const c = boxOf(control);
        if (c && getComputedStyle(control).visibility !== "hidden") controls.push(c);
      });
      if (card.matches(INTERACTIVE)) controls.push(at);
    }
  });
  return { cards, controls, modal };
}

/** The live edge of every chart in view; the toasts keep off it too (DeskChrome.tsx). */
export function liveEdges(): Rect[] {
  const edge: Rect[] = [];
  document.querySelectorAll<HTMLElement>("[data-axis-rows]").forEach((el) => {
    const box = boxOf(el);
    if (!box) return;
    const plot = Number((el.dataset.chartPaneSize ?? "").split("x")[0]);
    edge.push(liveEdgeOf(box, Number.isFinite(plot) && plot > 0 ? plot : null));
  });
  return edge;
}

/**
 * What the page holds that the stack must not lie on: the zones marked for the toasts, the header's emergency buttons, and every control in view; and what
 * the open dialogs hold (`dialogs`: their cards, `dialogControls`: the controls in them). Under a veil the page takes no press: of everything under it only
 * CANCEL ALL and FLATTEN ALL (seen through the veil's hole) are kept clear.
 */
function readPage(own: Element | null): { top: number; keepouts: Rect[]; controls: Rect[]; needed: Rect[]; dialogs: Rect[]; dialogControls: Rect[]; edge: Rect[]; kill: Rect[] } {
  const keepouts: Rect[] = [];
  const kill: Rect[] = [];
  const controls: Rect[] = [];
  // what a person needs while a proposal waits and the stack must never cover, wherever it has to stand: every tab strip, whole (the main tabs, the panels' own tabs)
  const needed: Rect[] = [];
  document.querySelectorAll(NEEDED).forEach((el) => {
    if (own?.contains(el) || el.closest("[data-toast-host]")) return;
    const box = boxOf(el);
    if (box) needed.push(box);
  });
  document.querySelectorAll("[data-toast-keepout]").forEach((el) => {
    if (el === own || own?.contains(el)) return;
    const box = boxOf(el);
    if (box) keepouts.push(box);
  });
  const bar = document.querySelector("header");
  let top = 0;
  if (bar) {
    top = Math.round(bar.getBoundingClientRect().bottom);
    let after = false;
    for (const el of Array.from(bar.parentElement?.children ?? [])) {
      if (el === bar) after = true;
      else if (after && el !== own && !el.hasAttribute("data-toast-host") && !el.hasAttribute("data-proposal-stack")) {
        const r = el.getBoundingClientRect();
        if (r.height <= 0) continue;
        // the banners under the header are the rows before the content row (the first tall one)
        if (r.height > 100) break;
        top = Math.max(top, Math.round(r.bottom));
      }
    }
    bar.querySelectorAll("button").forEach((el) => {
      if (!KILL_SWITCH.test(el.textContent?.trim() ?? "")) return;
      const box = boxOf(el);
      if (box) {
        keepouts.push(box);
        kill.push(box);
      }
    });
  }
  document.querySelectorAll(INTERACTIVE).forEach((el) => {
    if (own?.contains(el) || el.closest("[data-toast-host]")) return;
    const box = boxOf(el);
    if (!box || box.right <= 0 || box.bottom <= 0 || box.left >= window.innerWidth || box.top >= window.innerHeight) return;
    if (getComputedStyle(el).visibility === "hidden") return;
    controls.push(box);
  });
  // where the price is right now, on every chart in view: its last candle and the tag on its price axis (liveEdgeOf), kept clear where the page has room
  const edge = liveEdges();
  const over = readOverlays(own);
  if (over.modal) return { top: top + 6, keepouts: kill, controls: over.controls, needed: [], dialogs: over.cards, dialogControls: over.controls, edge: [], kill };
  return { top: top + 6, keepouts, controls, needed, dialogs: over.cards, dialogControls: over.controls, edge, kill };
}

/** The line of a proposal that waits behind the full card. */
function WaitingLine(props: { p: Proposal; view: ProposalView }) {
  const left = countdownOf(props.p, props.view.now);
  return (
    <div className="toast-in pointer-events-auto flex items-center gap-2 overflow-hidden rounded-card border border-line-strong bg-elevated py-1.5 pr-3 shadow-[0_6px_18px_rgba(var(--k-shadow),0.5)]" data-proposal-line={props.p.id} data-side={props.p.side}>
      <span className={cx("h-4 w-[3px] shrink-0", props.p.side === "buy" ? "bg-bid" : "bg-ask")} />
      <SideWord p={props.p} />
      <span className="num shrink-0 text-read font-semibold text-fg-strong">{fmtSizeUsd(props.p.size_usd)}</span>
      <span className="min-w-0 flex-1 truncate text-read text-fg" title={`${props.p.name || props.p.coin} · ${methodWords(props.p)} · ${sourceName(props.p)}`}>
        {props.p.name || props.p.coin} · {methodWords(props.p)}
      </span>
      <span className={cx("num shrink-0 text-read", left.left_ms < 10_000 ? "text-amber" : "text-fg-dim")}>{left.text}</span>
    </div>
  );
}

/** The line of what became of a proposal that has just left. */
function ResultLine(props: { leaving: Leaving }) {
  const p = props.leaving.proposal;
  const result = resultOf(p);
  const target = p.status === "executed" && (p.execution?.task_id != null || p.execution?.cloid);
  const text = `${p.name || p.coin} ${p.side === "buy" ? "Buy" : "Sell"} ${fmtSizeUsd(p.size_usd)}: ${result.text}`;
  return (
    <div className="toast-in pointer-events-auto flex items-start gap-2 overflow-hidden rounded-card border border-line-strong bg-elevated py-1.5 pr-2 shadow-[0_6px_18px_rgba(var(--k-shadow),0.5)]" data-proposal-result={p.status} data-proposal-result-id={p.id} role="status">
      <span className={cx("mt-px h-4 w-[3px] shrink-0", result.tone === "ok" ? "bg-fg-strong" : result.tone === "error" ? "bg-ask" : result.tone === "warn" ? "bg-amber" : "bg-fg-faint")} />
      <span className={cx("min-w-0 flex-1 break-words text-read leading-snug", toneClass(result.tone))} title={text}>
        <span className="line-clamp-2">{text}</span>
      </span>
      {target && (
        <button type="button" className="btn btn-sm btn-ghost shrink-0 px-1.5 text-read" data-proposal-show title={p.execution?.task_id != null ? "Show the task on the Smart Maker page" : "Show the open orders"} onClick={() => showWhatItBecame(p)}>
          Show
        </button>
      )}
    </div>
  );
}

/** The oldest proposal: everything a person needs to say yes or no. */
function FullCard(props: { p: Proposal; view: ProposalView; waiting: number; block: string | null }) {
  const { p, view } = props;
  const left = countdownOf(p, view.now);
  const stop = stopWords(p);
  const urgency = urgencyWords(p);
  const open = view.open.includes(p.id);
  const warnings = (p.warnings ?? []).filter(Boolean);
  const name = sourceName(p);
  return (
    <article
      className={cx("proposal-in pointer-events-auto relative flex overflow-hidden rounded-card border bg-elevated shadow-[0_12px_32px_rgba(var(--k-shadow),0.55)]", props.waiting > 1 ? "border-accent/60" : "border-line-strong")}
      data-proposal-card={p.id}
      data-proposal-next="1"
      data-side={p.side}
      data-status={p.status}
      aria-label={`${kindWord(p)} proposal: ${p.side === "buy" ? "buy" : "sell"} ${fmtSizeUsd(p.size_usd)} ${p.name || p.coin}`}
    >
      <span className={cx("w-[3px] shrink-0", p.side === "buy" ? "bg-bid" : "bg-ask")} />
      <div className="min-w-0 flex-1 space-y-1.5 px-3 py-2.5">
        <div className="flex items-center gap-2">
          <span className="label shrink-0" data-proposal-kind>{kindWord(p)}</span>
          <bdi className="min-w-0 flex-1 truncate text-read font-semibold text-fg-strong" title={name} data-proposal-source>
            {name}
          </bdi>
          <ModeChip mode={p.mode} />
          {props.waiting > 1 && (
            <span className="chip shrink-0 whitespace-nowrap border-accent/50 text-accent" title="The keys act on this one: the oldest that waits" data-proposal-next-chip>
              Next of {props.waiting}
            </span>
          )}
        </div>
        <div className="flex items-baseline gap-2">
          <SideWord p={p} />
          <span className="num text-hero font-semibold leading-tight text-fg-strong" data-proposal-usd>
            {fmtSizeUsd(p.size_usd)}
          </span>
          <span className="min-w-0 flex-1 truncate text-value font-semibold text-fg" title={p.name || p.coin} data-proposal-market>
            {p.name || p.coin}
          </span>
        </div>
        <div className="flex items-baseline justify-between gap-2 text-read">
          <span className="min-w-0 truncate font-medium text-fg" title={methodHint(p)} data-proposal-method>
            {methodWords(p)}
          </span>
          {stop && (
            <span className={cx("num shrink-0", stop === NO_STOP ? "font-medium text-amber" : "text-fg-dim")} title={stop === NO_STOP ? "The order brings no exchange stop: nothing on Hyperliquid limits its loss" : undefined} data-proposal-stop>
              {stop}
            </span>
          )}
        </div>
        {urgency && (
          <p className="text-read leading-snug text-amber" data-proposal-urgency>
            {urgency}
          </p>
        )}
        <Reason id={p.id} text={p.reason} open={open} />
        {warnings.map((w) => (
          <p key={w} className="text-read leading-snug text-amber" data-proposal-warning>
            {w}
          </p>
        ))}
        <p className="num text-read leading-snug text-fg-dim" title={estimateTitle(p)} data-proposal-estimate>
          {estimateWords(p)}
        </p>
        <div className="flex items-center gap-2" data-proposal-countdown={left.expired ? "expired" : "running"}>
          <div className="h-1 min-w-0 flex-1 overflow-hidden rounded-full bg-ink-700" role="progressbar" aria-label="Time left to decide" aria-valuemin={0} aria-valuemax={p.ttl_s ?? 45} aria-valuenow={Math.ceil(left.left_ms / 1000)}>
            <div className={cx("h-full", left.left_ms < 10_000 ? "bg-amber" : "bg-fg-dim")} style={{ width: `${Math.round(left.fraction * 100)}%` }} />
          </div>
          <span className={cx("num min-w-12 shrink-0 whitespace-nowrap text-right text-read", left.left_ms < 10_000 ? "text-amber" : "text-fg-dim")} data-proposal-left>
            {left.text}
          </span>
        </div>
        <ProposalActions p={p} view={view} block={props.block} />
      </div>
    </article>
  );
}

export function ProposalsToasts() {
  // the page reads the queue while this window is the desk page's
  useEffect(() => {
    const stopOrders = startProposalWatch();
    const stopLooks = startLookWatch();
    return () => {
      stopOrders();
      stopLooks();
    };
  }, []);
  const { deck, confirmReady, ...view } = useProposalDeck();
  const looksShown = useLooksShown();
  const stack = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState<{ left: number; top: number; covers: "nothing" | "passive" | "needed" } | null>(null);
  // the Agent page of AUTOMATION draws what waits as its own card (and the earlier ones, the looks and the outcomes): the notice steps aside there, the keys and the queue are the same
  const desk = useDesk();
  const onAgentPage = desk.shell === "modes" && desk.mode === "automation" && desk.automation === "agent";
  const shown = !onAgentPage && (deck.full !== null || deck.results.length > 0 || looksShown);
  const measure = () => {
    const el = stack.current;
    if (!el) return;
    const page = readPage(el);
    const size = { w: el.offsetWidth, h: el.offsetHeight };
    const keep = at && at.left >= 0 ? at : null;
    const viewport = { w: window.innerWidth, h: window.innerHeight };
    // the desk of 1.3.0 keeps its notices at the bottom right, over the status line; the classic one under the header
    const foot = document.querySelector("[data-status-line]")?.getBoundingClientRect().top;
    const where = desk.shell === "modes" ? ({ from: "end", floor: (foot ?? window.innerHeight) - 6 } as const) : {};
    const place = (more: { keepouts?: readonly Rect[]; needed?: readonly Rect[] }) => placeStack({ size, viewport, top: page.top, keepouts: page.keepouts, controls: page.controls, needed: page.needed, keep, ...where, ...more });
    // Where a dialog, a popover or a menu is open the stack keeps off its box if the window has the room, else off its controls (it may lie on its text),
    // else it stands where it would have (a press on it never closes the dialog: src/deskLayer.ts).
    // And the live edge of the charts (the last candle and the price tag) is kept clear in the places that are clean of every control: a window with no such
    // place has no room for it, and the stack stands where it would have.
    const tiers: { keepouts?: readonly Rect[]; needed?: readonly Rect[]; clean: boolean }[] = [];
    for (const avoid of page.edge.length > 0 ? [page.edge, []] : [[]]) {
      const kept = [...page.keepouts, ...avoid];
      if (page.dialogs.length > 0) {
        tiers.push({ keepouts: [...kept, ...page.dialogs], clean: avoid.length > 0 }, { keepouts: kept, needed: [...page.needed, ...page.dialogControls], clean: avoid.length > 0 });
      }
      if (avoid.length > 0) tiers.push({ keepouts: kept, clean: true });
    }
    // no room beside the page's own zones either (a small window): what is open is what the person reads, so its controls are kept, the kill switches always,
    // and the panel under it is covered until the dialog closes or the proposal is decided
    if (page.dialogs.length > 0) tiers.push({ keepouts: page.kill, needed: page.dialogControls, clean: false });
    let spot = null;
    for (const { clean, ...more } of tiers) {
      const found = place(more);
      if (found && found.covers !== "needed" && (!clean || found.clean)) {
        spot = found;
        break;
      }
    }
    spot ??= place({});
    // no clean place at all: the top centre under the header, on whatever lies there (the zones that must stay clear are still kept clear where they can be)
    const next = spot ? { left: spot.left, top: spot.top, covers: (spot.covers ?? "nothing") as "nothing" | "passive" | "needed" } : { left: Math.max(4, Math.round((window.innerWidth - size.w) / 2)), top: page.top, covers: "needed" as const };
    setAt((was) => (was && was.left === next.left && was.top === next.top && was.covers === next.covers ? was : next));
  };
  const latest = useRef(measure);
  latest.current = measure;
  // before the frame is painted: a card is never drawn where the plan has not cleared it
  useLayoutEffect(() => latest.current());
  useEffect(() => {
    if (!shown) return;
    const run = () => latest.current();
    window.addEventListener("resize", run);
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(run);
    observer?.observe(document.body);
    // a panel moved by hand, a banner that came or a tab that was chosen changes what lies under the stack
    const timer = window.setInterval(run, 400);
    return () => {
      window.removeEventListener("resize", run);
      observer?.disconnect();
      window.clearInterval(timer);
    };
  }, [shown]);
  if (!shown) return null;
  const waiting = (view.feed?.pending.length ?? 0);
  return (
    <div
      ref={stack}
      className="pointer-events-none fixed z-[72] flex flex-col gap-2"
      style={{ width: STACK_WIDTH, left: at ? at.left : -10000, top: at ? at.top : 0 }}
      {...deskLayer}
      role="region"
      aria-label="Agent proposals"
      data-proposal-stack={deck.full ? waiting : 0}
      data-proposal-covers={at?.covers ?? "nothing"}
      data-toast-keepout
    >
      {/* a card of its own for each proposal: the next one comes in as a new card, it does not change in place */}
      {deck.full && <FullCard key={deck.full.id} p={deck.full} view={view} waiting={waiting} block={confirmReady(deck.full)} />}
      {deck.lines.map((p) => (
        <WaitingLine key={p.id} p={p} view={view} />
      ))}
      {deck.more > 0 && (
        <button type="button" className="btn pointer-events-auto justify-center text-read" data-proposal-more-waiting title="Open the PROPOSALS tab" onClick={() => openBottomTab("proposals")}>
          {deck.more} more waiting
        </button>
      )}
      {deck.results.map((l) => (
        <ResultLine key={l.id} leaving={l} />
      ))}
      {deck.resultsMore > 0 && (
        <span className="pointer-events-auto self-start rounded-ctl bg-elevated px-2 py-0.5 text-read text-fg-dim" data-proposal-results-more>
          +{deck.resultsMore} more decided
        </span>
      )}
      <LookCards />
    </div>
  );
}
