// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The Tilt Guard block of Setup's Risk & Execution tab: the mode (Off, Soft, Hard), the limits that lock new entries
// (the day's loss in dollars and in percent, a losing streak with its cooldown, a size limit after a loss with its window),
// the hour the trading day starts, the day's figures as they stand, and a running lock with its countdown. The guard is the
// desk's (it follows the account's fills and refuses an entry); this block only sets it. The words, the ranges and the rule
// that a hard lock lets the settings be tightened and not loosened are in src/tilt.ts; the guard's own refusal is shown as
// the desk says it.

import { useEffect, useState } from "react";
import { cx } from "../format";
import { post } from "../store";
import { toast } from "../toast";
import {
  DEFAULT_TILT_CONFIG,
  HARD_WARNING,
  LIMIT_STARTS,
  TILT_HELP,
  TILT_MODES,
  blockedLine,
  clock,
  configOf,
  draftOf,
  draftProblem,
  draftProblems,
  hasLimits,
  hourInLocal,
  leftMs,
  lockedProblem,
  needsHardConfirm,
  revengeLine,
  runningLock,
  sameConfig,
  tiltSummary,
  withPreset,
  type TiltDraft,
} from "../tilt";
import { useTilt, useTiltNow } from "../tiltStore";
import type { TiltConfig, TiltMode } from "../types";
import { AdvancedFold, Block, Details, Line, Note, Switch } from "./setup/shared";
import { ConfirmDialog, ErrorLine, NumberInput } from "./ui";

/** One limit as a line: its switch (off is no limit), its name and a few words, and its value on the right. */
function Limit(props: { label: string; hint: string; on: boolean; onOn: (on: boolean) => void; value: string; onValue: (value: string) => void; suffix: string; error?: string; title: string; id: string; text?: boolean }) {
  return (
    <div data-tilt-limit={props.id}>
      <Line
        label={props.label}
        hint={props.hint}
        error={props.on ? props.error : undefined}
        lead={<Switch checked={props.on} onChange={props.onOn} label={props.label} title={props.title} />}
        control="w-[140px]"
      >
        <NumberInput value={props.value} onChange={props.onValue} suffix={props.suffix} invalid={props.on && !!props.error} text={props.text} dim={!props.on} title={`${props.label}: ${props.title}`} />
      </Line>
    </div>
  );
}

/** A setting without a switch (a cooldown, a window, the hour the day starts): its name and a few words, its value on the right. */
function Setting(props: { label: string; hint: string; error: string | null; title: string; value: string; onValue: (value: string) => void; suffix: string; step?: string; inputTitle: string; /** the limit it belongs to is off */ dim?: boolean }) {
  return (
    <div title={props.title}>
      <Line label={props.label} hint={props.hint} error={props.error} lead={<span className="inline-block w-8 shrink-0" aria-hidden />} control="w-[140px]">
        <NumberInput value={props.value} onChange={props.onValue} suffix={props.suffix} step={props.step} invalid={!!props.error} dim={props.dim} title={props.inputTitle} />
      </Line>
    </div>
  );
}

export function TiltGuardSettings() {
  const tilt = useTilt();
  const now = useTiltNow();
  const saved: TiltConfig = tilt?.config ?? DEFAULT_TILT_CONFIG;
  const key = JSON.stringify(saved);
  const [draft, setDraft] = useState<TiltDraft>(() => draftOf(saved));
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState<TiltConfig | null>(null);
  // what the desk has (a save, another window, a restart) is the new starting point
  useEffect(() => {
    setDraft(draftOf(saved));
    setError("");
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!tilt) {
    return (
      <Block id="tilt-guard" title="Tilt Guard" hint="Discipline limits: they lock new entries, never your exits.">
        <Note>Waiting for the desk… If this stays, the engine is older than this page: it has no Tilt Guard.</Note>
      </Block>
    );
  }

  const set = (patch: Partial<TiltDraft>) => {
    setDraft((d) => ({ ...d, ...patch }));
    setError("");
  };
  const next = configOf(draft);
  const problems = draftProblems(draft);
  const lock = runningLock(tilt, now);
  const locked = next ? lockedProblem(saved, lock, next, now) : null;
  const dirty = next === null || !sameConfig(next, saved);
  const bare = draft.mode !== "off" && next !== null && !hasLimits(next);
  const shown = error || locked || (dirty ? (draftProblem(draft) ?? "") : "");
  const hour = Number(draft.hour);
  const local = Number.isInteger(hour) && hour >= 0 && hour <= 23 ? hourInLocal(hour, -new Date().getTimezoneOffset()) : null;
  const summary = tiltSummary(tilt, now);
  const cap = revengeLine(tilt, now);
  const held = blockedLine(tilt);

  const save = async (config: TiltConfig) => {
    setBusy(true);
    setError("");
    try {
      await post("/api/tilt/config", config);
      toast(`Tilt Guard saved: ${config.mode === "off" ? "off" : config.mode}`, "ok");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const submit = () => {
    if (!next || locked) return;
    if (needsHardConfirm(saved, next)) setConfirming(next);
    else void save(next);
  };

  return (
    <Block
      id="tilt-guard"
      title="Tilt Guard"
      hint="Discipline limits: they lock new entries, never your exits."
      aside={
        <span className={cx("text-read font-medium", tilt.mode === "hard" ? "text-ask" : tilt.mode === "soft" ? "text-amber" : "text-fg-dim")} data-tilt-mode={tilt.mode}>
          {{ off: "Off", soft: "Soft", hard: "Hard" }[tilt.mode]}
          {tilt.paper ? " · Paper" : ""}
        </span>
      }
    >
      <div className="space-y-2.5" data-tilt-guard>
        <div className="grid grid-cols-3 gap-2" role="group" aria-label="Tilt Guard mode">
          {TILT_MODES.map((mode) => (
            <div key={mode.id} className="min-w-0">
              <button
                type="button"
                aria-pressed={draft.mode === mode.id}
                title={`Tilt Guard ${mode.label}: ${mode.line}`}
                className={cx("seg seg-solo seg-accent w-full border border-line-strong text-center", draft.mode === mode.id && "seg-on")}
                onClick={() => set({ mode: mode.id as TiltMode })}
                data-tilt-choice={mode.id}
              >
                {mode.label}
              </button>
              <Note className="mt-1.5 !text-read !leading-snug">{mode.line}</Note>
            </div>
          ))}
        </div>

        {lock && (
          <div className={cx("rounded-ctl border px-3 py-2.5", lock.enforced ? "border-ask/60 bg-ask/10" : "border-amber/50 bg-amber/10")} role="status" data-tilt-lock={lock.kind}>
            <div className="flex items-baseline gap-2">
              <span className={cx("num text-value font-bold", lock.enforced ? "text-ask" : "text-amber")} data-tilt-countdown>
                {lock.enforced ? "Locked" : "Soft lock"} {clock(leftMs(lock.until_ms, now))}
              </span>
              <span className="min-w-0 truncate text-read text-fg" title={lock.reason}>
                {lock.reason}
              </span>
            </div>
            <Note className="mt-1">
              {lock.enforced
                ? "New entries are refused until it ends. Closing, reduce-only orders, stops, CANCEL ALL and FLATTEN ALL are never refused. A hard lock cannot be lifted from the desk: the settings can only be tightened until it ends."
                : "Soft mode: nothing is refused, this shows what a hard guard would do. Closing is never held back."}
            </Note>
          </div>
        )}

        <div className="num text-read text-fg-strong" data-tilt-summary>
          {summary}
        </div>
        {cap && (
          <div data-tilt-cap>
            <Note className="!text-amber">{cap}</Note>
          </div>
        )}
        {held && <Note>{held}</Note>}

        {bare && (
          <div className="flex items-center gap-3 rounded-ctl border border-amber/50 bg-amber/10 px-3 py-2" role="status" data-tilt-bare>
            <Note className="min-w-0 flex-1 !text-amber">No limit is on: the guard is on and checks nothing.</Note>
            <button type="button" className="btn btn-strong shrink-0 px-3" onClick={() => set(withPreset(draft))} data-tilt-preset title="Daily loss 2% of the account, a 30 min pause after 3 losses in a row, no larger size for 30 min after a loss. Nothing is saved until you press Save">
              Use the usual limits
            </button>
          </div>
        )}
        <div className="divide-y divide-line border-y border-line">
          <Limit
            id="usd"
            label="Daily Max Loss $"
            hint="Locks new entries until the day ends"
            on={draft.usdOn}
            onOn={(on) => set({ usdOn: on, usd: draft.usd || LIMIT_STARTS.usd })}
            value={draft.usd}
            onValue={(usd) => set({ usd })}
            suffix="USD"
            error={problems.usd}
            title="The day's loss after fees, in dollars, at which new entries are locked until the trading day ends"
          />
          <Limit
            id="pct"
            label="Daily Max Loss %"
            hint="Of the account value at the day's start"
            on={draft.pctOn}
            onOn={(on) => set({ pctOn: on, pct: draft.pct || LIMIT_STARTS.pct })}
            value={draft.pct}
            onValue={(pct) => set({ pct })}
            suffix="%"
            error={problems.pct}
            title="The day's loss as a share of the account value at the day's start: with the dollar limit on too, the smaller of the two counts"
          />
          <Limit
            id="streak"
            label="Max Consecutive Losses"
            hint="Then the cooldown below"
            on={draft.streakOn}
            onOn={(on) => set({ streakOn: on, streak: draft.streak || LIMIT_STARTS.streak })}
            value={draft.streak}
            onValue={(streak) => set({ streak })}
            suffix="trades"
            error={problems.streak}
            title="This many losing trades in a row lock new entries for the cooldown; afterwards the count starts over"
          />
          <Setting label="Cooldown" hint="After a losing streak" error={problems.cooldownMin ?? null} title="How long a losing streak locks new entries" value={draft.cooldownMin} onValue={(cooldownMin) => set({ cooldownMin })} suffix="min" inputTitle="Cooldown after a losing streak, minutes" dim={!draft.streakOn} />
          <Limit
            id="mult"
            label="Revenge Size Multiplier Guard"
            hint="A larger entry after a loss is refused"
            on={draft.multOn}
            onOn={(on) => set({ multOn: on, mult: draft.mult || LIMIT_STARTS.multiplier })}
            value={draft.mult}
            onValue={(mult) => set({ mult })}
            suffix="x"
            error={problems.mult}
            title="After a losing trade an entry larger than this many times its size is refused: smaller entries pass. It is a size limit, not a lock"
          />
          <Setting label="Size limit window" hint="After a losing trade" error={problems.windowMin ?? null} title="How long the size limit holds after a losing trade" value={draft.windowMin} onValue={(windowMin) => set({ windowMin })} suffix="min" inputTitle="Size limit window after a losing trade, minutes" dim={!draft.multOn} />
          <Limit
            id="trades"
            label="Max Trades a Day"
            hint="Locks new entries until the day ends"
            on={draft.tradesOn}
            onOn={(on) => set({ tradesOn: on, trades: draft.trades || LIMIT_STARTS.trades })}
            value={draft.trades}
            onValue={(trades) => set({ trades })}
            suffix="trades"
            error={problems.trades}
            title="This many trades opened in a day lock new entries until it ends; the last one can be closed, not added to"
          />
          <Limit
            id="close"
            label="Closing Time"
            hint={draft.closePositions ? "FLATTEN ALL, then no new entries" : "CANCEL ALL, then no new entries"}
            on={draft.closeOn}
            onOn={(on) => set({ closeOn: on, close: draft.close || LIMIT_STARTS.close })}
            value={draft.close}
            onValue={(close) => set({ close })}
            suffix="UTC"
            text
            error={problems.close}
            title="At this minute of the day (UTC) a hard guard closes the desk for the day; a soft one only says so"
          />
          <Line label="Close positions too" hint="Off: only working orders are canceled, stops stay" lead={<Switch checked={draft.closePositions} onChange={(closePositions) => set({ closePositions })} label="Close positions too" title="What the closing time does: FLATTEN ALL, or only CANCEL ALL" />}>
            {null}
          </Line>
        </div>
        <AdvancedFold id="tilt-day">
          <div className="border-y border-line">
            <Setting label="Day starts at" hint={local ?? "UTC hour"} error={problems.hour ?? null} title="The hour (UTC) the trading day starts: the day's figures and a daily lock end with it" value={draft.hour} onValue={(hourText) => set({ hour: hourText })} suffix="UTC" step="1" inputTitle="Hour the trading day starts, UTC, 0 to 23" />
          </div>
        </AdvancedFold>

        <ErrorLine message={shown} />
        <div className="flex items-center gap-2">
          <button type="button" className="btn btn-strong px-4" disabled={busy || !dirty || next === null || locked !== null} onClick={submit} data-tilt-save title={locked ?? (dirty ? "Save the settings: the desk checks them and keeps them" : "Nothing changed")}>
            Save
          </button>
          {dirty && (
            <button type="button" className="btn btn-ghost" onClick={() => (setDraft(draftOf(saved)), setError(""))} disabled={busy}>
              Revert
            </button>
          )}
          <span className="min-w-0 flex-1 truncate text-right text-read text-fg-dim">{tilt.note ? `Settings file set aside: ${tilt.note}` : ""}</span>
        </div>

        <Details id="tilt-help" label="How it works" className="rounded-ctl border border-line bg-panel px-3 py-2">
          <div className="space-y-1.5" data-tilt-help>
            {TILT_HELP.map((line) => (
              <Note key={line}>{line}</Note>
            ))}
          </div>
        </Details>
      </div>
      {confirming && (
        <ConfirmDialog title="Turn on a hard Tilt Guard" confirmLabel="Turn on Hard" danger onClose={() => setConfirming(null)} onConfirm={() => save(confirming)}>
          <p>{HARD_WARNING}</p>
          <p className="mt-2 text-fg-dim">While a limit is reached new entries are refused: Smart Maker, Scaled, TWAP, Iceberg, Breakout, 1-click, market orders, pairs, a basket, a reverse. Closing and reduce-only orders go on.</p>
        </ConfirmDialog>
      )}
    </Block>
  );
}
