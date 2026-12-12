// Holds the page's wall clock at a chosen UTC instant, for the browser tests whose result depends on the time of day.
//
// The sandbox's simulated core is made from `Date.now()` when the page opens (its candles end in the bar the clock is in, its fills and funding are
// laid back from it) and then moves only by the ticks a test runs (`frozen=1`). So a test that reads those candles, folds them by UTC day or
// session, or draws a time axis, sees a different desk at 07:40 UTC than at 12:15 UTC, and a different one just after 00:00 UTC: a test that passes
// at one hour and fails at another. With this script the page's `Date.now()` and `new Date()` are the given instant until the core exists and the
// core's own clock after it (the page reads the time the simulation does, a run of ticks moves both and nothing else does); it runs before the
// page's own scripts. Pin the clock with `pinClock(page, "2026-12-09T07:40:00Z")` before the first `goto` of the test; the returned function lifts it.
//
// The audit's pictures use the same idea (`PIN_CLOCK` in v123-audit-run.mjs, one fixed instant for the whole gate); this one takes the instant, so a
// test can walk the hours and the edges it cares about.

/** The source of the script that holds the clock at `iso` (any string `Date.parse` reads as an instant). */
export function pinClockSource(iso) {
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) throw new Error(`pinClock: ${JSON.stringify(iso)} is not an instant`);
  return `(() => {
  const FIXED = ${at};
  const Real = Date;
  const now = () => {
    try {
      const desk = window.__KERF_SANDBOX__ && window.__KERF_SANDBOX__.desk && window.__KERF_SANDBOX__.desk();
      return desk && typeof desk.now === "number" ? desk.now : FIXED;
    } catch (error) {
      return FIXED;
    }
  };
  class Pinned extends Real {
    constructor(...args) {
      if (args.length === 0) super(now());
      else super(...args);
    }
    static now() {
      return now();
    }
  }
  window.Date = Pinned;
})();`;
}

/** Holds `page`'s clock at `iso` from the next navigation on. Resolves with a function that lifts the pin (again from the next navigation). */
export async function pinClock(page, iso) {
  const { identifier } = await page.cdp("Page.addScriptToEvaluateOnNewDocument", { source: pinClockSource(iso) });
  return () => page.cdp("Page.removeScriptToEvaluateOnNewDocument", { identifier });
}
