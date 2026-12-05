// The recorder chip of the top bar and the reference-feeds badge and quotes: what they say, from
// what the core sends. No DOM and no React in here, so it is tested on its own
// (tests/desk-chips.test.mjs).

// with its extension, so node --test loads this module as it is
import { fmtMs, fmtPx, fmtSignedBps, fmtSpan } from "./format.ts";
import type { RecordingStatus, ReferenceQuote, ReferenceView } from "./types";

const MIB = 1024 * 1024;

/** Bytes in MiB with one decimal: 12.3. */
export function mib(bytes: number): string {
  return (bytes / MIB).toFixed(1);
}

/** The ring's size in MiB: 64, or 64.5 when it is not a whole number. */
function ringMib(bytes: number): string {
  return String(Number((bytes / MIB).toFixed(1)));
}

export type ChipTone = "ok" | "warn" | "error";

export interface RecordingChip {
  label: string;
  /** what a narrow header keeps of it */
  short: string;
  tone: ChipTone;
  title: string;
}

function localStamp(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/**
 * The chip for the recorder: "REC 12.3/64 MiB" while it writes. Nothing while it is off, except
 * when it is off because it failed: then the chip says so and carries the reason. Dropped records
 * or an error make it stand out.
 */
export function recordingChip(rec: RecordingStatus | null | undefined): RecordingChip | null {
  if (!rec) return null;
  if (!rec.on && !rec.error) return null;
  const lines: string[] = [];
  if (rec.on) {
    lines.push(rec.first_ms != null ? `Recording the followed markets since ${localStamp(rec.first_ms)}` : "Recording the followed markets: nothing written yet");
    lines.push(`${rec.written.toLocaleString("en-US")} records written · ${rec.dropped.toLocaleString("en-US")} dropped · ${rec.segments} segment${rec.segments === 1 ? "" : "s"}`);
    lines.push(`${mib(rec.bytes)} of ${ringMib(rec.ring_bytes)} MiB used: the oldest segment goes when the ring is full`);
  } else {
    lines.push("The market data recording is off");
  }
  if (rec.dropped > 0) lines.push("Dropped records did not reach the writer (its queue was full): the recording has gaps.");
  lines.push(`Folder: ${rec.dir || "—"}`);
  if (rec.error) lines.push(`Error: ${rec.error}`);
  return {
    label: rec.on ? `REC ${mib(rec.bytes)}/${ringMib(rec.ring_bytes)} MiB` : "REC off",
    short: rec.on ? (rec.error || rec.dropped > 0 ? "REC !" : "REC") : "REC off",
    tone: rec.error ? "error" : rec.dropped > 0 ? "warn" : "ok",
    title: lines.join("\n"),
  };
}

// reference feeds

export const REF_BADGE = "REF-FEEDS: ON (READ-ONLY)";

/** The badge in two parts: what a narrow header keeps, and the rest of the words. */
export const REF_BADGE_SHORT = "REF-FEEDS: ON";
export const REF_BADGE_REST = " (READ-ONLY)";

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
