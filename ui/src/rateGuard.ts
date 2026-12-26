// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// What the header says about the exchange's limits and the desk's two safety states, worked out apart from React so it
// is tested on its own (tests/rate-guard.test.mjs).
//
// Hyperliquid limits two different things, and they are shown apart: the WALLET's quota (`userRateLimit`: one request
// per dollar traded, spent per action - a batch of n orders costs n) and the IP address's weight per minute (HTTP 429,
// which on a shared VPS address can be another tenant's traffic). A part of the wallet's quota is kept back for
// CANCEL ALL, FLATTEN ALL and Anti-Snipe: when the budget is down to that reserve, re-quotes and new entries stop.

import { plainWords } from "./plainWords.ts";
import type { FeedWatchdogView, PanicView, RateGuard } from "./types.ts";

export type ChipTone = "plain" | "warn" | "alarm";

export interface ChipView {
  label: string;
  /** for the most crowded header */
  short: string;
  tone: ChipTone;
  title: string;
  /** a warning: shown at every width (a chip that only counts actions gives way first) */
  warning: boolean;
}

const count = (n: number) => n.toLocaleString("en-US");

/** The IP address's REST weight of the last minute and what most of it went to; "" when the core does not say (an older one, the sandbox). */
function ipWeightLine(ip: NonNullable<RateGuard["ip_429"]>): string {
  if (ip.weight_60s == null) return "";
  const top = (ip.by_kind ?? [])
    .slice(0, 3)
    .map((k) => `${k.kind} ${count(k.weight)}`)
    .join(", ");
  return ` REST weight ${count(ip.weight_60s)} of ${count(ip.weight_cap ?? 1200)} in the last minute${top ? ` (most of it: ${top})` : ""}.`;
}

/** The rate guard's chip: which of the two limits is biting, or the count of actions sent. */
export function rateChip(guard: RateGuard, fmtCompact: (n: number) => string = count): ChipView {
  const secs = Math.max(1, Math.ceil(guard.backoff_ms_left / 1000));
  const quota = guard.wallet_quota;
  const ip = guard.ip_429;
  const reserve = guard.reserve ?? quota?.reserve ?? null;
  let label = `act ${fmtCompact(guard.sent)}`;
  let short = label;
  let tone: ChipTone = "plain";
  let why = "Within limits.";
  if (guard.state === "backoff") {
    label = `IP 429 · wait ${secs}s`;
    short = `429 ${secs}s`;
    tone = "alarm";
    why = `Network / IP limit: Hyperliquid answered HTTP 429 to this IP address. Re-quotes and new entries wait ${secs} s, doubling on every repeat up to 60 s; cancels, stops, hedges and reduce-only exits still go out. On a shared VPS address the limit can be used up by another tenant.`;
  } else if (guard.state === "budget-exhausted") {
    label = "quota out";
    short = "out";
    tone = "alarm";
    why = "Wallet quota (userRateLimit): the address is out of requests (it earns 1 per 1 USDC traded). Bots are paused: no re-quote, no new entry. Cancels go out at once, exits one every 10 s.";
  } else if (guard.state === "budget-reserve") {
    label = "quota: reserve";
    short = "reserve";
    tone = "alarm";
    why = `Wallet quota (userRateLimit): the budget is down to the panic reserve${reserve != null ? ` (${count(reserve)} actions)` : ""}, kept for CANCEL ALL, FLATTEN ALL and Anti-Snipe. Smart Maker, ladders and the copier are paused until trading volume earns more; cancels, stops and exits still go out.`;
  } else if (guard.state === "budget-low") {
    label = "quota low";
    short = "low";
    tone = "warn";
    why = "Wallet quota (userRateLimit): the budget is running low. Smart Maker, ladders and the copier are slowed to one action every 5 s so the panic reserve stays whole.";
  } else if (ip?.level === "warned") {
    label = `IP 429 x${ip.hits}`;
    short = "429";
    tone = "warn";
    why = "Network / IP limit: a read of market or account data was answered HTTP 429 in the last minute. Orders are not held. On a shared VPS address this is usually another tenant's traffic.";
  } else if (guard.state === "burst") {
    label = "rate: slowing";
    short = "slow";
    tone = "warn";
    why = "More than 30 optional requests in a burst: they are spaced out (4 per second) so the account never hits the exchange limit.";
  }
  const actions = guard.actions ?? guard.sent;
  const parts = [
    `Rate guard - ${count(guard.sent)} requests (${count(actions)} actions: a batch counts each of its orders) sent this session, ${count(guard.denied)} held back locally.`,
    quota
      ? `Wallet quota: ${quota.left != null ? `${count(quota.left)} left` : "not read yet"}${quota.cap != null && quota.used != null ? ` (${count(quota.used)} of ${count(quota.cap)} used)` : ""}, ${count(quota.reserve)} kept for the kill switch, ${count(quota.hits)} refusal${quota.hits === 1 ? "" : "s"}.`
      : guard.budget_left != null
        ? `Address budget left: ${count(guard.budget_left)} requests.`
        : "",
    ip ? `Network / IP: ${count(ip.on_orders)} HTTP 429 on orders, ${count(ip.on_reads)} on reads.${ipWeightLine(ip)}` : `${count(guard.rate_limited)} rate-limit answer${guard.rate_limited === 1 ? "" : "s"} from Hyperliquid.`,
    why,
  ];
  return { label, short, tone, title: parts.filter(Boolean).join(" "), warning: tone !== "plain" };
}

/** STALE_FEED: the market data connection was open and silent; null while there is nothing to say. */
export function staleFeedChip(watchdog: FeedWatchdogView | null | undefined): ChipView | null {
  if (!watchdog || watchdog.state !== "STALE_FEED") return null;
  const waiting = watchdog.waiting_for ?? [];
  const secs = Math.max(1, Math.round((watchdog.held_ms ?? 0) / 1000));
  const what = waiting.length > 0 ? waiting.join(" and ") : "the account";
  return {
    label: "Stale feed",
    short: "Stale",
    tone: "alarm",
    warning: true,
    title: `Prices paused for ${secs} s and KERF reconnected. Your bots and tools wait until ${what} ${waiting.length > 1 ? "have" : "has"} been read again. Canceling and closing still work. Code: STALE_FEED.`,
  };
}

/** The check of CANCEL ALL / FLATTEN ALL against the exchange; null when there is nothing to show. */
export function killCheckChip(panic: PanicView | null | undefined, now: number): ChipView | null {
  const verify = panic?.verify;
  if (!verify) return null;
  const what = plainWords(verify.reason || panic?.last || "Cancel all");
  const again = `${verify.canceled} order${verify.canceled === 1 ? "" : "s"}`;
  if (verify.state === "checking" || verify.state === "retrying") {
    return {
      label: verify.state === "retrying" ? `${what}: sweeping` : `${what}: verifying`,
      short: "verify",
      tone: "warn",
      warning: true,
      title: `${what} was sent. The desk is asking the exchange what is left (open orders over REST)${verify.canceled > 0 ? ` and has canceled ${again} that survived it` : ""}.`,
    };
  }
  if (verify.state === "leftovers" || verify.state === "unverified") {
    return {
      label: verify.state === "leftovers" ? `${what}: ${verify.left ?? "?"} left` : `${what}: unverified`,
      short: "Check",
      tone: "alarm",
      warning: true,
      title:
        verify.state === "leftovers"
          ? `${what}: ${verify.left ?? "some"} order(s) are still on the exchange after ${verify.rounds} looks. Cancel them by hand.`
          : `${what}: the exchange could not be asked what is left. Check the open orders.`,
    };
  }
  // clean: nothing to warn about - the execution log has the line, the header stays as it was
  void now;
  return null;
}
