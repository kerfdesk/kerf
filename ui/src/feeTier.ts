// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The account's KERF fee tier (Volume-Tiered VIP): what the core read from Hyperliquid (`referral`, `userFees`) and the
// builder fee it attaches to the next order. The rule itself is the core's (hl-core `builder.rs`); the page only shows it.
// The view, the constants and the words are in ./feeTierRule.ts (pure, tested on its own) and re-exported from here.
//
// `GET /api/fee-tier` answers a FeeTierView; `POST /api/referral/apply` binds the referral code KERF (`setReferrer`).

import { useEffect, useState } from "react";
import { get, post } from "./store";
import { KERF_REFERRAL_CODE, type FeeTierView } from "./feeTierRule";

export * from "./feeTierRule";

export function fetchFeeTier(): Promise<FeeTierView> {
  return get<FeeTierView>("/api/fee-tier");
}

let last: FeeTierView | null = null;
const listeners = new Set<() => void>();

function keep(view: FeeTierView): FeeTierView {
  last = view;
  for (const listener of [...listeners]) listener();
  return view;
}

/** Binds the referral code KERF to the active account (`setReferrer`); the answer is the tier read again. */
export function applyReferralCode(): Promise<FeeTierView> {
  return post<FeeTierView>("/api/referral/apply", { code: KERF_REFERRAL_CODE }).then(keep);
}

/** Reads the tier again now (every card that shows it draws the new numbers). */
export function refreshFeeTier(): Promise<FeeTierView | null> {
  return fetchFeeTier().then(keep, () => null);
}

/** The last tier the page read (null before the first answer). */
export function feeTierNow(): FeeTierView | null {
  return last;
}

/** The fee tier, read at mount and every `everyMs` (it changes with the 14-day volume, slowly). */
export function useFeeTier(everyMs = 60_000): FeeTierView | null {
  const [view, setView] = useState<FeeTierView | null>(last);
  useEffect(() => {
    let alive = true;
    const sync = () => alive && setView(last);
    listeners.add(sync);
    void refreshFeeTier();
    const timer = setInterval(() => void refreshFeeTier(), everyMs);
    return () => {
      alive = false;
      listeners.delete(sync);
      clearInterval(timer);
    };
  }, [everyMs]);
  return view;
}
