// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The Smart Maker form lives in the page that typed it. A pop-out window is another page: its
// execution hotkeys (Ctrl+Alt+B, Ctrl+Alt+S by default) would start an order from a form nobody filled in. So the desk
// page sends its form to the pop-outs of the same browser (a BroadcastChannel), and a pop-out takes
// it as its own; until the first one arrives the pop-out keeps its buy and sell hotkeys shut. No
// DOM and no React in here (the channel is handed in), so it is tested on its own
// (tests/form-sync.test.mjs).
//
// v1.3.1 (LEDGER 73): the form goes both ways. The order panel can stand in a window of its own, and then the desk page has no form on
// screen: a size typed in the window stayed in the window, and a hotkey pressed on the desk page sent the size of the page's hidden form,
// which nobody could see. Now what is typed in a window goes to the desk page (once the window has the page's form), the page takes it and
// tells its other windows: the desk and its windows have one form. Every form a window types has a number, and the page's answer says it
// (`by`, `n`): an answer to a text the person has typed on from since is passed over, so it does not put the field back under the fingers;
// the answer to the newest one is taken like any form, so a page and a window changed at one moment end with the same form.
//
// A window's ticket can stand on another market than the page's (its own link colour). Ten coins at 1,667.3 were typed for that market: such
// a form is not the page's, nor is the page's the window's. Each message says its market, and between two markets no form passes; a window
// that comes to the page's market asks for the page's form.

/** What a BroadcastChannel offers this module. */
export interface SyncChannel {
  postMessage(message: unknown): void;
  onmessage: ((event: MessageEvent) => void) | null;
  close(): void;
}

const FORM = "kerf-form";
const REQUEST = "kerf-form?";
/** a pop-out to the desk page: the form as it was changed in that window */
const TYPED = "kerf-form!";
const MAX_TEXT = 200;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * `current` with the values of `incoming` that have the same kind: a field the other page does not
 * have, a field of another kind and a text over 200 characters are left as they are.
 */
export function mergeKnown<T extends object>(current: T, incoming: unknown): T {
  if (!isObject(incoming)) return current;
  const merged: Record<string, unknown> = { ...(current as Record<string, unknown>) };
  for (const [key, own] of Object.entries(current)) {
    const value = incoming[key];
    if (isObject(own)) {
      merged[key] = mergeKnown(own, value);
    } else if (typeof value === typeof own && value !== null) {
      if (typeof value === "string" && value.length > MAX_TEXT) continue;
      if (typeof value === "number" && !Number.isFinite(value)) continue;
      merged[key] = value;
    }
  }
  return merged as T;
}

export interface FormSync {
  stop(): void;
  /** a pop-out: the desk page's form has arrived at least once */
  ready(): boolean;
}

export function startFormSync<T extends object>(options: {
  role: "desk" | "popout";
  channel: SyncChannel | null;
  get(): T;
  apply(form: T): void;
  subscribe(listener: () => void): () => void;
  /** the market the order entry of this page stands on, sent with the form; "" for a window with no order entry of its own */
  market?(): string;
  /** a pop-out whose ticket stands on another market: the first form of the desk page without what was typed for that page's market */
  elsewhere?(form: T, own: T): T;
  /** a pop-out: called each time the form arrives, with the market of the desk page's order entry ("" when it was not said) */
  onForm?(market: string): void;
  /** a pop-out: its name among the windows, so the desk page's answer to what it typed is not taken for news (a random one when not given) */
  id?: string;
}): FormSync {
  const { channel } = options;
  let ready = false;
  if (!channel) return { stop: () => {}, ready: () => false };
  let sent: T | null = null;
  const market = () => options.market?.() ?? "";
  let sentMarket = "";
  const send = (answer?: { by: string; n: number }) => {
    const form = options.get();
    sent = form;
    sentMarket = market();
    channel.postMessage({ t: FORM, form, ...(options.market ? { market: sentMarket } : {}), ...(answer ?? {}) });
  };
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  const id = options.id ?? Math.random().toString(36).slice(2, 12);
  // a pop-out: the form as the desk page and this window last agreed on it
  let agreed: T | null = null;
  // a pop-out: the number of the last form it typed, and the market it stood on when it last looked
  let typed = 0;
  let stood = "";
  // a pop-out: it has asked for the page's form, and sends none of its own until the answer: what it holds was typed for another market
  let waiting = true;
  // a pop-out: the market the desk page last named. A window with no ticket of its own (a chart) writes for that market, and says so
  let heard = "";
  const apart = (theirs: unknown) => typeof theirs === "string" && theirs !== "" && market() !== "" && theirs !== market();
  // the desk page: it is taking a window's form, which goes out once, with the window's name on it
  let taking = false;
  channel.onmessage = (event) => {
    const message = event.data;
    if (!isObject(message)) return;
    if (options.role === "desk" && message.t === REQUEST) send();
    else if (options.role === "desk" && message.t === TYPED) {
      // a window's form: the page takes it, and tells every window whose form it now is
      if (apart(message.market)) return;
      const merged = mergeKnown(options.get(), message.form);
      if (!same(merged, options.get())) {
        taking = true;
        try {
          options.apply(merged);
        } finally {
          taking = false;
        }
      }
      // answered even when nothing changed: a form of the page that was on its way may have reached the window after it typed
      const named = typeof message.by === "string" && message.by.length <= MAX_TEXT && typeof message.n === "number";
      send(named ? { by: message.by as string, n: message.n as number } : undefined);
    } else if (options.role === "popout" && message.t === FORM) {
      const other = apart(message.market);
      if (typeof message.market === "string") heard = message.market;
      // passed over: the answer to a text that was typed on from since, and a form of another market (all but its settings, once)
      if (!(message.by === id && typeof message.n === "number" && message.n < typed) && !(other && ready)) {
        const own = options.get();
        const taken = mergeKnown(own, message.form);
        const merged = other ? (options.elsewhere?.(taken, own) ?? own) : taken;
        agreed = merged;
        if (!same(merged, options.get())) options.apply(merged);
        agreed = options.get();
        waiting = false;
      } else if (other) {
        agreed = options.get();
        waiting = false;
      }
      ready = true;
      options.onForm?.(typeof message.market === "string" && message.market.length <= MAX_TEXT ? message.market : "");
    }
  };
  let unsubscribe = () => {};
  if (options.role === "desk") {
    // each change of the form goes out; the store tells of every frame, the form is compared by identity
    unsubscribe = options.subscribe(() => {
      if (!taking && (options.get() !== sent || market() !== sentMarket)) send();
    });
    sent = options.get();
    sentMarket = market();
  } else {
    // what is changed in this window goes to the desk page, once the window has the page's form (a window that has just opened has nobody's)
    stood = market();
    unsubscribe = options.subscribe(() => {
      // the ticket of this window came to another market: the page's form, if the page is on it too
      const now = market();
      if (now !== stood) {
        stood = now;
        waiting = true;
        channel.postMessage({ t: REQUEST });
        return;
      }
      const form = options.get();
      if (waiting || form === agreed) return;
      const news = !same(form, agreed);
      agreed = form;
      if (news) channel.postMessage({ t: TYPED, form, by: id, n: ++typed, ...(now || heard ? { market: now || heard } : {}) });
    });
    channel.postMessage({ t: REQUEST });
  }
  return {
    ready: () => ready,
    stop() {
      unsubscribe();
      channel.onmessage = null;
      channel.close();
    },
  };
}
