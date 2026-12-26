// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Keep Awake: the desk can ask the operating system not to sleep while KERF runs (a sleeping computer
// would stop the dead man's switch renewals and every engine). What the top bar's chip, Setup's switch
// and the palette say about it, from `state.keep_awake`. No DOM and no React in here, so it is tested on
// its own (tests/keep-awake.test.mjs).

import type { KeepAwake } from "./types";

export const SANDBOX_AWAKE = "not available in the browser";

export interface AwakeChip {
  label: string;
  /** `ok`: working; `warn`: switched on but the system did not take it */
  tone: "ok" | "warn";
  title: string;
}

/**
 * The chip of the top bar: nothing while Keep Awake is off (and in the sandbox, which cannot do it); AWAKE
 * while the system holds it; amber, with the error, when it is on but not active.
 */
export function awakeChip(awake: KeepAwake | undefined, sandbox: boolean): AwakeChip | null {
  if (!awake || sandbox || !awake.on) return null;
  const how = awake.method ? ` (${awake.method})` : "";
  if (awake.active) {
    return {
      label: awake.display ? "Awake · screen" : "Awake",
      tone: "ok",
      title: `KERF keeps this computer awake while it runs${how}${awake.display ? ", and the screen on" : ""}. Switch it off in Setup.`,
    };
  }
  return {
    label: "Awake?",
    tone: "warn",
    title: `Keep Awake is on but the system did not take it${awake.error ? `: ${awake.error}` : ""}. The computer may still go to sleep.`,
  };
}

/** What Setup's switch shows: its state, whether it can be used, and the line under it. */
export function awakeSetting(awake: KeepAwake | undefined, sandbox: boolean): { checked: boolean; displayChecked: boolean; disabled: boolean; note: string } {
  if (sandbox) return { checked: false, displayChecked: false, disabled: true, note: SANDBOX_AWAKE };
  if (!awake) return { checked: false, displayChecked: false, disabled: true, note: "this desk is older than Keep Awake" };
  const note = awake.on ? (awake.active ? `active${awake.method ? ` · ${awake.method}` : ""}` : `on, but not active${awake.error ? `: ${awake.error}` : ""}`) : "off: the computer may go to sleep while KERF runs";
  return { checked: awake.on, displayChecked: awake.display, disabled: false, note };
}

export const AWAKE_HINT = "Asks the operating system not to put this computer to sleep while KERF runs, so the Dead Man's Switch keeps being renewed and every engine keeps working. The setting is kept for the next start.";

export const AWAKE_SCREEN_HINT = "Also keeps the screen on. Off: the screen may switch itself off while the computer stays awake.";

/** The palette's two rows. */
export function awakeCommands(awake: KeepAwake | undefined, sandbox: boolean): { toggle: { label: string; hint: string }; screen: { label: string; hint: string }; disabled: string | undefined } {
  const on = awake?.on === true;
  const screen = awake?.display === true;
  return {
    toggle: { label: on ? "Stop keeping this computer awake" : "Keep this computer awake while KERF runs", hint: on ? "now on" : "no sleep while engines work" },
    screen: { label: screen ? "Let the screen switch off again" : "Keep the screen on too", hint: screen ? "now on" : "with Keep Awake" },
    disabled: sandbox ? SANDBOX_AWAKE : awake ? undefined : "this desk is older than Keep Awake",
  };
}
