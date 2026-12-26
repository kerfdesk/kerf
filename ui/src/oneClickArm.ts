// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// 1-click trading was unlocked by one press, with no word of the size a click then sends: $100 of its own, beside a form that said $1,000 (v1.3.1, a
// newcomer's walk). The first time in Paper and the first time in Live it asks, with that size, and again once the size has been changed. Every way to
// unlock it comes through here: the switch at the book, the one in Setup, its key and the command palette.

import { createCell, readPref, writePref } from "./prefs";
import { getSnapshot, post } from "./store";

/** The dollars of a 1-click order, as its field keeps them. */
export const ONE_CLICK_USD_KEY = "kerf.oneClickUsd";
export const oneClickUsd = (): number => Number(readPref(ONE_CLICK_USD_KEY, "100"));

/** The size that was agreed to, for each mode: `{"paper":100}`. */
const AGREED_KEY = "kerf.oneClickAgreed";
const agreed = (): Record<string, unknown> => {
  try {
    const kept: unknown = JSON.parse(readPref(AGREED_KEY, "{}"));
    return typeof kept === "object" && kept !== null ? (kept as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};
const modeNow = (): string => (getSnapshot().hello?.exec_mode === "live" ? "live" : "paper");

interface Ask {
  usd: number;
  mode: string;
  done: (on: boolean) => void;
}
export const asking = createCell<Ask | null>(null);

const arm = (on: boolean) => post("/api/oneclick/arm", { on });

/** The person has agreed: it is on, and this size is not asked about again in this mode. */
export async function agree(ask: Ask): Promise<void> {
  await arm(true);
  writePref(AGREED_KEY, JSON.stringify({ ...agreed(), [ask.mode]: ask.usd }));
  ask.done(true);
}

/** Unlocks or locks 1-click trading; resolves with what it is now: a person who does not agree leaves it locked. */
export function armOneClick(on: boolean): Promise<boolean> {
  const [usd, mode] = [oneClickUsd(), modeNow()];
  // with no size a click sends nothing, and there is none to agree to
  if (!on || !(usd > 0) || agreed()[mode] === usd) return arm(on).then(() => on);
  asking.get()?.done(false);
  return new Promise((done) => asking.set({ usd, mode, done }));
}
