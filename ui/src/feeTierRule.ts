// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The KERF fee tier (Volume-Tiered VIP) as plain data and words: the view the core answers (`GET /api/fee-tier`), the
// constants of its rule, the tier a volume is in, the progress scale to $25M and $100M, the state of the referral code
// KERF, and the sentences the Setup card prints. The rule itself is the core's (hl-core `builder.rs`, the table of the
// Stage A contract); `effectiveBuilderF` here is its copy for the sandbox and for the tests that check the card against
// it - the page never decides a fee, it shows what the core read. No DOM, no React and no requests in here, so it is
// tested on its own (tests/fee-tier.test.mjs). src/feeTier.ts re-exports all of it next to the hook and the requests.

export const KERF_REFERRAL_CODE = "KERF";
export const KERF_REFERRAL_URL = "https://app.hyperliquid.xyz/join/KERF";
export const VIP_PRO_USD = 25_000_000;
export const VIP_DESK_USD = 100_000_000;
export const REFERRAL_CAP_USD = 1_000_000_000;
/** What the code takes off Hyperliquid's own fees and on how much volume, by Hyperliquid's documentation (docs/fees.md). */
export const REFERRAL_DISCOUNT_PCT = 4;
export const REFERRAL_DISCOUNT_USD = 25_000_000;

export type VipTier = "standard" | "pro" | "desk";

export interface FeeTierView {
  tier: VipTier;
  /** rolling 14-day volume of the account (sum of `dailyUserVlm`), USD; null before the first read */
  vol_14d_usd: number | null;
  /** cumulative volume the referral program counts (`referral.cumVlm`), USD; null before the first read */
  cum_vlm_usd: number | null;
  /** the account is bound to the referral code KERF */
  is_kerf_referral: boolean;
  /** the code the account is bound to, if any */
  referred_by: string | null;
  /** `setReferrer` is still possible for this account (no code bound yet) */
  can_set_referrer: boolean;
  /** `builder.f` of the next order on a standard market, tenths of a bp; null: no `builder` field (0.0 bps) */
  effective_f: number | null;
  /** the same on a HIP-3 growth-mode market */
  effective_f_growth: number | null;
  /** the two above in bps (0 when the field is absent) */
  effective_bps: number;
  effective_bps_growth: number;
  /** the referral program's $1B cap is reached: the 0.0 bps waiver no longer applies */
  cap_reached: boolean;
  /** when the core last read the account's numbers, ms; null: never (the Standard tier applies) */
  updated_ms: number | null;
  /** the last read failed or is older than its refresh interval */
  stale: boolean;
  /** "paper": no account bound or a paper session, the Standard tier is simulated */
  source: "exchange" | "paper";
  /** v1.2.0: the volume and the tier of this answer are the sandbox's made-up figures, not an account's (an older core sends none) */
  simulated?: boolean;
}

/** KERF's fee on a market, bps, for an estimate; the Standard tier while nothing is known. */
export function feeBpsFor(view: FeeTierView | null, growthMode: boolean): number {
  if (!view) return growthMode ? 0.2 : 0.5;
  return growthMode ? view.effective_bps_growth : view.effective_bps;
}

// ---- the rule (a copy of the core's, for the sandbox and the tests) ----

/** The tier a 14-day volume is in: exactly $25M is Pro, exactly $100M is Desk; an unknown volume is Standard. */
export function tierOf(vol14d: number | null): VipTier {
  if (vol14d === null || !Number.isFinite(vol14d)) return "standard";
  if (vol14d >= VIP_DESK_USD) return "desk";
  if (vol14d >= VIP_PRO_USD) return "pro";
  return "standard";
}

/** `builder.f` in tenths of a bp, or null for no `builder` field at all (the referral program only counts an order that has none). */
export function effectiveBuilderF(vol14d: number | null, isKerfReferral: boolean, cumVlm: number | null, growthMode: boolean): number | null {
  const tier = tierOf(vol14d);
  if (tier === "standard") return growthMode ? 2 : 5;
  const waived = isKerfReferral && (cumVlm ?? 0) < REFERRAL_CAP_USD;
  if (waived) return null;
  return tier === "pro" ? 2 : 1;
}

/** What the core answers for an account with these numbers: the same shape as `GET /api/fee-tier`. */
export function makeFeeTierView(input: { vol14d: number | null; cum: number | null; referredBy: string | null; canSetReferrer?: boolean; source?: "exchange" | "paper"; updatedMs?: number | null; stale?: boolean }): FeeTierView {
  const referredBy = input.referredBy;
  const isKerf = referredBy !== null && referredBy.toUpperCase() === KERF_REFERRAL_CODE;
  const standard = input.source === "paper";
  const vol = standard ? null : input.vol14d;
  const cum = standard ? null : input.cum;
  const f = effectiveBuilderF(vol, isKerf, cum, false);
  const fGrowth = effectiveBuilderF(vol, isKerf, cum, true);
  return {
    tier: tierOf(vol),
    vol_14d_usd: vol,
    cum_vlm_usd: cum,
    is_kerf_referral: isKerf,
    referred_by: referredBy,
    can_set_referrer: input.canSetReferrer ?? referredBy === null,
    effective_f: f,
    effective_f_growth: fGrowth,
    effective_bps: f === null ? 0 : f / 10,
    effective_bps_growth: fGrowth === null ? 0 : fGrowth / 10,
    cap_reached: isKerf && (cum ?? 0) >= REFERRAL_CAP_USD,
    updated_ms: standard ? null : (input.updatedMs ?? null),
    stale: input.stale ?? false,
    source: input.source ?? "exchange",
  };
}

// ---- words ----

export const TIER_NAMES: Record<VipTier, string> = { standard: "Standard", pro: "Pro VIP", desk: "Desk VIP" };

/** "$3.4M", "$25M", "$1.2B", "$850K", "$12": a volume in the fewest characters. */
export function fmtVolume(usd: number | null): string {
  if (usd === null || !Number.isFinite(usd)) return "-";
  const abs = Math.abs(usd);
  const trim = (value: number) => {
    const text = value.toFixed(value >= 100 ? 0 : value >= 10 ? 1 : 2);
    return text.includes(".") ? text.replace(/\.?0+$/, "") : text;
  };
  if (abs >= 1e9) return `$${trim(usd / 1e9)}B`;
  if (abs >= 1e6) return `$${trim(usd / 1e6)}M`;
  if (abs >= 1e3) return `$${trim(usd / 1e3)}K`;
  return `$${Math.round(usd)}`;
}

/** "0.5 bps", "0.0 bps": a rate with one digit, as the tiers have them. */
export function fmtBps(bps: number): string {
  return `${bps.toFixed(1)} bps`;
}

export interface Scale {
  /** how far along the bar the volume is, 0 to 100: the first half is $0 to $25M, the second $25M to $100M, so a small account's progress shows */
  pct: number;
  /** the ticks of the bar */
  marks: { at: number; label: string; tier: VipTier }[];
  /** the next tier and what is missing to it; null at Desk VIP */
  next: { tier: VipTier; need_usd: number } | null;
}

/** The progress scale to $25M and $100M for a 14-day volume (null: nothing is known, the bar is empty). */
export function scaleOf(vol14d: number | null): Scale {
  const vol = vol14d === null || !Number.isFinite(vol14d) ? 0 : Math.max(0, vol14d);
  const pct = vol >= VIP_DESK_USD ? 100 : vol >= VIP_PRO_USD ? 50 + ((vol - VIP_PRO_USD) / (VIP_DESK_USD - VIP_PRO_USD)) * 50 : (vol / VIP_PRO_USD) * 50;
  const next = vol >= VIP_DESK_USD ? null : vol >= VIP_PRO_USD ? { tier: "desk" as const, need_usd: VIP_DESK_USD - vol } : { tier: "pro" as const, need_usd: VIP_PRO_USD - vol };
  return {
    pct,
    marks: [
      { at: 50, label: fmtVolume(VIP_PRO_USD), tier: "pro" },
      { at: 100, label: fmtVolume(VIP_DESK_USD), tier: "desk" },
    ],
    next,
  };
}

/** Where the referral code KERF stands for the account. */
export type ReferralState = "bound" | "none" | "other" | "cap" | "paper";

export function referralState(view: FeeTierView): ReferralState {
  if (view.source === "paper") return "paper";
  if (view.is_kerf_referral) return view.cap_reached ? "cap" : "bound";
  if (view.referred_by) return "other";
  return "none";
}

/** The status of the code, in a word for a badge and in a sentence. */
export function referralWords(view: FeeTierView): { state: ReferralState; badge: string; text: string; good: boolean } {
  const state = referralState(view);
  switch (state) {
    case "bound":
      return { state, badge: "Bound", text: `The code ${KERF_REFERRAL_CODE} is bound to this account.`, good: true };
    case "cap":
      return { state, badge: "Cap reached", text: `The code ${KERF_REFERRAL_CODE} is bound, and the account has traded ${fmtVolume(REFERRAL_CAP_USD)} under it: KERF's fee waiver has ended, the rates of the other wallets apply.`, good: false };
    case "other":
      return { state, badge: "Another code", text: `This account is bound to another code (${view.referred_by}). Hyperliquid binds a code only once, so ${KERF_REFERRAL_CODE} cannot be added.`, good: false };
    case "paper":
      return { state, badge: "Not read", text: "No account is read in this session, so the Standard rates are shown. Connect an account and go live to bind the code.", good: false };
    default:
      return { state, badge: "Not bound", text: `The code ${KERF_REFERRAL_CODE} is not bound to this account yet.`, good: false };
  }
}

/** The one line of what KERF's fee is now. */
export function rateLine(view: FeeTierView): string {
  const now = fmtBps(view.effective_bps);
  if (view.effective_bps === view.effective_bps_growth) return view.effective_bps === 0 ? "KERF's fee is 0.0 bps on every market: it takes nothing." : `KERF's fee is ${now} on every market.`;
  return `KERF's fee is ${now}, and ${fmtBps(view.effective_bps_growth)} on HIP-3 growth-mode markets.`;
}

/** What the card says instead of a volume when the answer is the sandbox's: it has no account and no real volume. */
export const SIMULATED_VOLUME_LINE = "Simulated: the sandbox has no account and no real volume. On a real desk this card shows your 14-day volume and tier.";

/** What the volume says: the tier, and what it takes to reach the next one. A simulated answer has no volume to speak of. */
export function volumeLine(view: FeeTierView): string {
  if (view.simulated === true) return SIMULATED_VOLUME_LINE;
  if (view.vol_14d_usd === null) return "The 14-day volume is not read yet: the Standard rates apply.";
  const scale = scaleOf(view.vol_14d_usd);
  const head = `${fmtVolume(view.vol_14d_usd)} traded in the last 14 days`;
  if (!scale.next) return `${head}: the top tier.`;
  return `${head}; ${fmtVolume(scale.next.need_usd)} more reaches ${TIER_NAMES[scale.next.tier]}.`;
}

/** The rules of the fee in human words (the table of the contract), as lines for the card's explanation. */
export const RULE_LINES: readonly string[] = [
  "KERF's fee is taken only on a Passive TWAP and on an order your bot asks KERF to fill, and only when it fills as a maker. Your other orders pay KERF $0.",
  `Under ${fmtVolume(VIP_PRO_USD)} of volume in 14 days, such an order pays KERF 0.5 bps (0.2 bps on HIP-3 growth-mode markets).`,
  `From ${fmtVolume(VIP_PRO_USD)}, a wallet bound to the code ${KERF_REFERRAL_CODE} pays KERF nothing until it has traded ${fmtVolume(REFERRAL_CAP_USD)} in total; any other wallet pays 0.2 bps.`,
  `From ${fmtVolume(VIP_DESK_USD)}, other wallets pay 0.1 bps; a wallet bound to ${KERF_REFERRAL_CODE} still pays nothing.`,
  "KERF's fee is separate from Hyperliquid's own fees, which the exchange charges as usual.",
];

/** The note next to the link: what the code gives on Hyperliquid itself. */
export const REFERRAL_PERK = `The code also takes ${REFERRAL_DISCOUNT_PCT}% off Hyperliquid's own fee on your first ${fmtVolume(REFERRAL_DISCOUNT_USD)}.`;
