// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The candles of the further charts. The core gives every connection to it (every tab) one candle
// watch, so each chart after the first opens a connection of its own and asks for its market and
// interval there; the first chart keeps using the desk's own (store.ts). Such a connection is quiet:
// it takes the candle messages of its own market and interval and ignores everything else the
// core sends, and it closes with the chart (the core lets go of the watch then).

import { useEffect, useRef, useState } from "react";
import { mergeCandles, ownsCandles, watchProblem, type WatchError } from "./chart";
import { askedAgain, shown, takeInit, type CandlesHeld, type FeedWait } from "./chartLoad";
import { INTERVAL_MS } from "./flow";
import { coreLists, onCoreLists, openSideSocket, post, type DeskSocket } from "./store";
import type { Candle, CandleInterval } from "./types";

export interface SideSnapshot extends CandlesHeld {
  coin: string;
  interval: CandleInterval;
  error: WatchError | null;
}

const EMPTY: SideSnapshot = { coin: "", interval: "1m", items: [], error: null };
const RETRY_MS = 1000;

export class SideFeed {
  private snapshot: SideSnapshot = EMPTY;
  private socket: DeskSocket | null = null;
  private id: number | null = null;
  private session: unknown = null;
  private network: unknown = null;
  private queue: Promise<unknown> = Promise.resolve();
  /** cancels the ask that waits for the core's markets */
  private waiting: (() => void) | null = null;
  private closed = false;
  private timer = 0;
  private listener: (snapshot: SideSnapshot) => void;

  constructor(listener: (snapshot: SideSnapshot) => void) {
    this.listener = listener;
    this.open();
  }

  private put(next: Partial<SideSnapshot>) {
    this.snapshot = { ...this.snapshot, ...next };
    this.listener(this.snapshot);
  }

  private open() {
    if (this.closed) return;
    const socket = openSideSocket();
    this.socket = socket;
    socket.onmessage = (event) => {
      const text = event.data as string;
      // the quiet connection: the state stream and the books are not parsed at all
      if (!text.includes('"t":"candle') && !text.includes('"t":"connection"') && !text.includes('"t":"hello"')) return;
      let message: Record<string, unknown>;
      try {
        message = JSON.parse(text);
      } catch {
        return;
      }
      if (message.t === "connection") {
        this.id = typeof message.id === "number" ? message.id : null;
        this.again();
      } else if (message.t === "hello") {
        // a new core knows no watch: the chart is asked for again (once the new core lists its markets: the session is the new one's by then)
        const newCore = this.session !== null && message.session !== this.session;
        this.session = message.session ?? null;
        // the candles of the other network are other prices: they never stay over a restart
        const moved = this.network !== null && message.network !== this.network;
        this.network = message.network ?? null;
        if (moved) this.put({ items: [], whole: false });
        if (newCore) this.again();
      } else if (message.t === "candles_init") {
        if (!ownsCandles(this.snapshot, message)) return;
        this.put({ ...takeInit(this.snapshot, message, Date.now(), INTERVAL_MS[this.snapshot.interval]), error: null });
      } else if (message.t === "candle") {
        if (message.coin !== this.snapshot.coin || message.interval !== this.snapshot.interval) return;
        this.put({ items: mergeCandles(this.snapshot.items, (message.cs as Candle[]) ?? []) });
      }
    };
    socket.onclose = () => {
      this.id = null;
      this.socket = null;
      if (!this.closed) this.timer = window.setTimeout(() => this.open(), RETRY_MS);
    };
  }

  // requests are serialized: a chart switching markets sends its asks one after the other
  private send(coin: string, interval: CandleInterval) {
    const id = this.id;
    if (id === null) return;
    const request = this.queue.then(() => post("/api/candles/watch", { coin, interval, connection: id }));
    this.queue = request.catch(() => {});
    request.catch((error: Error) => {
      if (this.snapshot.coin === coin && this.snapshot.interval === interval) this.put({ error: { coin, interval, message: error.message } });
    });
  }

  /** The ask goes out once the core lists the market (a core that just started says hello first: a watch then is refused as an unknown market). Only the newest ask waits. */
  private ask() {
    const { coin, interval } = this.snapshot;
    this.waiting?.();
    this.waiting = null;
    if (!coin || this.id === null) return;
    if (coreLists(coin, this.session)) {
      this.send(coin, interval);
      return;
    }
    this.waiting = onCoreLists(
      coin,
      () => {
        this.waiting = null;
        if (!this.closed && this.snapshot.coin === coin && this.snapshot.interval === interval) this.send(coin, interval);
      },
      this.session,
    );
  }

  /** The chart shows another market or interval. */
  watch(coin: string, interval: CandleInterval) {
    if (coin === this.snapshot.coin && interval === this.snapshot.interval) return;
    this.put({ coin, interval, items: [], whole: false, error: null, ...askedAgain(Date.now()) });
    this.ask();
  }

  /** The history is asked for again (a new connection or core, Retry, the chart by itself): the time to answer starts over, candles on show stay. */
  private again() {
    if (!this.snapshot.coin) return;
    this.put({ error: null, ...askedAgain(Date.now()) });
    this.ask();
  }

  retry() {
    this.again();
  }

  close() {
    this.closed = true;
    this.waiting?.();
    this.waiting = null;
    window.clearTimeout(this.timer);
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      socket.onmessage = null;
      socket.onclose = null;
      socket.close?.();
    }
  }
}

/** The candles of a market and interval on a connection of their own, the refusal of the watch, if any, and what the core said of the history. */
export function useSideCandles(coin: string, interval: CandleInterval): FeedWait & { items: Candle[]; error: string | undefined; retry: () => void } {
  const [snapshot, setSnapshot] = useState<SideSnapshot>(EMPTY);
  const feed = useRef<SideFeed | null>(null);
  useEffect(() => {
    const next = new SideFeed(setSnapshot);
    feed.current = next;
    return () => {
      next.close();
      feed.current = null;
    };
  }, []);
  useEffect(() => {
    if (coin) feed.current?.watch(coin, interval);
  }, [coin, interval]);
  const mine = snapshot.coin === coin && snapshot.interval === interval;
  // what the chart before said of its history is never this chart's
  return { items: mine ? shown(snapshot) : [], error: watchProblem(snapshot.error, coin, interval), history: mine ? snapshot.history : undefined, why: mine ? snapshot.why : undefined, asked: mine ? snapshot.asked : undefined, goes: mine ? snapshot.goes : undefined, retry: () => feed.current?.retry() };
}
