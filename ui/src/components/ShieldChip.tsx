// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The status chip of the Anti-Snipe Shield ("Shield BOOK ONLY / OFF / PAUSED / DRY (alerts only) / DEGRADED (...) / ON"), next to the
// Anti-Snipe on / off readout of the forms that print one. The word Shield alone always means the Anti-Snipe Shield. Since v1.2.0 the
// core judges the Shield and the chip prints its words and nothing else (src/shieldStatus.ts maps the object to a tone, a tooltip and a
// click; a core older than v1.2.0 sends none and the page's own v1.1.4 computation stands in).
// A click opens Setup, Risk & Execution, scrolled to the Anti-Snipe block, in every state but one: while the rules are PAUSED (CANCEL ALL,
// FLATTEN ALL, a rule, the person) the shield does not fire, and the chip is a button that resumes them in one click. A pop-out window has
// no Setup and no say: there the chip only reads, and its tooltip says where to change it. Outside the paused state it is a link, not a
// button: the READY TO EXECUTE cards that carry it are summaries with no button (the ticket's one action button is the only place an
// order starts from).

import { useEffect, useMemo, useRef, useState } from "react";
import { setupRequest } from "../deskActions";
import { cx } from "../format";
import { useReferenceFeeds } from "../referenceFeeds";
import { parsePop } from "../popout";
import { openSetupOn } from "../setupTab";
import { SHIELD_CLICK_HINT, SHIELD_RESUME_HINT, antiSnipeFacts, shieldStatusNow, type ShieldStatus } from "../shieldStatus";
import { ensureRules, post, setRules, useStore } from "../store";
import { toastError } from "../toast";
import type { RulesView } from "../types";

/** The Shield's status now: the core's object (`state.shield`, else `rules.shield`); a core without one: the feeds and the rules of the presets. Reads the rules once if the core has not pushed them yet. */
export function useShieldStatus(): ShieldStatus {
  const shield = useStore((s) => s.state?.shield);
  const rules = useStore((s) => s.rules);
  const feeds = useReferenceFeeds();
  useEffect(() => ensureRules(), []);
  const feedsEnabled = feeds?.enabled ?? null;
  const rulesShield = rules?.shield;
  return useMemo(() => shieldStatusNow(shield, rulesShield, antiSnipeFacts(rules, feedsEnabled)), [shield, rulesShield, rules, feedsEnabled]);
}

/** Where the chip goes: Setup, Risk & Execution, scrolled to the Anti-Snipe block. */
const openSetup = () => {
  openSetupOn("risk", "anti-snipe");
  setupRequest.set(setupRequest.get() + 1);
};

/** Resumes the rule book in one request (`POST /api/rules/pause {"paused": false}`); the answer is the new book, and a failure is said, not hidden. */
export async function resumeRules(): Promise<boolean> {
  try {
    setRules(await post<RulesView>("/api/rules/pause", { paused: false }));
    return true;
  } catch (error) {
    toastError("Rules not resumed", error);
    return false;
  }
}

const TONE: Record<ShieldStatus["tone"], string> = {
  grey: "border-line text-fg-faint hover:border-ink-600 hover:text-fg-dim",
  amber: "border-amber/70 bg-amber/10 text-amber hover:bg-amber/20",
  green: "border-bid/60 bg-bid/10 text-bid hover:bg-bid/20",
  // paused: amber like a dry shield, with a red edge: the rules do not fire at all, and one click says so
  paused: "border-ask bg-amber/10 text-amber hover:bg-amber/20",
};

const CHIP = "chip shrink-0 whitespace-nowrap normal-case tracking-normal";

/** The word "Shield" and its honest state. The same chip everywhere a form or a card prints the word. */
export function ShieldChip(props: { className?: string }) {
  const status = useShieldStatus();
  const [busy, setBusy] = useState(false);
  // taken in the press itself (a second press may arrive before a render has drawn `busy`): one press resumes the rules once
  const flying = useRef(false);
  if (typeof location !== "undefined" && parsePop(location.search) !== null) {
    const where = status.resume ? "Resume the rules in the desk's main window." : "Change it in Setup, Risk & Execution, Anti-Snipe Shield, in the desk's main window.";
    return (
      <span data-shield-chip={status.state} className={cx(CHIP, TONE[status.tone], props.className)} title={status.title.replace(status.resume ? SHIELD_RESUME_HINT : SHIELD_CLICK_HINT, where)}>
        {status.label}
      </span>
    );
  }
  if (status.resume) {
    const resume = () => {
      if (flying.current || busy) return;
      flying.current = true;
      setBusy(true);
      void resumeRules().finally(() => {
        flying.current = false;
        setBusy(false);
      });
    };
    return (
      <button type="button" data-shield-chip={status.state} aria-disabled={busy || undefined} className={cx(CHIP, "cursor-pointer", TONE[status.tone], busy && "opacity-60", props.className)} title={status.title} onClick={resume}>
        <span data-shield-label>{status.label}</span>
        <span aria-hidden> · </span>
        <span data-shield-resume className="font-bold text-ask underline decoration-ask/60 underline-offset-2">
          Resume
        </span>
      </button>
    );
  }
  return (
    <span
      role="link"
      tabIndex={0}
      data-shield-chip={status.state}
      className={cx(CHIP, "cursor-pointer", TONE[status.tone], props.className)}
      title={status.title}
      onClick={openSetup}
      onKeyDown={(event) => {
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        openSetup();
      }}
    >
      {status.label}
    </span>
  );
}
