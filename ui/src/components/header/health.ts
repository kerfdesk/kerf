// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// What Desk Health & Guardrails knows: the readouts that used to stand in the top bar, worked out apart from React. A readout is a row
// of the popover always; it comes back into the bar as a chip only while it is active or needs attention, and the Desk Health button
// counts the ones that need it (the amber dot). The words come from the modules that always said them (notices, rateGuard, recording,
// keepAwake, tilt, crashMode); this file only decides which of them are loud enough for the bar and in what order.

import { dmsLabel, dmsShortLabel } from "../../notices";
import { awakeChip } from "../../keepAwake";
import { killCheckChip, rateChip, staleFeedChip } from "../../rateGuard";
import { fullRingChip, recordingChip } from "../../recording";
import type { TiltChip, TiltRoom } from "../../tilt";
import type { FeedWatchdogView, KeepAwake, PanicView, RateGuard, RecordingStatus, State } from "../../types";

/** `info`: on and fine; `warn`: look at it; `alarm`: act on it. */
export type HealthTone = "info" | "warn" | "alarm";

export interface HealthChip {
  id: "stale" | "kill" | "dms" | "crash" | "api" | "tilt" | "rec" | "awake";
  label: string;
  /** on a crowded bar */
  short: string;
  tone: HealthTone;
  title: string;
  /** the Desk Health button counts it (a readout that only says "on" does not, bar the dead man's switch the owner asked to see) */
  counts: boolean;
  /** what a click on the chip opens in Setup */
  setup?: { tab: "risk"; control: string };
  /** the data attributes the guard's old badge in the bar carried (Crash Mode, the Tilt Guard's head-room, the recorder, Keep Awake): the page's own selectors still find it */
  attrs?: Record<string, string>;
}

/** From this share of the request weight an IP address may spend in a minute it is said on the status line and is amber in Desk Health. */
export const WEIGHT_WARN = 0.6;

/** From this share of the request budget the readout comes into the bar; from the second one it is an alarm. */
export const API_WARN = 0.7;
export const API_ALARM = 0.9;

/** A recording at this share of its ring is full: the oldest segment goes as new ones are written. By design, so it is a neutral chip that says how much history the ring keeps, never a warning. */
export const REC_CAP = 0.95;

const RANK: Record<HealthTone, number> = { alarm: 0, warn: 1, info: 2 };

/** The request budget used, 0 to 1; null while the core says none (the sandbox, an older core, paper). */
export function apiShare(session: Pick<State["session"], "rate_used" | "rate_cap"> | null | undefined): number | null {
  const used = session?.rate_used;
  const cap = session?.rate_cap;
  if (used == null || cap == null || !(cap > 0)) return null;
  return used / cap;
}

export interface HealthInput {
  dms?: State["dms"];
  crash: { on: boolean; title: string; by?: string | null };
  rateGuard?: RateGuard;
  session?: Pick<State["session"], "rate_used" | "rate_cap">;
  watchdog?: FeedWatchdogView | null;
  panic?: PanicView | null;
  recording?: RecordingStatus | null;
  awake?: KeepAwake;
  sandbox: boolean;
  tiltChip: TiltChip | null;
  tiltRoom: TiltRoom | null;
  now: number;
}

const fromTone = (tone: "ask" | "amber" | "calm" | "plain" | "warn" | "alarm" | "error" | "ok"): HealthTone => (tone === "ask" || tone === "alarm" || tone === "error" ? "alarm" : tone === "amber" || tone === "warn" ? "warn" : "info");

/** The chips the bar may show now, the loudest first. The order is the order they give way in when the bar is short of room. */
export function healthChips(input: HealthInput): HealthChip[] {
  const out: HealthChip[] = [];

  const stale = staleFeedChip(input.watchdog);
  if (stale) out.push({ id: "stale", label: stale.label, short: stale.short, tone: fromTone(stale.tone), title: stale.title, counts: true });
  const kill = killCheckChip(input.panic, input.now);
  if (kill) out.push({ id: "kill", label: kill.label, short: kill.short, tone: fromTone(kill.tone), title: kill.title, counts: true });

  const dms = input.dms;
  if (dms && (dms.enabled ?? true)) {
    const tone: HealthTone = dms.error ? "alarm" : dms.unavailable ? "warn" : "info";
    out.push({ id: "dms", label: dmsLabel(dms), short: dmsShortLabel(dms), tone, title: dmsTitle(dms), counts: true, setup: { tab: "risk", control: "dms" } });
  }

  if (input.crash.on) out.push({ id: "crash", label: "Heavy data", short: "Data", tone: "warn", title: input.crash.title, counts: true, setup: { tab: "risk", control: "crash-mode" }, attrs: { "data-crash-badge": input.crash.by ?? "" } });

  // the budget: the rate guard's own state (a 429, a low quota) or the share of the request budget used, whichever says more
  const guard = input.rateGuard ? rateChip(input.rateGuard) : null;
  const share = apiShare(input.session);
  const guardTone = guard && guard.warning ? fromTone(guard.tone) : null;
  const shareTone: HealthTone | null = share == null || share <= API_WARN ? null : share >= API_ALARM ? "alarm" : "warn";
  if (guard && guardTone && (shareTone === null || RANK[guardTone] <= RANK[shareTone])) {
    out.push({ id: "api", label: guard.label, short: guard.short, tone: guardTone, title: guard.title, counts: true });
  } else if (share != null && shareTone) {
    const pct = Math.round(share * 100);
    out.push({
      id: "api",
      label: `API budget ${pct}%`,
      short: `API ${pct}%`,
      tone: shareTone,
      title: `Hyperliquid address-based request budget: ${input.session?.rate_used?.toLocaleString("en-US")} of ${input.session?.rate_cap?.toLocaleString("en-US")} used (1 request per 1 USDC traded, plus a 10,000 buffer). Re-quotes slow down as it runs low; cancels and exits always go out.`,
      counts: true,
    });
  }

  if (input.tiltChip) {
    out.push({ id: "tilt", label: input.tiltChip.text, short: input.tiltChip.short, tone: fromTone(input.tiltChip.tone), title: input.tiltChip.title, counts: true, setup: { tab: "risk", control: "tilt-guard" }, attrs: { "data-tilt-chip": input.tiltChip.kind } });
  } else if (input.tiltRoom && input.tiltRoom.tone !== "calm") {
    // soft is marked by the word: a guard that only warns is not read as one that locks
    const soft = input.tiltRoom.mode === "soft";
    out.push({ id: "tilt", label: soft ? `soft ${input.tiltRoom.text}` : input.tiltRoom.text, short: soft ? `soft ${input.tiltRoom.short}` : input.tiltRoom.short, tone: fromTone(input.tiltRoom.tone), title: input.tiltRoom.title, counts: true, setup: { tab: "risk", control: "tilt-guard" }, attrs: { "data-tilt-room": input.tiltRoom.tone, "data-tilt-room-mode": input.tiltRoom.mode } });
  }

  const rec = input.recording;
  const chip = recordingChip(rec);
  if (rec && chip) {
    const full = rec.on && rec.ring_bytes > 0 && rec.bytes >= rec.ring_bytes * REC_CAP;
    if (chip.tone !== "ok") {
      // a real problem: records were dropped (the recording has gaps) or the recorder failed or stopped (the disk is short, the folder cannot be written)
      out.push({ id: "rec", label: chip.label, short: chip.short, tone: chip.tone === "error" ? "alarm" : "warn", title: chip.title, counts: true, attrs: { "data-recording": "", "data-tone": chip.tone } });
    } else if (full) {
      // a full ring that works: neutral, and it does not count as something that needs the eye
      const kept = fullRingChip(rec, chip, input.now);
      out.push({ id: "rec", label: kept.label, short: kept.short, tone: "info", title: kept.title, counts: false, attrs: { "data-recording": "", "data-tone": "ok", "data-recording-full": "" } });
    }
  }

  const awake = awakeChip(input.awake, input.sandbox);
  if (awake && awake.tone === "warn") out.push({ id: "awake", label: awake.label, short: awake.label, tone: "warn", title: awake.title, counts: true, attrs: { "data-awake": "", "data-tone": awake.tone } });

  // the loudest first; equal tones keep the order above
  return out.map((chip, index) => ({ chip, index })).sort((a, b) => RANK[a.chip.tone] - RANK[b.chip.tone] || a.index - b.index).map((entry) => entry.chip);
}

/** The dead man's switch chip's tooltip: what it is doing now, in the words the old chip had. */
function dmsTitle(dms: NonNullable<HealthInput["dms"]>): string {
  if (dms.unavailable) return `Dead Man's Switch unavailable on this account. Hyperliquid answered: ${dms.unavailable}\nLocal cancel-on-exit remains active.`;
  if (dms.error) return `The exchange refused scheduleCancel: ${dms.error}\nLocal cancel-on-exit remains active.`;
  if (dms.held_for_stop) return "An exchange stop is protecting a position. The Dead Man's Switch would cancel it together with every other order, so it stays off while stops are managed. Local cancel-on-exit remains active.";
  if (dms.armed) return `Dead Man's Switch armed: if KERF stops renewing, the exchange cancels all open orders of the account. Renewed every 10 s while an engine runs.${dms.simulated ? " (paper: simulated)" : ""}`;
  return "Dead Man's Switch on: armed while a Smart Maker, Ladder or Pairs task is running (scheduleCancel, now + 35 s).";
}

/** How many of the chips need the user's eye: the number on the Desk Health button. */
export function attentionCount(chips: readonly HealthChip[], extra = 0): number {
  return chips.filter((chip) => chip.counts).length + extra;
}

/** The dot's colour follows the loudest of what it counts. */
export function loudest(chips: readonly HealthChip[], extra: HealthTone | null = null): HealthTone | null {
  const tones = chips.filter((chip) => chip.counts).map((chip) => chip.tone);
  if (extra) tones.push(extra);
  if (tones.length === 0) return null;
  return tones.reduce((a, b) => (RANK[a] <= RANK[b] ? a : b));
}
