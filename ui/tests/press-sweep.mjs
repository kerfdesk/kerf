// One press, one entry (the sweep of the screen audit of 1.3.0): the ways a person can press one place twice, and the count of what went out.
// Shared by the v130-sweep-*-visual tests. Not a test file itself.
//
//   dbl    a double click: the browser counts the second click as 2
//   two    two clicks, the pointer moved 5 px between them: both count 1
//   enter  Enter held for 1.2 s on the element with the focus (it repeats from 500 ms on, every 33 ms)
//   space  Space held the same way
//   tap    a double tap on a touch screen
//   moved  a double click with a change between its clicks: of the price, or of the market
//   apart  the same change between two clicks 5 px apart, which the browser does not count as a double
// Between two presses are 150 ms, as a hand makes them.
import { sleep } from "./desk-page.mjs";
import { ENTRY_ROUTES } from "../src/pressGuard.ts";

/** The routes that open a position or start something that will. */
export const ENTRY = new RegExp(`^(?:${ENTRY_ROUTES.map((route) => route.replace(/:id/g, "[^/]+")).join("|")})$`);
/** The routes that close. */
export const EXIT = /^\/api\/(positions\/close|positions\/chase-exit|positions\/chase-close|flatten-all|pairs\/close)$/;

const boxOf = async (page, find, args = []) => {
  const box = await page.evaluate(
    (src, rest) => {
      const el = (0, eval)(`(${src})`)(...rest);
      if (!el) return null;
      el.scrollIntoView?.({ block: "nearest" });
      const r = el.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    },
    String(find),
    args,
  );
  if (!box) throw new Error(`no element: ${String(find).slice(0, 140)}`);
  return box;
};

const mouse = (page, type, x, y, extra) => page.cdp("Input.dispatchMouseEvent", { type, x, y, ...extra });
const click = async (page, x, y, clickCount, modifiers) => {
  await mouse(page, "mousePressed", x, y, { button: "left", buttons: 1, clickCount, modifiers });
  await mouse(page, "mouseReleased", x, y, { button: "left", buttons: 0, clickCount, modifiers });
};

/** The gestures at a point of the screen. `between` runs between the two presses of `moved`. */
const gesturesAt = {
  async dbl(page, at, { modifiers }) {
    await click(page, at.x, at.y, 1, modifiers);
    await sleep(150);
    await click(page, at.x, at.y, 2, modifiers);
  },
  async two(page, at, { modifiers }) {
    await click(page, at.x, at.y, 1, modifiers);
    await sleep(150);
    await mouse(page, "mouseMoved", at.x + 5, at.y, { modifiers });
    await click(page, at.x + 5, at.y, 1, modifiers);
  },
  async moved(page, at, { modifiers, between }) {
    await click(page, at.x, at.y, 1, modifiers);
    const started = Date.now();
    await between?.();
    const waited = Date.now() - started;
    if (waited < 150) await sleep(150 - waited);
    await click(page, at.x, at.y, 2, modifiers);
  },
  async apart(page, at, { modifiers, between }) {
    await click(page, at.x, at.y, 1, modifiers);
    const started = Date.now();
    await between?.();
    const waited = Date.now() - started;
    if (waited < 150) await sleep(150 - waited);
    await mouse(page, "mouseMoved", at.x + 5, at.y, { modifiers });
    const gap = Date.now() - started;
    await click(page, at.x + 5, at.y, 1, modifiers);
    return gap;
  },
  async tap(page, at) {
    await page.cdp("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
    try {
      for (const n of [1, 2]) {
        await page.cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: at.x, y: at.y }] });
        await page.cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        if (n === 1) await sleep(150);
      }
    } finally {
      await sleep(350);
      await page.cdp("Emulation.setTouchEmulationEnabled", { enabled: false });
    }
  },
};

const held = async (page, type, key, ms) => {
  const { text, ...up } = key;
  const started = Date.now();
  await page.cdp("Input.dispatchKeyEvent", { type, ...key });
  await sleep(500);
  while (Date.now() - started < ms) {
    await page.cdp("Input.dispatchKeyEvent", { type, ...key, autoRepeat: true });
    await sleep(33);
  }
  await page.cdp("Input.dispatchKeyEvent", { type: "keyUp", ...up });
};
/** Enter or Space held for `ms` on the element with the focus. */
export const holdKey = (page, which, ms = 1200) =>
  held(page, "keyDown", which === "enter" ? { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" } : { key: " ", code: "Space", windowsVirtualKeyCode: 32, text: " " }, ms);

const comboOf = (parts) => ({ key: parts.key, code: parts.code, modifiers: parts.modifiers, windowsVirtualKeyCode: parts.vk });
/** A combination of the desk (`keyParts`, key-press.mjs), pressed and released. */
export async function tapCombo(page, parts) {
  await page.cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", ...comboOf(parts) });
  await page.cdp("Input.dispatchKeyEvent", { type: "keyUp", ...comboOf(parts) });
}
/** The same, held for `ms`. */
export const holdCombo = (page, parts, ms = 1200) => held(page, "rawKeyDown", comboOf(parts), ms);

/** The core takes its time over the size of an order (`/api/order/plan`): `first` ms for the first question, `next` ms for each one after it. */
export const slowPlan = (page, first, next = first) =>
  page.evaluate(
    (first, next) => {
      const transport = window.__KERF_TRANSPORT__;
      transport.quick ??= transport.fetch.bind(transport);
      let asked = 0;
      transport.fetch = async (path, init) => {
        const wait = String(path).startsWith("/api/order/plan") ? (asked++ ? next : first) : 0;
        if (wait > 0) await new Promise((done) => setTimeout(done, wait));
        return transport.quick(path, init);
      };
    },
    first,
    next,
  );

const NO_FOCUS = "takes no focus";

/**
 * One place, each of its gestures: `{ gesture: { sent, ok, note } }`. `place`:
 *   name      what it is called in a failure
 *   prepare   async (gesture): makes the page ready to be pressed, before each gesture
 *   find      a function of the page (or its text) that gives the element, `args` to it; or `at`, async, that gives a point
 *   gestures  which ones (all but `moved` and `apart` by default)
 *   modifiers of the clicks (Shift 8, Alt 1)
 *   between   what changes between the clicks of `moved` and `apart`
 *   routes    what is counted (`ENTRY` by default)
 *   acts      { gesture: async () => a note or nothing }: a gesture the place makes itself, under any name
 */
export async function sweep(desk, place) {
  const { page } = desk;
  const routes = place.routes ?? ENTRY;
  const out = {};
  const gestures = [...(place.gestures ?? ["dbl", "two", "enter", "space", "tap"])];
  let late = 0;
  for (let i = 0; i < gestures.length; i += 1) {
    const gesture = gestures[i];
    let note = "";
    try {
      await place.prepare?.(gesture);
      await desk.dismissToasts();
      await sleep(600); // the hold after the last answer is over
      await desk.clearRequests();
      if (place.acts?.[gesture]) {
        note = (await place.acts[gesture]()) || "";
      } else if (gesture === "enter" || gesture === "space") {
        const focused = await page.evaluate(
          (src, rest) => {
            const el = (0, eval)(`(${src})`)(...rest);
            el?.focus?.();
            return Boolean(el) && document.activeElement === el;
          },
          String(place.find),
          place.args ?? [],
        );
        if (!focused) {
          out[gesture] = { sent: 0, ok: 0, note: NO_FOCUS };
          continue;
        }
        await holdKey(page, gesture);
      } else {
        const at = place.at ? await place.at() : await boxOf(page, place.find, place.args ?? []);
        const modifiers = place.modifiers ?? 0;
        await mouse(page, "mouseMoved", at.x, at.y, { modifiers });
        await sleep(80);
        const gap = await gesturesAt[gesture](page, at, { modifiers, between: place.between });
        // a busy machine: the change took the half second the two clicks have to fall in, so this pair says nothing. Once more
        if (gap > 420) {
          late += 1;
          if (late > 6) throw new Error(`the clicks were ${gap} ms apart`);
          i -= 1;
          continue;
        }
      }
      await sleep(1000);
      await desk.run(2);
      const all = await page.evaluate(() => window.__KERF_SANDBOX__.requests.map((r) => ({ path: r.path.split("?")[0], ok: r.ok, error: r.error, coin: r.body?.coin, px: r.body?.px })));
      const sent = all.filter((r) => routes.test(r.path));
      const refused = sent.find((r) => !r.ok);
      out[gesture] = { sent: sent.length, ok: sent.filter((r) => r.ok).length, note: [note, ...sent.map((r) => [r.path, r.coin, r.px].filter((v) => v != null).join(" ")), refused && `refused: ${refused.error}`].filter(Boolean).join("; ") };
    } catch (error) {
      out[gesture] = { sent: null, ok: null, note: `not run: ${String(error.message ?? error).slice(0, 160)}` };
    }
  }
  return out;
}

/** The gestures that did not send exactly `want` (a number, or one for each gesture): a double, a gesture that did not run, a place that sends nothing at all. */
export const wrong = (result, want = 1) =>
  Object.entries(result)
    .filter(([gesture, r]) => r.note !== NO_FOCUS && r.ok !== (typeof want === "number" ? want : want[gesture]))
    .map(([gesture, r]) => `${gesture}: ${r.ok} (${r.note})`);
/** A result in one line. */
export const line = (result) => Object.entries(result).map(([gesture, r]) => `${gesture}=${r.ok ?? "-"}`).join(" ");
