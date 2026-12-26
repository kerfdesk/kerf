// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Settings that survive a restart and follow the user to every window of the desk: `GET /api/prefs`
// holds named sections (`chart`, `hotkeys`, `setup`, `workspace`), each a small JSON object that carries
// its own version `v`. This module reads them once at the start, hears the core's push when another
// window changed one, and saves a changed section 300 ms after the last change. A value it cannot read
// (a damaged section, a version it does not know) is the default of whoever asks, never an exception.
// No DOM in here: the page's own `get` / `post` are handed in (`startPrefs`), so the store is tested
// on its own with a fake core (tests/prefs-store.test.mjs).

import { useSyncExternalStore } from "react";

/** The shape `GET /api/prefs` answers with (and the push `{"t": "prefs"}` carries beside its tag). */
export const PREFS_SCHEMA = 1;
export const SAVE_DELAY_MS = 300;
export const MAX_SECTIONS = 32;
export const MAX_SECTION_BYTES = 65536;
const SECTION_NAME = /^[a-z0-9_-]{1,32}$/;

export type Section = Record<string, unknown>;
export type Sections = Record<string, Section>;

/** The core's words for a section it cannot take; the page checks first so nothing refusable is sent. */
export function sectionProblem(name: string, value: unknown, others: readonly string[] = [], needVersion = true): string | null {
  if (!SECTION_NAME.test(name)) return "a section's name is 1-32 characters of a-z, 0-9, _ and -";
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "a section is a JSON object";
  const bytes = new TextEncoder().encode(JSON.stringify(value)).length;
  if (bytes > MAX_SECTION_BYTES) return `this section is ${bytes} bytes; a section holds at most ${MAX_SECTION_BYTES}`;
  if (!others.includes(name) && others.length >= MAX_SECTIONS) return `at most ${MAX_SECTIONS} sections`;
  // the page's own rule: every section it writes says which version of itself it is
  if (needVersion && (!Number.isInteger((value as Section).v) || (value as Section).v === 0)) return "a section carries its own version `v`";
  return null;
}

/**
 * The sections of an answer, read leniently: anything that is not a section with a good name and a JSON
 * object for a value is left out; an answer of a schema this page does not know yields none.
 */
export function parsePrefs(raw: unknown): Sections {
  if (typeof raw !== "object" || raw === null) return {};
  const reply = raw as { schema_version?: unknown; sections?: unknown };
  if (reply.schema_version !== undefined && reply.schema_version !== PREFS_SCHEMA) return {};
  const sections = reply.sections;
  if (typeof sections !== "object" || sections === null || Array.isArray(sections)) return {};
  const out: Sections = {};
  for (const [name, value] of Object.entries(sections)) {
    if (!SECTION_NAME.test(name) || typeof value !== "object" || value === null || Array.isArray(value)) continue;
    out[name] = value as Section;
  }
  return out;
}

/** What the store needs of the page: its requests, the core's pushes and a clock for the delay. */
export interface PrefsIo {
  get(path: string): Promise<unknown>;
  post(path: string, body: unknown): Promise<unknown>;
  /** the handler hears every push of the core with this tag */
  onPush(tag: string, handler: (message: Record<string, unknown>) => void): void;
  setTimer?: (run: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

interface Pending {
  value: Section;
  timer: unknown;
}

export interface PrefsStore {
  /** reads the sections once and listens for the core's pushes; a second call does nothing */
  start(io: PrefsIo): void;
  /** the section as it is now (undefined: none was ever saved, or the store has not heard yet) */
  get(name: string): Section | undefined;
  /** what the very first read found, before this page changed anything: the names of the sections, and whether the core answered at all (null until the first read is over) */
  firstRead(): { names: readonly string[]; answered: boolean } | null;
  /** whether the first read is over (it also ends when the core could not answer: the defaults then stand) */
  ready(): boolean;
  /** keeps a section and saves it after the delay; resolves with the problem of a section the core would refuse, or null */
  save(name: string, value: Section): string | null;
  /** sends what waits for the delay at once, and resolves when the core has answered */
  flush(): Promise<void>;
  subscribe(listener: () => void): () => void;
  /** a snapshot that changes whenever any section does, for a hook */
  version(): number;
}

/** A store of its own: the page uses the one below, the tests make theirs. */
export function createPrefsStore(): PrefsStore {
  let io: PrefsIo | null = null;
  let sections: Sections = {};
  let loaded = false;
  let first: { names: readonly string[]; answered: boolean } | null = null;
  let version = 0;
  let inFlight: Promise<unknown>[] = [];
  const pending = new Map<string, Pending>();
  // what was sent and is not answered yet: the core's push about another section may have left before this one reached it
  const sent = new Map<string, Section>();
  const listeners = new Set<() => void>();

  const changed = () => {
    version += 1;
    listeners.forEach((listener) => listener());
  };
  const setTimer = (run: () => void, ms: number) => (io?.setTimer ?? ((fn, wait) => setTimeout(fn, wait)))(run, ms);
  const clearTimer = (handle: unknown) => (io?.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>)))(handle);

  /** the core's whole answer, except for the sections this page changed and the core has not said it keeps */
  const apply = (reply: unknown) => {
    const incoming = parsePrefs(reply);
    const next: Sections = {};
    for (const [name, value] of Object.entries(incoming)) next[name] = value;
    for (const [name, value] of sent) next[name] = value;
    for (const [name, wait] of pending) next[name] = wait.value;
    sections = next;
    changed();
  };

  const send = (name: string, value: Section) => {
    if (!io) return Promise.resolve();
    sent.set(name, value);
    // the answer to the newest request of the section is the one that settles it
    const settled = () => sent.get(name) === value && sent.delete(name);
    const request = Promise.resolve(io.post("/api/prefs", { section: name, value })).then(
      (reply) => {
        settled();
        const wait = pending.get(name);
        // a newer change of the same section is on its way: its answer is the one that counts
        if (!wait) apply(reply);
      },
      () => {
        settled();
        // the core could not keep it: the page keeps it for this window, and the next change tries again
      },
    );
    inFlight.push(request);
    void request.finally(() => {
      inFlight = inFlight.filter((item) => item !== request);
    });
    return request;
  };

  const sendPending = (name: string) => {
    const wait = pending.get(name);
    if (!wait) return Promise.resolve();
    pending.delete(name);
    clearTimer(wait.timer);
    return send(name, wait.value);
  };

  return {
    start(next) {
      if (io) return;
      io = next;
      // a push says all of the sections, and later than the first read was asked: that answer may be older, and come after it
      let pushed = false;
      next.onPush("prefs", (message) => {
        const { t: _tag, ...reply } = message;
        pushed = true;
        apply(reply);
      });
      Promise.resolve(next.get("/api/prefs")).then(
        (reply) => {
          loaded = true;
          first = { names: Object.keys(parsePrefs(reply)), answered: true };
          if (pushed) changed();
          else apply(reply);
        },
        () => {
          // no answer (an older core has no such route): the defaults stand, the page still works
          loaded = true;
          first = { names: [], answered: false };
          changed();
        },
      );
    },
    get: (name) => sections[name],
    firstRead: () => first,
    ready: () => loaded,
    save(name, value) {
      const problem = sectionProblem(name, value, Object.keys(sections));
      if (problem) return problem;
      sections = { ...sections, [name]: value };
      const before = pending.get(name);
      if (before) clearTimer(before.timer);
      pending.set(name, { value, timer: setTimer(() => void sendPending(name), SAVE_DELAY_MS) });
      changed();
      return null;
    },
    async flush() {
      await Promise.all([...pending.keys()].map((name) => sendPending(name)));
      await Promise.all(inFlight);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    version: () => version,
  };
}

/** The page's store. */
export const prefsStore = createPrefsStore();

/** Starts the page's store on the page's own requests (once, from the app's root). */
export function startPrefs(io: PrefsIo): void {
  prefsStore.start(io);
}

/** The section `name` as it is now, for a component: it renders again when any section changes. */
export function usePrefSection(name: string): Section | undefined {
  useSyncExternalStore(prefsStore.subscribe, prefsStore.version);
  return prefsStore.get(name);
}
