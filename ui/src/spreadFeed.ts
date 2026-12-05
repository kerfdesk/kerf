// The candles of a spread chart: the desk makes the bars of the two markets (`POST /api/script/bars`
// with `spread`), asked once when the chart shows the spread and once for every bar that closes; the
// forming bar between two asks follows the live prices of the two markets, so the chart is not a
// minute behind. The arithmetic is in spread.ts.

import { useEffect, useMemo, useState } from "react";
import { INTERVAL_MS } from "./scriptStore";
import { SETTLE_MS, SPREAD_BARS, spreadBody, spreadCandles, spreadKey, spreadOf, withLiveBar, type SpreadAnswer, type SpreadConfig } from "./spread";
import { getSnapshot, post, useStore } from "./store";
import type { Candle, CandleInterval } from "./types";

const NO_CANDLES: Candle[] = [];
const RETRY_MS = 15_000;

/** The bars of a spread, or none while `config` is null. `error` is the desk's refusal, when it refused. */
export function useSpreadCandles(coin: string, interval: CandleInterval, config: SpreadConfig | null): { items: Candle[]; error: string | undefined } {
  const key = config && coin ? `${coin}|${interval}|${spreadKey(coin, config)}` : "";
  const span = INTERVAL_MS[interval];
  // the bar the core's clock is in: a new one is a bar that closed
  const barNo = useStore((s) => (s.state?.now ? Math.floor(s.state.now / span) : 0));
  const [got, setGot] = useState<{ key: string; candles: Candle[]; error: string | undefined }>({ key: "", candles: NO_CANDLES, error: undefined });
  const body = useMemo(() => (config ? spreadBody(config) : null), [config]);
  useEffect(() => {
    if (!key || !body) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      try {
        const answer = await post<SpreadAnswer>("/api/script/bars", { coin, interval, bars: SPREAD_BARS, spread: body });
        if (alive) setGot({ key, candles: spreadCandles(answer), error: undefined });
      } catch (error) {
        if (!alive) return;
        setGot({ key, candles: NO_CANDLES, error: (error as Error).message });
        timer = setTimeout(() => void load(), RETRY_MS);
      }
    };
    // a bar that has just closed is final on the exchange a moment later
    timer = setTimeout(() => void load(), got.key === key ? SETTLE_MS : 0);
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, barNo]);
  const midA = useStore((s) => s.mids[coin]);
  const midB = useStore((s) => (config ? s.mids[config.legB] : undefined));
  const live = config && midA > 0 && (midB ?? 0) > 0 ? spreadOf(config.mode, config.beta, midA, midB as number) : NaN;
  const now = getSnapshot().state?.now || Date.now();
  const items = useMemo(() => (got.key === key ? withLiveBar(got.candles, interval, now, live) : NO_CANDLES), [got, key, interval, live, now]);
  return { items, error: got.key === key ? got.error : undefined };
}
