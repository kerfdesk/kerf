// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// One strip under the header while the desk has no prices or no link (v1.3.1): what happened, for how long, what KERF does about it and the way to Desk
// health. Several reasons are one strip: the gravest, and "+1" with the others in its hint. What closes a position or takes an order off stays as it is:
// this strip only says why the numbers are grey (`data-prices-old` on the desk's root is what greys them).

import { useEffect, useRef, useState } from "react";
import { lostFor, lostReasons } from "../../linkLost";
import { createCell } from "../../prefs";
import { useStore } from "../../store";
import { WarnIcon } from "../header/icons";

/** Asks the desk's bar to open Desk health: each new number is one press. */
export const healthAsk = createCell(0);

/** Since when `on` has been true on this page, ms of the clock; null while it is not. */
function useSince(on: boolean): number | null {
  const since = useRef<number | null>(null);
  if (!on) since.current = null;
  else since.current ??= Date.now();
  return since.current;
}

export function LinkStrip() {
  const link = useStore((s) => s.link);
  const connected = useStore((s) => s.state?.feed?.connected);
  const silent = useStore((s) => s.state?.feed?.silent_ms ?? 0);
  const watchdog = useStore((s) => s.state?.feed_watchdog ?? null);
  const linkSince = useSince(link === "closed");
  const feedSince = useSince(link !== "closed" && connected === false);
  const [now, setNow] = useState(() => Date.now());
  const ticking = link === "closed" || connected === false;
  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [ticking]);
  const reasons = lostReasons({
    link,
    linkMs: linkSince === null ? null : Math.max(0, now - linkSince),
    feed: connected === undefined ? null : { connected, silent_ms: silent },
    feedMs: feedSince === null ? null : Math.max(0, now - feedSince),
    watchdog,
  });
  const main = reasons[0];
  if (!main) return null;
  const rest = reasons.slice(1);
  const time = lostFor(main.ms);
  return (
    <div role="alert" className="link-strip" data-link-strip={main.id} {...(main.id === "link" ? { "data-link-lost": "" } : {})} title="Orders already on the exchange stay there; exchange stops keep working.">
      <span className="inline-flex shrink-0 text-amber">
        <WarnIcon size={14} />
      </span>
      <span className="shrink-0 font-semibold text-fg-strong" data-link-strip-what>
        {main.what}
      </span>
      {time && (
        <span className="num shrink-0 text-amber" aria-hidden="true" data-link-strip-time>
          {time}
        </span>
      )}
      <span className="min-w-0 truncate text-fg" title={main.doing} data-link-strip-doing>
        {main.doing}
      </span>
      {rest.length > 0 && (
        <span className="num shrink-0 rounded-[4px] bg-ink-700 px-1.5 text-fg" title={rest.map((r) => `${r.what}${r.ms === null ? "" : `, ${lostFor(r.ms)}`}. ${r.doing}`).join("\n")} data-link-strip-more>
          +{rest.length}
        </span>
      )}
      <button type="button" className="btn btn-sm ml-auto shrink-0 px-2.5" title="Desk Health & Guardrails: what the desk's plumbing says" onClick={() => healthAsk.set(healthAsk.get() + 1)} data-link-strip-health>
        Desk health
      </button>
    </div>
  );
}
