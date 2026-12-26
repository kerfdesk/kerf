// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// What the page knows of its theme: the last message of the core (the validated theme, what is wrong in the file, where the file is) and the
// lines the page adds. A message replaces the previous theme as a whole and is applied at once (apply.ts); the same content again (the core
// sends it after every page's hello) changes nothing. The wire is not trusted: `normalize` keeps only what has the shape of a theme message.

import { useSyncExternalStore } from "react";
import type { ThemeData, ThemeProblem } from "../types.ts";
import { applyPlan, planTheme, type PageNote, type ThemePlan } from "./apply.ts";
import { EffectsGuard, pageFrameMeter, type Deps as GuardDeps } from "./effectsGuard.ts";

export interface ThemeState {
  /** the core has a theme file (it sent a theme message, or answered GET /api/theme as JSON): false on a core of 1.2.2, which never does */
  supported: boolean;
  /** the last message, cleaned; null until one arrived */
  data: ThemeData | null;
  /** what the page says of the theme that is applied: values it left out or changed, what the contrast guard found */
  notes: PageNote[];
}

const EMPTY: ThemeState = { supported: false, data: null, notes: [] };
let state: ThemeState = EMPTY;
let signature = "";
const listeners = new Set<() => void>();

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
/** A string from the wire for display: control and format characters out, cut at `max`. It is drawn as text, never as HTML. */
const INVISIBLE = new RegExp("[\\u0000-\\u001f\\u007f-\\u009f\\u200b-\\u200f\\u2028-\\u202e\\u2066-\\u2069\\ufeff]", "g");
const shown = (value: unknown, max: number): string => (typeof value === "string" ? value.replace(INVISIBLE, "").slice(0, max) : "");

/** The message as the page keeps it, or null when it is not the shape of one. */
export function normalize(raw: unknown): ThemeData | null {
  if (!isObject(raw) || !isObject(raw.theme)) return null;
  const problems: ThemeProblem[] = [];
  if (Array.isArray(raw.problems)) {
    for (const item of raw.problems.slice(0, 60)) {
      if (!isObject(item)) continue;
      const line = typeof item.line === "number" && Number.isSafeInteger(item.line) && item.line > 0 ? item.line : undefined;
      problems.push({ level: item.level === "error" ? "error" : "warning", ...(line ? { line } : {}), key: shown(item.key, 80), value: shown(item.value, 60), why: shown(item.why, 200) });
    }
  }
  const rev = typeof raw.rev === "number" && Number.isSafeInteger(raw.rev) && raw.rev >= 0 ? raw.rev : 0;
  return { theme: raw.theme as ThemeData["theme"], problems, file: shown(raw.file, 400), source: raw.source === "file" ? "file" : "default", rev };
}

// ---- the panel effects: put on only after the page has measured that it can carry them (src/theme/effectsGuard.ts)

/** The line the guard adds to the card when it took the effects off: kept with the state, and gone with the next theme message. */
let guardNote: PageNote | null = null;
/** What the page is drawing the current theme with: its plan's effects on or off. */
let effectsShown = false;

const notesOf = (plan: ThemePlan): PageNote[] => (guardNote ? [...plan.notes, guardNote] : plan.notes);

/** What identifies the file as the guard sees it: its revision and the keys the effects read. A new revision is a theme to measure again. */
export function effectsKey(data: ThemeData): string {
  const file = data.theme;
  return JSON.stringify([data.rev, file.panels?.opacity ?? null, file.background?.blur_px ?? null, Boolean(file.background?.image), Array.isArray(file.borders?.gradient)]);
}

/** Applies the current theme again with the effects on or off (the guard's two moves), and tells the listeners. */
function redraw(effects: boolean): void {
  const data = state.data;
  if (!data) return;
  const plan = planTheme(data.theme, data.rev, { effects });
  effectsShown = effects && plan.effects !== null;
  applyPlan(plan);
  state = { ...state, notes: notesOf(plan) };
  for (const listener of [...listeners]) listener();
}

const defaultDeps = (): GuardDeps => ({
  meter: pageFrameMeter,
  wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  show: (effects) => redraw(effects),
  off: (words) => {
    // one line for the person (the card), one for the log (the bug report keeps the page's warnings)
    guardNote = { level: "warning", key: "panels.opacity", text: words.note };
    lastOff = guardNote;
    state = { ...state, notes: [...state.notes, guardNote] };
    console.warn(words.log);
    for (const listener of [...listeners]) listener();
  },
  visible: (resume) => {
    if (typeof document === "undefined") return () => {};
    const on = () => {
      if (!document.hidden) resume();
    };
    document.addEventListener("visibilitychange", on);
    return () => document.removeEventListener("visibilitychange", on);
  },
});

let guard = new EffectsGuard(defaultDeps());

/** A test gives the guard its own meter, clock and page (a stub that counts no real frames). Returns the guard it made. */
export function useGuardDeps(deps: Partial<GuardDeps>): EffectsGuard {
  guard.forget();
  guard = new EffectsGuard({ ...defaultDeps(), ...deps });
  return guard;
}

/** What the guard knows now (for a test and for the Appearance card). */
export const effectsGuard = (): EffectsGuard => guard;

/** A theme message (or the answer of GET / POST / DELETE /api/theme) arrived: it is applied and the state changes. Returns whether it was one. */
export function receiveTheme(raw: unknown): boolean {
  const data = normalize(raw);
  if (!data) return false;
  const next = JSON.stringify([data.theme, data.problems, data.file, data.source, data.rev]);
  if (state.supported && next === signature) return true;
  signature = next;
  // the plan with the panel effects the file asks for; whether the page draws them is the guard's to say
  const wanted = planTheme(data.theme, data.rev);
  let plan = wanted;
  let measure: string | null = null;
  guardNote = null;
  if (wanted.effects === null) guard.forget();
  else {
    const key = effectsKey(data);
    if (guard.shows(key)) plan = wanted;
    else {
      plan = planTheme(data.theme, data.rev, { effects: false });
      if (guard.isOff(key)) guardNote = lastOff;
      else measure = key;
    }
  }
  effectsShown = plan.effects !== null;
  applyPlan(plan);
  state = { supported: true, data, notes: notesOf(plan) };
  for (const listener of [...listeners]) listener();
  if (measure !== null && wanted.effects) guard.begin(measure, wanted.effects.blur > 0 ? "panel opacity and blur" : "panel opacity");
  return true;
}

/** The words of the last verdict of "off", for a theme message that arrives again with the same file. */
let lastOff: PageNote | null = null;

/** Whether the page draws the panel effects of the current theme just now (a test, and the Appearance card's status). */
export const panelEffectsShown = (): boolean => effectsShown;

/** The answer of a call to the theme route is a theme message, or it is not (an older core answers an unknown path with its HTML page, which is no JSON): true when it was one. */
export async function readAnswer(ask: () => Promise<unknown>): Promise<boolean> {
  try {
    return receiveTheme(await ask());
  } catch {
    return false;
  }
}

export const themeState = {
  get: (): ThemeState => state,
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
};

/** The theme as a component reads it. */
export function useThemeState(): ThemeState {
  return useSyncExternalStore(themeState.subscribe, themeState.get);
}

/** How many lines the Appearance screen has for the person: the core's problems and the page's notes. */
export function problemCount(current: ThemeState): number {
  return (current.data?.problems.length ?? 0) + current.notes.length;
}
