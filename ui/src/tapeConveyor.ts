// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The tape of the bots' fills on Orders in flight (owner 21.12, the note on anim-check: the tape was dark on the right with few fills, the
// line had run off). Two ways, by how many fills there are:
//  - while the chips fit in the strip it stands: the chips sit from the left edge, newest first, and a new fill slides in from the left in
//    280 ms, pushing the others along (eased out);
//  - once they are wider than the strip it runs (38 s a round, faded at both ends) as a ring with no break: the line is drawn again after
//    its end (each chip has a copy one line's length to its right), so the strip is never empty. A new fill joins the ring only where nobody
//    sees it (beyond the right edge, so it comes in from there next) and a fill that left the list leaves the ring only there too: nothing on
//    the strip jumps. A pointer over the strip stops it.
// Pure, no DOM: OrdersInFlight.tsx moves the chips by transform alone; tests/v130-anim.test.mjs.

export const TAPE = {
  /** one round of a running strip: the line's length passes in 38 s */
  roundMs: 38_000,
  gap: 10,
  /** a frame after a long pause (a hidden tab) moves no more than this */
  maxStepMs: 50,
  /** a standing strip: a new chip slides in from the left in this time and the others make room */
  enterMs: 280,
};

export interface Chip {
  key: string;
  w: number;
  /** left edge on the strip, px; null while the chip waits off the strip */
  x: number | null;
  /** a running strip: the copy of the chip one line's length to its right (the ring has no break); null when there is none */
  copy: number | null;
}

const easeOut = (t: number) => 1 - (1 - t) ** 3;

export class Conveyor {
  private chips = new Map<string, Chip>();
  /** the chips of the line in order from its head (the left) */
  private line: string[] = [];
  /** new chips not on the line yet, oldest first: a running strip takes them in only where nobody sees it */
  private waiting: string[] = [];
  /** new chips on a running line that have not come on the strip yet: the next new one joins after them (first come, first in) */
  private unseen = new Set<string>();
  /** chips that left the list: they stay on the line until they can leave it unseen */
  private gone = new Set<string>();
  private view = 0;
  private running = false;
  /** a running strip: the left edge of the line's head (from just left of the strip to the gap after it) */
  private offset = 0;
  /** a standing strip: chips on their way from where they were to their places, `t` ms of `TAPE.enterMs` */
  private move: { from: Map<string, number>; t: number } | null = null;
  private started = false;

  /** The chips by key, as they are now (x null: waiting off the strip). */
  get all(): ReadonlyMap<string, Chip> {
    return this.chips;
  }

  /** "stand" while the chips fit in the strip, "run" once they are wider. */
  get mode(): "stand" | "run" {
    return this.running ? "run" : "stand";
  }

  /** px a second: a running strip's line passes in 38 s; a standing one does not move. */
  speed(): number {
    return this.running ? (this.length() / TAPE.roundMs) * 1000 : 0;
  }

  /** the line's chips with a gap after each: a running strip's ring */
  private length(keys: readonly string[] = this.line): number {
    let n = 0;
    for (const k of keys) n += (this.chips.get(k)?.w ?? 0) + TAPE.gap;
    return n;
  }

  /** what the chips take from the first one's left edge to the last one's right edge */
  private extent(): number {
    return Math.max(0, this.length() - TAPE.gap);
  }

  /**
   * The chips there are now, newest first, with their widths, and the strip's width. The first call lays them out from the left edge, as a
   * list (a running strip from there). After it a chip not seen before comes in (a standing strip: from the left; a running one: from beyond
   * the right edge) and one that is gone leaves; a list with none of the chips on the strip (another market) is laid out anew.
   */
  sync(chips: { key: string; w: number }[], view: number): void {
    this.view = view;
    if (this.started && !chips.some((c) => this.chips.has(c.key))) this.reset();
    const keys = new Set(chips.map((c) => c.key));
    const fresh: string[] = [];
    for (const c of chips) {
      const had = this.chips.get(c.key);
      if (had) {
        had.w = c.w;
        this.gone.delete(c.key);
      } else {
        this.chips.set(c.key, { key: c.key, w: c.w, x: null, copy: null });
        fresh.push(c.key);
      }
    }
    for (const key of this.chips.keys()) if (!keys.has(key)) this.gone.add(key);
    if (!this.started) {
      this.started = true;
      this.line = [...fresh];
      this.running = this.extent() > view;
      this.offset = 0;
      this.place();
      return;
    }
    if (fresh.length) {
      if (this.running) this.waiting = [...this.waiting, ...[...fresh].reverse()];
      else {
        // newest first: the new ones at the head, sliding in from beyond the left edge, the others pushed along
        const from = this.current();
        let x = -this.length(fresh);
        for (const k of fresh) {
          from.set(k, x);
          x += this.chips.get(k)!.w + TAPE.gap;
        }
        this.line = [...fresh, ...this.line];
        this.move = { from, t: 0 };
      }
    }
    this.settle();
    this.place();
  }

  /** Moves the strip by `ms` (not called while a pointer is over it). */
  step(ms: number): void {
    const dt = Math.min(Math.max(ms, 0), TAPE.maxStepMs);
    if (this.running) this.offset -= (this.speed() * dt) / 1000;
    if (this.move) {
      this.move.t += dt;
      if (this.move.t >= TAPE.enterMs) this.move = null;
    }
    this.settle();
    this.place();
  }

  private reset(): void {
    this.chips.clear();
    this.line = [];
    this.waiting = [];
    this.gone.clear();
    this.unseen.clear();
    this.running = false;
    this.offset = 0;
    this.move = null;
    this.started = false;
  }

  /** where the line's chips are now */
  private current(): Map<string, number> {
    const at = new Map<string, number>();
    for (const k of this.line) {
      const x = this.chips.get(k)?.x;
      if (x !== null && x !== undefined) at.set(k, x);
    }
    return at;
  }

  private settle(): void {
    if (!this.running) {
      // a standing strip: a chip that left the list leaves now, the others close up
      if (this.gone.size) {
        const from = this.current();
        this.drop([...this.gone]);
        this.move = { from, t: 0 };
      }
      // one that no longer fits starts to run once its chips are in their places (the line from the left edge: nothing jumps)
      if (!this.move && this.line.length && this.extent() > this.view) {
        this.running = true;
        this.offset = 0;
      }
      return;
    }
    const n = this.line.length;
    // the head has left on the left: it goes round to the end of the line, where its copy was; one that left the list leaves the ring here
    // when its copy is not on the strip (the copies after it move left by its length, all of them past the right edge)
    for (let guard = 0; guard < n && this.line.length; guard += 1) {
      const head = this.chips.get(this.line[0])!;
      if (this.offset + head.w >= 0) break;
      const L = this.length();
      this.line.shift();
      this.offset += head.w + TAPE.gap;
      if (this.gone.has(head.key) && this.offset - head.w - TAPE.gap + L >= this.view) this.drop([head.key]);
      else this.line.push(head.key);
    }
    // a chip that left the list leaves the ring where it starts past the right edge: what is after it moves left, all of it unseen
    for (let i = this.line.length - 1; i >= 1; i -= 1) {
      const key = this.line[i];
      if (this.gone.has(key) && this.offset + this.length(this.line.slice(0, i)) >= this.view) this.drop([key]);
    }
    // a new chip joins the ring at the first place past the right edge, after the new ones not seen yet (so they come in in turn): what is
    // after it moves right, unseen
    if (this.waiting.length) {
      let at = this.offset;
      for (let i = 0; i < this.line.length; i += 1) {
        at += this.chips.get(this.line[i])!.w + TAPE.gap;
        if (at >= this.view && !this.unseen.has(this.line[i + 1] ?? "")) {
          this.line.splice(i + 1, 0, ...this.waiting);
          for (const k of this.waiting) this.unseen.add(k);
          this.waiting = [];
          break;
        }
      }
    }
    // a ring no longer wider than the strip stands again: its chips go to their places from the left edge
    if (this.extent() <= this.view) {
      const from = this.current();
      this.running = false;
      this.unseen.clear();
      this.offset = 0;
      this.line = [...this.line, ...this.waiting];
      this.waiting = [];
      this.move = { from, t: 0 };
    }
  }

  private drop(keys: string[]): void {
    for (const k of keys) {
      this.chips.delete(k);
      this.gone.delete(k);
    }
    const out = new Set(keys);
    this.line = this.line.filter((k) => !out.has(k));
    this.waiting = this.waiting.filter((k) => !out.has(k));
    for (const k of keys) this.unseen.delete(k);
  }

  /** the chips' places now */
  private place(): void {
    for (const chip of this.chips.values()) {
      chip.x = null;
      chip.copy = null;
    }
    if (this.running) {
      const L = this.length();
      let x = this.offset;
      for (const k of this.line) {
        const chip = this.chips.get(k)!;
        chip.x = x;
        chip.copy = x + L;
        if (x < this.view) this.unseen.delete(k);
        x += chip.w + TAPE.gap;
      }
      return;
    }
    const e = this.move ? easeOut(Math.min(1, this.move.t / TAPE.enterMs)) : 1;
    let x = 0;
    for (const k of this.line) {
      const chip = this.chips.get(k)!;
      const from = this.move?.from.get(k);
      chip.x = from === undefined ? x : from + (x - from) * e;
      x += chip.w + TAPE.gap;
    }
  }
}
