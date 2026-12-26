// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// One press, one order (the screen audit of 1.3.0, U-5). The core answers in 20 to 80 ms, the second click of a double comes after 100 to 300: a lock
// that is held only while the request is on its way lets the second click send the same order again. Three rules for a control that sends:
//   the second click of a double (`event.detail` above 1) is not a press;
//   a button that has just sent takes no press for `REPEAT_HOLD_MS` after its answer;
//   a control with no button of its own that closes (a share of a position) names what it sends, and the same thing named again within
//   `REPEAT_HOLD_MS` of the last time is a repeat.
// And one guard under every control that enters, `admitEntry`, below.
// Setup -> Risk & Execution, "Allow repeat clicks" (off by default), takes them away for a person who clicks a price many times on purpose. A key held
// down never repeats, whatever the switch says. Pure but for the setting and the listeners, tested on its own (tests/press-guard.test.mjs).

import { currentTrading } from "./tradingDefaults.ts";

/** How long after an order the same one is taken for a repeat, ms. */
export const REPEAT_HOLD_MS = 400;

const repeatsAllowed = () => currentTrading().allow_repeat_clicks;

/** Whether a click is the second (or third) of a double click. A press of a key has no count (0) and is always a press. */
export function secondOfDouble(event: { detail?: number } | undefined, allowed: boolean = repeatsAllowed()): boolean {
  return !allowed && (event?.detail ?? 0) > 1;
}

/** How long a button that sends stays held after its answer, ms. */
export function holdAfterAnswer(allowed: boolean = repeatsAllowed()): number {
  return allowed ? 0 : REPEAT_HOLD_MS;
}

const last = new Map<string, number>();

/**
 * Whether the order `what` names has just been sent from this window: its market and share. Every press counts, a refused one too: a run of quick clicks
 * is one order, not one in 0.4 s.
 */
export function repeatedOrder(what: string, now: number = performance.now(), allowed: boolean = repeatsAllowed()): boolean {
  const at = last.get(what);
  last.set(what, now);
  // the names are prices: what is older than the hold is of no use
  if (last.size > 64) for (const [key, time] of last) if (now - time > REPEAT_HOLD_MS) last.delete(key);
  return !allowed && at !== undefined && now - at < REPEAT_HOLD_MS;
}

/** The last press on a control of a row that closes, and what it named. */
let closed = { what: "", x: NaN, y: NaN, at: -Infinity };
/**
 * Whether a press on a row's close is the click before it again, landed on another row: the table moved under the pointer between the two clicks of
 * a double, and the second would close a share of a position nobody pointed at. The same place (4 px) within half a second, another name: a repeat.
 * Every press counts, a refused one too, as in `repeatedOrder`: a run of quick clicks on one place is one close however long it runs, so the third click
 * of the run does not close the row that came there either. A press of its own comes half a second after the last one.
 */
export function slippedClose(what: string, now: number = performance.now(), allowed: boolean = repeatsAllowed()): boolean {
  const by = press;
  const near = by.mouse && Math.abs(by.x - closed.x) <= SAME_PLACE_PX && Math.abs(by.y - closed.y) <= SAME_PLACE_PX;
  const slipped = !allowed && near && what !== closed.what && now - closed.at < SAME_PLACE_MS;
  closed = slipped ? { ...closed, at: now } : { what, x: by.x, y: by.y, at: now };
  return slipped;
}

// ---- one press, one entry: every request that enters passes here on its way out (`post`, store.ts), whichever button, price or key it comes from

/**
 * The core's routes that open a position or start something that will. `post` asks `admitEntry` before it sends to one of them, so a button cannot be left
 * out. A new route belongs here or among the others in tests/entry-routes.test.mjs, which reads the page's and the core's routes and fails on one it does not know.
 */
export const ENTRY_ROUTES: readonly string[] = [
  "/api/basket",
  "/api/bots/sample",
  "/api/chase/start",
  "/api/chase/take",
  "/api/copy/start",
  "/api/desks/start",
  "/api/entry/start",
  "/api/iceberg/start",
  "/api/ladder/start",
  "/api/news/test",
  "/api/oneclick/order",
  "/api/order/limit",
  "/api/order/market",
  "/api/pairs/start",
  "/api/positions/reverse",
  "/api/proposals/:id/confirm",
  "/api/script/strategy/start",
  "/api/twap/start",
];
const ENTRY = new RegExp(`^(?:${ENTRY_ROUTES.map((route) => route.replace(/:id/g, "[^/]+")).join("|")})$`);

export const isEntryRoute = (path: string): boolean => ENTRY.test(path);

interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}
/** A click in the order book or on the chart, where one click on a price sends at once: the panel, and the height of the row that was clicked (window px). */
export interface PriceClick {
  x: number;
  y: number;
  panel: Box;
  row: { top: number; bottom: number };
}

/** One press of the person: a click or a key, with the second click of its double and the repeats while it is held. */
export interface Press {
  id: number;
  mouse: boolean;
  key: string;
  double: boolean;
  held: boolean;
  sent: boolean;
  at: number;
  x: number;
  y: number;
  price: PriceClick | null;
  /** the desk the window showed when the order was made up for this press (`pressOnDesk`, store.ts): it goes to no other */
  desk?: string | null;
}
/** What the person did last, as far as an order goes. */
let press: Press = { id: 0, mouse: false, key: "", double: false, held: false, sent: false, at: -Infinity, x: NaN, y: NaN, price: null };
/** The press an order belongs to, taken before anything is awaited: an entry that asks the core for its size first leaves when other presses may have come. */
export const currentPress = (): Press => press;
/** An entry this long after the last press is not that press's any more. */
const PRESS_MS = 5000;
/** Where on the screen the last entry was clicked, on which market, and when it was sent. */
let clicked = { id: 0, x: NaN, y: NaN, at: -Infinity, price: null as PriceClick | null, coin: undefined as unknown };
/** A click this near to that place (px) and this soon after it (ms) is the same click again, whatever the page shows there by now. */
const SAME_PLACE_PX = 4;
const SAME_PLACE_MS = 500;
/**
 * The same for a click on a price: a row of the book is as wide as the panel, so the row is the place, wherever across it the pointer is. A click on another row
 * is another order, unless the panel has gone to another market since: the person had aimed at the one before.
 */
function samePrice(now: PriceClick | null, coin: unknown): boolean {
  const before = clicked.price;
  if (!now || !before) return false;
  const { panel, row } = before;
  if (now.x < panel.left || now.x > panel.right || now.y < panel.top || now.y > panel.bottom) return false;
  return (now.y >= row.top && now.y < row.bottom) || coin !== clicked.coin;
}
/** The entries on their way and just answered, by what they are: until when the same one is a repeat. */
interface Sent {
  /** the press that sent it */
  id: number;
  at: number;
  /** a repeat of it goes out no sooner than this; `Infinity` until it is answered */
  until: number;
}
const underWay = new Map<string, Sent>();
/** An entry not answered for this long is refused a second time in words: by now the next press may be meant. */
const WAITING_MS = 1000;

function begin(mouse: boolean, key: string, at: number, x: number, y: number, price: PriceClick | null = null): void {
  press = { id: press.id + 1, mouse, key, double: false, held: false, sent: false, at, x, y, price };
}

/**
 * Sees each press before the page does. `clicks` is the browser's count of clicks in one place (1, then 2 for the second of a double); no place: a script's.
 * `price`: the click was in the order book or on the chart.
 */
export function pointerPressed(clicks: number, at: number = performance.now(), x: number = NaN, y: number = NaN, price: PriceClick | null = null): void {
  if (clicks > 1) Object.assign(press, { mouse: true, double: true, at });
  else begin(true, "", at, x, y, price);
}
/** `key`: the key with its modifiers, so that the same one pressed again is known. */
export function keyPressed(repeat: boolean, at: number = performance.now(), key: string = ""): void {
  if (repeat) Object.assign(press, { held: true, at });
  else begin(false, key, at, NaN, NaN);
}

/**
 * The order by what it is, for a second one like it: its route, market and side (the account of a desk), and the price of a click on a price. A limit order
 * that was asked about is another one than the order that was refused: the answer to the question goes out however soon it comes.
 */
function entryName(path: string, body: unknown): string {
  const b = (body ?? {}) as Record<string, unknown>;
  return JSON.stringify([path, b.coin, b.is_buy, b.id, b.address, path === "/api/oneclick/order" ? b.px : path === "/api/order/limit" ? b.far_ok : undefined]);
}

/**
 * Whether an entry may go out now. `null`: it is the same press or the same click again, and nothing is said of it; `"waiting"`: the first one has had no
 * answer for a second, which is said; else what to call once this one is answered. By the gesture and the place, not by what the order says: the price, or
 * the market itself, can change between the two clicks of a double. Not an entry:
 *   anything more from the second click of a double, or from a key held down, once their press has sent one;
 *   a click within 4 px of the last entry's and 0.5 s of its sending; in the book and on the chart, one on the same row (the same height), or on any row once
 *   the panel shows another market;
 *   the same entry clicked again, or the same key pressed again on any market, while the first is on its way or within `REPEAT_HOLD_MS` of its answer.
 * Quick clicks on several rows of the book are several orders, and so are two different keys. "Allow repeat clicks" takes all of it away, except for a key
 * held down.
 * `by`: the press the entry belongs to, when it had to wait before it could be sent (`currentPress`); it is judged as of that press, not as of its sending.
 */
export function admitEntry(path: string, body: unknown, now: number = performance.now(), allowed: boolean = repeatsAllowed(), by?: Press): ((at?: number) => void) | "waiting" | null {
  const from = by ?? press;
  const fresh = by !== undefined || now - from.at < PRESS_MS;
  const pressed = by ? Math.min(now, by.at) : now;
  if (fresh && from.sent && from.held) return null;
  const names = [entryName(path, body)];
  const coin = (body as { coin?: unknown } | null | undefined)?.coin;
  if (fresh && from.key) names.push(keyName(from));
  if (fresh && !allowed) {
    if (from.sent && from.double) return null;
    const near = Math.abs(from.x - clicked.x) <= SAME_PLACE_PX && Math.abs(from.y - clicked.y) <= SAME_PLACE_PX;
    if ((near || samePrice(from.price, coin)) && from.id !== clicked.id && pressed - clicked.at < SAME_PLACE_MS) return null;
    // a click repeats the entry it names; a key repeats itself, whatever it would send now (one press may send several different ones)
    const before = from.mouse ? underWay.get(names[0]) : from.key ? underWay.get(names[1]) : undefined;
    if (before && pressed < before.until && (from.mouse || before.id !== from.id)) return before.until === Infinity && now - before.at > WAITING_MS ? "waiting" : null;
  }
  from.sent = true;
  if (fresh && from.mouse) clicked = { id: from.id, x: from.x, y: from.y, at: now, price: from.price, coin };
  const sent: Sent = { id: from.id, at: now, until: Infinity };
  for (const name of names) underWay.set(name, sent);
  return (at = performance.now()) => {
    sent.until = at + REPEAT_HOLD_MS;
    if (underWay.size > 64) for (const [key, one] of underWay) if (one.until < at) underWay.delete(key);
  };
}

const keyName = (from: Press) => `key ${from.key}`;

/**
 * An entry's key that must ask the core for the size of its order first (a size by risk): the key is taken from its press on, so that the same key pressed
 * again before the answer sends nothing. Answers as `admitEntry` does; the function is to be called once the entry has left or was given up. A click takes
 * nothing here: `admitEntry` knows it by its place.
 */
export function claimKey(by: Press, now: number = performance.now(), allowed: boolean = repeatsAllowed()): (() => void) | "waiting" | null {
  if (!by.key || allowed) return () => {};
  const before = underWay.get(keyName(by));
  if (before && now < before.until && before.id !== by.id) return before.until === Infinity && now - before.at > WAITING_MS ? "waiting" : null;
  const mine: Sent = { id: by.id, at: now, until: Infinity };
  underWay.set(keyName(by), mine);
  // once the entry has been admitted its own record stands there
  return () => void (underWay.get(keyName(by)) === mine && underWay.delete(keyName(by)));
}

/** The price a click fell on: a row of the order book (BOOK and DOM), or a height of the chart. A button is a place of its own: the ones beside it are others. */
function priceClicked(event: MouseEvent): PriceClick | null {
  const target = event.target as Element | null;
  if (!target?.closest || target.closest("button")) return null;
  const { clientX: x, clientY: y } = event;
  const line = target.closest("[data-book-row], [data-ladder-row]");
  const panel = target.closest(line ? "section[data-one-click]" : "[data-axis-rows]");
  if (!panel) return null;
  const row = line?.getBoundingClientRect() ?? { top: y - SAME_PLACE_PX, bottom: y + SAME_PLACE_PX };
  return { x, y, panel: panel.getBoundingClientRect(), row };
}

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("mousedown", (event) => pointerPressed(event.detail, performance.now(), event.screenX, event.screenY, priceClicked(event)), true);
  window.addEventListener(
    "keydown",
    (event) => {
      keyPressed(event.repeat, performance.now(), [event.ctrlKey && "Ctrl", event.altKey && "Alt", event.shiftKey && "Shift", event.metaKey && "Meta", event.code || event.key].filter(Boolean).join("+"));
      // Enter held down presses a button once: a question that the first press opened is not answered by the same press
      if (heldKey(event) && (event.target as Element | null)?.closest?.("button, summary, a[href]")) event.preventDefault();
    },
    true,
  );
  // a click that no pointer and no key made (a script, a screen reader) is a press of its own; one with a count belongs to its mousedown
  let keyAt = -Infinity;
  for (const kind of ["keydown", "keyup"] as const) window.addEventListener(kind, () => (keyAt = performance.now()), true);
  window.addEventListener("click", (event) => event.detail === 0 && performance.now() - keyAt > 50 && pointerPressed(1), true);
}

/** A key held down on a button: the page would press the button again for every repeat of the key. */
export function heldKey(event: { repeat: boolean; key: string }): boolean {
  return event.repeat && (event.key === "Enter" || event.key === " ");
}
