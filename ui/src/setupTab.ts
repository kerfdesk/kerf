// Which tab of Setup shows, whether it shows Basic or Advanced, and the control the page is asked to scroll to. The tab and the
// level are kept in the settings section `setup` ({"v":1,"tab":...,"level":...}), so Setup opens where it was left. The palette
// opens Setup on a tab or on one control (`openSetupOn`); the three sections Setup had before (setup, extensions, mcp) are still
// asked for by those names.

import { useSyncExternalStore } from "react";
import { createCell } from "./prefs.ts";
import { prefsStore } from "./prefsStore.ts";
import type { LiveSwitchWay } from "./setupSteps.ts";
import { OLD_SETUP_NAMES, SETUP_SECTION, SETUP_VERSION, controlById, isSetupTab, parseSetupPrefs, type SetupLevel, type SetupPrefs, type SetupTabId } from "./setupSearch.ts";

/** A tab by its name: the five of today, or one of the three Setup had before. */
export type SetupTab = SetupTabId | "setup" | "extensions" | "mcp";

export function currentSetupPrefs(): SetupPrefs {
  return parseSetupPrefs(prefsStore.get(SETUP_SECTION));
}

export function saveSetupPrefs(change: Partial<Omit<SetupPrefs, "v">>): void {
  prefsStore.save(SETUP_SECTION, { ...currentSetupPrefs(), ...change, v: SETUP_VERSION });
}

let cache: { version: number; value: SetupPrefs } | null = null;

function snapshot(): SetupPrefs {
  const version = prefsStore.version();
  if (!cache || cache.version !== version) cache = { version, value: currentSetupPrefs() };
  return cache.value;
}

/** The saved choice of tab and level, for a component. */
export function useSetupPrefs(): SetupPrefs {
  return useSyncExternalStore(prefsStore.subscribe, snapshot);
}

/** The control Setup is asked to scroll to and light up; `nonce` makes the same control asked twice two requests. */
export interface SetupFocus {
  control: string;
  nonce: number;
}

export const setupFocus = createCell<SetupFocus | null>(null);

let nonce = 0;

/** Where Setup goes for a name and an optional control: the five tabs, or an old name, and a control that is Advanced turns Advanced on. */
export function setupTarget(tab: SetupTab, control: string | undefined, level: SetupLevel): { tab: SetupTabId; control: string | undefined; level: SetupLevel } {
  const old = OLD_SETUP_NAMES[tab];
  const resolved: SetupTabId = old ? old.tab : isSetupTab(tab) ? tab : "account";
  const wanted = control ?? old?.control;
  const known = wanted ? controlById(wanted) : undefined;
  // a control the name does not know is no control: the tab alone opens
  const target = known && known.tab === resolved ? known : undefined;
  return { tab: resolved, control: target?.id, level: target?.level === "advanced" ? "advanced" : level };
}

/** Called before Setup opens: it opens on `tab` (a name of today or an old one), scrolled to `control` when one is named. */
export function openSetupOn(tab: SetupTab, control?: string): void {
  const now = currentSetupPrefs();
  const target = setupTarget(tab, control, now.level);
  saveSetupPrefs({ tab: target.tab, level: target.level });
  if (target.control) setupFocus.set({ control: target.control, nonce: (nonce += 1) });
  else setupFocus.set(null);
}

/** The wallet wizard was shown (a first start opened Setup by itself, or it was skipped): it does not open by itself again. */
export function markWelcomed(): void {
  if (!currentSetupPrefs().welcomed) saveSetupPrefs({ welcomed: true });
}

/** The top bar's LIVE on a desk whose mainnet lock is the one thing left: step 3 of Account & Mode opens its unlock dialog, once per request. */
export const unlockRequest = createCell(0);

/** Called before Setup opens: it opens on step 3 with the unlock dialog. */
export function requestUnlock(): void {
  openSetupOn("account", "mode");
  unlockRequest.set(unlockRequest.get() + 1);
}

/** A click on the top bar's LIVE that is not the plain switch: Setup opens on the unlock dialog of step 3, or on the Account & Mode tab where a step needs something. Called before Setup opens. */
export function openLiveWay(way: LiveSwitchWay): void {
  if (way === "unlock") requestUnlock();
  else if (way === "setup") openSetupOn("account");
}

/** The word after SETUP in the title: SANDBOX on the simulated core (the flag the top bar's SANDBOX · SIMULATED FEED reads), else the network of the core. */
export function setupTitleWord(hello: { sandbox?: boolean; network: string } | null | undefined): string {
  if (!hello) return "";
  return hello.sandbox === true ? "SANDBOX" : hello.network.toUpperCase();
}

/** The tab Setup shows now, as the saved choice has it. */
export const setupTab = {
  get: (): SetupTabId => currentSetupPrefs().tab,
  set: (tab: SetupTabId): void => saveSetupPrefs({ tab }),
  use: (): SetupTabId => useSetupPrefs().tab,
};
