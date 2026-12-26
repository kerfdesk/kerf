// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The sandbox's answers for the pieces of Setup that need a core: the VIP fee tier (`GET /api/fee-tier`), the referral code
// (`POST /api/referral/apply`) and the read-only market feeds switch (`GET` / `POST /api/reference-feeds`). Nothing here
// reads an account or contacts a venue: the account's numbers are made up (a believable one, in the Standard tier, not
// bound to any code) and the tests move them with `setAccount`; the switch really switches, in place. The words are the
// core's (the Stage A contract); the rule that prices the tier is src/feeTierRule.ts.

import { KERF_REFERRAL_CODE, KERF_REFERRAL_URL, makeFeeTierView, type FeeTierView } from "../feeTierRule.ts";
import { DEFAULT_FEED_HOSTS } from "../referenceFeedsText.ts";
import { savedDemoFeeds, setDemoFeeds } from "./chartLive.ts";

type Json = Record<string, unknown>;

export interface SetupHost {
  now(): number;
  /** the simulated account the desk is bound to, if any */
  bound(): string | null;
  /** the simulated desk is LIVE (the sandbox walks the steps and sends nothing) */
  live(): boolean;
  refuse(message: string, status?: number): never;
  /** the desk's hello changed (the feeds switch): the page is told */
  announce(): void;
}

export interface SimAccount {
  /** rolling 14-day volume, USD */
  vol14d: number;
  /** cumulative volume the referral program counts, USD */
  cum: number;
  /** the code the account is bound to, or null */
  referredBy: string | null;
  /** `setReferrer` is possible (null: whenever no code is bound) */
  canSet: boolean | null;
  /** the last read is old */
  stale: boolean;
}

export interface SimFeeds {
  enabled: boolean;
  source: "cli" | "config" | "off";
  /** the simulated core cannot start or stop the tasks in place: the choice waits for the next start */
  restartRequired: boolean;
}

const PAPER_REFUSAL = `switch to LIVE to bind the code; or open ${KERF_REFERRAL_URL}`;

export class SimSetup {
  private host: SetupHost;
  /** the account's numbers: a trader a little under the first tier, bound to no code */
  account: SimAccount = { vol14d: 3_400_000, cum: 12_800_000, referredBy: null, canSet: null, stale: false };
  feeds: SimFeeds = { enabled: false, source: "off", restartRequired: false };

  constructor(host: SetupHost) {
    this.host = host;
    // One switch for the page and for the chart's simulated quotes (./chartLive.ts): a new desk starts from what the
    // browser kept of the last visit (off the first time, and always off outside a browser).
    if (savedDemoFeeds()) this.feeds = { enabled: true, source: "config", restartRequired: false };
    setDemoFeeds(this.referenceOn());
  }

  /** Test hook: another account (a tier, a code, a stale read). */
  setAccount(patch: Partial<SimAccount>): void {
    this.account = { ...this.account, ...patch };
  }

  /** Test hook: the feeds as the command line left them, or a core that cannot apply the switch in place. */
  setFeeds(patch: Partial<SimFeeds>): void {
    this.feeds = { ...this.feeds, ...patch };
    setDemoFeeds(this.referenceOn());
  }

  /** The read-only feeds are on now (what the chart's ghost lines would ask). */
  referenceOn(): boolean {
    return this.feeds.enabled && !this.feeds.restartRequired;
  }

  /** The hosts the feeds may open while they are on (the hello's `zero_trust.reference_hosts`). */
  referenceHosts(): string[] {
    return this.referenceOn() ? [...DEFAULT_FEED_HOSTS] : [];
  }

  handles(method: string, path: string): boolean {
    if (method === "GET") return path === "/api/fee-tier" || path === "/api/reference-feeds";
    return path === "/api/referral/apply" || path === "/api/reference-feeds";
  }

  request(method: string, path: string, body: Json): unknown {
    if (path === "/api/fee-tier") return this.feeTier();
    if (path === "/api/referral/apply") return this.apply(body);
    if (method === "GET") return this.feedsView();
    return this.changeFeeds(body);
  }

  // ---- the fee tier ----

  /** `simulated: true` (v1.2.0): the volume and the tier of this answer are the sandbox's own made-up figures, not an account's. */
  feeTier(): FeeTierView & { simulated: true } {
    const bound = this.host.bound();
    return { ...makeFeeTierView({
      vol14d: this.account.vol14d,
      cum: this.account.cum,
      referredBy: this.account.referredBy,
      canSetReferrer: this.account.canSet ?? this.account.referredBy === null,
      source: bound ? "exchange" : "paper",
      updatedMs: this.host.now() - 20_000,
      stale: this.account.stale,
    }), simulated: true };
  }

  private apply(body: Json): FeeTierView {
    const code = typeof body.code === "string" ? body.code.trim() : "";
    if (code.toUpperCase() !== KERF_REFERRAL_CODE) this.host.refuse(`only the code ${KERF_REFERRAL_CODE} can be bound from here`);
    if (!this.host.bound()) this.host.refuse("no account is set: connect a wallet in Setup first");
    if (!this.host.live()) this.host.refuse(PAPER_REFUSAL);
    if (this.account.referredBy !== null) this.host.refuse(`Hyperliquid refused: this account is already bound to the code ${this.account.referredBy}`);
    this.account = { ...this.account, referredBy: KERF_REFERRAL_CODE, canSet: false };
    return this.feeTier();
  }

  // ---- the read-only feeds ----

  private feedsView(): Json {
    return { enabled: this.feeds.enabled, source: this.feeds.source, hosts: [...DEFAULT_FEED_HOSTS], restart_required: this.feeds.restartRequired };
  }

  private changeFeeds(body: Json): Json {
    const enabled = body.enabled === true;
    if (enabled && body.consent !== true) this.host.refuse("consent_required: turning the read-only market feeds on needs the user's consent");
    if (!enabled && this.feeds.source === "cli") this.host.refuse("the feeds were started with --allow-reference-feeds, and the command line wins: start KERF without the flag to turn them off", 409);
    if (this.feeds.source !== "cli") this.feeds = { ...this.feeds, enabled, source: enabled ? "config" : "off" };
    setDemoFeeds(this.referenceOn());
    this.host.announce();
    return this.feedsView();
  }
}
