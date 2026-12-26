// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The recorder chip of the top bar and the reference-feeds badge and quotes: what they say, from
// what the core sends. No DOM and no React in here, so it is tested on its own
// (tests/desk-chips.test.mjs).

// with its extension, so node --test loads this module as it is
import { deskDate, deskMinute } from "./deskTime.ts";
import { fmtMs, fmtPx, fmtSignedBps, fmtSpan } from "./format.ts";
import type { RecordingStatus, ReferenceQuote, ReferenceView } from "./types";

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

/** Bytes in MiB with one decimal: 12.3. */
export function mib(bytes: number): string {
  return (bytes / MIB).toFixed(1);
}

/** The ring's size in MiB: 64, or 64.5 when it is not a whole number. */
function ringMib(bytes: number): string {
  return String(Number((bytes / MIB).toFixed(1)));
}

/** A size in the chip: MiB while it is under a gibibyte, GiB from there ("1.4", "2 GiB"). */
function chipUsed(bytes: number, ring: number): string {
  return ring >= GIB ? (bytes / GIB).toFixed(1) : mib(bytes);
}

function chipRing(bytes: number): string {
  return bytes >= GIB ? sizeWords(bytes) : `${ringMib(bytes)} MiB`;
}

export type ChipTone = "ok" | "warn" | "error";

export interface RecordingChip {
  label: string;
  /** what a narrow header keeps of it */
  short: string;
  tone: ChipTone;
  title: string;
}

/** How long a recording has been kept: "45 min", "18 h", "3.2 d", "12 d". */
export function keptWords(ms: number): string {
  const minutes = Math.max(0, ms) / 60_000;
  if (minutes < 60) return `${Math.max(1, Math.round(minutes))} min`;
  const hours = minutes / 60;
  if (hours < 24) return `${Math.round(hours)} h`;
  const days = hours / 24;
  return days < 10 ? `${Number(days.toFixed(1))} d` : `${Math.round(days)} d`;
}

function localStamp(ms: number): string {
  return `${deskDate(ms)} ${deskMinute(ms)}`;
}

/**
 * The chip for the recorder: "REC 12.3/64 MiB" while it writes. Nothing while it is off, except
 * when it is off because it failed: then the chip says so and carries the reason. Dropped records
 * or an error make it stand out.
 */
/**
 * A ring that is full is how a recording of a fixed size works: the oldest segment goes as new ones are written. It is no warning. The chip
 * of a full ring is neutral and says what the ring holds, the history it keeps ("REC 3.2 d"); amber and red stay for dropped records and errors.
 */
export function fullRingChip(rec: RecordingStatus, chip: RecordingChip, now: number): RecordingChip {
  const kept = rec.first_ms != null ? keptWords(now - rec.first_ms) : null;
  return {
    label: kept ? `Rec ${kept}` : "Rec full",
    short: "Rec",
    tone: "ok",
    title: `The recording is full, as designed: the oldest segment goes as new ones are written.${kept && rec.first_ms != null ? ` It keeps the last ${kept} of the followed markets, since ${localStamp(rec.first_ms)}.` : ""}\n${chip.title}`,
  };
}

export function recordingChip(rec: RecordingStatus | null | undefined): RecordingChip | null {
  if (!rec) return null;
  if (!rec.on && !rec.error) return null;
  const lines: string[] = [];
  if (rec.on) {
    lines.push(rec.first_ms != null ? `Recording the followed markets since ${localStamp(rec.first_ms)}` : "Recording the followed markets: nothing written yet");
    lines.push(`${rec.written.toLocaleString("en-US")} records written · ${rec.dropped.toLocaleString("en-US")} dropped · ${rec.segments} segment${rec.segments === 1 ? "" : "s"}`);
    lines.push(`${rec.ring_bytes >= GIB ? `${sizeWords(rec.bytes)} of ${sizeWords(rec.ring_bytes)}` : `${mib(rec.bytes)} of ${ringMib(rec.ring_bytes)} MiB`} used: the oldest segment goes when the ring is full`);
  } else {
    lines.push("The market data recording is off");
  }
  if (rec.dropped > 0) lines.push("Dropped records are not in the recording (its queue or the disk was full): it has gaps.");
  lines.push(`Folder: ${rec.dir || "—"}`);
  if (rec.error) lines.push(`Error: ${rec.error}`);
  return {
    label: rec.on ? `Rec ${chipUsed(rec.bytes, rec.ring_bytes)}/${chipRing(rec.ring_bytes)}` : "Rec off",
    short: rec.on ? (rec.error || rec.dropped > 0 ? "Rec !" : "Rec") : "Rec off",
    tone: rec.error ? "error" : rec.dropped > 0 ? "warn" : "ok",
    title: lines.join("\n"),
  };
}

// the size of the ring (Setup, Workspace, Market data recording)

/** The sizes Setup offers when the core does not say: 64 MiB, the ring the desk always had, and 1, 2, 5, 10 and 20 GiB. */
export const REC_CHOICES: readonly number[] = [64 * MIB, GIB, 2 * GIB, 5 * GIB, 10 * GIB, 20 * GIB];
export const REC_DEFAULT_BYTES = 64 * MIB;
/** One busy market (BTC) adds about this to the recording in a day: measured on mainnet in the week to 2026-12-09 (about 106 million bytes; its book once a second is 49 million of them). */
export const REC_BUSY_MARKET_DAY_BYTES = 106_000_000;
/** The disk the desk keeps free when it fills a ring: 2 GiB, or a twentieth of the ring when that is more (the core's own rule, recorder_size.rs). */
export function marginBytes(ringBytes: number): number {
  return Math.max(2 * GIB, ringBytes / 20);
}

/** "64 MiB", "1 GiB", "1.5 GiB": a size in the words Setup uses (the sizes are powers of two; the words are the ones a person uses for them). */
export function sizeWords(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 MiB";
  if (bytes >= GIB) {
    const gb = bytes / GIB;
    return Math.abs(gb - Math.round(gb)) < 0.05 ? `${Math.round(gb)} GiB` : `${gb.toFixed(1)} GiB`;
  }
  return `${Math.round(bytes / MIB)} MiB`;
}

/** Why the desk would not take `wanted` bytes, or `null` when the disk can hold it (the core checks the same, and says the same). */
export function diskRefusal(wanted: number, used: number, free: number | null | undefined): string | null {
  if (free == null || !Number.isFinite(free)) return null;
  const growsBy = Math.max(0, wanted - used);
  const margin = marginBytes(wanted);
  if (free >= growsBy + margin) return null;
  return `${sizeWords(wanted)} needs up to ${sizeWords(growsBy)} more disk space and this drive has ${sizeWords(free)} free; KERF keeps ${sizeWords(margin)} free.`;
}

/** How many days of one busy market (and of `markets` of them) a ring of this size holds. */
export function daysOf(bytes: number, dayBytes: number = REC_BUSY_MARKET_DAY_BYTES, markets = 1): number {
  return bytes / (dayBytes * Math.max(1, markets));
}

function daysWords(days: number): string {
  if (days < 1) return `${Math.max(1, Math.round(days * 24))} hours`;
  return days < 10 ? `${Number(days.toFixed(1))} days` : `${Math.round(days)} days`;
}

/** The honest hint of a size: what it holds of the market that fills a ring fastest, and of five of them. */
export function sizeHint(bytes: number, dayBytes: number = REC_BUSY_MARKET_DAY_BYTES): string {
  return `${sizeWords(bytes)} holds about ${daysWords(daysOf(bytes, dayBytes))} of one busy market such as BTC (about ${Math.round(dayBytes / MIB)} MiB a day), or ${daysWords(daysOf(bytes, dayBytes, 5))} of five.`;
}

/** Every size the desk offers with the reason the disk refuses it (`null`: it can be chosen). */
export function sizeOptions(status: { choices?: number[]; bytes: number; free_bytes?: number | null } | null | undefined): { bytes: number; label: string; refused: string | null }[] {
  const choices = status?.choices?.length ? status.choices : REC_CHOICES;
  return choices.map((bytes) => ({ bytes, label: sizeWords(bytes), refused: diskRefusal(bytes, status?.bytes ?? 0, status?.free_bytes) }));
}

/** The history a smaller ring drops, in words: from when to when, and about how long. */
export function historyWords(shrink: { first_ms: number | null; keeps_from_ms: number | null }): string {
  const { first_ms: from, keeps_from_ms: to } = shrink;
  if (from == null || to == null || to <= from) return "";
  const days = (to - from) / 86_400_000;
  return `from ${localStamp(from)} to ${localStamp(to)} (about ${daysWords(days)})`;
}

/** What the dialog says before a smaller ring deletes its oldest segments. */
export function shrinkSentence(shrink: { drops_bytes: number; drops_segments: number; keeps_bytes: number; first_ms: number | null; keeps_from_ms: number | null }, newBytes: number): string {
  const history = historyWords(shrink);
  return `The oldest ${sizeWords(shrink.drops_bytes)} of the recording go${history ? `: the history ${history}` : ""}. The newest ${sizeWords(Math.min(shrink.keeps_bytes, newBytes))} stay. This cannot be undone.`;
}

// reference feeds

export const REF_BADGE = "Ref prices on (read-only)";

/** The badge in two parts: what a narrow header keeps, and the rest of the words. */
export const REF_BADGE_SHORT = "Ref prices on";
export const REF_BADGE_REST = " (read-only)";

export const REF_BADGE_TITLE = "Reference feeds: Binance and Coinbase public market data, no key, no order. The Hyperliquid allow-list is unchanged; the extra hosts are listed in Setup.";

/** The read-only market feeds are on (the switch in Setup or the --allow-reference-feeds flag): its hello and its state both say so. */
export function referenceOn(zeroTrust: { reference_feeds?: boolean } | null | undefined, view: ReferenceView | null | undefined): boolean {
  return zeroTrust?.reference_feeds === true || view?.allowed === true;
}

export interface QuoteLine {
  venue: string;
  symbol: string;
  mid: string;
  basis: string;
  age: string;
  stale: boolean;
  title: string;
}

/** The venue's own digits, for the tooltip: a row rounds to about five figures, the tooltip does not. */
function exactPx(value: number | null): string {
  return value == null || !Number.isFinite(value) ? "—" : value.toLocaleString("en-US", { maximumFractionDigits: 8 });
}

function ageText(ageMs: number | null): string {
  if (ageMs == null || !Number.isFinite(ageMs)) return "no quote yet";
  return ageMs < 1000 ? fmtMs(ageMs) : fmtSpan(ageMs);
}

/** What a feed without a fresh quote shows in place of its basis. */
const STATE_WORD: Record<string, string> = {
  connecting: "connecting",
  waiting: "waiting",
  absent: "not listed",
  blocked: "region blocked",
  down: "reconnecting",
};

/** One reference quote as a line; a stale one (or one that never arrived) is marked so it can be greyed. */
export function quoteLine(quote: ReferenceQuote, market: string): QuoteLine {
  const age = ageText(quote.age_ms);
  const stale = quote.stale || quote.mid == null;
  // a feed that never quoted (or one the venue refuses or does not list) says why; an old quote
  // keeps showing, greyed
  const state = quote.state;
  const word = state && state !== "live" && (quote.mid == null || state === "absent" || state === "blocked") ? STATE_WORD[state] : undefined;
  const basis = word ?? (quote.basis_bps == null ? "—" : fmtSignedBps(quote.basis_bps, 1));
  const title = [
    `${quote.venue} ${quote.symbol}${quote.perp ? " (perp)" : ""}: bid ${exactPx(quote.bid)} · ask ${exactPx(quote.ask)} · mid ${exactPx(quote.mid)}`,
    quote.basis_bps == null ? "No basis yet: it needs this venue's mid and the market's own." : `${market} on Hyperliquid is ${fmtSignedBps(quote.basis_bps, 1)} against this venue's mid (Hyperliquid mid over this mid).`,
    stale ? (quote.age_ms == null ? "No quote from this venue yet." : `Stale: the last quote is ${age} old.`) : `Quote ${age} old.`,
    quote.reason ? `${quote.venue}: ${quote.reason}` : "",
    quote.host ? `Connected to ${quote.host}.` : "",
    "Read-only public market data. Nothing is ordered from this venue.",
  ]
    .filter(Boolean)
    .join("\n");
  return { venue: quote.venue, symbol: quote.symbol, mid: word ? "—" : fmtPx(quote.mid), basis, age, stale, title };
}
