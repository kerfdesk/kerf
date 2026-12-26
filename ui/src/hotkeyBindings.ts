// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The hotkey bindings in force: the catalogue's defaults over what the user changed, kept in the
// settings section `hotkeys` (src/prefsStore.ts). Every place that names a key (the palette, the
// help list, a tooltip, a toast) asks here, so a key the user moved is the one they read.

import { useSyncExternalStore } from "react";
import { HOTKEYS_SECTION, bindingsSection, defaultBindings, keyHint, keyOf, migratedSection, readBindings, withBinding, type Bindings } from "./hotkeyCatalog.ts";
import { createCell } from "./prefs.ts";
import { prefsStore } from "./prefsStore.ts";

let cached: { version: number; bindings: Bindings } | null = null;

/** The bindings now: stable between changes of the settings, so a hook can use them as a snapshot. */
export function currentBindings(): Bindings {
  const version = prefsStore.version();
  if (!cached || cached.version !== version) cached = { version, bindings: readBindings(prefsStore.get(HOTKEYS_SECTION)) };
  return cached.bindings;
}

/** The bindings, for a component: it renders again when the user rebinds a key (here or in another window). */
export function useBindings(): Bindings {
  return useSyncExternalStore(prefsStore.subscribe, currentBindings);
}

/**
 * Writes back, once, a section that an older version saved (`migratedSection`): a key that is still the default of an older version
 * becomes the default of today, the keys the person chose are written exactly as they were, with the current version, so this does
 * not run again. Waits until the settings have been read; true when it saved. The Execution hotkeys switch is not in this section.
 */
export function migrateStoredBindings(): boolean {
  if (!prefsStore.ready()) return false;
  const next = migratedSection(prefsStore.get(HOTKEYS_SECTION));
  if (!next) return false;
  return prefsStore.save(HOTKEYS_SECTION, next) === null;
}

/** Saves a whole set of bindings (only the ones that differ from the defaults are written); the problem the core would refuse it with, or null. */
export function saveBindings(next: Bindings): string | null {
  return prefsStore.save(HOTKEYS_SECTION, bindingsSection(next));
}

/** Binds an action to a combination ("" unbinds it). The caller has already checked the combination and settled any conflict. */
export function setBinding(id: string, text: string): string | null {
  return saveBindings(withBinding(currentBindings(), id, text));
}

/** An action back on its default key. */
export function resetBinding(id: string): string | null {
  return saveBindings(withBinding(currentBindings(), id, defaultBindings()[id] ?? ""));
}

/** Every action back on its default key. */
export function resetAllBindings(): string | null {
  return saveBindings(defaultBindings());
}

/** The key of an action as it prints now ("" for none). */
export function keyText(id: string): string {
  return keyOf(currentBindings(), id);
}

/** " (Alt+R)" for a tooltip, or "" when the action has no key. */
export function keyTip(id: string): string {
  return keyHint(currentBindings(), id);
}

/** The same for a component: it renders again when the user rebinds the key. */
export function useKeyTip(id: string): string {
  return keyHint(useBindings(), id);
}

/**
 * The editor is waiting for a key to record: the desk's own hotkeys stand back until it has one, or is
 * cancelled, so the key that is being recorded does not also do what it is bound to.
 */
export const recordingKey = createCell(false);
