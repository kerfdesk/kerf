// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Desktop (Windows) notifications: one choice of three, kept by the desk in kerf.toml and said in `hello.window`. The notifications are
// raised by the desk's own window (kerf.exe) under the name KERF with its logo; this page never raises one itself (`new Notification` is
// called nowhere in the UI), so a desk shown in a browser tab sends none, whatever the choice.
//
// Off: no system notification at all (the toasts inside KERF stay). Critical only, the default: the critical alerts (a lost feed, a stuck
// exit, the kill switch, FLATTEN ALL). All: every alert and every fill as well.
import type { DeskWindow, NotifyMode } from "./types";

export const NOTIFY_MODES: { value: NotifyMode; label: string; title: string }[] = [
  { value: "off", label: "Off", title: "No Windows notification at all. Toasts inside KERF stay." },
  { value: "critical", label: "Critical Only", title: "Only what needs you now: a lost feed, a stuck exit, the kill switch, FLATTEN ALL, a critical alert." },
  { value: "all", label: "All", title: "Every alert and every fill as well." },
];

/** The default of a new desk, and what an older core (which names no mode) sent. */
export const NOTIFY_DEFAULT: NotifyMode = "critical";

type WindowView = Pick<DeskWindow, "shown" | "notifications" | "notify_mode">;

/** The trader's choice as the desk says it. */
export function notifyModeOf(window: Pick<DeskWindow, "notify_mode"> | null | undefined): NotifyMode {
  const mode = window?.notify_mode;
  return mode === "off" || mode === "critical" || mode === "all" ? mode : NOTIFY_DEFAULT;
}

export function notifyLabel(mode: NotifyMode): string {
  return NOTIFY_MODES.find((m) => m.value === mode)?.label ?? mode;
}

/** One line on what the choice sends. */
export function notifySummary(mode: NotifyMode): string {
  switch (mode) {
    case "off":
      return "No Windows notifications. Toasts inside KERF stay.";
    case "all":
      return "Every alert and every fill, as a Windows notification titled KERF.";
    default:
      return "Critical alerts only: a lost feed, a stuck exit, the kill switch, FLATTEN ALL.";
  }
}

/**
 * Why the choice sends nothing on this desk right now (null: it sends what it says). The choice is still saved: it is in force the next time
 * the desk runs in its own window.
 */
export function notifyBlocker(window: WindowView | null | undefined): string | null {
  if (!window) return null;
  if (window.shown !== "native") return "Windows notifications come from the KERF window, so a desk in a browser tab sends none; your choice is saved for the window.";
  if (notifyModeOf(window) !== "off" && !window.notifications) return "Windows did not accept KERF as a notification sender, so none are shown. Check Windows Settings, System, Notifications.";
  return null;
}

/** The choice in a few words, for a row that has room for one short line. */
export function notifyHint(window: WindowView | null | undefined): string {
  if (window && window.shown !== "native") return "Sent by the KERF window only";
  switch (notifyModeOf(window)) {
    case "off":
      return "None. Toasts inside KERF stay";
    case "all":
      return "Every alert and every fill";
    default:
      return "Feed loss, stuck exit, Kill Switch, FLATTEN ALL";
  }
}

/** Whether the desk's window can show the test notification. */
export function canTestNotification(window: WindowView | null | undefined): boolean {
  return window?.shown === "native";
}
