// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Named layouts on the sandbox's simulated core: kept in memory for the visit, with the rules and
// words of the desk's core (crates/kerf/src/layouts.rs). The core stores what the page sends without
// reading it. There is no limit on how many layouts are saved; a layout is at most 128 KiB and the
// file as a whole 16 MiB. No DOM, erasable TypeScript only.

import type { SavedLayout } from "../types";

export const MAX_LAYOUT_BYTES = 128 * 1024;
export const MAX_FILE_BYTES = 16 * 1024 * 1024;
export const MAX_NAME_CHARS = 40;

const lower = (name: string) => name.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
const bytes = (text: string) => new TextEncoder().encode(text).length;
// eslint-disable-next-line no-control-regex
const badName = (name: string) => name === "" || Array.from(name).length > MAX_NAME_CHARS || /[\u0000-\u001f\u007f-\u009f]/.test(name);

export class SimLayouts {
  private host: { now(): number; refuse(message: string): never };
  private saved: SavedLayout[] = [];

  constructor(host: { now(): number; refuse(message: string): never }) {
    this.host = host;
  }

  /** `GET /api/layouts` */
  list(): { layouts: SavedLayout[]; note: null } {
    return { layouts: this.copy(), note: null };
  }

  /** `POST /api/layouts/save`: a layout of the same name (letter case aside) is replaced */
  save(body: Record<string, unknown>): { layouts: SavedLayout[] } {
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (badName(name)) this.host.refuse(`a layout's name is 1-${MAX_NAME_CHARS} characters`);
    const layout = body.layout;
    if (typeof layout !== "object" || layout === null || Array.isArray(layout)) this.host.refuse("a layout is a JSON object");
    const size = bytes(JSON.stringify(layout));
    if (size > MAX_LAYOUT_BYTES) this.host.refuse(`this layout is ${size} bytes; a layout holds at most ${MAX_LAYOUT_BYTES}`);
    const entry: SavedLayout = { name, layout: layout as Record<string, unknown>, saved_ms: this.host.now() };
    const next = [...this.saved];
    const at = next.findIndex((other) => lower(other.name) === lower(name));
    if (at >= 0) next[at] = entry;
    else next.push(entry);
    const total = next.reduce((sum, other) => sum + bytes(other.name) + bytes(JSON.stringify(other.layout)), 0);
    if (total > MAX_FILE_BYTES) this.host.refuse(`the saved layouts would take ${total} bytes; together they hold at most ${MAX_FILE_BYTES}: remove one before saving another`);
    this.saved = next;
    return { layouts: this.copy() };
  }

  /** `POST /api/layouts/rename {"name", "to"}`: another layout of the name `to` is refused, a rename never replaces one; the same name in another case is a rename */
  rename(body: Record<string, unknown>): { layouts: SavedLayout[] } {
    const name = typeof body.name === "string" ? body.name.trim() : "";
    const to = typeof body.to === "string" ? body.to.trim() : "";
    if (badName(to)) this.host.refuse(`a layout's name is 1-${MAX_NAME_CHARS} characters`);
    const at = this.saved.findIndex((other) => lower(other.name) === lower(name));
    if (at < 0) this.host.refuse(`no layout is called ${JSON.stringify(Array.from(name).slice(0, MAX_NAME_CHARS).join(""))}`);
    if (this.saved.some((other, i) => i !== at && lower(other.name) === lower(to))) this.host.refuse(`a layout is already called ${JSON.stringify(to)}`);
    this.saved[at] = { ...this.saved[at], name: to };
    return { layouts: this.copy() };
  }

  /** `POST /api/layouts/remove` */
  remove(body: Record<string, unknown>): { layouts: SavedLayout[] } {
    const name = typeof body.name === "string" ? body.name.trim() : "";
    const before = this.saved.length;
    this.saved = this.saved.filter((other) => lower(other.name) !== lower(name));
    if (this.saved.length === before) this.host.refuse(`no layout is called ${JSON.stringify(Array.from(name).slice(0, MAX_NAME_CHARS).join(""))}`);
    return { layouts: this.copy() };
  }

  private copy(): SavedLayout[] {
    return this.saved.map((entry) => ({ ...entry, layout: structuredClone(entry.layout) }));
  }
}
