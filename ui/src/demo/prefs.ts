// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The sandbox's saved settings (`GET /api/prefs`, `POST /api/prefs`): the sections of the desk's settings
// (the chart's choices, the hotkeys, the workspace), kept in the browser's localStorage under one key, so a
// visitor's choices outlive a reload and nothing leaves the page. The answers have the shapes of the real
// core's and so have its refusals.

import { PREFS_SCHEMA, parsePrefs, sectionProblem, type Sections } from "../prefsStore.ts";

export const SANDBOX_PREFS_KEY = "kerf.sandbox.prefs";

type Store = Pick<Storage, "getItem" | "setItem">;

/** The page's localStorage, or nothing where there is none (a test in Node, a browser that refuses it). */
function pageStorage(): Store | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

export interface PrefsView {
  schema_version: number;
  sections: Sections;
}

export class SimPrefs {
  private memory: Sections = {};
  private storage: Store | null;

  constructor(storage: Store | null = pageStorage()) {
    this.storage = storage;
  }

  private read(): Sections {
    if (!this.storage) return this.memory;
    try {
      return parsePrefs(JSON.parse(this.storage.getItem(SANDBOX_PREFS_KEY) ?? "{}"));
    } catch {
      return {};
    }
  }

  view(): PrefsView {
    return { schema_version: PREFS_SCHEMA, sections: this.read() };
  }

  /** `POST /api/prefs {"section", "value"}`: the whole settings object after the change; a refusal is the core's words. */
  save(body: { section?: unknown; value?: unknown }): { view: PrefsView; refusal: string | null } {
    const sections = this.read();
    const name = typeof body.section === "string" ? body.section : "";
    const problem = sectionProblem(name, body.value, Object.keys(sections), false);
    if (problem) return { view: this.view(), refusal: problem };
    sections[name] = body.value as Sections[string];
    if (this.storage) {
      try {
        this.storage.setItem(SANDBOX_PREFS_KEY, JSON.stringify({ schema_version: PREFS_SCHEMA, sections }));
      } catch {
        // storage full or refused: the choice holds for this visit only
        this.memory = sections;
      }
    } else this.memory = sections;
    return { view: this.view(), refusal: null };
  }
}

/** The sandbox's address can seed the Labs switch (the tests turn it on this way): `?labs=1` on, `?labs=0` off, anything else asks for nothing. */
export function labsSeed(search: string): boolean | null {
  const asked = new URLSearchParams(search).get("labs");
  return asked === "1" ? true : asked === "0" ? false : null;
}

/**
 * Writes the Labs choice into the sandbox's saved settings when the address asks for one and the browser has none of its own: a visitor who
 * switched it (on the page or an earlier visit) keeps their choice across a reload of the same address. Returns whether it wrote.
 */
export function seedLabs(storage: Store | null, on: boolean): boolean {
  if (!storage) return false;
  try {
    const sections = parsePrefs(JSON.parse(storage.getItem(SANDBOX_PREFS_KEY) ?? "{}"));
    if (sections.labs) return false;
    sections.labs = { v: 1, on };
    storage.setItem(SANDBOX_PREFS_KEY, JSON.stringify({ schema_version: PREFS_SCHEMA, sections }));
    return true;
  } catch {
    return false;
  }
}
