// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Orders in flight (approved layout v130/design/bots-orders-in-flight): one market's book from the desk in the middle, the bots' resting
// orders as tags on their levels, the bots that buy on the left (lime) and those that sell on the right (sky). A real event of a bot is
// a comet from its box to its price: an order sent, a fill (with a ring and "+0.12 filled"), a refusal stopped red at the edge of the
// book. Under it the tape of the bots' fills. Movement only on a real event, none without; none at all with Motion off or reduced motion.
// The pace is the layout's (owner 21.12): a comet flies 2.3 s along a curve (src/flightPath.ts) and fades 0.4 s where it lands, comets of
// one batch leave 400 ms apart, no more than 8 in the air; a fill's ring and words start at the landing; the tape stands while its chips
// fit and runs as a ring past that (src/tapeConveyor.ts); the book's bars, the bots' tags and the rows move by transform in 280 ms. Only
// transform and opacity animate.
//
// What a closing fill made (owner 23.12, src/botsMade.ts): a fill that closed something of its bot's position lands as "+$3.27" (a loss in
// the sell side's red) that springs from its price to a stack beside the book; the ones before it step up and pale, four at most, each
// for 10 s. The head's "made while you watch" counts up with each label, from zero when the view opens or its market changes. With a bot
// in LIVE on the market the figure is the LIVE bots' alone; with none it is every bot's and says "simulated". A fill that only opened
// keeps "+0.12 filled". The book has as many levels as the stage has room for: the mid is always on screen and nothing scrolls.
//
// The book is the desk's book of its market: choosing a market here is choosing the desk's market (the Trading screen follows).

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { BotRow, Pulse } from "../../botsDesk";
import { atWork, flightMarket, steadyOrder, type Look } from "../../botsLook";
import { FLIGHT_STAGE_MIN, FLIGHT_TOP, MADE, MADE_BEFORE, MADE_FEES, MadeTally, madeCaption, flightAcross, flightBoxTop, flightLabelTop, flightLevels, madeBy, madeScope, madeText, madeTotalText, madeUp, type FlightLabel } from "../../botsMade";
import type { BotsMinute } from "../../botsMinute";
import { cx } from "../../format";
import { post, useStore } from "../../store";
import { theme, type TokenName } from "../../theme/theme";
import { COMET, cometFrames, ladderShift } from "../../flightPath";
import { Conveyor } from "../../tapeConveyor";
import { CHIP, SEG_GROUP } from "./look";

const TOP = FLIGHT_TOP;
// a buy is bid, a sale side-sell: the theme's colours, as a CSS value that follows a change of theme
const BUY: TokenName = "bid";
const SELL: TokenName = "side-sell";
/** the book's bars, the tags and the rows move in this long, ease-out (owner 21.12: 250-300 ms) */
const MOVE = "280ms cubic-bezier(0, 0, .58, 1)";

interface Shot {
  buy: boolean;
  fill: boolean;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  words: string;
  /** a fill that closed something: what it made, and the figure it was decided for */
  made?: { v: number; epoch: number };
}

interface Tagged {
  bot: string;
  sz: string;
  buy: boolean;
}

function bucketPx(px: number, prices: number[]): number {
  let best = 0;
  for (let i = 1; i < prices.length; i++)
    if (Math.abs(prices[i] - px) < Math.abs(prices[best] - px)) best = i;
  return best;
}

export function OrdersInFlight({
  rows,
  motion,
  look,
  minute,
}: {
  /** the bots, their resting orders held for a moment while a bot re-places them (src/botsMinute.ts) */
  rows: BotRow[];
  motion: boolean;
  look: Look;
  /** the fills of the last minute the page has seen: the desk sends a bot's newest 64 events only */
  minute: BotsMinute;
}) {
  const book = useStore((s) => s.book);
  // the order is set as the view opens and then stands (a new market joins at the end): ranked on every snapshot, the chips moved under
  // the pointer
  const order = useRef<string[]>([]);
  const coins = useMemo(
    // the market with the most of the bots' orders and fills first (a refusal never went out: it is no order to watch there), and between
    // equals the markets of the bots in LIVE: a stopped PAPER bot's market is not where the orders fly
    () => {
      const live = new Set(rows.filter((r) => r.mode === "live").flatMap((r) => r.coins));
      const n = (c: string) =>
        rows.reduce(
          (s, r) =>
            s +
            (r.state?.orders ?? []).filter((o) => o.coin === c).length +
            (r.state?.flow ?? []).filter((p) => p.coin === c && p.kind !== "refusal").length,
          0,
        ) + (live.has(c) ? 0.5 : 0);
      // a bot of all markets names none: its market is where its orders rest and its events were (newcomer 23.12: the tab said 1 order,
      // the view "0 in flight" on ETH, and the order was on BTC, a market the view did not offer)
      const ranked = [...new Set(rows.flatMap((r) => [...r.coins, ...(r.state?.orders ?? []).map((o) => o.coin), ...(r.state?.flow ?? []).filter((p) => p.kind !== "refusal").map((p) => p.coin ?? "")]))]
        .filter(Boolean)
        .sort((x, y) => n(y) - n(x));
      order.current = steadyOrder(order.current, ranked);
      return order.current;
    },
    [rows],
  );
  const coin = book?.coin ?? coins[0] ?? "";
  const [asked, setAsked] = useState<string | null>(null);
  // the first look goes to a market the bots trade; after it, the person's choice stands
  const first = useRef(true);
  useEffect(() => {
    if (!first.current || !coins.length) return;
    first.current = false;
    const to = flightMarket(book?.coin, coins, (c) => atWork(rows, c));
    if (to && book?.coin !== to)
      void post("/api/select", { coin: to }).catch(() => {});
  }, [book, coins, rows]);
  const choose = (c: string) => {
    setAsked(c);
    void post("/api/select", { coin: c }).catch(() => {});
  };
  // the book shows as many levels as the stage has room for: the mid is always on the screen, and nothing scrolls
  const [room, setRoom] = useState(0);
  // across: a narrow stage has no room for the bots' cards beside the tags of their orders (botsMade.ts)
  const [wide, setWide] = useState(0);
  const across = flightAcross(wide);
  const { row: ROW, levels: LEVELS } = flightLevels(room);
  const asks = (book?.asks ?? []).slice(0, LEVELS).reverse();
  const bids = (book?.bids ?? []).slice(0, LEVELS - 1);
  const levels = [
    ...asks.map((l) => ({ l, ask: true })),
    ...bids.map((l) => ({ l, ask: false })),
  ];
  const prices = levels.map((x) => Number(x.l[0]));
  // one column of prices: the same decimals on every level (the book drops a trailing zero) and thousands apart
  const digits = Math.max(0, ...levels.map((x) => (String(x.l[0]).split(".")[1] ?? "").length));
  const pxText = (px: string) => Number(px).toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });
  const maxSz = Math.max(1e-9, ...levels.map((x) => Number(x.l[1])));
  const best = {
    bid: Number(book?.bids?.[0]?.[0] ?? NaN),
    ask: Number(book?.asks?.[0]?.[0] ?? NaN),
  };
  const mid = (best.bid + best.ask) / 2;
  const spreadBps = ((best.ask - best.bid) / mid) * 1e4;

  const onCoin = rows.filter(
    (r) =>
      r.coins.includes(coin) ||
      (r.state?.orders ?? []).some((o) => o.coin === coin) ||
      (r.state?.flow ?? []).some((p) => p.coin === coin && p.kind !== "refusal"),
  );
  const orders = onCoin.flatMap((r) =>
    (r.state?.orders ?? [])
      .filter((o) => o.coin === coin)
      .map((o) => ({ ...o, bot: r.name })),
  );
  const tags = new Map<number, Tagged[]>();
  if (prices.length)
    for (const o of orders) {
      const i = bucketPx(Number(o.px), prices);
      tags.set(i, [
        ...(tags.get(i) ?? []),
        { bot: o.bot, sz: o.sz, buy: o.buy },
      ]);
    }
  const buyers = onCoin
    .filter(
      (r) =>
        (r.state?.orders ?? []).some((o) => o.coin === coin && o.buy) ||
        (r.state?.flow ?? []).some((p) => p.coin === coin && p.buy),
    )
    .slice(0, 4);
  const sellers = onCoin
    .filter(
      (r) =>
        (r.state?.orders ?? []).some((o) => o.coin === coin && !o.buy) ||
        (r.state?.flow ?? []).some((p) => p.coin === coin && p.buy === false),
    )
    .slice(0, 4);
  const pulses = onCoin.flatMap((r) =>
    (r.state?.flow ?? [])
      .filter((p) => p.coin === coin)
      .map((p) => ({ ...p, bot: r.name, botId: r.id })),
  );
  const minuteAgo = look.now - 60_000;
  const fills = pulses.filter((p) => p.kind === "fill");
  // the minute's fills are the page's own count: the list the desk sends is a busy bot's last twenty seconds
  const lastMin = minute.filled(coin);
  const short = minute.short(
    onCoin.map((r) => r.id),
    look.now,
  );
  const maker = lastMin.length
    ? lastMin.filter((p) => p.maker).length / lastMin.length
    : null;
  const refusedMin = onCoin
    .flatMap((r) => r.journal ?? [])
    .filter((j) => j.kind === "refusal" && j.at_ms >= minuteAgo).length;
  // the share as maker needs a fill in the last minute: without one the figure is left out, never a dash
  const stats = [
    { v: String(orders.length), l: "in flight", c: theme.css("fg"), hint: `Orders of the bots resting on ${coin || "this market"} now; a bot that is re-placing its quotes keeps its last ones here for 2 s` },
    {
      v: `${lastMin.length}${short ? "+" : ""}`,
      l: "filled, last min",
      c: theme.css("fg"),
      hint: short
        ? "At least this many: this page has not watched the whole minute, and the desk keeps a bot's newest 64 events only"
        : `Fills of the bots on ${coin || "this market"} in the last 60 s`,
    },
    ...(maker === null ? [] : [{ v: `${Math.round(maker * 100)}%`, l: "as maker", c: theme.css("fg"), hint: "The share of those fills that made liquidity" }]),
    // said when there is one: at zero the words took a second line of the head, and the book lost two levels to it (owner 23.12)
    ...(refusedMin
      ? [{ v: String(refusedMin), l: "stopped by limits, last min", c: theme.css("amber"), hint: "Orders KERF did not send in the last 60 s: the Refused tab has each with its rule" }]
      : []),
  ];

  // ---- the head is one line: when its figures leave no room, the mid and the spread go first (the book under it shows both)
  const headRow = useRef<HTMLDivElement | null>(null);
  const midWords = useRef<HTMLSpanElement | null>(null);
  const spare = useRef<HTMLSpanElement | null>(null);
  const [midShown, setMidShown] = useState(true);
  useLayoutEffect(() => {
    const row = headRow.current;
    const gap = spare.current;
    if (!row || !gap) return;
    const fit = () => {
      const kids = ([...row.children] as HTMLElement[]).filter((k) => k !== midWords.current || k.dataset.flightHeadMid === "shown");
      // the parts of one line are centred on it, whatever their heights; a second line has its middle a whole figure lower
      const middle = (k: HTMLElement) => k.offsetTop + k.offsetHeight / 2;
      const first = Math.min(...kids.map(middle));
      const wrapped = kids.some((k) => middle(k) - first > 12);
      const need = (midWords.current?.getBoundingClientRect().width ?? 0) + 14 + 6;
      const free = gap.getBoundingClientRect().width;
      setMidShown((shown) => (shown ? !wrapped : !wrapped && free >= need));
    };
    fit();
    // the row changes its height when it breaks, the gap its width when a figure comes, goes or grows
    const ro = new ResizeObserver(fit);
    ro.observe(row);
    ro.observe(gap);
    return () => ro.disconnect();
  }, []);

  // ---- the ladder: its rows stay where they are; when the mid moves, the whole ladder slides by the rows it moved, in 280 ms
  const ladder = useRef<HTMLDivElement | null>(null);
  const lastPrices = useRef<number[]>([]);
  useLayoutEffect(() => {
    const before = lastPrices.current;
    lastPrices.current = prices;
    const el = ladder.current;
    if (!el || !motion || !before.length || !prices.length) return;
    const k = ladderShift(before, prices);
    if (!k) return;
    // from where it is now (a slide still under way goes on from its place), k rows back, then home
    const at = new DOMMatrixReadOnly(getComputedStyle(el).transform === "none" ? undefined : getComputedStyle(el).transform).m42;
    el.style.transition = "none";
    el.style.transform = `translateY(${at - k * ROW}px)`;
    void el.offsetHeight;
    el.style.transition = `transform ${MOVE}`;
    el.style.transform = "translateY(0px)";
  }, [prices.join(","), motion]);

  // ---- the comets: one per real event, after the first look, 400 ms apart and no more than 8 in the air
  const stage = useRef<HTMLDivElement | null>(null);
  // the stage takes the height the page has (owner 22.12: on a tall window the view ended at 60 % of it) and the ladder as many levels as fit
  // it (owner 23.12: on 1440x900 only the upper half of a 13-row ladder was seen); the ladder and the comets' ends sit in its middle,
  // `pad` below its top
  const base = TOP * 2 + Math.max(levels.length, 3) * ROW;
  const [pad, setPad] = useState(0);
  const padRef = useRef(0);
  padRef.current = pad;
  useLayoutEffect(() => {
    const el = stage.current;
    if (!el) return;
    const measure = () => {
      setRoom(el.clientHeight);
      setWide(el.clientWidth);
      setPad(Math.max(0, Math.floor((el.clientHeight - base) / 2)));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [base]);
  const seen = useRef<{ coin: string; seq: number; at: number } | null>(null);
  const queue = useRef<{ shots: Shot[]; last: number; air: number; timer: number }>({ shots: [], last: -Infinity, air: 0, timer: 0 });

  // ---- what the closing fills made: the labels beside the book and the figure of the head (src/botsMade.ts)
  const scopeKey = onCoin.map((r) => `${r.id}:${r.mode}`).join(",");
  const scope = useMemo(() => madeScope(onCoin), [scopeKey]);
  const tally = useRef(new MadeTally());
  const total = useRef<HTMLDivElement | null>(null);
  const piles = useRef<{ L: HTMLElement[]; R: HTMLElement[] }>({ L: [], R: [] });
  // the "filled" labels on the stage now: a new one at a taken place stands a line lower
  const labels = useRef<FlightLabel[]>([]);
  const timers = useRef(new Set<number>());
  const rolling = useRef(0);
  const sumsHidden = useRef(look.hideUsd);
  sumsHidden.current = look.hideUsd;
  const later = (run: () => void, ms: number) => {
    const id = window.setTimeout(() => {
      timers.current.delete(id);
      run();
    }, ms);
    timers.current.add(id);
  };
  const paint = (v: number) => {
    const el = total.current;
    if (!el) return;
    el.textContent = madeTotalText(v, sumsHidden.current);
    el.style.color = theme.css(madeUp(v) ? "bid" : "ask");
    el.dataset.madeShown = v.toFixed(2);
  };
  /** The figure goes from one value to the next: counted up in half a second with Motion on, at once without. */
  const count = (step: [number, number] | null, roll: boolean) => {
    if (!step) return;
    cancelAnimationFrame(rolling.current);
    const [from, to] = step;
    const el = total.current;
    if (!roll || !el || sumsHidden.current) {
      paint(to);
      return;
    }
    const t0 = performance.now();
    const frame = (now: number) => {
      const f = Math.min(1, (now - t0) / MADE.rollMs);
      paint(f < 1 ? from + (to - from) * (1 - (1 - f) ** 3) : to);
      if (f < 1) rolling.current = requestAnimationFrame(frame);
    };
    rolling.current = requestAnimationFrame(frame);
    el.animate([{ transform: "scale(1)" }, { transform: "scale(1.09)", offset: 0.35 }, { transform: "scale(1)" }], { duration: MADE.settleMs, easing: "ease-out" });
  };
  /** Each label of a side takes the place of its rank: the newest lowest and whole, the ones before it a step up each, smaller and paler. */
  const settle = (side: "L" | "R") => {
    piles.current[side].forEach((el, i, all) => {
      const k = all.length - 1 - i;
      el.style.transform = `translate(-50%,${-k * MADE.stepPx}px) scale(${MADE.scale[k] ?? 0.6})`;
      el.style.opacity = String(MADE.opacity[k] ?? 0);
    });
  };
  const leave = (side: "L" | "R", el: HTMLElement, rank: number) => {
    const pile = piles.current[side];
    const i = pile.indexOf(el);
    if (i < 0) return;
    pile.splice(i, 1);
    el.style.transform = `translate(-50%,${-rank * MADE.stepPx - 26}px) scale(${MADE.scale[Math.min(rank, MADE.seen - 1)] ?? 0.6})`;
    el.style.opacity = "0";
    later(() => el.remove(), MADE.settleMs + 100);
    settle(side);
  };
  const clearMade = () => {
    for (const side of ["L", "R"] as const) for (const el of piles.current[side].splice(0)) el.remove();
    stage.current?.querySelectorAll("[data-flight-made]").forEach((el) => el.remove());
  };
  // from zero when the view opens, when its market changes, and when the money changes its kind (a bot went LIVE there, or left)
  useEffect(() => {
    cancelAnimationFrame(rolling.current);
    tally.current.reset();
    clearMade();
    paint(0);
  }, [coin, scope.real]);
  // the sums are hidden or shown again (Share mode), or the theme changed its inks: the same figure in the other words
  useEffect(() => paint(tally.current.shown), [look.hideUsd]);
  useEffect(
    () => () => {
      cancelAnimationFrame(rolling.current);
      for (const id of timers.current) window.clearTimeout(id);
      timers.current.clear();
    },
    [],
  );
  /** A closing fill's comet has landed: its label springs from the price to the stack of its side, and the head counts it. */
  const win = (shot: Shot) => {
    const host = stage.current;
    const made = shot.made;
    if (!made || made.epoch !== tally.current.epoch) return;
    if (!host || document.hidden) {
      count(tally.current.add(made.v, made.epoch), false);
      return;
    }
    const side = shot.buy ? "L" : "R";
    const ink = madeUp(made.v) ? "bid" : "ask";
    const x = host.clientWidth * (shot.buy ? 0.262 : 0.738);
    const y = Math.round(host.clientHeight * 0.66);
    // the place in the stack is the outer box's (it steps up and pales by a transition); the spring from the price is the inner one's
    const el = document.createElement("div");
    el.className = cx("pointer-events-none absolute whitespace-nowrap font-semibold", host.clientWidth >= 1000 ? "text-hero" : "text-hero-sm");
    el.dataset.flightMade = side;
    el.dataset.madeValue = made.v.toFixed(2);
    el.style.cssText += `left:${x}px;top:${y - 18}px;color:${theme.css(ink)};text-shadow:0 0 22px ${theme.css(ink, 0.45)};transform-origin:50% 50%;font-variant-numeric:tabular-nums;transition:transform ${MADE.settleMs}ms cubic-bezier(.2,1.3,.35,1),opacity ${MADE.settleMs}ms ease-out`;
    const words = document.createElement("div");
    words.textContent = madeText(made.v, sumsHidden.current);
    el.appendChild(words);
    host.appendChild(el);
    const dx = shot.x1 - x;
    const dy = shot.y1 - y;
    words.animate(
      [
        { transform: `translate(${dx}px,${dy}px) scale(.35)`, opacity: 0 },
        { transform: `translate(${dx * 0.35}px,${dy * 0.35 - 10}px) scale(1.12)`, opacity: 1, offset: 0.62, easing: "ease-out" },
        { transform: "translate(0,0) scale(1)", opacity: 1 },
      ],
      { duration: MADE.inMs, easing: "cubic-bezier(.2,.8,.3,1)" },
    );
    const pile = piles.current[side];
    pile.push(el);
    while (pile.length > MADE.seen) leave(side, pile[0], MADE.seen);
    settle(side);
    later(() => leave(side, el, pile.length - 1 - pile.indexOf(el)), MADE.liveMs);
    count(tally.current.add(made.v, made.epoch), true);
  };
  const launch = (shot: Shot) => {
    const host = stage.current;
    if (!host) return;
    const colour = shot.buy ? BUY : SELL;
    const q = queue.current;
    q.air += 1;
    const comet = document.createElement("div");
    // the head of the bar is 4 px in from its end and the curve's point: the bar turns about it
    comet.className = "pointer-events-none absolute left-0 top-0 h-[6px] w-[34px] rounded-[6px]";
    comet.style.cssText += `transform-origin:30px 3px;opacity:0;background:linear-gradient(90deg,${theme.css(colour, 0)},${theme.css(colour)});box-shadow:0 0 14px ${theme.css(colour)}`;
    comet.dataset.comet = shot.buy ? "buy" : "sell";
    host.appendChild(comet);
    const frames = cometFrames({ x: shot.x0, y: shot.y0 }, { x: shot.x1, y: shot.y1 });
    comet.animate(
      frames.map((f) => ({ transform: `translate(${f.x - 30}px,${f.y - 3}px) rotate(${f.angle}deg)`, offset: f.offset })),
      { duration: COMET.flyMs, easing: COMET.easing, fill: "forwards" },
    );
    const whole = COMET.flyMs + COMET.fadeMs;
    const fade = comet.animate(
      [
        { opacity: 0 },
        { opacity: 1, offset: COMET.showMs / whole },
        { opacity: 1, offset: COMET.flyMs / whole },
        { opacity: 0 },
      ],
      { duration: whole },
    );
    fade.onfinish = fade.oncancel = () => {
      comet.remove();
      q.air = Math.max(0, q.air - 1);
      pump();
    };
    if (!shot.fill) return;
    // the ring: from the landing, 1 s, from 0.2 to 2.6 of its size, seen most at a fifth of its time
    const ring = document.createElement("div");
    ring.className = "pointer-events-none absolute h-[22px] w-[22px] rounded-full border-[1.5px]";
    ring.style.cssText += `left:${shot.x1 - 11}px;top:${shot.y1 - 11}px;border-color:${theme.css(colour)};opacity:0`;
    host.appendChild(ring);
    ring.animate(
      [
        { transform: "scale(.2)", opacity: 0 },
        { opacity: 0.9, offset: 0.2 },
        { transform: "scale(2.6)", opacity: 0 },
      ],
      { duration: COMET.ringMs, delay: COMET.flyMs, easing: "ease-out" },
    ).onfinish = () => ring.remove();
    // a fill that closed something says what it made, where the comet lands; one that only opened says its size
    if (shot.made) {
      later(() => win(shot), COMET.flyMs);
      return;
    }
    // "+0.12 filled": 0.3 s to show, up 14 px, then away with 4 px more; left of the book for a buy, right of it for a sale
    const label = document.createElement("div");
    label.className = "mono pointer-events-none absolute whitespace-nowrap text-title font-semibold";
    label.textContent = shot.words;
    label.dataset.flightFilled = shot.buy ? "buy" : "sell";
    // two parts of one order land at one price one after the other: the second label stands a line lower
    const top = flightLabelTop(labels.current, shot.buy, shot.y1 - 26, performance.now(), COMET.flyMs + COMET.labelMs);
    label.style.cssText += `left:${shot.buy ? "30%" : "61%"};top:${top}px;color:${theme.css(colour)};opacity:0`;
    host.appendChild(label);
    const show = 300 / COMET.labelMs;
    const up = 1_400 / COMET.labelMs;
    label.animate(
      [
        { opacity: 0, transform: "translateY(0)", easing: "ease-out" },
        { opacity: 1, offset: show, easing: "ease-out" },
        { opacity: 1, transform: "translateY(-14px)", offset: up, easing: "ease-out" },
        { opacity: 0, transform: "translateY(-18px)" },
      ],
      { duration: COMET.labelMs, delay: COMET.flyMs },
    ).onfinish = () => label.remove();
  };
  const pump = () => {
    const q = queue.current;
    window.clearTimeout(q.timer);
    q.timer = 0;
    if (document.hidden) {
      q.shots = [];
      return;
    }
    const now = performance.now();
    if (!q.shots.length || q.air >= COMET.flying) return;
    const wait = q.last + COMET.gapMs - now;
    if (wait > 0) {
      q.timer = window.setTimeout(pump, wait);
      return;
    }
    q.last = now;
    launch(q.shots.shift()!);
    if (q.shots.length) q.timer = window.setTimeout(pump, COMET.gapMs);
  };
  useEffect(() => {
    // a hidden tab: nothing waits and nothing flies on
    const hide = () => {
      if (!document.hidden) return;
      queue.current.shots = [];
      for (const a of stage.current?.getAnimations({ subtree: true }) ?? []) a.cancel();
      stage.current?.querySelectorAll("[data-comet]").forEach((el) => el.remove());
      // what was on its way is not counted behind the person's back, and no label waits for them
      for (const id of timers.current) window.clearTimeout(id);
      timers.current.clear();
      clearMade();
    };
    document.addEventListener("visibilitychange", hide);
    return () => {
      document.removeEventListener("visibilitychange", hide);
      window.clearTimeout(queue.current.timer);
    };
  }, []);
  useEffect(() => {
    const own = pulses.filter((p) => p.kind !== "refusal");
    const maxSeq = Math.max(0, ...own.map((p) => p.seq));
    const was = seen.current;
    seen.current = { coin, seq: maxSeq, at: look.now };
    // a hidden tab counts nothing: the figure is what was made while the person watched
    if (!was || was.coin !== coin || document.hidden) return;
    const all = own.filter((p) => p.seq > was.seq);
    const epoch = tally.current.epoch;
    const madeOf = (p: (typeof all)[number]) => madeBy(p, p.botId, scope);
    // a result whose label does not fly is in the figure at once: with Motion off, and a fill the air has no room for
    const atOnce = (ps: typeof all) => {
      let step: [number, number] | null = null;
      for (const p of ps) {
        const v = madeOf(p);
        if (v === null) continue;
        const next = tally.current.add(v, epoch);
        if (next) step = [step ? step[0] : next[0], next[1]];
      }
      count(step, false);
    };
    if (!motion || !stage.current || !prices.length) {
      atOnce(all);
      return;
    }
    const fresh = all.slice(-COMET.flying);
    atOnce(all.slice(0, all.length - fresh.length));
    const box = stage.current.getBoundingClientRect();
    for (const p of fresh) {
      if (!p.px) {
        atOnce([p]);
        continue;
      }
      const i = bucketPx(Number(p.px), prices);
      const buy = p.buy !== false;
      const side = (buy ? buyers : sellers).findIndex((r) => r.name === p.bot);
      const v = madeOf(p);
      queue.current.shots.push({
        buy,
        fill: p.kind === "fill",
        x0: buy ? flightAcross(box.width).from : box.width - flightAcross(box.width).from,
        y0: flightBoxTop(Math.max(0, side), (buy ? buyers : sellers).length, box.height) + 18,
        x1: buy ? box.width * 0.406 : box.width * 0.594,
        y1: padRef.current + TOP + i * ROW + ROW / 2,
        words: `${buy ? "+" : "−"}${look.hideUsd ? "" : `${p.sz ?? ""} `}filled`,
        ...(v === null ? {} : { made: { v, epoch } }),
      });
    }
    // more than the air holds is not hurried: the oldest waiting are let go, and what they made is counted without a label
    const q = queue.current;
    if (q.shots.length > COMET.flying) {
      let step: [number, number] | null = null;
      for (const shot of q.shots.splice(0, q.shots.length - COMET.flying)) {
        const next = shot.made ? tally.current.add(shot.made.v, shot.made.epoch) : null;
        if (next) step = [step ? step[0] : next[0], next[1]];
      }
      count(step, false);
    }
    pump();
  }, [pulses.map((p) => p.seq).join(","), coin, motion]);

  const tape = fills.slice(-14).reverse();
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 font-sans" data-orders-in-flight>
      <div ref={headRow} className="relative flex flex-wrap items-center gap-x-3.5 gap-y-2" data-flight-head>
        <span className={SEG_GROUP} role="radiogroup" aria-label="Market">
          {(coins.length ? coins : [coin]).map((c) => (
            <button
              key={c}
              type="button"
              role="radio"
              aria-checked={c === coin}
              className={CHIP}
              onClick={() => choose(c)}
              title="The desk's market changes with it"
            >
              {c}
            </button>
          ))}
        </span>
        <span
          ref={midWords}
          className={cx("whitespace-nowrap text-read text-fg-faint", !midShown && "pointer-events-none invisible absolute")}
          aria-hidden={midShown ? undefined : true}
          data-flight-head-mid={midShown ? "shown" : "left out"}
        >
          {Number.isFinite(mid)
            ? `mid ${mid.toLocaleString("en-US", { maximumFractionDigits: 6 })} · spread ${spreadBps.toFixed(1)} bps`
            : asked
              ? `waiting for ${asked}'s book`
              : "no book yet"}
        </span>
        <span ref={spare} className="flex-1" />
        <div
          className="pl-5 text-right"
          title={
            scope.real
              ? `What the closed trades of the bots in LIVE made on ${coin || "this market"} since you opened this view. ${MADE_FEES}`
              : `What the bots' closed trades made on ${coin || "this market"} since you opened this view. ${MADE_FEES} Simulated: no bot here trades real money`
          }
          data-flight-made-head={scope.real ? "real" : "simulated"}
        >
          <div className="flex items-baseline justify-end gap-1.5">
            <span className="whitespace-nowrap text-read text-fg-faint">{MADE_BEFORE}</span>
            <div ref={total} className="origin-right text-hero font-semibold" style={{ fontVariantNumeric: "tabular-nums" }} data-flight-made-total />
          </div>
          <div className="whitespace-nowrap text-read text-fg-faint">{madeCaption(scope.real)}</div>
        </div>
        {stats.map((t) => (
          <div key={t.l} className="pl-5 text-right" title={t.hint}>
            <div
              className="text-hero-sm font-semibold"
              style={{ color: t.c }}
            >
              {t.v}
            </div>
            <div className="text-read text-fg-faint">{t.l}</div>
          </div>
        ))}
      </div>
      <div
        ref={stage}
        // an inset of the panel, not a frame of its own: a darker ground and no line around it
        className="relative flex-1 overflow-hidden rounded-[8px]"
        style={{
          // the least stage is a book of three levels with its margins
          minHeight: FLIGHT_STAGE_MIN,
          background: `radial-gradient(${theme.css("fg", 0.03)} 1px,transparent 1.2px) 0 0/20px 20px,${theme.css("ink-900")}`,
        }}
        data-flight-stage
      >
        <div className="absolute left-6 top-3.5 text-read text-bid">▲ Buys</div>
        <div className="absolute right-6 top-3.5 text-read text-side-sell">Sells ▼</div>
        {across.cards && buyers.map((r, i) => (
          <div
            key={r.id}
            className="absolute left-6 flex h-9 w-[150px] items-center gap-2 rounded-[8px] bg-ink-800 px-2.5"
            title={r.name}
            style={{ top: flightBoxTop(i, buyers.length, room) }}
            data-flight-card="buy"
          >
            <span className="bv-dot bv-bg-lime" />
            <span className="truncate text-value">{r.name}</span>
          </div>
        ))}
        {across.cards && sellers.map((r, i) => (
          <div
            key={r.id}
            className="absolute right-6 flex h-9 w-[150px] items-center justify-end gap-2 rounded-[8px] bg-ink-800 px-2.5"
            title={r.name}
            style={{ top: flightBoxTop(i, sellers.length, room) }}
            data-flight-card="sell"
          >
            <span className="truncate text-value">{r.name}</span>
            <span className="bv-dot bv-bg-sky" />
          </div>
        ))}
        <div
          className="absolute"
          style={{ left: "41%", right: "41%", top: pad + TOP, height: levels.length * ROW }}
          data-flight-book
        >
          {levels.length > 0 && (
            <div
              className="pointer-events-none absolute inset-x-0 top-0 h-px"
              style={{
                background: theme.css(BUY, 0.53),
                transform: `translateY(${asks.length * ROW}px)`,
              }}
              data-flight-mid
            />
          )}
          <div ref={ladder} className="absolute inset-0" data-flight-ladder>
          {levels.map(({ l, ask }, i) => {
            const near = i === asks.length - 1 || i === asks.length;
            const mine = tags.get(i) ?? [];
            const share = Math.min(1, Number(l[1]) / maxSz);
            return (
              <div
                key={i}
                className="absolute inset-x-0 top-0 flex items-center justify-center"
                style={{
                  height: ROW,
                  transform: `translateY(${i * ROW}px)`,
                  borderTop: i === asks.length ? undefined : `solid 1px ${theme.css("line")}`,
                }}
                data-flight-row={l[0]}
              >
                <div
                  className="absolute rounded-[3px]"
                  style={{
                    top: 9,
                    bottom: 9,
                    [ask ? "left" : "right"]: "50%",
                    width: "50%",
                    transform: `scaleX(${share})`,
                    transformOrigin: ask ? "left center" : "right center",
                    transition: motion ? `transform ${MOVE}` : undefined,
                    background: ask
                      ? theme.css(SELL, 0.12)
                      : theme.css(BUY, 0.12),
                  }}
                  data-flight-depth
                />
                <span
                  className="mono relative rounded-[5px] bg-ink-900 px-2.5 py-0.5 text-value"
                  style={{
                    color: near ? theme.css("fg") : theme.css("fg-faint"),
                  }}
                >
                  {pxText(l[0])}
                </span>
                {[true, false].map((buy) => {
                  const side = mine.filter((t) => t.buy === buy).slice(0, 2);
                  if (!side.length) return null;
                  const ink = buy ? BUY : SELL;
                  // the tags of one side of a level in one column: two orders on a price sit one over the other, never across
                  return (
                    <div
                      key={buy ? "buy" : "sell"}
                      className={cx("absolute inset-y-0 flex flex-col justify-center gap-0.5", buy ? "items-end" : "items-start")}
                      style={{ [buy ? "left" : "right"]: -6, transform: `translateX(${buy ? "-100%" : "100%"})` }}
                    >
                      {side.map((t, k) => (
                        <span
                          key={`${t.bot}-${t.sz}-${k}`}
                          className="bv-enter overflow-hidden text-ellipsis whitespace-nowrap rounded-[5px] px-1.5 text-read leading-[15px]"
                          title={look.hideUsd ? t.bot : `${t.bot} ${t.sz}`}
                          style={{
                            background: `linear-gradient(${theme.css(ink, 0.18)},${theme.css(ink, 0.18)}),${theme.css("ink-900")}`,
                            color: theme.css(ink),
                            // no wider than the room beside the book: it covers neither a bot's card nor the edge of the stage
                            maxWidth: across.tagMax ?? undefined,
                          }}
                          data-flight-tag
                        >
                          {look.hideUsd ? t.bot : `${t.bot} ${t.sz}`}
                        </span>
                      ))}
                    </div>
                  );
                })}
              </div>
            );
          })}
          </div>
          {!levels.length && (
            <div className="pt-24 text-center text-title text-fg-faint">
              The desk has no book of {coin || "a market"} yet.
            </div>
          )}
        </div>
      </div>
      <Tape fills={tape} coin={coin} motion={motion} hideUsd={look.hideUsd} />
    </div>
  );
}

type TapeFill = Pulse & { bot: string };

function TapeChip({ p, hideUsd }: { p: TapeFill; hideUsd: boolean }) {
  return (
    <>
      <span style={{ color: theme.css(p.buy === false ? SELL : BUY) }}>
        {p.buy === false ? "▼" : "▲"}
      </span>{" "}
      {p.bot} {hideUsd ? "" : `${p.sz ?? ""} `}{p.px == null ? "" : `@ ${Number(p.px).toLocaleString("en-US", { maximumFractionDigits: 8 })}`}
      {p.maker === undefined ? "" : p.maker ? " · maker" : " · taker"}
    </>
  );
}

/**
 * The tape of the bots' fills (src/tapeConveyor.ts): with motion, chips that fit stand from the left (a new one slides in) and more than fit
 * run as a ring with a copy after the line, never empty (a pointer over it stops it); without motion the list as it stands.
 */
function Tape({ fills, coin, motion, hideUsd }: { fills: TapeFill[]; coin: string; motion: boolean; hideUsd: boolean }) {
  const strip = useRef<HTMLDivElement | null>(null);
  const belt = useRef(new Conveyor());
  const held = useRef(false);
  const chip = (p: TapeFill) => `${p.bot}-${p.seq}`;
  const keys = fills.map(chip).join(",");
  // the list now, newest first; a fill that left it is still drawn while the running ring holds it (it leaves the ring only where nobody
  // sees it): without it there was a hole where it was
  const listed = useRef<string[]>([]);
  listed.current = fills.map(chip);
  const known = useRef(new Map<string, TapeFill>());
  for (const p of fills) known.current.set(chip(p), p);
  const inList = new Set(listed.current);
  const shown = [
    ...fills,
    ...[...belt.current.all.keys()].filter((k) => !inList.has(k)).flatMap((k) => (known.current.has(k) ? [known.current.get(k)!] : [])),
  ];
  // the list's chips with their widths, as drawn
  const measure = (el: HTMLElement) => {
    const w = new Map<string, number>();
    for (const c of el.querySelectorAll<HTMLElement>("[data-tape-chip]")) w.set(c.dataset.tapeChip!, c.offsetWidth);
    return listed.current.filter((k) => w.has(k)).map((k) => ({ key: k, w: w.get(k)! }));
  };
  useLayoutEffect(() => {
    const el = strip.current;
    if (!el || !motion) return;
    belt.current.sync(measure(el), el.clientWidth);
    place();
  }, [keys, motion]);
  const place = () => {
    const el = strip.current;
    if (!el) return;
    // a chip and, on a running strip, its copy one line's length to the right (the ring has no break); off the strip while it waits
    const put = (c: HTMLElement, x: number | null) => {
      c.style.transform = `translate3d(${x === null ? el.clientWidth + 40 : x}px,0,0)`;
      c.style.opacity = x === null ? "0" : "1";
    };
    for (const c of el.querySelectorAll<HTMLElement>("[data-tape-chip]")) put(c, belt.current.all.get(c.dataset.tapeChip!)?.x ?? null);
    for (const c of el.querySelectorAll<HTMLElement>("[data-tape-copy]")) put(c, belt.current.all.get(c.dataset.tapeCopy!)?.copy ?? null);
    el.dataset.tapeMode = belt.current.mode;
    el.dataset.tapeSpeed = belt.current.speed().toFixed(3);
    for (const k of known.current.keys()) if (!belt.current.all.has(k) && !listed.current.includes(k)) known.current.delete(k);
  };
  useEffect(() => {
    if (!motion) return;
    let frame = 0;
    let last = performance.now();
    const tick = (now: number) => {
      const el = strip.current;
      if (el && !held.current) {
        belt.current.sync(measure(el), el.clientWidth);
        belt.current.step(now - last);
        place();
      }
      last = now;
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [motion]);
  if (!fills.length || !motion)
    return (
      <div
        className="flex max-h-14 flex-wrap gap-x-2.5 gap-y-4 overflow-hidden rounded-[8px] bg-ink-900 px-3 py-2.5 font-sans"
        data-flight-tape="still"
      >
        {fills.length === 0 && (
          <span className="text-value text-fg-faint">
            No fill of a bot on {coin} yet.
          </span>
        )}
        {fills.map((p) => (
          <span
            key={chip(p)}
            className="whitespace-nowrap rounded-[6px] bg-ink-800 px-3 py-1.5 text-value text-fg-dim"
          >
            <TapeChip p={p} hideUsd={hideUsd} />
          </span>
        ))}
      </div>
    );
  return (
    <div
      ref={strip}
      className="relative h-14 overflow-hidden rounded-[8px] bg-ink-900 font-sans"
      // the strip fades at both ends, as the layout's: a mask reads only the alpha, so any opaque token is the ink
      style={{
        maskImage: `linear-gradient(90deg,transparent,${theme.css("ink-900")} 5%,${theme.css("ink-900")} 95%,transparent)`,
        WebkitMaskImage: `linear-gradient(90deg,transparent,${theme.css("ink-900")} 5%,${theme.css("ink-900")} 95%,transparent)`,
      }}
      onPointerEnter={() => (held.current = true)}
      onPointerLeave={() => (held.current = false)}
      data-flight-tape="moving"
    >
      {shown.map((p) => (
        <span
          key={chip(p)}
          className="absolute left-0 top-1/2 -mt-[15px] whitespace-nowrap rounded-[6px] bg-ink-800 px-3 py-1.5 text-value text-fg-dim will-change-transform"
          style={{ opacity: 0 }}
          data-tape-chip={chip(p)}
        >
          <TapeChip p={p} hideUsd={hideUsd} />
        </span>
      ))}
      {shown.map((p) => (
        <span
          key={`copy-${chip(p)}`}
          aria-hidden
          className="absolute left-0 top-1/2 -mt-[15px] whitespace-nowrap rounded-[6px] bg-ink-800 px-3 py-1.5 text-value text-fg-dim will-change-transform"
          style={{ opacity: 0 }}
          data-tape-copy={chip(p)}
        >
          <TapeChip p={p} hideUsd={hideUsd} />
        </span>
      ))}
    </div>
  );
}
