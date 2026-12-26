// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Themes and layouts an agent proposes, on the sandbox's simulated core (v1.2.3): the queue the real core keeps for them (crates/kerf/src/core_proposals_look.rs), with the
// same checks at the call, the same refusal codes and words, the same limits (they share the queue's length with the orders and wait one for each agent and kind), the same
// routes and the same rows. A theme is applied through the sandbox's own theme (`POST /api/theme`, which pushes it to every window), a layout is saved as a new one through the
// layouts route; the sandbox has no files, so a theme that names a background picture is refused as the real core refuses a picture that is not there. A layout is read by
// the page's own import (`readImport`), which is also what the real core mirrors with `layouts::check_import` (the two are held to the same cases:
// crates/kerf/src/testdata/layout_proposal_cases.json). Nothing here is reachable but through the proposals' own routes: MCP calls `propose`, the page calls the routes.

import { FILE_FORMAT, readImport } from "../layoutFile.ts";
import { checkTheme } from "./theme.ts";
import type { LookProposal, LookStatus, McpAudit } from "../types.ts";

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const KEPT = 100;
const MIN_TTL_S = 5;
const MAX_TTL_S = 300;
const MAIN_TOKENS = ["canvas", "elevated", "fg", "accent", "bid", "ask"];
const THEME_KEYS = ["name", "author", "colors", "chart", "fonts", "shape", "borders", "panels", "background", "effects"];
const THEME_MAX_BYTES = 64 * 1024;
const NAME_MAX = 40;
const REASON_MAX = 280;

export interface LooksHost {
  now(): number;
  mode(): "paper" | "live";
  botsPaused(): boolean;
  botsWhy?(): string | null;
  /** how many orders wait (the queue's length is shared) */
  waiting(): number;
  maxPending(): number;
  ttlDefault(): number;
  /** a route of the simulated desk, any method: what it answered, or the words it refused with */
  request(method: string, path: string, body: Json): { ok: true; data: Json } | { ok: false; error: string };
  log(kind: string, coin: string, detail: string, result: string, ok: boolean): void;
  audit?(row: McpAudit): void;
  refuse(message: string, status?: number, code?: string): never;
}

interface Row extends LookProposal {
  payload: unknown;
  /** what it takes to put a theme back */
  undo?: { had: Json | null };
}

/** An agent's text as the core keeps it: control and invisible characters gone, white space folded, cut to `max` (the core's `clean_text`). */
function clean(text: string, max: number): string {
  // eslint-disable-next-line no-control-regex
  const folded = text.replace(/[\u0000-\u001f\u007f-\u009f­؜᠎​-‏‪-‮⁠-⁯﻿]+/g, " ").replace(/\s+/g, " ").trim();
  const chars = Array.from(folded);
  return chars.length <= max ? folded : `${chars.slice(0, max - 1).join("")}…`;
}

export class SimLooks {
  private pending: Row[] = [];
  private finished: Row[] = [];
  private seq = 0;
  private counter = 0;
  private host: LooksHost;

  constructor(host: LooksHost) {
    this.host = host;
  }

  get changes(): number {
    return this.seq;
  }

  private fail(code: string, words: string, status = 409): never {
    return this.host.refuse(`${code}: ${words}`, status, code);
  }

  private plain(field: string, text: string, max: number): string {
    if (/[<>]/.test(text)) throw new Error(`bad_look: ${field} is plain words: it may not hold < or >`);
    return clean(text, max);
  }

  hasId(id: string): boolean {
    return [...this.pending, ...this.finished].some((p) => p.id === id);
  }

  private note(event: string, p: Row, who: McpAudit["transport"], error: string | null = null): void {
    this.host.audit?.({
      t_ms: this.host.now(),
      client: p.client,
      transport: who,
      method: `proposal/${event}`,
      tool: p.kind === "theme" ? "propose_theme" : "propose_layout",
      args: JSON.stringify({ id: p.id, kind: p.kind, title: p.title, status: p.status }),
      ok: error === null || event === "expired" || event === "cancelled",
      error,
      ms: 0,
      bytes: 0,
    });
  }

  private words(p: Row): string {
    return `${p.kind} proposal ${p.id} ${JSON.stringify(p.title)} (by ${p.label})`;
  }

  // ---- the agent's side

  /** `propose_theme` / `propose_layout`: the checks of the real core, then the proposal waits. Throws `<code>: <words>` for a refusal (what the agent reads). */
  propose(kind: "theme" | "layout", args: Json, client: string): Json {
    const host = this.host;
    if (host.botsPaused()) throw new Error(`bots_paused: PAUSE BOTS is on, so no proposal is taken until RESUME BOTS.${host.botsWhy?.() ? ` Why it is on: ${host.botsWhy?.()}` : ""}`);
    const reason = this.plain("reason", typeof args.reason === "string" ? args.reason : "", REASON_MAX);
    let title: string;
    let payload: unknown;
    let summary: LookProposal["summary"];
    if (kind === "theme") {
      const theme = args.theme as Json;
      if (JSON.stringify(theme).length > THEME_MAX_BYTES) throw new Error(`theme_invalid: this theme is ${JSON.stringify(theme).length} bytes; a theme is at most ${THEME_MAX_BYTES}`);
      const { theme: kept, problems } = checkTheme(theme);
      const unknown = Object.keys(theme).find((key) => !THEME_KEYS.includes(key));
      const background = isObject(theme.background) ? theme.background : null;
      const first = problems[0];
      if (first) throw new Error(`theme_invalid: ${first.key ? `${first.key}: ` : ""}${first.why}`);
      if (unknown) throw new Error(`theme_invalid: ${unknown}: unknown section or key: left out (a proposed theme holds only what the desk reads)`);
      if (background?.image !== undefined) throw new Error("theme_invalid: background.image: there is no such file in the config folder");
      for (const field of ["name", "author"] as const) if (typeof kept[field] === "string") this.plain(field, kept[field] as string, 60);
      title = kept.name ?? "Unnamed theme";
      payload = theme;
      const colors = kept.colors ?? {};
      const swatches = MAIN_TOKENS.filter((t) => colors[t]).map((token) => ({ token, color: colors[token] }));
      summary = {
        swatches: (swatches.length > 0 ? swatches : Object.entries(colors).slice(0, 6).map(([token, color]) => ({ token, color }))).slice(0, 6),
        colors: Object.keys(colors).length,
        chart_colors: Object.keys(kept.chart ?? {}).length,
        author: kept.author ?? null,
        fonts: theme.fonts !== undefined,
        shape: kept.shape !== undefined,
        borders: theme.borders !== undefined,
        panel_opacity: theme.panels !== undefined,
        background_image: false,
        effects: kept.effects !== undefined,
      };
    } else {
      const layout = args.layout;
      const name = typeof args.name === "string" ? this.plain("name", args.name, NAME_MAX) : "";
      const read = readImport(JSON.stringify({ kerf_layouts: FILE_FORMAT, layouts: [{ name: typeof args.name === "string" ? args.name : "Layout", layout }] }));
      if (!read.ok) {
        // the page's words after the layout's name: "no layout in this file can be used: "Name": <reason>"
        const reason = /^no layout in this file can be used: (?:layout \d+: |"(?:[^"\\]|\\.)*": )?(.*)$/s.exec(read.error);
        throw new Error(`bad_look: ${reason ? reason[1] : read.error}`);
      }
      title = name || clean(reason, 30).trim() || "Layout";
      const stored = JSON.parse(JSON.stringify(layout)) as Json;
      if (isObject(stored.charts)) delete (stored.charts as Json).scripts;
      payload = stored;
      const panels = isObject(stored.workspace) && isObject((stored.workspace as Json).panels) ? Object.values((stored.workspace as Json).panels as Json).map((panel) => (isObject(panel) ? panel.kind : null)).filter((k): k is string => typeof k === "string" && /^[a-z0-9-]{1,24}$/.test(k)) : [];
      summary = { panels, classic: panels.length === 0, tab: typeof stored.tab === "string" ? stored.tab : null, bytes: JSON.stringify(stored).length };
    }
    const label = `mcp:${client}`;
    // one of a kind for the agents together, as the core has it: an agent names itself, so its name is no key
    const waits = this.pending.find((p) => p.kind === kind);
    if (waits) this.fail("limit_one_per_kind", `${waits.client === client ? client : "an agent"} already has a ${kind} proposal waiting: one per kind for agents, whatever the name, until a person decides it or it expires`);
    const waiting = host.waiting() + this.pending.length;
    if (waiting >= host.maxPending()) this.fail("limit_pending", `${waiting} proposals are waiting, the limit is ${host.maxPending()}: a person has to decide some first`);
    const ttl = typeof args.ttl_seconds === "number" ? Math.min(MAX_TTL_S, Math.max(MIN_TTL_S, args.ttl_seconds)) : host.ttlDefault();
    const now = host.now();
    this.counter += 1;
    const id = `${kind === "theme" ? "th" : "ly"}-${(0x7a31c0de + this.counter * 0x9e3779b1 >>> 0).toString(16).padStart(8, "0")}`;
    const row: Row = {
      id,
      kind,
      source: "mcp",
      client,
      label,
      title,
      reason,
      ttl_s: ttl,
      created_ms: now,
      expires_ms: now + ttl * 1000,
      status: "pending",
      status_reason: null,
      decided_ms: null,
      decided_by: null,
      mode: host.mode(),
      summary,
      applied: null,
      payload,
    };
    this.pending.push(row);
    this.seq += 1;
    this.note("created", row, "core");
    host.log("proposal", "", `${this.words(row)}: waiting for a person`, "pending", true);
    return {
      ...this.agentView(row, now),
      proposal_id: id,
      note: `proposed, not applied: a person looks at it at the desk and applies or rejects it; it expires if nobody does. Read get_proposals to see what became of it. A ${kind} proposal never touches an order.`,
    };
  }

  private agentView(p: Row, now: number): Json {
    return {
      id: p.id,
      kind: p.kind,
      status: p.status,
      status_reason: p.status_reason ?? null,
      title: p.title,
      created_ms: p.created_ms,
      expires_ms: p.expires_ms,
      expires_in_s: p.status === "pending" ? Math.ceil(Math.max(0, p.expires_ms - now) / 1000) : null,
      decided_ms: p.decided_ms ?? null,
      decided_by: p.decided_by ?? null,
      saved_as: p.applied?.saved_as ?? null,
      undone: p.applied?.undone_ms != null,
    };
  }

  /** The rows `get_proposals` lists for a client, with their time (the caller merges them with the orders'). */
  mine(client: string, id: string | null): { created_ms: number; waiting: boolean; row: Json }[] {
    const now = this.host.now();
    return [...this.pending.map((p) => ({ p, waiting: true })), ...this.finished.map((p) => ({ p, waiting: false }))]
      .filter(({ p }) => p.client === client && (id === null || p.id === id))
      .map(({ p, waiting }) => ({ created_ms: p.created_ms, waiting, row: this.agentView(p, now) }));
  }

  // ---- how a proposal leaves the queue

  private leave(p: Row, status: LookStatus, reason: string | null, by: "desk" | null, who: McpAudit["transport"]): Row {
    const now = this.host.now();
    this.pending = this.pending.filter((q) => q.id !== p.id);
    p.status = status;
    p.status_reason = reason;
    p.decided_ms = now;
    p.decided_by = by;
    p.payload = null;
    this.finished.unshift(p);
    if (this.finished.length > KEPT) this.finished.length = KEPT;
    this.seq += 1;
    this.note(status, p, who, status === "refused" || status === "cancelled" || status === "expired" ? reason : null);
    const text: Record<string, string> = { applied: "applied by the person at the desk (desk)", rejected: "rejected at the desk", expired: "ran out of time", cancelled: "cancelled", refused: "not applied, the desk refused it" };
    this.host.log("proposal", "", `${this.words(p)}: ${text[status] ?? status}`, reason ?? status, status !== "refused");
    return p;
  }

  clear(by: string): void {
    for (const p of [...this.pending]) this.leave(p, "cancelled", `cancelled by ${by}`, null, "core");
  }

  step(): void {
    const now = this.host.now();
    for (const p of [...this.pending]) if (now >= p.expires_ms) this.leave(p, "expired", `not decided within ${p.ttl_s} s`, null, "core");
  }

  // ---- the page's side

  private rowOf(p: Row): LookProposal {
    const now = this.host.now();
    const { payload: _payload, undo: _undo, ...rest } = p;
    void _payload;
    return { ...rest, expires_in_ms: p.status === "pending" ? Math.max(0, p.expires_ms - now) : null, can_undo: p.undo !== undefined, summary: { ...p.summary } };
  }

  view(finished: number): { pending: LookProposal[]; finished: LookProposal[]; finished_total: number } {
    return { pending: this.pending.map((p) => this.rowOf(p)), finished: this.finished.slice(0, finished).map((p) => this.rowOf(p)), finished_total: this.finished.length };
  }

  handles(path: string): boolean {
    return path.startsWith("/api/look-proposals/");
  }

  private waiting(id: string): Row {
    const p = this.pending.find((q) => q.id === id);
    if (!p) {
      const done = this.finished.find((q) => q.id === id);
      return done ? this.fail(done.status === "expired" ? "expired" : "not_pending", `proposal ${id} is ${done.status} already${done.status_reason ? ` (${done.status_reason})` : ""}: nothing was changed now`) : this.fail("not_found", `no proposal ${id} (the desk keeps the last ${KEPT} decided)`, 404);
    }
    if (this.host.now() >= p.expires_ms) {
      this.leave(p, "expired", `not decided within ${p.ttl_s} s`, null, "core");
      return this.fail("expired", `proposal ${id} ran out of time (${p.ttl_s} s): nothing was changed`, 410);
    }
    return p;
  }

  request(method: string, path: string, body: Json): unknown {
    const match = /^\/api\/look-proposals\/([^/]+)(?:\/(apply|undo))?$/.exec(path);
    if (!match) return this.host.refuse(`${path}: not a route`, 404);
    const id = match[1];
    if (method === "GET" && !match[2]) {
      const p = this.waiting(id);
      return { id: p.id, kind: p.kind, title: p.title, reason: p.reason, client: p.client, payload: p.payload, expires_in_ms: Math.max(0, p.expires_ms - this.host.now()) };
    }
    if (method !== "POST") return this.host.refuse(`${path}: not a route`, 404);
    return match[2] === "undo" ? this.undo(id) : this.apply(id, body);
  }

  private apply(id: string, body: Json): Json {
    const host = this.host;
    const p = this.waiting(id);
    if (p.kind === "theme") {
      const had = host.request("GET", "/api/theme", {});
      const before = had.ok && had.data.source === "file" ? (had.data.theme as Json) : null;
      const sent = host.request("POST", "/api/theme", { theme: p.payload as Json });
      if (!sent.ok) {
        this.leave(p, "refused", sent.error, "desk", "desk");
        return this.fail("not_applied", `the theme was not written: ${sent.error}`);
      }
      const changed = JSON.stringify(before) !== JSON.stringify((sent.data.theme as Json) ?? null);
      p.applied = { saved_as: null, backed_up: before !== null && changed, changed, undone_ms: null };
      if (changed) p.undo = { had: before };
      const row = this.leave(p, "applied", null, "desk", "desk");
      return { proposal: this.rowOf(row), changed, backed_up: before !== null && changed, can_undo: changed };
    }
    const name = typeof body.name === "string" ? body.name : "";
    if (!name || !isObject(body.layout)) return this.fail("bad_request", "applying a layout sends the name and the layout the page read", 400);
    const listed = host.request("GET", "/api/layouts", {});
    const taken = listed.ok && Array.isArray(listed.data.layouts) && (listed.data.layouts as { name: string }[]).some((l) => l.name.toLowerCase() === name.trim().toLowerCase());
    if (taken) return this.fail("name_taken", `a layout is already called ${JSON.stringify(name.trim())}`);
    const saved = host.request("POST", "/api/layouts/save", { name, layout: body.layout });
    if (!saved.ok) return this.fail("not_applied", saved.error);
    p.applied = { saved_as: name.trim(), backed_up: false, changed: true, undone_ms: null };
    const row = this.leave(p, "applied", null, "desk", "desk");
    return { proposal: this.rowOf(row), saved_as: name.trim(), layouts: (saved.data as Json).layouts };
  }

  private undo(id: string): Json {
    const p = this.finished.find((q) => q.id === id);
    if (!p) return this.fail("not_found", `no proposal ${id}`, 404);
    if (p.kind !== "theme" || p.status !== "applied") return this.fail("not_undoable", "only a theme that was applied can be taken back");
    if (p.applied?.undone_ms != null) return this.fail("not_undoable", "this theme was taken back already");
    if (!p.undo) return this.fail("not_undoable", "there is nothing to take back: the theme file was already this theme, or the desk was restarted since");
    const back = p.undo.had === null ? this.host.request("DELETE", "/api/theme", {}) : this.host.request("POST", "/api/theme", { theme: p.undo.had });
    if (!back.ok) return this.fail("undo_refused", back.error);
    if (p.applied) p.applied.undone_ms = this.host.now();
    p.undo = undefined;
    this.seq += 1;
    this.note("undone", p, "desk");
    this.host.log("proposal", "", `${this.words(p)}: taken back by the person at the desk, the earlier theme is back`, "undone", true);
    return { proposal: this.rowOf(p) };
  }

  /** The reject route's look: null when the id is not one of the looks. */
  reject(id: string): LookProposal | null {
    const p = this.pending.find((q) => q.id === id);
    if (!p) {
      const done = this.finished.find((q) => q.id === id);
      return done ? this.fail("not_pending", `proposal ${id} is ${done.status} already`) : null;
    }
    return this.rowOf(this.leave(p, "rejected", "rejected at the desk", "desk", "desk"));
  }
}
