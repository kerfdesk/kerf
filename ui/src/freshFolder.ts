// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Fresh folder or used one, for a setting whose default depends on it (the Pro switch, the execution log's view): a settings file in which nothing was ever
// written (no section at all) is a fresh folder, and a file that holds any section (the workspace, the density, the setup, the hotkeys ...) belongs to a desk that
// was used before. A fresh folder starts with the quiet default of the new version; a used one keeps what its person has always seen, until they choose.
//
// The decision is made from what the very first read of the settings found (`prefsStore.firstRead`, which no later write of this page changes). The quiet default of a fresh
// folder is written down at that moment: the first start writes sections of its own a few seconds later (the welcome, the workspace), and a rule that read the file again would
// then call the folder "used". A used folder's default (what it has always seen) is not written: the folder stays used, and a desk that only looks at its settings writes nothing.
// Until the settings are read there is no decision, and a setting reads its quiet default. No DOM and no React in here.

import type { PrefsStore, Section } from "./prefsStore.ts";

/** What the first read of the settings found: the names of the sections, and whether the core answered at all. */
export interface FirstRead {
  names: readonly string[];
  answered: boolean;
}

/** The sections whose first value is a default decided here: they say nothing about whether the folder was used before. */
export const DEFAULTED_SECTIONS: readonly string[] = ["pro", "logview"];

/** A settings file of a desk that was used before: it holds a section of something other than the defaults decided here. */
export const usedBefore = (names: readonly string[]): boolean => names.some((name) => !DEFAULTED_SECTIONS.includes(name));

/**
 * The page is the website's demo (the browser sandbox, not a test of a first start, which says `?firstrun=1` in its address): there is no folder to be fresh, and a visitor is
 * shown the whole product, the numbers the site talks about included.
 */
export function isDemoPage(): boolean {
  const scope = globalThis as { __KERF_SANDBOX__?: unknown; location?: { search?: string } };
  if (!scope.__KERF_SANDBOX__) return false;
  try {
    return new URLSearchParams(scope.location?.search ?? "").get("firstrun") !== "1";
  } catch {
    return false;
  }
}

/**
 * Whether the folder was used before. A core that did not answer at all tells nothing, and a folder that cannot be told counts as used: nobody loses
 * what they saw to a failed read. The demo page counts as used.
 */
export const folderWasUsed = (first: FirstRead, demo: boolean = isDemoPage()): boolean => demo || !first.answered || usedBefore(first.names);

/**
 * Writes the default of `section` down once the settings have been read (in whichever window of the desk reads them first: a window that finds a choice
 * already there leaves it alone). `chosen` says whether the section holds a choice; `value` makes the default from the first read, or null when there is
 * nothing to remember (a used folder's default is not written).
 */
export function writeDefaultOnce(store: PrefsStore, section: string, chosen: (saved: unknown) => boolean, value: (first: FirstRead) => Section | null): void {
  const decide = () => {
    const first = store.firstRead();
    if (!first || chosen(store.get(section))) return;
    const wanted = value(first);
    if (wanted) store.save(section, wanted);
  };
  decide();
  store.subscribe(decide);
}
