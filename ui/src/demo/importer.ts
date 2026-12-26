// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Offline data import on the sandbox's simulated core: `POST /api/import`, `GET /api/import` and
// `POST /api/import/remove`. The CSV is read here with the same rules and words as the desk's own
// reader (crates/kerf/src/import.rs): the header row names the columns, the separator is the one the
// header has most of, a row that is no bar is skipped and counted. The datasets live in this page only:
// they are gone with it. A Parquet file is read by the desk, not by a browser sandbox, and says so.
// No DOM in here: the parser is tested on its own (tests/sandbox-import.test.mjs).

import { hash01 } from "./rng.ts";
import type { Dataset, ImportList } from "../types";

export const MAX_IMPORT_BYTES = 64 * 1024 * 1024;
export const MAX_BARS = 200_000;
export const MAX_DATASETS = 32;
export const PARQUET_IN_SANDBOX = "Parquet files are read by the desk, not in the browser sandbox";

export interface Bars {
  t: number[];
  o: number[];
  h: number[];
  l: number[];
  c: number[];
  v: number[];
  buy: number[];
  sell: number[];
  oi: number[];
  funding: number[];
}

type Role = "time" | "open" | "high" | "low" | "close" | "volume" | "buy_volume" | "sell_volume" | "oi" | "funding";

const ROLES: Record<string, Role> = {
  time: "time",
  timestamp: "time",
  date: "time",
  datetime: "time",
  opentime: "time",
  t: "time",
  ts: "time",
  timems: "time",
  open: "open",
  o: "open",
  high: "high",
  h: "high",
  low: "low",
  l: "low",
  close: "close",
  c: "close",
  price: "close",
  last: "close",
  volume: "volume",
  vol: "volume",
  v: "volume",
  basevolume: "volume",
  buyvolume: "buy_volume",
  buyvol: "buy_volume",
  takerbuyvolume: "buy_volume",
  takerbuybaseassetvolume: "buy_volume",
  sellvolume: "sell_volume",
  sellvol: "sell_volume",
  oi: "oi",
  openinterest: "oi",
  funding: "funding",
  fundingrate: "funding",
};

/** The fields of a row after its time, in the order the bars hold them. */
const FIELDS: readonly Role[] = ["open", "high", "low", "close", "volume", "buy_volume", "sell_volume", "oi", "funding"];

const normalized = (name: string): string => name.trim().replace(/^﻿/, "").toLowerCase().replace(/[^a-z0-9]/g, "");

/** Days from 1970-01-01 to a civil date (proleptic Gregorian). */
function daysFromCivil(y: number, m: number, d: number): number {
  const year = m <= 2 ? y - 1 : y;
  const era = Math.floor(year / 400);
  const yoe = year - era * 400;
  const mp = (m + 9) % 12;
  const doy = Math.floor((153 * mp + 2) / 5) + d - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146_097 + doe - 719_468;
}

const digits = (text: string): boolean => /^\d+$/.test(text);

/** ISO 8601 (or "YYYY-MM-DD HH:MM[:SS[.fff]]") in UTC, an offset honored; unix milliseconds. */
export function parseIso(text: string): number | null {
  const s = text.trim().replace(/^"+|"+$/g, "");
  const num = (a: number, b: number): number | null => {
    const part = s.slice(a, b);
    return part.length === b - a && digits(part) ? Number(part) : null;
  };
  if (s.length < 10 || s[4] !== "-" || s[7] !== "-") return null;
  const y = num(0, 4);
  const mo = num(5, 7);
  const d = num(8, 10);
  if (y === null || mo === null || d === null || mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  let ms = daysFromCivil(y, mo, d) * 86_400_000;
  if (s.length === 10) return ms;
  if (s[10] !== "T" && s[10] !== " " && s[10] !== "t") return null;
  const h = num(11, 13);
  const mi = num(14, 16);
  if (h === null || mi === null || s[13] !== ":" || h > 23 || mi > 59) return null;
  ms += (h * 60 + mi) * 60_000;
  let rest = s.slice(16);
  if (rest.startsWith(":")) {
    const after = rest.slice(1);
    const secText = after.slice(0, 2);
    if (secText.length !== 2 || !digits(secText)) return null;
    const sec = Number(secText);
    if (sec > 60) return null;
    ms += sec * 1000;
    rest = after.slice(2);
    if (rest.startsWith(".") || rest.startsWith(",")) {
      const frac = rest.slice(1);
      const run = /^\d*/.exec(frac)?.[0] ?? "";
      if (run === "") return null;
      ms += Number(run.padEnd(3, "0").slice(0, 3));
      rest = frac.slice(run.length);
    }
  }
  rest = rest.trim();
  if (rest === "" || rest === "Z" || rest === "z") return ms;
  const sign = rest[0] === "+" ? 1 : rest[0] === "-" ? -1 : 0;
  if (sign === 0) return null;
  const body = rest.slice(1).replace(/:/g, "");
  if (body.length !== 4 || !digits(body)) return null;
  return ms - sign * (Number(body.slice(0, 2)) * 60 + Number(body.slice(2))) * 60_000;
}

/** A unix time of unknown unit, by its size: seconds, milliseconds, microseconds or nanoseconds. */
export function unixMs(value: number): number | null {
  if (!Number.isFinite(value) || value <= 0) return null;
  const ms = value < 1e11 ? value * 1000 : value < 1e14 ? value : value < 1e17 ? value / 1000 : value / 1_000_000;
  return Math.round(ms);
}

const NUMBER = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;

function number(text: string): number | null {
  const t = text.trim().replace(/^"+|"+$/g, "");
  return NUMBER.test(t) ? Number(t) : null;
}

function timeOfText(text: string): number | null {
  const t = text.trim().replace(/^"+|"+$/g, "");
  const n = number(t);
  return n !== null ? unixMs(n) : parseIso(t);
}

/** Splits one CSV line (quotes and doubled quotes inside them honored). */
function splitLine(line: string, sep: string): string[] {
  const out: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i];
    if (quoted) {
      if (c === '"') {
        if (line[i + 1] === '"') {
          field += '"';
          i += 1;
        } else quoted = false;
      } else field += c;
    } else if (c === '"') quoted = true;
    else if (c === sep) {
      out.push(field);
      field = "";
    } else field += c;
  }
  out.push(field);
  return out;
}

function assign(names: string[]): { byRole: Map<Role, number>; onlyClose: boolean } {
  const byRole = new Map<Role, number>();
  names.forEach((name, i) => {
    const role = ROLES[normalized(name)];
    if (role && !byRole.has(role)) byRole.set(role, i);
  });
  if (!byRole.has("time")) throw new Error(`no time column: name one time, timestamp, date, datetime, open_time, t or ts (the columns are: ${names.join(", ")})`);
  if (!byRole.has("close")) throw new Error(`no close column: name one close, c or price (the columns are: ${names.join(", ")})`);
  const some = (["open", "high", "low"] as const).filter((role) => byRole.has(role)).length;
  if (some !== 0 && some !== 3) throw new Error("open, high and low come together (or none of them, with close alone)");
  return { byRole, onlyClose: some === 0 };
}

export interface Parsed {
  bars: Bars;
  columns: Record<string, string>;
  skipped: number;
}

/** The bars of a CSV file, or the reason it cannot be read (an Error with the desk's words). */
export function parseCsv(bytes: Uint8Array): Parsed {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error("the file is not UTF-8 text");
  }
  const lines = text.split(/\r\n|\n|\r/).filter((line) => line.trim() !== "");
  const header = lines.shift();
  if (header === undefined) throw new Error("the file is empty");
  // the separator the header has most of; a tie goes to the last one listed, as the desk's reader does
  let sep = ",";
  let best = -1;
  for (const candidate of [",", ";", "\t", "|"]) {
    const count = header.split(candidate).length - 1;
    if (count >= best) {
      best = count;
      sep = candidate;
    }
  }
  const names = splitLine(header, sep).map((name) => name.trim().replace(/^﻿/, ""));
  const { byRole, onlyClose } = assign(names);
  const timeCol = byRole.get("time") as number;
  const has = FIELDS.map((role, k) => byRole.has(role) || (onlyClose && k < 3));
  const rows: { t: number; f: number[] }[] = [];
  let skipped = 0;
  for (const line of lines) {
    const cells = splitLine(line, sep);
    const t = cells[timeCol] === undefined ? null : timeOfText(cells[timeCol]);
    if (t === null) {
      skipped += 1;
      continue;
    }
    const f: number[] = FIELDS.map((role) => {
      const i = byRole.get(role);
      return i === undefined || cells[i] === undefined ? NaN : (number(cells[i]) ?? NaN);
    });
    if (onlyClose) {
      f[0] = f[3];
      f[1] = f[3];
      f[2] = f[3];
    }
    const ok = f.slice(0, 4).every((p) => Number.isFinite(p) && p > 0) && f[1] >= f[2];
    if (ok) rows.push({ t, f });
    else skipped += 1;
    if (rows.length > MAX_BARS + 1) throw new Error(`more than ${MAX_BARS} bars: cut the file to the part you test`);
  }
  rows.sort((a, b) => a.t - b.t);
  // a time given twice keeps its last row
  const before = rows.length;
  const kept = rows.filter((row, i) => i === rows.length - 1 || rows[i + 1].t !== row.t);
  skipped += before - kept.length;
  if (kept.length > MAX_BARS) throw new Error(`${kept.length} bars: at most ${MAX_BARS} are imported (cut the file to the part you test)`);
  if (kept.length < 2) throw new Error("fewer than two bars could be read from the file");
  const column = (k: number) => kept.map((row) => row.f[k]);
  const bars: Bars = { t: kept.map((row) => row.t), o: column(0), h: column(1), l: column(2), c: column(3), v: has[4] ? column(4) : [], buy: has[5] ? column(5) : [], sell: has[6] ? column(6) : [], oi: has[7] ? column(7) : [], funding: has[8] ? column(8) : [] };
  const columns: Record<string, string> = {};
  for (const [role, i] of byRole) columns[role] = names[i].trim();
  if (onlyClose) for (const key of ["open", "high", "low"]) columns[key] = `(${columns.close})`;
  return { bars, columns, skipped };
}

function medianGap(t: readonly number[]): number {
  const gaps: number[] = [];
  for (let i = 1; i < t.length; i += 1) if (t[i] - t[i - 1] > 0) gaps.push(t[i] - t[i - 1]);
  if (gaps.length === 0) return 0;
  gaps.sort((a, b) => a - b);
  return gaps[Math.floor(gaps.length / 2)];
}

/** The format a request names, or the one the file's name ends in. */
export function formatOf(format: string | null, name: string): "csv" | "parquet" {
  if (format !== null && format !== "") {
    const f = format.trim().toLowerCase();
    if (f === "csv" || f === "txt") return "csv";
    if (f === "parquet" || f === "pq") return "parquet";
    throw new Error(`a file is csv or parquet, not ${JSON.stringify(f)}`);
  }
  const ext = name.includes(".") ? (name.split(".").pop() ?? "").toLowerCase() : "";
  if (ext === "csv" || ext === "txt") return "csv";
  if (ext === "parquet" || ext === "pq") return "parquet";
  throw new Error("say format=csv or format=parquet (the file name has neither ending)");
}

interface Stored {
  dataset: Dataset;
  bars: Bars;
}

export class SimImports {
  private stored: Stored[] = [];
  private counter = 0;
  private now: () => number;
  private seed: () => number;

  constructor(now: () => number, seed: () => number) {
    this.now = now;
    this.seed = seed;
  }

  list(): ImportList {
    return { datasets: this.stored.map((s) => ({ ...s.dataset, columns: { ...s.dataset.columns } })), limits: { max_bytes: MAX_IMPORT_BYTES, max_bars: MAX_BARS, max_datasets: MAX_DATASETS } };
  }

  /** `POST /api/import?name=&format=`: throws an Error with the reason, in the desk's words. */
  import(name: string, format: string | null, bytes: Uint8Array): Dataset {
    const kind = formatOf(format, name);
    if (bytes.length > MAX_IMPORT_BYTES) throw new Error("the file is larger than 64 MiB");
    const clean = (name.split(/[/\\]/).pop() ?? name).replace(/\p{Cc}/gu, "").slice(0, 80);
    const label = clean.trim() === "" ? "imported" : clean;
    if (this.stored.length >= MAX_DATASETS) throw new Error(`${MAX_DATASETS} imported files are kept at most: remove one first`);
    if (kind === "parquet") throw new Error(PARQUET_IN_SANDBOX);
    const { bars, columns, skipped } = parseCsv(bytes);
    this.counter += 1;
    const hex = Math.floor(hash01(this.counter, 0x1d, this.seed()) * 0xffffff)
      .toString(16)
      .padStart(6, "0");
    const dataset: Dataset = {
      id: `${this.now().toString(16)}-${hex}`,
      name: label,
      format: "csv",
      bars: bars.t.length,
      first_ms: bars.t[0],
      last_ms: bars.t[bars.t.length - 1],
      interval_ms: medianGap(bars.t),
      columns: columns as Dataset["columns"],
      skipped_rows: skipped,
      imported_ms: this.now(),
      has_volume: bars.v.length > 0 && bars.v.some((v) => Number.isFinite(v)),
      has_flow: bars.buy.length > 0 && bars.sell.length > 0,
    };
    this.stored.unshift({ dataset, bars });
    return dataset;
  }

  load(id: string): { dataset: Dataset; bars: Bars } {
    const found = this.stored.find((s) => s.dataset.id === id);
    if (!found) throw new Error("there is no such imported file");
    return { dataset: { ...found.dataset }, bars: found.bars };
  }

  remove(id: string): ImportList["datasets"] {
    if (!this.stored.some((s) => s.dataset.id === id)) throw new Error("there is no such imported file");
    this.stored = this.stored.filter((s) => s.dataset.id !== id);
    return this.list().datasets;
  }
}
