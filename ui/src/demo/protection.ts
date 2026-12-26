// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// What the sandbox knows of an Auto-BE config before it arms one: the profit that fires it and what
// the core refuses in it, in the core's words (hl_engines::position_protector).

import type { ProtectConfig } from "../types";

/** The profit that fires an Auto-BE, in % of the entry: `trigger_pct`, or `trigger_bps` / 100; null for a config that waits for the first take-profit alone, and for a trail. */
export function breakevenTriggerPct(cfg: ProtectConfig): number | null {
  if (cfg.mode !== "auto_be") return null;
  const pct = cfg.trigger_pct ?? 0;
  if (pct !== 0) return pct;
  return cfg.trigger_bps != null ? cfg.trigger_bps / 100 : null;
}

/** What the core refuses in an Auto-BE config, in its words; null when the config passes. */
export function breakevenProblem(cfg: Extract<ProtectConfig, { mode: "auto_be" }>): string | null {
  const within = (value: number, min: number, max: number) => value >= min && value <= max;
  const pct = cfg.trigger_pct ?? 0;
  const bpsTrigger = cfg.trigger_bps ?? null;
  if (pct !== 0 && bpsTrigger !== null) return "set the breakeven trigger in percent or in bps, not both";
  if (pct !== 0 && !within(pct, 0.01, 100)) return "the breakeven trigger must be between 0.01 and 100%";
  if (pct === 0 && bpsTrigger !== null && !within(bpsTrigger, 1, 10_000)) return "the breakeven trigger must be between 1 and 10000 bps";
  if (pct === 0 && bpsTrigger === null && cfg.after_tp1 !== true) return "set the breakeven trigger (a profit in percent or bps), or after TP1";
  if (cfg.offset_bps != null && !within(cfg.offset_bps, 0, 500)) return "the breakeven offset must be between 0 and 500 bps";
  return null;
}
