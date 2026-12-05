// The one place for every link, metric and fee constant on the page.
// This file has no imports on purpose: tests/calc.test.mjs loads it with plain Node.

export const GITHUB_REPO_URL = "https://github.com/kerfdesk/kerf";
export const RELEASES_URL = `${GITHUB_REPO_URL}/releases/latest`;
/** owner/name, as `gh attestation verify --repo` wants it. */
export const GITHUB_REPO_SLUG = GITHUB_REPO_URL.replace("https://github.com/", "");
export const VERSION = "v1.2.1";
/** The interactive sandbox: the terminal's interface on a simulated market, a page of this site. */
export const DEMO_PATH = "/demo";

/** A link to a file of the repository on the main branch. */
export const repoFile = (path: string): string => `${GITHUB_REPO_URL}/blob/main/${path}`;
/** A link to a folder of the repository on the main branch. */
export const repoDir = (path: string): string => `${GITHUB_REPO_URL}/tree/main/${path}`;

// Shown in the quick start: what was run for this release, and where that stops.
// Testnet, and the mainnet run with real funds of 2026-11-27 (README, "What is and is not verified").
export const RELEASE_STATUS = `Status: ${VERSION}. The engines of 1.0.0 were verified by a live run on Hyperliquid Testnet: kerf verify-builder saw 23 of 23 fills with the exact builder fee; batchModify was verified to keep the builder code; a real updateLeverage and the Exchange SL (place, resize, move) were verified on the exchange. Every engine also runs end to end in paper mode on live mainnet data. Spot was traded live on testnet (maker buys with the fee taken in the token, sells, the journal matching the exchange). On 2026-11-27 the release binary ran with real funds on Hyperliquid Mainnet (a small account, every step through the UI): Smart Maker in Strict Zero-Overfill mode, an Exchange SL dragged on the chart, 1-click, CANCEL ALL, FLATTEN ALL and a Spot-Perp Cash & Carry on HYPE/USDC with both legs open, from Open carry to Unwind; all fills in the journal and the CSV exports matched the exchange to the cent. On 2026-12-04 the binary of v1.2.0 was driven through its own page on Mainnet: 12 complete $12 HYPE round trips (Smart Maker in; Chase Exit, Chase + IOC and FLATTEN ALL out), with the 24 fills matching the exchange. The execution core is unchanged in ${VERSION}. What ${VERSION} added (the Connect Wallet wizard, FLATTEN ALL waiting for a dex it has not read, Refresh markets, the notification modes) was tested on a local mock exchange, in the browser sandbox and in a paper desk on mainnet data, and has placed no real order. Parts of 1.1.0 have not been run with real orders either: the fee tiers and the referral waiver, copy trading across accounts, the headless desk's intents, Crash Mode on a real crash, and the L2 Replay Lab's queue model against real fills.`;

// Measured with `kerf bench` (three runs on a quiet machine, the median, v1.1.0); the fuzz total is that of v1.1.0 too.
// The microsecond figures are the engine's own overhead, on top of the network and never instead of
// it: they are shown only in the technical benchmarks line (Capabilities.tsx), not as a headline.
// The four lines marked FINAL, and the version in the line above, come from the last build of
// the release. Every place on the page that shows them reads them from here.
export const METRICS = {
  signP50Us: 36,
  signP99Us: 48,
  makerDecisionP50Us: 0.8,
  bookToBatchModifyP50Us: 37,
  shieldOverheadUs: 0.12,
  shieldRetreatP50Us: 1.3,
  // The core test cancel_all_is_handled_before_a_flood_of_book_updates (crates/kerf/src/core_crash_tests.rs):
  // this many book updates are queued, CANCEL ALL is sent behind them, and the test requires the
  // answer in under crashCancelAllMs while the flood is still being worked off.
  crashFloodUpdates: 40_000,
  crashCancelAllMs: 50,
  binarySizeMib: 10.3, // FINAL: binarySizeBytes / 2^20, one decimal
  binarySizeBytes: 10_843_136, // FINAL: kerf.exe of v1.2.1
  rustTests: 2012, // FINAL: the release workspace of v1.2.1
  fuzzSteps: "37M+", // FINAL
  fuzzBudgetOverruns: 0,
  fuzzPanics: 0,
  telemetry: 0,
  marketsScanned: "350+",
  maxSplitDeployers: 3,
} as const;

export type MarketMix = "growth" | "mixed" | "standard";

export interface MarketRates {
  /** Exchange taker fee, base tier, bps of notional. */
  takerBps: number;
  /** Exchange maker fee, base tier, bps of notional. */
  makerBps: number;
  /** KERF builder fee, bps of notional. */
  kerfBuilderBps: number;
  /** Quoted spread the calculator assumes for this market type, bps. An assumption, not a measurement. */
  assumedSpreadBps: number;
}

// Base-tier exchange fees from docs/api-spec.md, section 1.4, and the README fee table.
const GROWTH: MarketRates = { takerBps: 0.9, makerBps: 0.3, kerfBuilderBps: 0.2, assumedSpreadBps: 1.0 };
const STANDARD: MarketRates = { takerBps: 4.5, makerBps: 1.5, kerfBuilderBps: 0.5, assumedSpreadBps: 0.2 };
// "Mixed" is half the volume on each of the two.
const half = (a: number, b: number): number => Math.round(((a + b) / 2) * 1000) / 1000;
const MIXED: MarketRates = {
  takerBps: half(GROWTH.takerBps, STANDARD.takerBps),
  makerBps: half(GROWTH.makerBps, STANDARD.makerBps),
  kerfBuilderBps: half(GROWTH.kerfBuilderBps, STANDARD.kerfBuilderBps),
  assumedSpreadBps: half(GROWTH.assumedSpreadBps, STANDARD.assumedSpreadBps),
};

export const FEES = {
  markets: { growth: GROWTH, mixed: MIXED, standard: STANDARD } as Record<MarketMix, MarketRates>,
  /** HIP-3 without growth mode (for the notes only; the calculator does not model it). */
  hip3NoGrowth: { takerBps: 9.0, makerBps: 3.0 },
  /**
   * Share of the assumed quoted spread credited per shifted dollar: the half a taker pays to cross.
   * The other half, which a resting order may earn, is not credited.
   */
  SPREAD_CREDIT_FRACTION: 0.5,
  /** The builder-fee cap the user approves, enforced by the exchange. */
  builderCapPct: "0.005%",
  builderCapBps: 0.5,
  /** Typical builder fees of third-party terminals. The owner's figure, not verified by us. */
  thirdPartyRangeBps: [1.0, 2.1] as const,
  /** The single rate the calculator uses for "Typical Third-Party Terminal". */
  thirdPartyBuilderBps: 1.5,
  subscriptionUsd: 0,
} as const;

/**
 * KERF's builder fee by the account's 14-day volume on Hyperliquid (Volume-Tiered VIP), as
 * crates/hl-core/src/builder.rs has it and the README's "Fees" states it. The calculator models the Standard tier only.
 */
export const VIP = {
  referralCode: "KERF",
  referralUrl: "https://app.hyperliquid.xyz/join/KERF",
  tiers: [
    { id: "standard", name: "Standard", volume: "below $25M", fee: "0.5 bps (0.2 bps on HIP-3 growth-mode markets)" },
    { id: "pro", name: "Pro", volume: "$25M to below $100M", fee: "0.2 bps on every market" },
    { id: "desk", name: "Desk", volume: "$100M and more", fee: "0.1 bps on every market" },
    { id: "referral", name: "Pro or Desk, joined through KERF's referral code", volume: "as above", fee: "0.0 bps" },
  ],
} as const;

// Calculator inputs.
export const CALC = {
  volumeMinUsd: 100_000,
  volumeMaxUsd: 250_000_000,
  volumeSliderSteps: 200,
  volumePresetsUsd: [1_000_000, 5_000_000, 25_000_000, 100_000_000] as const,
  defaultVolumeUsd: 5_000_000,
  defaultShiftPct: 70,
  defaultMarketMix: "growth" as MarketMix,
} as const;
