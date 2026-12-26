// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The Anti-Snipe Shield on the sandbox's simulated core (v1.2.0, CONTRACTS.md C1 to C3): ONE pure function, `shieldView`, of what the
// simulated core knows (the feeds switch, the rule book, the pause, the leader feeds), and the simulated leader feeds themselves
// (`SimLeaders`: the host each one is connected to, the time its quotes are judged by, the fallback stream, a feed that is down).
// `state.shield` and `rules.shield` are the same object, made here; the leaders of `rules.leaders.feeds[]` carry the same fields.
// No DOM, erasable TypeScript only (no parameter properties).

import type { Rule, RuleAction, RuleTrigger, ShieldLeader, ShieldView } from "../types";
import { FEEDS } from "./refMove.ts";

export type LeaderVenue = (typeof FEEDS)[number];

/** How a simulated leader feed is connected: the futures stream, the spot twin after a refusal, or not at all. */
export type LeaderMode = "direct" | "fallback" | "down";

/** The venues' names as the core's feeds list sends them. */
export const VENUE_NAMES: Record<LeaderVenue, string> = { binance: "Binance", coinbase: "Coinbase", bybit: "Bybit", okx: "OKX" };

/** The host each venue's leader reads while it is connected the normal way. */
const HOSTS: Record<LeaderVenue, string> = { binance: "fstream.binance.com", coinbase: "ws-feed.exchange.coinbase.com", bybit: "stream.bybit.com", okx: "ws.okx.com" };

export const FALLBACK_HOST = "stream.binance.com";
export const FALLBACK_REASON = "fstream.binance.com answered HTTP 451: reading stream.binance.com (spot) by local arrival time, 250 ms stutter guard";
// the core's own form of a dropped feed: the reason, then when it tries again
export const DOWN_REASON = "disconnected - retrying in 5 s";

/** The leader of a venue and a coin in one mode, with its line ready to print. */
export function leaderOf(venue: LeaderVenue, coin: string, mode: LeaderMode): ShieldLeader {
  const name = VENUE_NAMES[venue];
  if (mode === "down") {
    return { venue: name, coin, state: "down", host: null, time: null, fallback: false, reason: DOWN_REASON, line: `Leader ${coin}: ${name} · down - ${DOWN_REASON}` };
  }
  if (mode === "fallback" && venue === "binance") {
    return { venue: name, coin, state: "live", host: FALLBACK_HOST, time: "local", fallback: true, reason: FALLBACK_REASON, line: `Leader ${coin} fallback: ${FALLBACK_HOST} · local time · live` };
  }
  const host = HOSTS[venue];
  // only the Binance futures stream carries the venue's own event time (field E); every other quote is judged by its arrival
  const time = venue === "binance" ? "event" : "local";
  return { venue: name, coin, state: "live", host, time, fallback: false, reason: null, line: `Leader ${coin}: ${host} · ${time === "event" ? "event time E" : "local time"} · live` };
}

/** The simulated leader feeds: every one is connected the normal way until a test says otherwise. */
export class SimLeaders {
  /** `venue|coin` for one feed, `venue|*` for every feed of a venue */
  private modes = new Map<string, LeaderMode>();

  /** The venue as the feeds know it, from any spelling of its name; null when there is no such feed. */
  static venueOf(name: unknown): LeaderVenue | null {
    const wanted = typeof name === "string" ? name.trim().toLowerCase() : "";
    return FEEDS.find((feed) => feed === wanted) ?? null;
  }

  /** Test hook: how a leader is connected. Without a coin the mode is the venue's, for every coin it reads. */
  set(venue: LeaderVenue, coin: string | undefined, mode: LeaderMode): void {
    if (mode === "fallback" && venue !== "binance") throw new Error(`only a Binance leader has a fallback stream (the spot twin of its futures stream): ${VENUE_NAMES[venue]} has none`);
    if (coin === undefined) {
      for (const key of [...this.modes.keys()]) if (key.startsWith(`${venue}|`)) this.modes.delete(key);
      if (mode !== "direct") this.modes.set(`${venue}|*`, mode);
      return;
    }
    this.modes.set(`${venue}|${coin}`, mode);
  }

  modeOf(venue: LeaderVenue, coin: string): LeaderMode {
    return this.modes.get(`${venue}|${coin}`) ?? this.modes.get(`${venue}|*`) ?? "direct";
  }

  leader(venue: LeaderVenue, coin: string): ShieldLeader {
    return leaderOf(venue, coin, this.modeOf(venue, coin));
  }
}

const TOUCHING: readonly RuleAction["kind"][] = ["smart_maker", "close_position", "cancel_orders", "cancel_makers", "pause_smart_maker"];

/** An action that touches the exchange: on a live desk a rule that is not armed for live only alerts instead of doing it. */
export function touchesExchange(actions: readonly RuleAction[]): boolean {
  return actions.some((action) => TOUCHING.includes(action.kind));
}

/** An Anti-Snipe rule: a leading-market trigger and an action that cancels the makers or holds the Smart Maker. */
export function isAntiSnipeRule(rule: Pick<Rule, "triggers" | "actions">): boolean {
  return rule.triggers.some((trigger) => trigger.kind === "reference_move") && rule.actions.some((action) => action.kind === "cancel_makers" || action.kind === "pause_smart_maker");
}

/** The venues a leading-market trigger reads: the one it names, or all of them for `any`. */
export function venuesOf(trigger: Extract<RuleTrigger, { kind: "reference_move" }>): LeaderVenue[] {
  return FEEDS.filter((feed) => trigger.venue === "any" || trigger.venue === feed);
}

export interface ShieldInput {
  /** the read-only market feeds are on */
  feedsOn: boolean;
  paused: boolean;
  /** what paused the rule book: "CANCEL ALL", "FLATTEN ALL", "the person", "rule <name>"; null while it is not paused */
  pausedBy: string | null;
  /** the desk trades for real: the words of DRY differ on a paper desk, where the rules do act */
  deskLive: boolean;
  /** the whole rule book */
  rules: readonly Pick<Rule, "enabled" | "live" | "triggers" | "actions">[];
  leader: (venue: LeaderVenue, coin: string) => ShieldLeader;
}

const LABELS = { no_feeds: "Shield BOOK ONLY", off: "Shield OFF", paused: "Shield PAUSED", dry: "Shield DRY (alerts only)", on: "Shield ON" } as const;

// the sentences are the core's, word for word (crates/hl-engines/src/shield.rs): a test of the page that passes on the
// sandbox must pass on a real desk
const WHAT_IT_DOES = "When a leader moves fast, the desk cancels its resting makers and holds the Smart Maker for a few seconds; stops and positions are never touched.";

/** The sentence of a leader read from the fallback stream. */
function fallbackWords(leader: ShieldLeader): string {
  const name = `${leader.venue} ${leader.coin}`;
  // the leader's own reason already names the stream, the clock and the guard
  if (leader.reason) return `${name} runs on the fallback stream (${leader.reason}), without the venue's event time E: the rules still fire, a little later`;
  return `${name} is read from ${leader.host ?? "the spot stream"} by local arrival time with a 250 ms stutter guard, without the venue's event time E: the rules still fire, a little later`;
}

/** The Anti-Snipe Shield as the core judges it: the first state that holds wins (no feeds, off, paused, dry, degraded, on). */
export function shieldView(input: ShieldInput): ShieldView {
  const snipe = input.rules.filter((rule) => rule.enabled && isAntiSnipeRule(rule));
  const rulesOn = snipe.length;
  const rulesArmed = snipe.filter((rule) => rule.live).length;
  // the leader feeds the enabled Anti-Snipe rules read: one per venue and coin, in the order of the feeds
  const keys = new Map<string, { venue: LeaderVenue; coin: string }>();
  for (const rule of snipe) {
    for (const trigger of rule.triggers) {
      if (trigger.kind !== "reference_move") continue;
      for (const venue of venuesOf(trigger)) keys.set(`${venue}|${trigger.coin}`, { venue, coin: trigger.coin });
    }
  }
  const leaders = input.feedsOn
    ? [...keys.values()].sort((a, b) => FEEDS.indexOf(a.venue) - FEEDS.indexOf(b.venue) || (a.coin < b.coin ? -1 : a.coin > b.coin ? 1 : 0)).map((key) => input.leader(key.venue, key.coin))
    : [];
  // what is wrong with the feeds, the worst first: a leader that is not live, then a fallback. A trigger that names one
  // venue needs that leader; one that reads any venue is blind only when none of them is live, and degraded only when
  // every live one is the fallback stream. The first found is the one said.
  let down: string | null = null;
  let fallback: string | null = null;
  for (const rule of snipe) {
    for (const trigger of rule.triggers) {
      if (trigger.kind !== "reference_move") continue;
      const read = venuesOf(trigger).map((venue) => input.leader(venue, trigger.coin));
      if (trigger.venue === "any") {
        const live = read.filter((leader) => leader.state === "live");
        if (live.length === 0) down ??= `no venue quotes ${trigger.coin} now: a rule that reads it cannot fire`;
        else if (live.every((leader) => leader.fallback)) fallback ??= fallbackWords(live[0]);
        continue;
      }
      const only = read[0];
      if (only.state !== "live") down ??= `${only.venue} ${trigger.coin} is ${only.state}${only.reason ? ` (${only.reason})` : ""}: a rule that reads it cannot fire`;
      else if (only.fallback) fallback ??= fallbackWords(only);
    }
  }
  // who paused and what is degraded are said only by the state they explain, as the core does
  const make = (state: ShieldView["state"], label: string, reason: string, pausedBy: string | null = null, degraded: ShieldView["degraded"] = null): ShieldView => ({ state, label, reason, rules_on: rulesOn, rules_armed: rulesArmed, paused_by: pausedBy, degraded, leaders });
  if (!input.feedsOn) return make("no_feeds", LABELS.no_feeds, "Anti-Snipe Shield: the book only. Its rules read the public quotes of the leading venues, and the read-only market feeds are off, so no rule can fire.");
  if (rulesOn === 0) return make("off", LABELS.off, "Anti-Snipe Shield: the feeds are on, but no Anti-Snipe rule is switched on.");
  if (input.paused) {
    const who = input.pausedBy ?? "the desk";
    return make("paused", LABELS.paused, `Anti-Snipe Shield: PAUSED by ${who} - the rules do not fire. Click to resume.`, who);
  }
  if (rulesArmed === 0) {
    return make(
      "dry",
      LABELS.dry,
      input.deskLive
        ? 'Anti-Snipe Shield: watching, but no rule is armed for a live desk: on this live desk the rules only alert what they would have done. Switch on "Armed for a live desk".'
        : 'Anti-Snipe Shield: watching and acting on this paper desk, but no rule is armed for a live desk: there the rules would only alert. Switch on "Armed for a live desk".',
    );
  }
  if (down !== null) return make("degraded", "Shield DEGRADED (feed down)", `Anti-Snipe Shield: degraded. ${down}.`, null, "feed_down");
  if (fallback !== null) return make("degraded", "Shield DEGRADED (fallback)", `Anti-Snipe Shield: degraded. ${fallback}.`, null, "fallback");
  const armed = rulesArmed === rulesOn ? "on and armed for live" : `on, ${rulesArmed} of ${rulesOn} rules armed for live`;
  return make("on", LABELS.on, `Anti-Snipe Shield: ${armed}. ${WHAT_IT_DOES}`);
}
