// The Smart Maker form lives in the page that typed it. A pop-out window is another page: its
// execution hotkeys (Ctrl+Alt+B, Ctrl+Alt+S by default) would start an order from a form nobody filled in. So the desk
// page sends its form to the pop-outs of the same browser (a BroadcastChannel), and a pop-out takes
// it as its own; until the first one arrives the pop-out keeps its buy and sell hotkeys shut. No
// DOM and no React in here (the channel is handed in), so it is tested on its own
// (tests/form-sync.test.mjs).

/** What a BroadcastChannel offers this module. */
export interface SyncChannel {
  postMessage(message: unknown): void;
  onmessage: ((event: MessageEvent) => void) | null;
  close(): void;
}

const FORM = "kerf-form";
const REQUEST = "kerf-form?";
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
  /** a pop-out: called each time the form arrives */
  onForm?(): void;
}): FormSync {
  const { channel } = options;
  let ready = false;
  if (!channel) return { stop: () => {}, ready: () => false };
  let sent: T | null = null;
  const send = () => {
    const form = options.get();
    sent = form;
    channel.postMessage({ t: FORM, form });
  };
  channel.onmessage = (event) => {
    const message = event.data;
    if (!isObject(message)) return;
    if (options.role === "desk" && message.t === REQUEST) send();
    else if (options.role === "popout" && message.t === FORM) {
      options.apply(mergeKnown(options.get(), message.form));
      ready = true;
      options.onForm?.();
    }
  };
  let unsubscribe = () => {};
  if (options.role === "desk") {
    // each change of the form goes out; the store tells of every frame, the form is compared by identity
    unsubscribe = options.subscribe(() => {
      if (options.get() !== sent) send();
    });
    sent = options.get();
  } else {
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
