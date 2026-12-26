// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The sandbox's answers for the L2 Replay Lab (`/api/l2/...`): a recording that really runs on the
// simulated clock (its counters, its caps, its file in the list), a folder with one recording already
// in it, and replays whose results are made from the settings: the same recording and settings give
// the same numbers every time, a slower latency fills less, the shield costs some fills and saves
// some markout, and the figures agree with each other the way the core's do (the volume is the
// table's, the curve ends at the net result, the gross is the net plus the fees). The numbers are
// made up for the demo; the shapes and the words are the core's (crates/kerf/src/api_l2.rs).

import { COMPARE_LATENCIES, FILL_FOOTNOTE, modelNote, type FillRow, type RecordingInfo, type RecordStatus, type ReplayJob, type ReplayParams, type ReplayReport, type ReplayResult } from "../replayLab.ts";

type Json = Record<string, unknown>;

export interface L2Host {
  now(): number;
  /** the market on the chart */
  selected(): string;
  refuse(message: string, status?: number): never;
}

const MAX_MINUTES = 240;
const DEFAULT_MINUTES = 30;
const FOLDER_CAP = 2 * 1024 ** 3;
const RECORDING_CAP = 256 * 1024 ** 2;
const MAX_RUNNING = 2;
const KEPT = 8;
/** what the demo's recorder writes a second of a busy market */
const BOOKS_PER_S = 7.4;
const TRADES_PER_S = 3.1;
const BYTES_PER_S = 138;

interface Active {
  coin: string;
  name: string;
  start_ms: number;
  max_ms: number;
}

interface Job {
  id: number;
  name: string;
  params: ReplayParams;
  latencies: number[];
  /** the page asked this many times: the replay finishes on the third */
  asked: number;
  state: ReplayJob["state"];
  results: ReplayResult[];
  error: string | null;
  started_ms: number;
  finished_ms: number | null;
}

/** A market's usual price, for the made-up fills. */
const PRICE: Record<string, number> = { BTC: 97_000, ETH: 3_650, SOL: 215, HYPE: 31.5 };

function stamp(ms: number): string {
  const d = new Date(ms);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}${two(d.getUTCMonth() + 1)}${two(d.getUTCDate())}-${two(d.getUTCHours())}${two(d.getUTCMinutes())}${two(d.getUTCSeconds())}`;
}

function safe(text: string): string {
  return text.replace(/[^A-Za-z0-9_]/g, "-");
}

/** A small seeded generator (the same seed, the same numbers). */
function generator(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hash(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return h >>> 0;
}

const BUILDER_BPS: Record<ReplayParams["tier"], number> = { standard: 0.5, pro: 0.2, desk: 0.1 };

export class SimL2Lab {
  private host: L2Host;
  private recs: RecordingInfo[] = [];
  private active: Active | null = null;
  private last: string | null = null;
  private jobs: Job[] = [];
  private nextId = 1;
  /** the reference feeds are on (the folder says so; Binance quotes are recorded only then) */
  referenceFeeds = false;

  private seeded = false;

  constructor(host: L2Host) {
    this.host = host;
  }

  /** One recording already in the folder, made when the folder is first asked about (the desk's clock is not set while it is built): three hours ago, half an hour of BTC. */
  private seed(): void {
    if (this.seeded) return;
    this.seeded = true;
    const start = this.host.now() - 3 * 3_600_000;
    const length = 30 * 60_000;
    this.recs.push({
      name: `BTC-simulated-${stamp(start)}.kl2`,
      market: "BTC",
      network: "simulated",
      source: "desk",
      start_ms: start,
      end_ms: start + length,
      duration_ms: length,
      bytes: Math.round((length / 1000) * BYTES_PER_S),
      books: Math.round((length / 1000) * BOOKS_PER_S),
      trades: Math.round((length / 1000) * TRADES_PER_S),
      reference: 0,
      gaps: 0,
      dropped: 0,
      complete: true,
      problem: null,
      streams: ["book", "trades"],
      format_version: 1,
      active: false,
    });
  }

  handles(method: string, path: string): boolean {
    if (method === "GET") return path === "/api/l2/status" || path === "/api/l2/recordings" || path === "/api/l2/replay";
    return (
      path === "/api/l2/record/start" ||
      path === "/api/l2/record/stop" ||
      path === "/api/l2/recordings/delete" ||
      path === "/api/l2/open-folder" ||
      path === "/api/l2/replay/start" ||
      path === "/api/l2/replay/cancel"
    );
  }

  request(method: string, path: string, body: Json, query: URLSearchParams): unknown {
    this.seed();
    this.settle();
    if (method === "GET") {
      if (path === "/api/l2/status") return this.status();
      if (path === "/api/l2/recordings") return this.folder();
      return this.replayView(query);
    }
    switch (path) {
      case "/api/l2/record/start":
        return this.start(body);
      case "/api/l2/record/stop":
        return this.stop("stopped");
      case "/api/l2/recordings/delete":
        return this.remove(body);
      case "/api/l2/open-folder":
        return { path: "C:\\Users\\you\\AppData\\Roaming\\kerf\\recordings" };
      case "/api/l2/replay/start":
        return this.replayStart(body);
      default:
        return this.replayCancel(body);
    }
  }

  // ---- the recording ----

  /** A recording at its cap ends when the clock says so. */
  private settle(): void {
    const a = this.active;
    if (a && this.host.now() - a.start_ms >= a.max_ms) this.finish("duration cap");
    if (a && this.active && this.counts(a).bytes >= RECORDING_CAP) this.finish("size cap");
  }

  private counts(a: Active, atMs = this.host.now()) {
    const secs = Math.max(0, (atMs - a.start_ms) / 1000);
    return {
      books: Math.floor(secs * BOOKS_PER_S),
      trades: Math.floor(secs * TRADES_PER_S),
      reference: this.referenceFeeds ? Math.floor(secs * 1.6) : 0,
      bytes: 520 + Math.floor(secs * BYTES_PER_S),
      frames: Math.floor(secs),
    };
  }

  private status(): RecordStatus {
    const a = this.active;
    const c = a ? this.counts(a) : { books: 0, trades: 0, reference: 0, bytes: 0, frames: 0 };
    return {
      on: a !== null,
      coin: a?.coin ?? null,
      file: a?.name ?? null,
      started_ms: a?.start_ms ?? null,
      elapsed_ms: a ? this.host.now() - a.start_ms : 0,
      max_ms: a?.max_ms ?? 0,
      bytes: c.bytes,
      max_bytes: a ? RECORDING_CAP : 0,
      books: c.books,
      trades: c.trades,
      reference: c.reference,
      dropped: 0,
      frames: c.frames,
      finishing: false,
      error: null,
      last: this.last,
    };
  }

  private folder() {
    const status = this.status();
    const held = this.recs.reduce((sum, r) => sum + r.bytes, 0) + status.bytes;
    const rows: RecordingInfo[] = [...this.recs].sort((a, b) => b.start_ms - a.start_ms);
    const a = this.active;
    if (a) {
      const c = this.counts(a);
      rows.unshift({
        name: a.name,
        market: a.coin,
        network: "simulated",
        source: "desk",
        start_ms: a.start_ms,
        end_ms: this.host.now(),
        duration_ms: this.host.now() - a.start_ms,
        bytes: c.bytes,
        books: c.books,
        trades: c.trades,
        reference: c.reference,
        gaps: 0,
        dropped: 0,
        complete: false,
        problem: "the recording was not finished: it has no end",
        streams: this.referenceFeeds ? ["book", "trades", "reference:binance"] : ["book", "trades"],
        format_version: 1,
        active: true,
      });
    }
    return {
      dir: "C:\\Users\\you\\AppData\\Roaming\\kerf\\recordings",
      recordings: rows,
      folder_bytes: held,
      folder_cap_bytes: FOLDER_CAP,
      max_recording_bytes: RECORDING_CAP,
      default_minutes: DEFAULT_MINUTES,
      max_minutes: MAX_MINUTES,
      reference_feeds: this.referenceFeeds,
      status,
    };
  }

  private start(body: Json): RecordStatus {
    if (this.active) this.host.refuse(`a recording of ${this.active.coin} is running: stop it first`);
    const minutes = typeof body.minutes === "number" ? body.minutes : DEFAULT_MINUTES;
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > MAX_MINUTES) this.host.refuse(`a recording is 1 to ${MAX_MINUTES} minutes`);
    const held = this.recs.reduce((sum, r) => sum + r.bytes, 0);
    if (held >= FOLDER_CAP) this.host.refuse(`the folder of recordings holds ${Math.round(held / 1024 ** 2)} MiB, at its cap of ${Math.round(FOLDER_CAP / 1024 ** 2)} MiB: delete a recording first`);
    const coin = typeof body.coin === "string" && body.coin.trim() ? body.coin.trim() : this.host.selected();
    const now = this.host.now();
    this.active = { coin, name: `${safe(coin)}-simulated-${stamp(now)}.kl2`, start_ms: now, max_ms: minutes * 60_000 };
    this.last = null;
    return this.status();
  }

  private stop(reason: string): RecordStatus {
    this.finish(reason);
    return this.status();
  }

  private finish(reason: string): void {
    const a = this.active;
    if (!a) return;
    const end = Math.min(this.host.now(), a.start_ms + a.max_ms);
    const c = this.counts(a, end);
    this.recs.push({
      name: a.name,
      market: a.coin,
      network: "simulated",
      source: "desk",
      start_ms: a.start_ms,
      end_ms: end,
      duration_ms: end - a.start_ms,
      bytes: c.bytes,
      books: c.books,
      trades: c.trades,
      reference: c.reference,
      gaps: 0,
      dropped: 0,
      complete: true,
      problem: null,
      streams: this.referenceFeeds ? ["book", "trades", "reference:binance"] : ["book", "trades"],
      format_version: 1,
      active: false,
    });
    this.active = null;
    this.last = `ended: ${reason}`;
  }

  private remove(body: Json): unknown {
    const name = typeof body.name === "string" ? body.name : "";
    if (this.active?.name === name) this.host.refuse("this recording is still being written: stop it first");
    const plain = name !== "" && !/[/\\:]/.test(name) && !name.startsWith(".") && name.endsWith(".kl2");
    if (!plain) this.host.refuse("that is not the name of a recording");
    const at = this.recs.findIndex((r) => r.name === name);
    if (at < 0) this.host.refuse(`there is no recording ${name}`);
    this.recs.splice(at, 1);
    return this.folder();
  }

  // ---- the replays ----

  private replayStart(body: Json): { id: number } {
    const name = typeof body.name === "string" ? body.name : "";
    const plain = name !== "" && !/[/\\:]/.test(name) && !name.startsWith(".") && name.endsWith(".kl2");
    if (!plain) this.host.refuse("that is not the name of a recording");
    const rec = this.recs.find((r) => r.name === name) ?? (this.active?.name === name ? { ...this.folder().recordings[0] } : null);
    if (!rec) this.host.refuse(`there is no recording ${name}`);
    const params = this.checked((body.params ?? {}) as Partial<ReplayParams>);
    const latencies = body.compare_latency === true ? [...COMPARE_LATENCIES] : [params.latency_ms];
    if (this.jobs.filter((j) => j.state === "running").length >= MAX_RUNNING) this.host.refuse(`${MAX_RUNNING} replays are running: wait for one to finish, or cancel it`);
    const job: Job = { id: this.nextId, name, params, latencies, asked: 0, state: "running", results: [], error: null, started_ms: this.host.now(), finished_ms: null };
    this.nextId += 1;
    this.jobs.push(job);
    while (this.jobs.length > KEPT) {
      const gone = this.jobs.findIndex((j) => j.state !== "running");
      if (gone < 0) break;
      this.jobs.splice(gone, 1);
    }
    return { id: job.id };
  }

  /** The settings with the core's defaults and its checks. */
  private checked(given: Partial<ReplayParams>): ReplayParams {
    const params: ReplayParams = {
      strategy: given.strategy ?? "smart_maker",
      side: given.side ?? "buy",
      size_usd: given.size_usd ?? 100,
      offset_ticks: given.offset_ticks ?? 0,
      anti_snipe: given.anti_snipe ?? true,
      latency_ms: given.latency_ms ?? 50,
      cancel_model: given.cancel_model ?? "proportional",
      tier: given.tier ?? "standard",
      referral: given.referral ?? false,
      max_chase_bps: given.max_chase_bps ?? 50,
      min_requote_ms: given.min_requote_ms ?? 200,
      reprice: given.reprice ?? "modify",
    };
    if (!["smart_maker", "join"].includes(params.strategy) || !["buy", "sell", "both"].includes(params.side) || !["proportional", "pessimistic", "optimistic"].includes(params.cancel_model) || !["standard", "pro", "desk"].includes(params.tier)) {
      this.host.refuse("not a replay request: a setting is not one of its words");
    }
    if (!(Number.isFinite(params.size_usd) && params.size_usd >= 10 && params.size_usd <= 1_000_000)) this.host.refuse("the size is $10 to $1,000,000");
    if (!(Number.isInteger(params.offset_ticks) && params.offset_ticks >= -5 && params.offset_ticks <= 20)) this.host.refuse("the offset is -5 to 20 ticks");
    if (!(Number.isInteger(params.latency_ms) && params.latency_ms >= 0 && params.latency_ms <= 5_000)) this.host.refuse("the latency is 0 to 5000 ms");
    return params;
  }

  private find(query: URLSearchParams): Job {
    const id = Number(query.get("id"));
    const job = this.jobs.find((j) => j.id === id);
    if (!job) this.host.refuse(`there is no replay ${id}`);
    return job;
  }

  private view(job: Job): ReplayJob {
    return {
      id: job.id,
      name: job.name,
      state: job.state,
      progress: job.state === "done" ? 1 : Math.min(0.95, job.asked / 3),
      latencies: job.latencies,
      results: job.state === "done" ? job.results : [],
      error: job.error,
      started_ms: job.started_ms,
      finished_ms: job.finished_ms,
    };
  }

  private replayView(query: URLSearchParams): ReplayJob {
    const job = this.find(query);
    if (job.state === "running") {
      job.asked += 1;
      // the made-up replay takes three questions
      if (job.asked >= 3) {
        const rec = this.recs.find((r) => r.name === job.name);
        if (!rec) {
          job.state = "failed";
          job.error = `there is no recording ${job.name}`;
        } else {
          job.results = job.latencies.map((latency) => this.result(rec, { ...job.params, latency_ms: latency }));
          job.state = "done";
        }
        job.finished_ms = this.host.now();
      }
    }
    return this.view(job);
  }

  private replayCancel(body: Json): ReplayJob {
    const id = Number(body.id);
    const job = this.jobs.find((j) => j.id === id);
    if (!job) this.host.refuse(`there is no replay ${id}`);
    if (job.state === "running") {
      job.state = "cancelled";
      job.finished_ms = this.host.now();
    }
    return this.view(job);
  }

  /** The made-up result of `params` on `rec`: deterministic. */
  private result(rec: RecordingInfo, params: ReplayParams): ReplayResult {
    return {
      source: {
        name: rec.name,
        market: rec.market,
        network: rec.network,
        start_ms: rec.start_ms,
        px_decimals: 1,
        sz_decimals: 5,
        levels: 20,
        streams: rec.streams,
        format_version: 1,
        complete: rec.complete,
        problem: rec.problem,
      },
      report: this.report(rec, params),
    };
  }

  private report(rec: RecordingInfo, params: ReplayParams): ReplayReport {
    const rnd = generator(hash(`${rec.name}|${JSON.stringify(params)}`));
    const base = PRICE[rec.market] ?? 100;
    const minutes = rec.duration_ms / 60_000;
    const sides = params.side === "both" ? 2 : 1;
    // fills a minute: slower with latency and with depth, a little fewer with the shield, more when it joins and chases
    let rate = 0.9 * sides;
    rate /= 1 + params.latency_ms / 400;
    rate *= params.offset_ticks > 0 ? Math.pow(0.55, params.offset_ticks) : 1 + 0.25 * Math.min(5, -params.offset_ticks);
    rate *= params.anti_snipe ? 0.9 : 1;
    rate *= params.strategy === "join" ? 1.2 : 1;
    const orderModel = params.cancel_model === "optimistic" ? 1.25 : params.cancel_model === "pessimistic" ? 0.8 : 1;
    const target = Math.max(0, Math.round(minutes * rate * orderModel));
    const builderBps = params.referral && params.tier !== "standard" ? 0 : BUILDER_BPS[params.tier];
    const makerBps = 1.5;
    // the fills
    const rows: FillRow[] = [];
    let t = rec.start_ms + 20_000;
    const mid = (at: number) => base * (1 + 0.0012 * Math.sin(at / 410_000) + 0.0006 * Math.sin(at / 97_000));
    const step = target > 0 ? (rec.duration_ms - 80_000) / target : 0;
    let position = 0;
    let volume = 0;
    let fees = 0;
    let net = 0;
    const curve: [number, number][] = [];
    const markoutBias = (params.anti_snipe ? 0.35 : 0) - params.latency_ms * 0.0022 - (params.strategy === "join" ? 0.5 : 0);
    let m5Sum = 0;
    let m5Weight = 0;
    let m30Sum = 0;
    let m30Weight = 0;
    let m5Usd = 0;
    let m30Usd = 0;
    const waits: number[] = [];
    const kinds = { queue: 0, through: 0, book_through: 0 };
    for (let i = 0; i < target; i += 1) {
      t += step * (0.6 + 0.8 * rnd());
      const isBuy = params.side === "both" ? rnd() < 0.5 : params.side === "buy";
      const px = Math.round(mid(t) * 10) / 10;
      const usd = Math.round(params.size_usd * (0.25 + 0.75 * rnd()) * 100) / 100;
      const sz = Math.round((usd / px) * 1e5) / 1e5;
      const u = rnd();
      const kind: FillRow["kind"] = u < 0.84 ? "queue" : u < 0.97 ? "through" : "book_through";
      kinds[kind] += 1;
      const wait = Math.round(-Math.log(1 - rnd() * 0.98) * (18_000 + params.offset_ticks * 9_000 + 4_000 * (params.strategy === "join" ? 1 : 0)));
      waits.push(wait);
      const fee = (usd * (makerBps + builderBps)) / 10_000;
      const bias = kind === "queue" ? markoutBias : markoutBias - 2.2;
      const m5 = Math.round((bias - 0.6 + (rnd() - 0.5) * 5) * 100) / 100;
      const m30 = Math.round((bias * 1.8 - 1.1 + (rnd() - 0.5) * 11) * 100) / 100;
      const inRange = t + 30_000 <= rec.start_ms + rec.duration_ms;
      const row: FillRow = {
        t_ms: Math.min(Math.round(t), rec.start_ms + rec.duration_ms),
        side: isBuy ? "buy" : "sell",
        px,
        sz,
        usd: Math.round(px * sz * 100) / 100,
        fee_usd: Math.round(fee * 1e6) / 1e6,
        wait_ms: wait,
        ahead_usd: Math.round(usd * (1 + 6 * rnd()) * 100) / 100,
        kind,
        m5_bps: inRange ? m5 : null,
        m5_usd: inRange ? Math.round(((m5 / 10_000) * px * sz) * 1e4) / 1e4 : null,
        m30_bps: inRange ? m30 : null,
        m30_usd: inRange ? Math.round(((m30 / 10_000) * px * sz) * 1e4) / 1e4 : null,
      };
      rows.push(row);
      volume += row.usd;
      fees += row.fee_usd;
      position += isBuy ? sz : -sz;
      if (row.m5_bps !== null && row.m5_usd !== null) {
        m5Sum += row.m5_bps * row.usd;
        m5Weight += row.usd;
        m5Usd += row.m5_usd;
      }
      if (row.m30_bps !== null && row.m30_usd !== null) {
        m30Sum += row.m30_bps * row.usd;
        m30Weight += row.usd;
        m30Usd += row.m30_usd;
      }
    }
    // the equity curve: what the fills made at the mid as it moved, less the fees so far
    const points = 90;
    let booked = 0;
    let feesSoFar = 0;
    let at = 0;
    let pos = 0;
    let peak = 0;
    let drawdown = 0;
    for (let k = 0; k <= points; k += 1) {
      const time = rec.start_ms + (rec.duration_ms * k) / points;
      while (at < rows.length && rows[at].t_ms <= time) {
        const f = rows[at];
        const signed = f.side === "buy" ? f.sz : -f.sz;
        booked -= signed * f.px;
        feesSoFar += f.fee_usd;
        pos += signed;
        at += 1;
      }
      const equity = booked + pos * mid(time) - feesSoFar;
      peak = Math.max(peak, equity);
      drawdown = Math.max(drawdown, peak - equity);
      curve.push([Math.round(time), Math.round(equity * 1e4) / 1e4]);
    }
    net = curve[curve.length - 1][1];
    const midEnd = mid(rec.start_ms + rec.duration_ms);
    const requotes = Math.round(target * (params.strategy === "join" ? 5.5 : 3.4) * (1 + 1 / (1 + params.latency_ms / 100)));
    const cancels = Math.round(requotes * 0.45);
    const lost = Math.round(cancels * Math.min(0.5, 0.01 + params.latency_ms / 700) * rnd() * 1.6);
    const posted = target + requotes + 3;
    const filledOrders = Math.min(posted, target);
    const rounds = Math.max(target > 0 ? 1 : 0, Math.round(volume / params.size_usd));
    // as the core counts it: the size of every round started, the one still working at the end of the tape included, so a replay never
    // reads 100.0% of the size filled
    const targetUsd = (rounds + 1) * params.size_usd;
    const sorted = [...waits].sort((a, b) => a - b);
    const buys = rows.filter((r) => r.side === "buy").length;
    const sellsN = rows.length - buys;
    const notes: string[] = [];
    if (rows.length === 0) notes.push("no order was filled on this tape");
    return {
      schema_version: 1,
      coin: rec.market,
      from_ms: rec.start_ms,
      to_ms: rec.start_ms + rec.duration_ms,
      params,
      tape: { events: rec.books + rec.trades, books: rec.books, trades: rec.trades, reference: rec.reference, gaps: rec.gaps, dropped: rec.dropped },
      orders: {
        rounds_started: rounds + 1,
        rounds_done: rounds,
        rounds_failed: 0,
        posted,
        filled: filledOrders,
        fill_rate_orders: posted > 0 ? filledOrders / posted : null,
        target_usd: targetUsd,
        filled_usd: volume,
        fill_rate_size: targetUsd > 0 ? Math.min(1, volume / targetUsd) : null,
        requotes,
        modifies: requotes,
        cancels,
        post_only_rejects: Math.round(rnd() * 3),
        other_rejects: 0,
        lost_cancel_races: lost,
        // the shield's retreats: none with the switch off (and none for the join reference, which has no shield), whatever the tape
        shield_retreats: params.strategy === "join" || !params.anti_snipe ? 0 : Math.round(minutes * 0.6 * (1 + rnd())),
        requests: posted + cancels + lost,
      },
      fees: {
        maker_bps: makerBps,
        builder_bps: builderBps,
        taker_bps: 4.5,
        maker_usd: (volume * makerBps) / 10_000,
        builder_usd: fees - (volume * makerBps) / 10_000,
        total_usd: fees,
        tier: params.tier,
      },
      pnl: {
        gross_usd: net + fees,
        net_usd: net,
        net_bps_of_volume: volume > 0 ? (net / volume) * 10_000 : null,
        max_drawdown_usd: drawdown,
        position,
        position_usd: position * midEnd,
        buys,
        sells: sellsN,
        volume_usd: volume,
      },
      markout_5s: { measured: rows.filter((r) => r.m5_bps !== null).length, bps: m5Weight > 0 ? m5Sum / m5Weight : null, usd: m5Usd },
      markout_30s: { measured: rows.filter((r) => r.m30_bps !== null).length, bps: m30Weight > 0 ? m30Sum / m30Weight : null, usd: m30Usd },
      queue: {
        queue_fills: kinds.queue,
        through_fills: kinds.through,
        book_through_fills: kinds.book_through,
        avg_wait_ms: waits.length > 0 ? waits.reduce((s, w) => s + w, 0) / waits.length : null,
        median_wait_ms: sorted.length > 0 ? sorted[Math.floor(sorted.length / 2)] : null,
      },
      curve,
      fills: rows,
      fills_total: rows.length,
      notes,
      // the notes of the model the run used, as the core's report carries them
      queue_model_note: modelNote(params.cancel_model).text,
      fill_model_note: FILL_FOOTNOTE,
    };
  }
}
