// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// One size for every tab of the ticket of the new desk (v1.3.1). A newcomer chose $100 on the first tab and found $3,000 on Ladder and $10,000 on
// TWAP: one curious press was an order a hundred times larger. On the desk of 1.2.3 every form keeps a size of its own, as before.

import { useLayoutEffect, useSyncExternalStore } from "react";
import { currentDesk, useDesk } from "../../deskShell";
import { formLike } from "../../formLike";
import { keepForm } from "../../kept";
import { getSnapshot, onSizesAnew, setMakerForm, useStore } from "../../store";
import { currentTrading } from "../../tradingDefaults";

/** The dollars of a form and what types them: the ticket's one size on the new desk, the form's own on Classic. */
export function useTicketUsd(own: string, setOwn: (usd: string) => void): [usd: string, setUsd: (usd: string) => void] {
  const lean = useDesk().shell === "modes";
  const shared = useStore((s) => s.makerForm.usd);
  return lean ? [shared, (usd) => setMakerForm({ usd })] : [own, setOwn];
}

/** Dollars as the size field keeps them; null when there is no figure to keep. */
export const dollarsText = (usd: number): string | null => (Number.isFinite(usd) && usd > 0 ? String(Math.round(usd * 100) / 100) : null);

/** A tab whose size is given another way than in dollars (coins, a risk): what it comes to, and how the tab goes back to dollars. */
interface OwnWay {
  /** the dollars on its button; 0: they cannot be told */
  usd: number;
  /** a risk that cannot be counted leaves the size of a new form behind, and not the dollars of before; coins have told theirs as they were typed */
  risk: boolean;
  toDollars: () => void;
}
const ways = new Map<string, OwnWay>();
/** the ticket's dollars at the moment such a tab was left */
const leftAt = new Map<string, { usd: string; toDollars: () => void }>();

/** The tab on the page says how its size is given: null while it is in dollars, the ticket's one size as it is. */
export function useOwnWay(tab: string, way: OwnWay | null): void {
  useLayoutEffect(() => {
    if (way) ways.set(tab, way);
    else ways.delete(tab);
  });
  useLayoutEffect(() => () => void ways.delete(tab), [tab]);
}

/**
 * The ticket goes from one tab to another with its size (23.12: 0.005 BTC typed at the Smart Maker, about $300, was $50,000 on Limit). A tab sized in
 * coins or by risk leaves the dollars that stood on its button; one that is come back to keeps its coins or its risk only while nobody has changed the
 * dollars since.
 */
export function carrySize(from: string, to: string): void {
  if (from === to) return;
  const way = ways.get(from);
  leftAt.delete(from);
  if (way) {
    const usd = dollarsText(way.usd) ?? (way.risk ? currentTrading().usd : getSnapshot().makerForm.usd);
    if (usd !== getSnapshot().makerForm.usd) setMakerForm({ usd });
    leftAt.set(from, { usd, toDollars: way.toDollars });
  }
  const back = leftAt.get(to);
  leftAt.delete(to);
  if (back && back.usd !== getSnapshot().makerForm.usd) back.toDollars();
}

/**
 * The coins typed at the Smart Maker, for a tab that sends coins as they are (Limit). By way of the dollars 0.005 BTC became 0.00499 at a price a
 * little higher. "" once the dollars were changed since, or the market: the dollars are the size then.
 */
export function coinsCarried(form: { sizing: string; usd: string; coins: string }): string {
  return form.sizing === "size" && Number(form.coins) > 0 && leftAt.get("maker")?.usd === form.usd ? form.coins : "";
}

/** Dollars typed on a tab that stood in coins: from here on they are the size, the same figure too. */
export function typeDollars(usd: string): void {
  const left = leftAt.get("maker");
  if (left) leftAt.set("maker", { ...left, usd: "typed since" });
  setMakerForm({ usd });
}

// A share of the account (25%, Max) is for one order. It went, the position was closed, and $94,867 still stood in the form under a live button: a second
// press bought with the whole account again. Once the order has gone the size is the one that stood before the share was pressed.
interface Size {
  usd: string;
  coins: string;
}
interface Share {
  before: Size;
  /** what the share came to (no dollars while its percent is being typed) */
  now: Size;
  on: boolean;
}
const NO_SHARE: Share = { before: { usd: "", coins: "" }, now: { usd: "", coins: "" }, on: false };
let share = NO_SHARE;
const shareHeard = new Set<() => void>();
function setShare(next: Partial<Share>) {
  share = { ...share, ...next };
  for (const one of shareHeard) one();
}
keepForm<Share>("form.share", { get: () => share, put: setShare, subscribe: (one) => shareHeard.add(one), valid: formLike(NO_SHARE), first: () => NO_SHARE });
onSizesAnew(() => setShare(NO_SHARE));

const sizeNow = (): Size => ({ usd: getSnapshot().makerForm.usd, coins: getSnapshot().makerForm.coins });

/** Runs what puts a share of the account into the form, and remembers the size it took the place of. */
export function sizeByShare(put: () => void): void {
  const before = sizeNow();
  put();
  const now = sizeNow();
  // one share after another, or a percent typed figure by figure: the size of before is the one a person had set
  if (now.usd !== before.usd || now.coins !== before.coins) setShare({ before: share.on && share.now.usd === before.usd ? share.before : before, now, on: true });
}

/** An order of the ticket has gone: a size that was a share of the account has served. One typed since stands. */
export function sizeServed(): void {
  const { before, now, on } = share;
  if (!on) return;
  setShare(NO_SHARE);
  const size = sizeNow();
  if (currentDesk().shell !== "modes" || size.usd !== now.usd) return;
  setMakerForm({ usd: before.usd, ...(size.coins === now.coins ? { coins: before.coins } : {}) });
}

// A share of the account (25%, Max) is counted by the core. Until it has answered the field says one size and the button another: the button waits.
let counting = 0;
const waiting = new Set<() => void>();
/** The ticket's size is being counted, until the returned function is called. */
export function sizeCounting(): () => void {
  let on = true;
  counting += 1;
  for (const one of waiting) one();
  return () => {
    if (!on) return;
    on = false;
    counting -= 1;
    for (const one of waiting) one();
  };
}
const hearCounting = (one: () => void) => {
  waiting.add(one);
  return () => void waiting.delete(one);
};
export const useSizeCounting = (): boolean => useSyncExternalStore(hearCounting, () => counting > 0);

/** The size as the ticket holds it, however it is given: an answer about a share is dropped when a person has changed it since. */
export function sizeAsSet(): string {
  const { sizing, usd, coins, risk, riskPct } = getSnapshot().makerForm;
  return JSON.stringify([sizing, usd, coins, risk, riskPct]);
}
