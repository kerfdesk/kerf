// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// What the Automation pages say, as functions with no DOM (tests/v130-automation.test.mjs): the day's start, how many of a
// list fall in a span, and the sentences of the rule's detail card. Nothing here is a figure the desk does not have: a count comes from the
// fire log the core pushes (its last 100 fires) and says so.

import { deskClock, deskDate, deskMinute } from "../../deskTime.ts";
import { fmtSizeUsd } from "../../format.ts";
import { usdShort } from "../../rules.ts";
import type {
  Fire,
  Proposal,
  ProposalsFeed,
  ProposalStatus,
  RuleAction,
  RuleView,
} from "../../types";

/** The start of the desk's day (it begins at `startH` o'clock UTC) that holds `now`. */
export function dayStartMs(now: number, startH: number): number {
  const d = new Date(now);
  const start = Date.UTC(
    d.getUTCFullYear(),
    d.getUTCMonth(),
    d.getUTCDate(),
    startH,
  );
  return start > now ? start - 86_400_000 : start;
}

/** The fires of one rule since `since`, from the log the core keeps (the last 100 fires of every rule together). */
export function firesSince(
  log: readonly Fire[],
  ruleId: string,
  since: number,
): Fire[] {
  return log.filter((fire) => fire.rule_id === ruleId && fire.t_ms >= since);
}

/** When a rule last fired: the clock of today, "yesterday", the date before that, a dash for never. */
export function lastFiredText(
  ms: number | null | undefined,
  now: number,
  startH: number,
): string {
  if (ms === null || ms === undefined) return "–";
  const today = dayStartMs(now, startH);
  if (ms >= today) return deskClock(ms);
  if (ms >= today - 86_400_000) return "yesterday";
  return deskDate(ms);
}

/** Where a fire sits on the strip of the last 24 hours, 0 to 1 (a fire older than that is not on it). */
export function stripPosition(t_ms: number, now: number): number | null {
  const span = 86_400_000;
  const at = (t_ms - (now - span)) / span;
  return at >= 0 && at <= 1 ? at : null;
}

/** The left edge of the strip, said as the mockup does: "yesterday 14:00" (by the desk's clock, to the hour). */
export function stripStart(now: number): string {
  const from = now - 86_400_000;
  return `${deskDate(from) === deskDate(now) ? "today" : "yesterday"} ${deskMinute(from).slice(0, 2)}:00`;
}

/** The lines of what a rule does, for the THEN block of its card: an order is said with its method and its stop, an alert with its text. */
export function actionLines(action: RuleAction): string[] {
  switch (action.kind) {
    case "alert":
      return [action.text ? `alert: ${action.text}` : "alert: sound + notice"];
    case "smart_maker": {
      const lines = [
        `smart maker ${action.side} ${usdShort(action.usd)} · ${action.offset_ticks} ticks off the touch${action.reduce_only ? " · reduce-only" : ""}`,
      ];
      if (action.stop_pct != null)
        lines.push(
          `stop on exchange: −${action.stop_pct}% from the average entry`,
        );
      return lines;
    }
    case "close_position":
      return [
        `close ${Number((action.fraction * 100).toFixed(1))}% of the position · ${action.maker ? "as a maker" : "at market"}`,
      ];
    case "cancel_orders":
      return ["cancel this market's orders"];
    case "pause_rules":
      return ["pause every rule"];
    case "cancel_makers":
      return [
        `cancel resting maker orders: ${action.scope === "alts" ? "every market but the leader" : action.scope === "all" ? "every market" : "this market"}`,
      ];
    case "pause_smart_maker":
      return [`hold the Smart Maker for ${action.seconds} s`];
  }
}

/** An action that places an order is the one the THEN column colours; "buy" or "sell" says which side, null: not an order. */
export function orderSide(action: RuleAction): "buy" | "sell" | null {
  return action.kind === "smart_maker" ? action.side : null;
}

/** "4 of 32 rules" for the bar. */
export function rulesOfText(count: number, most: number): string {
  return `${count} of ${most} rules`;
}

/** Whether the rule has any action that places an order (so a cap on what it sends is in force). */
export function hasOrderAction(rule: Pick<RuleView, "actions">): boolean {
  return rule.actions.some(
    (action) =>
      action.kind === "smart_maker" || action.kind === "close_position",
  );
}

// ---- the Agent page

/** One line of "checked before it reached you": what the desk found and how it stands (ok: passed, warn: look at it, info: for your information). */
export interface ProposalCheck {
  tone: "ok" | "warn" | "info";
  text: string;
}

/**
 * What the desk can say of a waiting proposal from what it holds: the limits it met, the hour's use, the pause, the freshness of the market's data
 * and the double confirm. A check the desk does not make (a market allow-list, a price against the mark) is not on the list.
 */
export function proposalChecks(
  p: Pick<
    Proposal,
    | "coin"
    | "name"
    | "size_usd"
    | "method"
    | "needs_double_confirm"
    | "warnings"
    | "mode"
  >,
  feed: Pick<ProposalsFeed, "settings" | "used" | "bots_paused">,
  stale: boolean,
): ProposalCheck[] {
  const out: ProposalCheck[] = [];
  const s = feed.settings;
  const market = p.name || p.coin;
  if (s) {
    if (p.method === "chase_exit")
      out.push({
        tone: "info",
        text: "A close of a position is not held to the limit per proposal",
      });
    else if (s.max_usd_per_proposal > 0)
      out.push({
        tone: p.size_usd <= s.max_usd_per_proposal ? "ok" : "warn",
        text: `${fmtSizeUsd(p.size_usd)} is under your ${fmtSizeUsd(s.max_usd_per_proposal)} per proposal`,
      });
    else
      out.push({ tone: "info", text: "No limit per proposal, by your choice" });
    const used = feed.used?.hour_usd;
    if (used !== undefined) {
      if (s.max_usd_per_hour > 0)
        out.push({
          tone: used <= s.max_usd_per_hour ? "ok" : "warn",
          text: `${fmtSizeUsd(used)} of ${fmtSizeUsd(s.max_usd_per_hour)} used this hour`,
        });
      else
        out.push({
          tone: "info",
          text: `${fmtSizeUsd(used)} proposed this hour, no limit`,
        });
    }
    if (s.agent_bot !== null && s.agent_bot !== undefined)
      out.push({
        tone: "ok",
        text: `Within the limits of bot #${s.agent_bot}`,
      });
  }
  out.push(
    feed.bots_paused
      ? { tone: "warn", text: "Pause bots is on: nothing can be confirmed" }
      : { tone: "ok", text: "Pause bots is off" },
  );
  out.push(
    stale
      ? { tone: "warn", text: `Market data for ${market} is stale` }
      : { tone: "ok", text: `Market data for ${market} is live` },
  );
  if (p.needs_double_confirm)
    out.push({
      tone: "info",
      text: `Above ${fmtSizeUsd(s?.double_confirm_usd)}: confirming takes two presses`,
    });
  for (const warning of p.warnings ?? [])
    out.push({ tone: "warn", text: warning });
  out.push({
    tone: "info",
    text:
      p.mode === "live"
        ? "Live desk: a confirmed proposal is a real order"
        : "Paper desk: simulated fills, nothing reaches the exchange",
  });
  return out;
}

/** "≈ 0.0055" the quantity an order of `usd` is at `mid`, to two significant digits below 1 and two decimals above. */
export function quantityText(
  usd: number,
  mid: number | null | undefined,
): string | null {
  if (
    mid === null ||
    mid === undefined ||
    !Number.isFinite(mid) ||
    mid <= 0 ||
    !Number.isFinite(usd)
  )
    return null;
  const qty = usd / mid;
  return qty >= 100
    ? qty.toFixed(0)
    : qty >= 1
      ? qty.toFixed(2)
      : String(Number(qty.toPrecision(2)));
}

/** What the order puts at risk if its stop is hit, before fees and slippage: its size times the distance to the stop (null without both). */
export function riskUsd(
  p: Pick<Proposal, "size_usd" | "stop_px" | "mid_at_proposal" | "limit_px">,
): number | null {
  const entry = p.limit_px ?? p.mid_at_proposal;
  if (
    p.stop_px === null ||
    p.stop_px === undefined ||
    entry === null ||
    entry === undefined ||
    !(entry > 0) ||
    !(p.stop_px > 0)
  )
    return null;
  return (p.size_usd * Math.abs(entry - p.stop_px)) / entry;
}

/** The ink of an outcome (the word of a decided proposal): a confirmed one is lime, a refusal red, the rest quiet. */
export function outcomeWord(status: ProposalStatus): {
  word: string;
  tone: "ok" | "bad" | "quiet";
} {
  switch (status) {
    case "executed":
      return { word: "Confirmed", tone: "ok" };
    case "failed":
      return { word: "Refused", tone: "bad" };
    case "rejected":
      return { word: "Rejected", tone: "quiet" };
    case "expired":
      return { word: "Expired", tone: "quiet" };
    case "cancelled":
      return { word: "Cancelled", tone: "quiet" };
    default:
      return { word: "Waiting", tone: "quiet" };
  }
}

/** "9 this week: 7 confirmed, 1 rejected, 1 expired": the decided proposals of the last seven days in one phrase. */
export function earlierWeek(rows: readonly Pick<Proposal, "status" | "created_ms" | "decided_by">[], now: number): string {
  const week = rows.filter((p) => p.created_ms >= now - 7 * 86_400_000);
  if (week.length === 0) return rows.length === 0 ? "nothing decided yet" : `none this week, ${rows.length} before`;
  const auto = week.filter((p) => p.status === "executed" && p.decided_by === "auto_paper").length;
  const parts = (
    [
      ["executed", "confirmed"],
      ["rejected", "rejected"],
      ["expired", "expired"],
      ["failed", "refused"],
      ["cancelled", "cancelled"],
    ] as const
  ).flatMap(([status, word]) => {
    const count = week.filter((p) => p.status === status).length;
    return count > 0 ? [`${count} ${word}${status === "executed" && auto > 0 ? ` (${auto} by itself)` : ""}`] : [];
  });
  return `${week.length} this week${parts.length > 0 ? `: ${parts.join(", ")}` : ""}`;
}
