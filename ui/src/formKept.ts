// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The size a tab was trading with, kept through a reload of that tab (v1.3.1, LEDGER 99).
//
// The order form of a new desk page starts with the defaults saved in Setup (src/tradingDefaults.ts): $1,000 from the factory. A reload made
// a new page too: a person who had typed $100, pressed F5 and sent the next order sent $1,000, ten times what the same tab had been sending
// a moment before. Now a reload keeps the size: how it is given (Notional $, Size, Risk $, Risk %) and its four amounts. Nothing else of the
// form is kept: every price was typed for the market as it stood then, and the switches come from Setup.
//
// A size in coins is of a market: ten HYPE are not ten BTC. The market is kept beside it, and the coins come back only once the new page knows
// its ticket's market and it is that one (another window may have changed it meanwhile); dollars and risk hold for any market.
//
// Kept for the tab only (sessionStorage), and only across a reload: a page opened any other way (a new tab, a link, a new start of KERF, a
// duplicated tab) starts with the defaults and forgets what the tab had kept. No DOM and no React here: tests/form-kept.test.mjs.

/** Where the tab keeps the size. */
export const FORM_KEPT_KEY = "kerf.formSize";

const SIZINGS = ["usd", "size", "risk", "risk_pct"] as const;
type Sizing = (typeof SIZINGS)[number];

/** The fields of the form that say a size. */
export interface KeptSize {
  sizing: Sizing;
  usd: string;
  coins: string;
  risk: string;
  riskPct: string;
}

const AMOUNTS = ["usd", "coins", "risk", "riskPct"] as const;
/** An amount is the text of its field, as typed (the field reads it, here it is only carried): longer than this was not typed into one. */
const AMOUNT_MAX = 24;

export function sizeOf(form: KeptSize): KeptSize {
  return { sizing: form.sizing, usd: form.usd, coins: form.coins, risk: form.risk, riskPct: form.riskPct };
}

/** The kept size out of its text; null for anything that is not one, whole. */
export function readKept(text: string | null | undefined): KeptSize | null {
  if (!text) return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const kept = value as Record<string, unknown>;
  if (!SIZINGS.includes(kept.sizing as Sizing)) return null;
  for (const field of AMOUNTS) if (typeof kept[field] !== "string" || (kept[field] as string).length > AMOUNT_MAX) return null;
  return { sizing: kept.sizing as Sizing, usd: kept.usd as string, coins: kept.coins as string, risk: kept.risk as string, riskPct: kept.riskPct as string };
}

/** The market the kept coins were typed for; "" when it is not said. */
export function keptMarket(text: string | null | undefined): string {
  try {
    const market = (JSON.parse(text ?? "") as { market?: unknown } | null)?.market;
    return typeof market === "string" ? market : "";
  } catch {
    return "";
  }
}

/** What this module needs of the page. */
export interface KeptEnv {
  /** the tab's own storage; null where there is none */
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null;
  /** this load of the page is a reload of its tab */
  reloaded: boolean;
  get(): KeptSize;
  subscribe(listener: () => void): () => void;
  /** the market the ticket stands on; "" until the core has said it */
  market(): string;
  /** puts the coins back into the form, once the market is known to be theirs */
  putCoins(coins: string): void;
  /** the defaults of Setup have arrived: until then a form with no kept size is nobody's, and is not kept (not given: they have) */
  settled?(): boolean;
}

/**
 * Called once, when the page starts: gives the size the tab had before a reload (null: none, the defaults stand), and from then on keeps the
 * form's size for the next reload. The kept size is put into the form at once: the settings come from the core a moment later, and until
 * they came the form would stand at the factory's $1,000.
 */
export function startKeptSize(env: KeptEnv): KeptSize | null {
  const { storage } = env;
  if (!storage) return null;
  let kept: KeptSize | null = null;
  let coins = "";
  let coinsOf = "";
  try {
    if (env.reloaded) {
      const text = storage.getItem(FORM_KEPT_KEY);
      kept = readKept(text);
      if (kept) {
        coins = kept.coins;
        coinsOf = keptMarket(text);
        kept = { ...kept, coins: "" };
      }
    } else storage.removeItem(FORM_KEPT_KEY);
  } catch {
    return null;
  }
  let saved = "";
  env.subscribe(() => {
    const market = env.market();
    // with no market yet nothing is written: what was kept still waits for it
    if (market === "") return;
    if (coins !== "") {
      const back = coins;
      coins = "";
      if (market === coinsOf && env.get().coins === "") env.putCoins(back);
    }
    if (!kept && env.settled && !env.settled()) return;
    const now = JSON.stringify({ ...sizeOf(env.get()), market });
    if (now === saved) return;
    saved = now;
    try {
      storage.setItem(FORM_KEPT_KEY, now);
    } catch {
      // a browser that keeps nothing: the next reload starts with the defaults, as before
    }
  });
  return kept;
}

/** Whether this load of the page is a reload of its tab (F5, Ctrl+R, the browser's button). */
export function pageReloaded(): boolean {
  try {
    const [entry] = performance.getEntriesByType("navigation") as PerformanceNavigationTiming[];
    return entry?.type === "reload";
  } catch {
    return false;
  }
}

/** The tab's storage, or null where the browser gives none. */
export function tabStorage(): Storage | null {
  try {
    return typeof sessionStorage === "undefined" ? null : sessionStorage;
  } catch {
    return null;
  }
}
