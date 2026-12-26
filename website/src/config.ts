// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The one place for every link, metric and fee constant on the page.
// This file has no imports on purpose: tests/calc.test.mjs loads it with plain Node.

export const GITHUB_REPO_URL = "https://github.com/kerfdesk/kerf";
export const RELEASES_URL = `${GITHUB_REPO_URL}/releases/latest`;
/** The documentation as one PDF and as the same pages in Markdown: files of every release (scripts/docs-bundle.mjs), their names never change. */
export const DOCS_FILES = {
  pdf: `${RELEASES_URL}/download/kerf-docs.pdf`,
  zip: `${RELEASES_URL}/download/kerf-docs.zip`,
} as const;
/** owner/name, as `gh attestation verify --repo` wants it. */
export const GITHUB_REPO_SLUG = GITHUB_REPO_URL.replace("https://github.com/", "");
export const VERSION = "v1.3.0";
/** The interactive sandbox: the terminal's interface on a simulated market, a page of this site. */
export const DEMO_PATH = "/demo";
/** The film about KERF, for the first button on a phone, where there is nothing to download. No button while it is empty. */
export const FILM_URL: string = "";
/** The files of this version, as .github/workflows/release.yml names them. */
const asset = (name: string): string => `${GITHUB_REPO_URL}/releases/download/${VERSION}/kerf-${VERSION}-${name}`;
export const ASSETS = { windows: asset("windows-x64.zip"), macos: asset("macos-arm64.tar.gz"), linux: asset("linux-x64.tar.gz") } as const;

/** The report of VirusTotal on the files of this version, under the three download buttons. No line while it is empty. */
export const VIRUSTOTAL_URL: string = "https://www.virustotal.com/gui/file/e715de54c58aab087c9a7060b9df899ee8d7be4fbafa94a3843f5f9bb2b7ce7d";

/** A link to a file of the repository on the main branch. */
export const repoFile = (path: string): string => `${GITHUB_REPO_URL}/blob/main/${path}`;
/** A link to a folder of the repository on the main branch. */
export const repoDir = (path: string): string => `${GITHUB_REPO_URL}/tree/main/${path}`;

// Shown in the quick start: what this release is. It is written for one version and names it itself (no ${VERSION}),
// so a new version has to rewrite it (tests/demo.test.mjs). What was and was not run with real orders: docs/verification.md, "What is and is not verified".
export const RELEASE_STATUS = "v1.3.0 had its gateway for bots checked with real orders on Hyperliquid mainnet on 2026-12-18, on a build made before the release candidate. A CCXT quoter and Freqtrade, with their code unchanged (the address and the settings of kerf.json), first passed their checklists in the sandbox (an hour of Paper and an hour of Replay with Chaos: 429s, lost and slow answers), then traded through KERF at about $12 an order under their tokens' limits: 71 orders (two of them the desk's own closing orders at the stop), 11 fills, and the account was left flat. Orders that pay KERF nothing go out with its code at a fee of 0, and the exchange refused none of them. An AI agent, or a strategy started in Propose mode, can still only propose an order, and nothing is sent until you confirm it on the desk. The changelog has the record.";

// Measured with `kerf bench` (three runs on a quiet machine, the median, v1.1.0); the fuzz total is that of v1.1.0 too.
// The microsecond figures are the engine's own overhead, on top of the network and never instead of
// it: they are shown only in the technical benchmarks line (Capabilities.tsx), not as a headline.
// The lines marked FINAL, and the version in the line above, come from the last build of
// the release. Every place on the page that shows them reads them from here.
export const METRICS = {
  signP50Us: 36,
  signP99Us: 48,
  makerDecisionP50Us: 0.8,
  bookToBatchModifyP50Us: 37,
  shieldOverheadUs: 0.12,
  shieldRetreatP50Us: 1.3,
  // The core test cancel_all_is_handled_before_a_flood_of_book_updates (crates/kerf/src/core_crash_tests.rs):
  // this many book updates are queued, Cancel all is sent behind them, and the test requires the
  // answer in under crashCancelAllMs while the flood is still being worked off.
  crashFloodUpdates: 40_000,
  crashCancelAllMs: 50,
  // The binary's size is not stated here. It is entered from the artifacts release.yml publishes, never from a local
  // build: binarySizeBytes (the file's bytes) and binarySizeMib (bytes / 2^20, one decimal; tests/calc.test.mjs).
  rustTests: 3412, // FINAL: the gate of v1.3.0 on 2026-12-25 (a debug build on Linux)
  fuzzSteps: "37M+", // v1.1.0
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
}

// Base-tier exchange fees from docs/api-spec.md, section 1.4, and the fee table of docs/fees.md.
const GROWTH: MarketRates = { takerBps: 0.9, makerBps: 0.3, kerfBuilderBps: 0.2 };
const STANDARD: MarketRates = { takerBps: 4.5, makerBps: 1.5, kerfBuilderBps: 0.5 };
// "Mixed" is half the volume on each of the two.
const half = (a: number, b: number): number => Math.round(((a + b) / 2) * 1000) / 1000;
const MIXED: MarketRates = {
  takerBps: half(GROWTH.takerBps, STANDARD.takerBps),
  makerBps: half(GROWTH.makerBps, STANDARD.makerBps),
  kerfBuilderBps: half(GROWTH.kerfBuilderBps, STANDARD.kerfBuilderBps),
};

export const FEES = {
  markets: { growth: GROWTH, mixed: MIXED, standard: STANDARD } as Record<MarketMix, MarketRates>,
  /** HIP-3 without growth mode (for the notes only; the calculator does not model it). */
  hip3NoGrowth: { takerBps: 9.0, makerBps: 3.0 },
  /** The builder-fee cap the user approves, enforced by the exchange. */
  builderCapPct: "0.005%",
  builderCapBps: 0.5,
  subscriptionUsd: 0,
} as const;

/**
 * KERF's builder fee by the account's 14-day volume on Hyperliquid (Volume-Tiered VIP), as
 * crates/hl-core/src/builder.rs has it and docs/fees.md, "Fees", states it. The calculator models the Standard tier only.
 */
export const VIP = {
  referralCode: "KERF",
  referralUrl: "https://app.hyperliquid.xyz/join/KERF",
  /** what the code takes off Hyperliquid's own fee, and up to which volume (docs/fees.md) */
  referralOffPct: 4,
  referralUntil: "$25M",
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
} as const;
