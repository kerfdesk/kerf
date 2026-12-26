// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The lanes of the BOTS list (v1.3.1, look-131: kerf-bots-v5): one lane in each bot's row, from the bot through KERF (the tick in the middle)
// to Hyperliquid. What really happened passes as a dot, at the pace the owner approved (21.12): an order and a cancel cross the lane to the
// exchange in 4.6 s, linearly, a fill comes back the same way, showing over the first 8 % and going over the last 8 %; a refusal goes to
// the tick (48 % of its 4.6 s), turns amber by 55 %, stands and fades, with "✕ stopped · rule" over it from 58 % to 88 %. An order is a
// grey dot, a fill has the colour of its side, a refusal is amber: green and red are the side and the money, amber is a refusal. A lane
// holds at most 6 dots, launched 600 ms apart; what comes faster is not sped up: it is counted in a "+N" at the start of the lane and
// skipped. The event's words show by the lane for 2.5 s from its launch. No event, no movement. The canvas is drawn at the device's pixel
// ratio, only while something moves, never on a hidden tab, and not at all without motion (then a lane only says what happened last).

import { useEffect, useRef } from "react";
import { flowOf, type BotRow, type FlowSeen, type Pulse } from "../../botsDesk";
import { theme, type TokenName } from "../../theme/theme";
import { chartFont, typePx } from "../../typeScale";
import { cx } from "../../format";
import { FLOW, GATE, admit, flowPoint, taggedLanes } from "../../flowPace";

const SAY_MS = 2_500;
/** the height of a row of the list: a lane is as tall */
export const LANE = 52;
const DOT = 3;
/** the family of the words by a lane: the screen's one font (a canvas takes no class) */
const WORDS = 'Inter, "Segoe UI", system-ui, sans-serif';

// the tokens of each event: an order on its way is grey, a fill has the colour of its side (a buy bid, a sale side-sell), a cancel is
// muted, a refusal goes grey and turns amber at the tick
const COLOUR: Record<Pulse["kind"], TokenName> = {
  order: "fg-dim",
  fill: "bid",
  cancel: "fg-faint",
  refusal: "fg-dim",
};
/** the colour of a refusal: of its dot at the tick and of its words */
const REFUSED: TokenName = "amber";

interface Flying {
  id: number;
  pulse: Pulse;
  start: number;
}

interface Lane {
  waiting: Pulse[];
  last: number;
  skipped: number;
  skippedAt: number;
}

interface Said {
  text: string;
  colour: TokenName;
  at: number;
}

const said = (p: Pulse): string => {
  if (p.kind === "refusal")
    return `✕ stopped · ${p.coin ? `${p.coin} · ` : ""}rule ${p.rule ?? ""}`;
  const side = p.buy === undefined ? "" : p.buy ? " buy" : " sell";
  if (p.kind === "fill")
    return `${p.coin ?? ""}${side} filled${p.maker === undefined ? "" : p.maker ? " · maker" : " · taker"}`;
  if (p.kind === "order") return `${p.coin ?? ""}${side} order`;
  return "cancel";
};

const colourOf = (p: Pulse): TokenName =>
  p.kind === "fill" && p.buy === false ? "side-sell" : COLOUR[p.kind];
/** the colour of an event's words: a fill's is its side's, the rest are read as text */
const wordsOf = (p: Pulse): TokenName => (p.kind === "fill" ? colourOf(p) : "fg-dim");

export function BotsFlow({
  rows,
  motion,
  className,
}: {
  rows: BotRow[];
  motion: boolean;
  className?: string;
}) {
  const canvas = useRef<HTMLCanvasElement | null>(null);
  // the words a lane shows now, as text too: a screen reader (and a test) cannot read the canvas
  const spoken = useRef<HTMLDivElement | null>(null);
  const state = useRef({
    seen: new Map<number, FlowSeen>(),
    lanes: new Map<number, Lane>(),
    flying: [] as Flying[],
    said: new Map<number, Said>(),
    drawn: 0,
    skipped: 0,
    frame: 0,
    ids: [] as number[],
  });
  const laneOf = (id: number): Lane => {
    const s = state.current;
    let lane = s.lanes.get(id);
    if (!lane) {
      lane = { waiting: [], last: -Infinity, skipped: 0, skippedAt: 0 };
      s.lanes.set(id, lane);
    }
    return lane;
  };

  const draw = (now: number) => {
    const el = canvas.current;
    const s = state.current;
    if (!el) return false;
    const ctx = el.getContext("2d");
    if (!ctx) return false;
    const dpr = window.devicePixelRatio || 1;
    const [w, h] = [el.clientWidth, el.clientHeight];
    if (el.width !== Math.round(w * dpr) || el.height !== Math.round(h * dpr)) {
      el.width = Math.round(w * dpr);
      el.height = Math.round(h * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const gate = w * GATE;
    ctx.textBaseline = "middle";
    ctx.font = `500 ${chartFont(typePx("read"), WORDS)}`;
    let busy = false;
    // an event's words stand over the lane, right of the tick; on a narrow lane they move left as far as they need to stay whole
    const put = (text: string) => Math.max(0, Math.min(gate + 10, w - ctx.measureText(text).width - 2));
    const row = new Map(s.ids.map((id, i) => [id, i]));
    // a refusal standing at the gate with its tag: its words are the lane's until the tag goes (drawn with its dot, below)
    const tagged = motion ? taggedLanes(s.flying, now) : new Map<number, Pulse>();
    s.ids.forEach((id, i) => {
      const y = i * LANE + LANE / 2;
      const say = s.said.get(id);
      const line = spoken.current?.children[i];
      if (say) {
        const age = now - say.at;
        const a = motion ? Math.max(0, Math.min(1, (SAY_MS - age) / 600)) : 1;
        const stands = tagged.get(id);
        const words = stands ? said(stands) : a > 0.5 || !motion ? say.text : "";
        if (line && line.textContent !== words) line.textContent = words;
        if (motion && age < SAY_MS) busy = true;
        // a refusal's words are its tag, over the dot stopped at the gate (drawn with the dot); still, they stand there in red
        const refusal = say.text.startsWith("✕");
        if (a > 0 && (!refusal || !motion) && !stands) {
          ctx.globalAlpha = a;
          ctx.fillStyle = theme.rgba(refusal ? REFUSED : say.colour, 1);
          ctx.fillText(say.text, put(say.text), y - 13);
          ctx.globalAlpha = 1;
        }
      }
      // what came faster than a lane shows: "+N" at its start, for a while after the last one skipped
      const lane = s.lanes.get(id);
      if (motion && lane && lane.skipped > 0) {
        const age = now - lane.skippedAt;
        if (age >= FLOW.badgeMs) lane.skipped = 0;
        else {
          busy = true;
          const text = `+${lane.skipped}`;
          ctx.globalAlpha = Math.min(1, (FLOW.badgeMs - age) / 400);
          ctx.font = `600 ${chartFont(typePx("read"), WORDS)}`;
          const tw = ctx.measureText(text).width + 10;
          ctx.fillStyle = theme.rgba("ink-800", 1);
          ctx.beginPath();
          ctx.roundRect(0, y - 21, tw, 14, 4);
          ctx.fill();
          ctx.fillStyle = theme.rgba("fg-dim", 1);
          ctx.fillText(text, 5, y - 13.5);
          ctx.font = `500 ${chartFont(typePx("read"), WORDS)}`;
          ctx.globalAlpha = 1;
        }
      }
    });
    s.flying = s.flying.filter((f) => {
      const t = (now - f.start) / FLOW.flyMs;
      const i = row.get(f.id);
      if (t >= 1 || i === undefined) return false;
      busy = true;
      const y = i * LANE + LANE / 2;
      const at = flowPoint(f.pulse.kind, t);
      const x = w * at.x + DOT;
      const colour = colourOf(f.pulse);
      const dot = (ink: TokenName, alpha: number, r: number) => {
        if (alpha <= 0) return;
        ctx.globalAlpha = alpha;
        ctx.fillStyle = theme.rgba(ink, 1);
        ctx.beginPath();
        ctx.arc(x, y, r, 0, Math.PI * 2);
        ctx.fill();
      };
      // a fill is a little larger than an order: it is what came back
      dot(colour, at.alpha * (1 - at.red), f.pulse.kind === "fill" ? DOT + 1 : DOT);
      dot(REFUSED, at.alpha * at.red, DOT + at.red);
      ctx.globalAlpha = 1;
      if (at.tag > 0) {
        ctx.globalAlpha = at.tag;
        ctx.fillStyle = theme.rgba(REFUSED, 1);
        ctx.fillText(said(f.pulse), put(said(f.pulse)), y - 13);
        ctx.globalAlpha = 1;
      }
      return true;
    });
    return busy || [...s.lanes.values()].some((l) => l.waiting.length > 0);
  };

  const run = () => {
    const s = state.current;
    if (s.frame || document.hidden) return;
    const step = (now: number) => {
      s.frame = 0;
      // a lane launches its next dot 600 ms after the last, while it holds fewer than 6
      for (const id of s.ids) {
        const lane = s.lanes.get(id);
        if (!lane?.waiting.length || now - lane.last < FLOW.gapMs) continue;
        if (s.flying.filter((f) => f.id === id).length >= FLOW.perLane) continue;
        const pulse = lane.waiting.shift()!;
        lane.last = now;
        s.flying.push({ id, pulse, start: now });
        s.said.set(id, { text: said(pulse), colour: wordsOf(pulse), at: now });
        s.drawn += 1;
      }
      canvas.current?.setAttribute("data-drawn", String(s.drawn));
      canvas.current?.setAttribute("data-skipped", String(s.skipped));
      if (draw(now) && !document.hidden) s.frame = requestAnimationFrame(step);
    };
    s.frame = requestAnimationFrame(step);
  };

  useEffect(() => {
    const s = state.current;
    s.ids = rows.map((r) => r.id);
    const now = performance.now();
    rows.forEach((row) => {
      const seen = s.seen.get(row.id);
      const { all, fresh, seen: next } = flowOf(row, seen);
      s.seen.set(row.id, next);
      // what happened before the page looked is said, not replayed
      if (seen === undefined && all.length) {
        const last = all[all.length - 1];
        s.said.set(row.id, {
          text: said(last),
          colour: wordsOf(last),
          at: motion ? now - SAY_MS + 800 : now,
        });
      }
      if (!fresh.length) return;
      if (!motion) {
        const last = fresh[fresh.length - 1];
        s.said.set(row.id, {
          text: said(last),
          colour: wordsOf(last),
          at: now,
        });
        s.drawn += fresh.length;
        return;
      }
      const lane = laneOf(row.id);
      for (const p of fresh) {
        // more than the lane can show at its pace: the oldest waiting is skipped, never hurried (a refusal last of all)
        const n = admit(lane.waiting, p);
        if (!n) continue;
        lane.skipped += n;
        lane.skippedAt = now;
        s.skipped += n;
      }
    });
    canvas.current?.setAttribute("data-drawn", String(s.drawn));
    if (motion) run();
    else draw(now);
  }, [rows, motion]);

  useEffect(() => {
    const again = () => !document.hidden && motion && run();
    document.addEventListener("visibilitychange", again);
    const size = new ResizeObserver(() => draw(performance.now()));
    if (canvas.current) size.observe(canvas.current);
    // a new theme: the lanes are drawn again in its colours
    const off = theme.onChange(() => draw(performance.now()));
    return () => {
      document.removeEventListener("visibilitychange", again);
      size.disconnect();
      off();
      if (state.current.frame) cancelAnimationFrame(state.current.frame);
      state.current.frame = 0;
    };
  }, [motion]);

  return (
    <div
      className={cx("relative", className)}
      style={{ height: rows.length * LANE }}
      data-bots-flow={motion ? "motion" : "still"}
      data-bots-live
    >
      {rows.map((r, i) => (
        <div key={r.id} className="absolute inset-x-0" style={{ top: i * LANE, height: LANE }} data-lane={r.id}>
          {/* the lane, and the tick where KERF stands on it */}
          <div className="absolute inset-x-0 top-1/2 h-px bg-line-strong" />
          <div className="absolute top-1/2 -mt-[7px] h-[14px] w-[2px] rounded-full bg-fg-faint" style={{ left: `${GATE * 100}%` }} />
        </div>
      ))}
      <canvas
        ref={canvas}
        className="absolute inset-0 h-full w-full"
        aria-label="What each bot did, as it happened: orders and cancels go out to the exchange, fills come back, refusals stop at KERF"
        data-drawn="0"
        data-skipped="0"
      />
      <div ref={spoken} className="sr-only" data-flow-said>
        {rows.map((r) => (
          <div key={r.id} data-lane-said={r.id} />
        ))}
      </div>
    </div>
  );
}
