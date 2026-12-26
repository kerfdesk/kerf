// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The sandbox's side of ../store.ts' transport: a socket and a fetch that talk to a DemoDesk in
// this page instead of a KERF engine on this machine. No request leaves the page.

import { startScriptEngine } from "./scriptEngine.ts";
import { DemoDesk, TICK_MS } from "./sim.ts";
import { applyWowBox } from "./wow.ts";
import type { DeskSocket, DeskTransport } from "../store";

export interface SandboxOptions {
  /** fixes the simulated market (default: a new one for every visit) */
  seed?: number;
  /** no timer: the clock moves only when `run` is called (the layout tests) */
  frozen?: boolean;
  /** simulated bots are at work: the BOTS chip is in the bar (`?bots=1`) */
  bots?: boolean;
  /** the public demo's wow start (./wow.ts): a Live R:R box is put on the chart of the market the desk starts on */
  wow?: boolean;
  /** the preset `Simulated account` is bound from the start (the public demo's default, ./wow.ts `presetAccountWanted`) */
  account?: boolean;
  /** `false`: the core is one of 1.2.2, which has no theme file (`?theme=0`) */
  theme?: boolean;
  /** the market the desk opens on (`?coin=BTC`); see ./install.ts for what the address decides */
  coin?: string;
  /** the price a market starts at in place of its own (`?px=BTC:1234567`) */
  prices?: Record<string, number>;
}

export interface SandboxRequest {
  method: string;
  path: string;
  body: unknown;
  ok: boolean;
  error?: string;
  /** the headers of a request to the simulated MCP endpoint (the Inspector sends a bearer token on the desk, none here) */
  headers?: Record<string, string>;
}

export interface Sandbox {
  transport: DeskTransport;
  /** every request the page made, oldest first (the last 400) */
  requests: SandboxRequest[];
  /** the connection header (`X-Kerf-Connection`, see src/sessions.ts) each request of the page carried: null when it carried none (the last 400) */
  connectionHeaders: { method: string; path: string; connection: string | null }[];
  /** the simulated core of the current connection */
  desk(): DemoDesk | null;
  /** the same call the page's own controls make */
  post(path: string, body?: unknown): unknown;
  /** runs the simulated clock by hand */
  run(ticks: number): void;
  /** ends the page's connection with no quit said, as a core that crashed or was killed does (the tests of what the page does next) */
  dropSocket(): void;
  /** the session's fills as CSV, for the export links; the link of the ANALYTICS tab (`/api/analytics.csv?range=...`) gets the days */
  csv(href?: string): string;
  /** rewrites a message on its way to the page: the tests break a panel with it */
  mangle: ((message: Record<string, unknown>) => Record<string, unknown>) | null;
  /**
   * rewrites the answer of a route (`path` without its query): the tests give a panel what the sandbox cannot
   * make. `data` is what the route answered, or `undefined` when it refused; returning `undefined` leaves the answer as it is.
   */
  mangleAnswer: ((path: string, data: unknown) => unknown) | null;
  /**
   * v1.2.0 test hook: how a simulated leader feed of the Anti-Snipe Shield is connected. `mode`: `direct` (the futures stream: Binance
   * `fstream.binance.com`, event time E), `fallback` (Binance only: that host answered HTTP 451, the spot twin `stream.binance.com` is read by local arrival
   * time) or `down` (not connected). `coin` left out: every coin of the venue. Only changes what the simulated core reports (`rules.leaders`,
   * `rules.shield`, `state.shield`); answers the Shield.
   */
  leader(options: { venue: string; coin?: string; mode: "direct" | "fallback" | "down" }): unknown;
  /** v1.2.0 test hook: the simulated link's round trips, ms (`state.rtt`): `rtt({ ack_ms: 980 })`; `rtt(null)` is the fast link again. */
  rtt(options: { ack_ms?: number | null; ws_ms?: number | null } | null): unknown;
  /** v1.2.0 test hook: an exit of an open position a stall cut short (`state.stuck_exits`, with its critical alert); `null` clears them. */
  stuckExit(spec: { coin: string; what?: "Chase Exit" | "Chase + IOC" | "reduce-only close"; auto?: boolean; why?: string } | null): unknown;
  /** v1.2.0 test hook: spot in the virtual wallet that no Cash & Carry pair opened (`giveSpot("HYPE", 0.0252)`). */
  giveSpot(coin: string, sz: number): void;
  /**
   * v1.2.3 test hook: the core pushes this `theme` message as it is, whatever it says (a file edited by hand: the last good theme with its problems,
   * a value a hostile file would carry). The simulated core's own theme is not changed.
   */
  theme(message: Record<string, unknown>): void;
  /**
   * v1.2.3 test hook: the fake agent proposes an order, as the MCP tool `propose_order` does on the real desk (the same checks and the same
   * refusals, thrown as `<code>: <words>`; with Auto-confirm in PAPER on it is confirmed at once). Answers the proposal's row.
   */
  propose(spec: { coin: string; side: "buy" | "sell"; size_usd: number; method?: "smart_maker" | "limit" | "chase_exit"; limit_price?: number; stop_price?: number; reason?: string; ttl_seconds?: number; client?: string }): unknown;
  /**
   * v1.2.3 test hook: the fake agent proposes a theme or a layout, as the MCP tools `propose_theme` / `propose_layout` do on the real desk (the same checks and
   * refusals, thrown as `<code>: <words>`). `args` are the tool's arguments (`theme` or `layout`, `name`, `reason`, `ttl_seconds`); answers the agent's row.
   */
  proposeLook(kind: "theme" | "layout", args: Record<string, unknown>, client?: string | null): unknown;
}

/** The bytes of a request's body that is not JSON: a file the page sends as it is. */
async function bytesOf(body: unknown): Promise<Uint8Array> {
  if (body instanceof Uint8Array) return body;
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  if (typeof Blob !== "undefined" && body instanceof Blob) return new Uint8Array(await body.arrayBuffer());
  return new Uint8Array();
}

export function createSandbox(options: SandboxOptions = {}): Sandbox {
  // the script engine is compiled while the desk starts; until it is, the script routes say so
  startScriptEngine().catch(() => {});
  let desk: DemoDesk | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let visit = 0;

  const starting = (): never => {
    throw new Error("the simulated engine is starting");
  };

  const stopTimer = () => {
    if (timer !== null) clearInterval(timer);
    timer = null;
  };

  const sandbox: Sandbox = {
    requests: [],
    connectionHeaders: [],
    mangle: null,
    mangleAnswer: null,
    desk: () => desk,
    leader: (options) => (desk ?? starting()).setLeader(options),
    rtt: (options) => (desk ?? starting()).setRtt(options),
    stuckExit: (spec) => (desk ?? starting()).setStuckExit(spec),
    giveSpot: (coin, sz) => (desk ?? starting()).giveSpot(coin, sz),
    theme: (message) => (desk ?? starting()).pushTheme(message),
    propose: (spec) => (desk ?? starting()).propose(spec),
    proposeLook: (kind, args, client) => (desk ?? starting()).proposeLook(kind, args, client),
    dropSocket: () => stopped?.(),
    run: (ticks) => {
      for (let i = 0; i < ticks && desk && !desk.stopped; i += 1) desk.tick();
    },
    csv: (href) => (href?.startsWith("/api/analytics/leaks.csv") ? desk?.leaksCsv(new URLSearchParams(href.split("?")[1] ?? "").get("range"), new URLSearchParams(href.split("?")[1] ?? "").get("start_h")) : href?.startsWith("/api/analytics.csv") ? desk?.analyticsCsv(new URLSearchParams(href.split("?")[1] ?? "").get("range")) : desk?.csv()) ?? "",
    post: (path, body = {}) => call("POST", path, body),
    transport: {
      quiet: true,
      socket() {
        const live = desk;
        if (live && !live.stopped) return side(live);
        const socket: DeskSocket = { onopen: null, onclose: null, onmessage: null };
        // the page sets its handlers right after this call: connect on the next turn
        setTimeout(() => {
          stopTimer();
          visit += 1;
          // a fixed seed gives the same market on every connection; without one each visit differs
          const seed = options.seed ?? (Math.floor(Date.now() / 1000) ^ (visit * 2_654_435_761)) >>> 0;
          const core = new DemoDesk({ seed, now: Date.now(), bots: options.bots, account: options.account, theme: options.theme, prices: options.prices, coin: options.coin });
          desk = core;
          // the wow start's box goes on the chart before the page opens one (the chart reads its drawings when it is made)
          if (options.wow) {
            try {
              applyWowBox(core, Date.now(), localStorage);
            } catch {
              // no storage: the preset is a nicety
            }
          }
          socket.onopen?.call(socket as WebSocket, new Event("open"));
          core.attach((message) => {
            const sent = sandbox.mangle ? sandbox.mangle(message) : message;
            socket.onmessage?.call(socket as WebSocket, { data: JSON.stringify(sent) } as MessageEvent);
          });
          const close = () => {
            stopTimer();
            core.detach();
            for (const end of [...sideEnds]) end();
            if (desk === core) desk = null;
            socket.onclose?.call(socket as WebSocket, new Event("close") as CloseEvent);
          };
          stopped = close;
          if (options.frozen) return;
          let last = Date.now();
          timer = setInterval(() => {
            const now = Date.now();
            core.advance(now - last);
            last += Math.floor((now - last) / TICK_MS) * TICK_MS;
            if (core.stopped) close();
          }, TICK_MS);
        }, 0);
        return socket;
      },
      fetch(path, init) {
        const method = init?.method ?? "GET";
        sandbox.connectionHeaders.push({ method, path: path.split("?")[0], connection: new Headers(init?.headers).get("x-kerf-connection") });
        if (sandbox.connectionHeaders.length > 400) sandbox.connectionHeaders.shift();
        // the simulated MCP server speaks JSON-RPC, not the desk's `{ ok, data }`: its answer is returned as it is
        if (path === "/mcp") return Promise.resolve(mcp(method, init?.body, init?.headers));
        // a file (the import's body) is the raw bytes: nothing to read as JSON
        const file = init?.body;
        if (file !== undefined && file !== null && typeof file !== "string") {
          return bytesOf(file).then((bytes) => {
            const answer = respond(method, path, {}, bytes);
            return { status: answer.status, json: () => Promise.resolve(answer.body) };
          });
        }
        let body: unknown = {};
        try {
          body = typeof init?.body === "string" && init.body ? JSON.parse(init.body) : {};
        } catch {
          body = {};
        }
        const answer = respond(method, path, body);
        // answered on a later turn, like a request that went over a socket
        return new Promise((resolve) => setTimeout(() => resolve({ status: answer.status, json: () => Promise.resolve(answer.body) }), 0));
      },
    },
  };

  let stopped: (() => void) | null = null;

  /** the ends of the further connections of the live desk (see `side`) */
  const sideEnds = new Set<() => void>();

  /**
   * A further socket while a desk is live is another connection of that desk, as a second browser
   * tab is of the real core: it carries one candle chart and hears nothing else.
   */
  function side(core: DemoDesk): DeskSocket {
    let id = 0;
    let open = true;
    const end = () => {
      if (!open) return;
      open = false;
      sideEnds.delete(end);
      core.detachSide(id);
      socket.onclose?.call(socket as WebSocket, new Event("close") as CloseEvent);
    };
    const socket: DeskSocket = { onopen: null, onclose: null, onmessage: null, close: end };
    sideEnds.add(end);
    // the page sets its handlers right after this call: connect on the next turn
    setTimeout(() => {
      if (!open) return;
      socket.onopen?.call(socket as WebSocket, new Event("open"));
      if (!open) return;
      id = core.attachSide((message) => socket.onmessage?.call(socket as WebSocket, { data: JSON.stringify(message) } as MessageEvent));
    }, 0);
    return socket;
  }

  /** `/mcp`: the simulated MCP endpoint. POST only, like the real one; a body that is not JSON is a parse error. */
  function mcp(method: string, rawBody: unknown, headers?: HeadersInit): { status: number; json(): Promise<unknown>; headers: { get(name: string): string | null } } {
    let message: unknown = null;
    let answer: { status: number; body: unknown; session?: string };
    if (method !== "POST") answer = { status: 405, body: { jsonrpc: "2.0", id: null, error: { code: -32001, message: "this MCP server answers POST only: it never opens a stream of its own" } } };
    else {
      try {
        message = typeof rawBody === "string" ? JSON.parse(rawBody) : null;
        answer = desk ? desk.mcpRpc(message, new Headers(headers).get("mcp-session-id")) : { status: 503, body: { jsonrpc: "2.0", id: null, error: { code: -32001, message: "the simulated engine is starting" } } };
      } catch {
        answer = { status: 400, body: { jsonrpc: "2.0", id: null, error: { code: -32700, message: "not JSON" } } };
      }
    }
    const failed = (answer.body as { error?: { message?: string } } | null)?.error;
    sandbox.requests.push({ method, path: "/mcp", body: message, ok: !failed, error: failed?.message, headers: Object.fromEntries(new Headers(headers).entries()) });
    if (sandbox.requests.length > 400) sandbox.requests.shift();
    // the session id of an initialize is the `Mcp-Session-Id` header of the real transport
    const given = answer.session ?? null;
    return { status: answer.status, json: () => Promise.resolve(answer.body), headers: { get: (name: string) => (name.toLowerCase() === "mcp-session-id" ? given : null) } };
  }

  function respond(method: string, path: string, body: unknown, raw?: Uint8Array) {
    const core = desk;
    let answer = core ? core.request(method, path, body, raw) : { status: 503, body: { ok: false as const, error: "the simulated engine is starting" } };
    if (sandbox.mangleAnswer) {
      const made = sandbox.mangleAnswer(path.split("?")[0], answer.body.ok ? answer.body.data : undefined);
      if (made !== undefined) answer = { status: 200, body: { ok: true, data: made } };
    }
    sandbox.requests.push({ method, path, body: raw ? { file_bytes: raw.length } : body, ok: answer.body.ok, error: answer.body.ok ? undefined : answer.body.error });
    if (sandbox.requests.length > 400) sandbox.requests.shift();
    // QUIT ENGINE: the connection drops, and the page's own reconnect starts a new sandbox
    if (core?.stopped) setTimeout(() => stopped?.(), 0);
    return answer;
  }

  function call(method: string, path: string, body: unknown): unknown {
    const answer = respond(method, path, body);
    if (!answer.body.ok) throw new Error(answer.body.error);
    return answer.body.data;
  }

  return sandbox;
}
