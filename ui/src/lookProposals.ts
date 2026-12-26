// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// A theme or a layout an AI agent proposes (v1.2.3), the page's side as plain code, so it is tested on its own (tests/v123-look-proposals.test.mjs): reading
// what the core pushes, the words of a card and of an outcome, what a preview is allowed to show, how a proposed layout is read by the page's own import
// and what it is saved as. No DOM and no React in here; the store that holds the page's part of it is lookProposalsStore.ts.
//
// The rules of the surface: a look is applied by a person's click and by nothing else (the core has no other way to apply one, and neither has this page);
// a preview changes the page and nothing else (no file is written, nothing is asked of the desk but the proposal's own payload); the agent's words (its name,
// its reason, the title) are text, cleaned here, drawn as text, never as markup or a link; a proposed layout goes through the same reading as a layouts file
// the person picks (`readImport`), and what that leaves out stays out.

// with their extensions, so node --test loads these modules as they are
import { FILE_FORMAT, cleanTheme, readImport } from "./layoutFile.ts";
import { CLIENT_MAX, REASON_MAX, cleanText } from "./proposals.ts";
import { MAX_NAME_CHARS, cleanName, layoutWorkspace, readLayout, sameName } from "./layouts.ts";
import { planTheme } from "./theme/apply.ts";
import type { LookKind, LookProposal, LookStatus, LookSummary, LooksFeed, ThemeFile } from "./types";

const KINDS: readonly LookKind[] = ["theme", "layout"];
const STATUSES: readonly LookStatus[] = ["pending", "applied", "rejected", "expired", "cancelled", "refused"];
/** The most characters of a title the notice shows (a theme's name is at most 60; a layout's title at most 40). */
export const TITLE_MAX = 60;
/** The swatches a theme card shows. */
export const SWATCHES_MAX = 6;
/** The panels a layout card lists before "and N more". */
export const PANELS_SHOWN = 8;
/** How long a preview lasts if nobody decides, ms: it never outlives the proposal. */
export const PREVIEW_MS = 60_000;
/** How long the line of an outcome stays after the proposal has left the queue, ms. */
export const RESULT_MS = 8000;
export const RESULT_MS_LONG = 15_000;

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const HEX = /^#(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const KIND = /^[a-z0-9-]{1,24}$/;
const TOKEN = /^[a-z][a-z0-9-]{0,39}$/;

// ---- reading the core's push

function readSummary(raw: unknown): LookSummary {
  if (!isObject(raw)) return {};
  const out: LookSummary = {};
  if (Array.isArray(raw.swatches)) {
    out.swatches = raw.swatches
      .filter((s): s is { token: string; color: string } => isObject(s) && typeof s.token === "string" && TOKEN.test(s.token) && typeof s.color === "string" && HEX.test(s.color))
      .slice(0, SWATCHES_MAX)
      .map((s) => ({ token: s.token, color: s.color.toLowerCase() }));
  }
  if (Array.isArray(raw.panels)) out.panels = raw.panels.filter((k): k is string => typeof k === "string" && KIND.test(k)).slice(0, 40);
  if (finite(raw.colors)) out.colors = raw.colors;
  if (finite(raw.chart_colors)) out.chart_colors = raw.chart_colors;
  if (typeof raw.author === "string") out.author = cleanText(raw.author, TITLE_MAX);
  for (const key of ["fonts", "shape", "borders", "panel_opacity", "background_image", "effects", "classic"] as const) if (typeof raw[key] === "boolean") out[key] = raw[key] as boolean;
  if (typeof raw.tab === "string" && KIND.test(raw.tab)) out.tab = raw.tab;
  if (finite(raw.bytes)) out.bytes = raw.bytes;
  return out;
}

/** One row of the core as a look proposal, or null when it is not one (a row the page cannot draw is dropped, never half-drawn). */
export function readLook(raw: unknown): LookProposal | null {
  if (!isObject(raw)) return null;
  if (typeof raw.id !== "string" || raw.id === "" || raw.id.length > 40) return null;
  if (!KINDS.includes(raw.kind as LookKind) || !STATUSES.includes(raw.status as LookStatus)) return null;
  if (!finite(raw.created_ms) || !finite(raw.expires_ms)) return null;
  const applied = isObject(raw.applied)
    ? {
        saved_as: typeof raw.applied.saved_as === "string" ? cleanText(raw.applied.saved_as, MAX_NAME_CHARS) : null,
        backed_up: raw.applied.backed_up === true,
        changed: raw.applied.changed === true,
        undone_ms: finite(raw.applied.undone_ms) ? raw.applied.undone_ms : null,
      }
    : null;
  return {
    id: raw.id,
    kind: raw.kind as LookKind,
    source: typeof raw.source === "string" ? cleanText(raw.source, 12) : "mcp",
    client: cleanText(raw.client, CLIENT_MAX) || "unknown",
    label: typeof raw.label === "string" ? cleanText(raw.label, CLIENT_MAX + 8) : undefined,
    title: cleanText(raw.title, TITLE_MAX) || (raw.kind === "theme" ? "Unnamed theme" : "Layout"),
    reason: cleanText(raw.reason, REASON_MAX),
    ttl_s: finite(raw.ttl_s) ? raw.ttl_s : 45,
    created_ms: raw.created_ms,
    expires_ms: raw.expires_ms,
    status: raw.status as LookStatus,
    status_reason: typeof raw.status_reason === "string" ? cleanText(raw.status_reason, 200) : null,
    decided_ms: finite(raw.decided_ms) ? raw.decided_ms : null,
    decided_by: raw.decided_by === "desk" ? "desk" : null,
    mode: typeof raw.mode === "string" ? cleanText(raw.mode, 8) : undefined,
    summary: readSummary(raw.summary),
    applied,
    can_undo: raw.can_undo === true,
  };
}

/** `state.proposals.looks` (or the same of the route's answer) as the page keeps it; null for a core that sends none. Oldest pending first. */
export function readLooks(raw: unknown): LooksFeed | null {
  if (!isObject(raw)) return null;
  const rows = (value: unknown): LookProposal[] => (Array.isArray(value) ? value.map(readLook).filter((p): p is LookProposal => p !== null) : []);
  const finished = rows(raw.finished);
  return { pending: orderLooks(rows(raw.pending)), finished, finished_total: finite(raw.finished_total) ? raw.finished_total : finished.length };
}

/** Oldest first: the first one is the one the card stack shows in full. */
export function orderLooks(list: readonly LookProposal[]): LookProposal[] {
  return [...list].sort((a, b) => a.created_ms - b.created_ms);
}

// ---- the words of a card

export const kindName = (p: Pick<LookProposal, "kind">): "Theme" | "Layout" => (p.kind === "theme" ? "Theme" : "Layout");

/** Who proposed it, as the notice names it: `mcp:<name>`, cleaned, never empty. */
export function sourceOf(p: Pick<LookProposal, "source" | "client" | "label">): string {
  const label = cleanText(p.label, CLIENT_MAX + 8);
  return label || `${cleanText(p.source, 12) || "mcp"}:${cleanText(p.client, CLIENT_MAX) || "unknown"}`;
}

/** What a card says the proposal is: "a theme" with how much it changes, "a layout" with how many panels. */
export function describe(p: Pick<LookProposal, "kind" | "summary">): string {
  const s = p.summary;
  if (p.kind === "layout") {
    const n = s.panels?.length ?? 0;
    return n > 0 ? `${n} panel${n === 1 ? "" : "s"} on a free workspace` : "the classic page, with the settings of a saved layout";
  }
  const parts = [`${s.colors ?? 0} colour${s.colors === 1 ? "" : "s"}`];
  if (s.chart_colors) parts.push(`${s.chart_colors} chart colour${s.chart_colors === 1 ? "" : "s"}`);
  if (s.fonts) parts.push("fonts");
  if (s.shape) parts.push("shape");
  if (s.borders) parts.push("borders");
  if (s.panel_opacity) parts.push("panel opacity");
  if (s.background_image) parts.push("a background picture");
  if (s.effects) parts.push("effects");
  return parts.join(", ");
}

/** The words under the buttons of a theme: what Preview does, and what Apply writes. */
export const THEME_HINT = "Preview shows it on this page only and saves nothing. Apply writes it as your theme file; the one you have now is kept as kerf-theme.toml.bak and Undo puts it back.";
/** The same for a layout. */
export const LAYOUT_HINT = "Apply saves it as a new layout of its own: your current screen and your other layouts are not changed. You choose when to switch to it.";

// ---- when Apply may be pressed

export interface LookContext {
  now: number;
  /** another window holds the control */
  viewOnly: boolean;
  /** a request for this proposal is on its way */
  busy: boolean;
}

/** Why Apply cannot be pressed now, or null. Reject is never blocked by a view-only window. */
export function applyBlock(p: Pick<LookProposal, "status" | "expires_ms">, ctx: LookContext): string | null {
  if (p.status !== "pending") return "Already decided";
  if (ctx.now >= p.expires_ms) return "Expired";
  if (ctx.busy) return "Working";
  if (ctx.viewOnly) return "View-only window: take control to apply";
  return null;
}

/** How long is left, "0:42". */
export function leftWords(p: Pick<LookProposal, "expires_ms">, now: number): { text: string; ms: number } {
  const ms = Math.max(0, p.expires_ms - now);
  const s = Math.ceil(ms / 1000);
  return { text: ms <= 0 ? "expired" : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`, ms };
}

// ---- the preview of a theme

/**
 * The theme a preview puts on the page: what the page's own reading of a theme file takes (`cleanTheme`: colours, fonts by name, shape, borders, flags,
 * numbers inside their bounds). A background picture is never part of a preview: the page can only fetch the picture of the theme that is applied, so
 * the picture is shown after Apply and the card says so.
 */
export function previewTheme(payload: unknown): ThemeFile {
  return cleanTheme(payload).theme ?? {};
}

/** What the page will not take of a proposed theme, in the page's own words (a token this desk does not have, a text that would not be readable): the card says so before Apply. */
export function themeNotes(theme: ThemeFile): string[] {
  return planTheme(theme, 0).notes.map((note) => note.text);
}

export interface PreviewState {
  id: string;
  agent: string;
  title: string;
  /** the core's revision of the theme when the preview began: a push of another one ends the preview */
  rev: number;
  /** the page's clock when it ends by itself, ms */
  until: number;
}

/** The words of the bar a preview shows. */
export function previewWords(p: Pick<PreviewState, "agent">): string {
  return `Previewing ${p.agent}'s theme`;
}

/** When a preview that begins at `now` ends by itself: after PREVIEW_MS, and never after the proposal expires. */
export function previewEnd(now: number, expiresMs: number): number {
  return Math.min(now + PREVIEW_MS, expiresMs);
}

// ---- a layout, read by the page's own import

export type LayoutReview = { ok: true; layout: Record<string, unknown>; panels: string[]; notes: string[] } | { ok: false; error: string };

/**
 * The proposed layout read the way a layouts file the person picked is read: wrapped as the file of one layout and given to `readImport`. What comes out
 * is the cleaned layout (script code never taken, a panel of a kind this desk does not have left out, with its note), and a layout the import refuses is
 * refused here with the import's words.
 */
export function reviewLayout(payload: unknown, title: string): LayoutReview {
  const name = cleanName(title).slice(0, MAX_NAME_CHARS) || "Layout";
  const read = readImport(JSON.stringify({ kerf_layouts: FILE_FORMAT, layouts: [{ name, layout: payload }] }));
  if (!read.ok) return { ok: false, error: read.error };
  const item = read.items[0];
  const stored = readLayout(item.layout);
  const panels = stored.ok ? Object.values(layoutWorkspace(stored.layout).panels).map((panel) => String(panel.kind)) : [];
  return { ok: true, layout: item.layout, panels, notes: read.notes };
}

/** The panels of a layout as a line: "chart, order, positions and 2 more". */
export function panelsLine(panels: readonly string[]): string {
  if (panels.length === 0) return "no panels: the classic page";
  const shown = panels.slice(0, PANELS_SHOWN);
  return panels.length > shown.length ? `${shown.join(", ")} and ${panels.length - shown.length} more` : shown.join(", ");
}

/**
 * The name a proposed layout is saved under: the agent's name and the title it gave, at most MAX_NAME_CHARS characters, and one that is not taken (a number
 * ends it when the name is). It is a layout of its own: nothing the person saved is replaced by it.
 */
export function savedName(agent: string, title: string, taken: (name: string) => boolean): string {
  const clip = (text: string, max: number) => Array.from(cleanText(text, 200)).slice(0, max).join("").trim();
  const who = clip(agent.replace(/^mcp:/, ""), 14) || "agent";
  const base = `${who}: ${clip(title, MAX_NAME_CHARS)}`;
  const fit = (suffix: string) => `${Array.from(base).slice(0, MAX_NAME_CHARS - suffix.length).join("").trimEnd()}${suffix}`;
  let name = fit("");
  for (let n = 2; taken(name) && n < 1000; n += 1) name = fit(` ${n}`);
  return name;
}

/** `taken` for savedName from the layouts the page holds. */
export const takenIn = (saved: readonly { name: string }[]) => (name: string) => saved.some((entry) => sameName(entry.name, name));

// ---- what became of it

export type Tone = "ok" | "warn" | "info" | "error";

/** The line of an outcome, in plain words. */
export function resultOf(p: LookProposal): { text: string; tone: Tone } {
  const what = `${kindName(p)} "${p.title}"`;
  const reason = cleanText(p.status_reason, 160);
  switch (p.status) {
    case "applied":
      if (p.kind === "layout") return { text: `${what} saved as the layout "${p.applied?.saved_as ?? p.title}"`, tone: "ok" };
      if (p.applied?.undone_ms) return { text: `${what} was applied and taken back`, tone: "info" };
      return { text: p.applied?.changed === false ? `${what} is your theme already: nothing changed` : `${what} applied`, tone: "ok" };
    case "rejected":
      return { text: `${what} rejected`, tone: "info" };
    case "expired":
      return { text: `${what} expired: ${reason || "not decided in time"}`, tone: "warn" };
    case "cancelled":
      return { text: `${what} cancelled: ${reason.replace(/^cancelled\s*/i, "") || "by the desk"}`, tone: "warn" };
    case "refused":
      return { text: `${what} not applied: ${reason || "the desk refused it"}`, tone: "error" };
    default:
      return { text: `${what} waits for you`, tone: "info" };
  }
}

/** The status as a word of the history. */
export const STATUS_WORD: Record<LookStatus, string> = { pending: "waiting", applied: "applied", rejected: "rejected", expired: "expired", cancelled: "cancelled", refused: "refused" };

export interface Leaving {
  id: string;
  look: LookProposal;
  since: number;
}

/** What the page remembers between two pushes to tell what became of the looks it showed. */
export interface Track {
  pending: Map<string, LookProposal>;
  known: Set<string>;
  started: boolean;
  leaving: Leaving[];
}

export const emptyTrack = (): Track => ({ pending: new Map(), known: new Set(), started: false, leaving: [] });

/**
 * The next state of the page's memory after a push. A look that waited and does not now leaves with its final row; the first push only sets the
 * baseline (what was decided before the page was open is no news).
 */
export function trackLooks(prev: Track, feed: LooksFeed | null, now: number): Track {
  if (!feed) return prev;
  const finishedById = new Map(feed.finished.map((p) => [p.id, p]));
  const pendingNow = new Map(feed.pending.map((p) => [p.id, p]));
  const leaving = prev.leaving.filter((l) => !pendingNow.has(l.id));
  const known = new Set(prev.known);
  if (prev.started) {
    for (const [id, was] of prev.pending) {
      if (pendingNow.has(id) || leaving.some((l) => l.id === id)) continue;
      const final = finishedById.get(id);
      leaving.unshift({ id, look: final ?? { ...was, status: now >= was.expires_ms ? "expired" : "cancelled", status_reason: now >= was.expires_ms ? `not decided within ${was.ttl_s} s` : "left the queue" }, since: now });
      known.add(id);
    }
  } else {
    for (const p of feed.finished) known.add(p.id);
  }
  return { pending: pendingNow, known, started: true, leaving: leaving.slice(0, 8) };
}

/** The final row of a look that is leaving, once the page has it (the track holds the row it saw; the next push has the final one). */
export function liveLeaving(track: Track, feed: LooksFeed | null, now: number): Leaving[] {
  const finished = new Map((feed?.finished ?? []).map((p) => [p.id, p]));
  return track.leaving
    .map((l) => ({ ...l, look: finished.get(l.id) ?? l.look }))
    .filter((l) => now - l.since < (l.look.status === "applied" && l.look.can_undo ? RESULT_MS_LONG : RESULT_MS));
}

// ---- refusals of a request

/** The code of a refusal: the one the route sent, or the one in front of its words. */
export function refusalCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && code) return code;
  const text = (error as { raw?: unknown } | null)?.raw;
  const own = typeof text === "string" ? text : error instanceof Error ? error.message : "";
  const match = /(?:^|\n)(?:[A-Za-z ]+: )?([a-z][a-z_]{2,30}): /.exec(own);
  return match ? match[1] : "";
}

/** What a refused apply, reject or undo says, in the page's words; the desk's own words follow where they say more. */
export function refusalWords(code: string, text: string): { text: string; tone: Tone } {
  const words = cleanText(text.replace(/^[a-z_]+:\s*/, ""), 200);
  switch (code) {
    case "expired":
      return { text: "It expired before it was decided. Nothing was changed.", tone: "warn" };
    case "not_pending":
      return { text: "It was already decided. Nothing was changed.", tone: "info" };
    case "not_found":
      return { text: "The desk no longer has this proposal.", tone: "info" };
    case "view_only":
      return { text: "Another window holds the control. Take control there, then apply.", tone: "warn" };
    case "name_taken":
      return { text: `A layout of that name exists already: ${words}`, tone: "warn" };
    case "not_applied":
      return { text: words || "The desk could not apply it.", tone: "error" };
    case "undo_refused":
    case "not_undoable":
      return { text: words || "It cannot be taken back.", tone: "warn" };
    default:
      return { text: words || "The desk did not take it.", tone: "error" };
  }
}
