// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

import { useEffect, useRef, useState } from "react";
import { placementOfTask } from "../placement";
import { PlacementBadge } from "./PlacementBadge";
import { nameOf } from "../carry";
import { cx, fmtBps, fmtCompact, fmtPct, fmtPx, rounded } from "../format";
import { post, useStore } from "../store";
import type { Guard, GuardCoin, GuardConfig, GuardProfile, GuardWeekend } from "../types";
import { inForceText } from "../weekend";
import { MarketPulse } from "./MarketPulse";
import { ActionButton, Disclosure, Empty, EmptyState, ErrorLine, EventFeed, Field, NumberInput, PriceInput, Toggle } from "./ui";
import { WeekendCountdown, WeekendSchedule } from "./WeekendSchedule";

const STATUS_TONE: Record<GuardCoin["status"], string> = {
  warmup: "border-line text-fg-dim",
  ok: "border-ink-600 text-fg-strong",
  warn: "border-amber/60 text-amber",
  tripped: "border-ask bg-ask/15 text-ask",
};

function Gauge(props: { label: string; value: number | null; display: string; warn?: number; trip: number; detail?: string }) {
  const value = props.value ?? 0;
  const scale = props.trip * 1.6;
  const ratio = Math.max(0, Math.min(1, Math.abs(value) / scale));
  const tone = props.value == null ? "bg-fg-faint" : Math.abs(value) >= props.trip ? "bg-ask" : props.warn != null && Math.abs(value) >= props.warn ? "bg-amber" : "bg-fg-dim";
  const text = props.value == null ? "text-fg-faint" : Math.abs(value) >= props.trip ? "text-ask" : props.warn != null && Math.abs(value) >= props.warn ? "text-amber" : "text-fg";
  return (
    <div>
      <div className="flex items-baseline justify-between">
        <span className="label">{props.label}</span>
        <span className={cx("num text-value font-semibold", text)}>{props.display}</span>
      </div>
      <div className="relative mt-1 h-1.5 bg-ink-900">
        <div className={cx("absolute inset-y-0 left-0 transition-all duration-300", tone)} style={{ width: `${ratio * 100}%` }} />
        {props.warn != null && <div className="absolute inset-y-[-2px] w-px bg-amber/70" style={{ left: `${(props.warn / scale) * 100}%` }} />}
        <div className="absolute inset-y-[-2px] w-px bg-ask" style={{ left: `${(props.trip / scale) * 100}%` }} />
      </div>
      {props.detail && <div className="num mt-0.5 text-read text-fg-faint">{props.detail}</div>}
    </div>
  );
}

function OracleStop(props: { coin: GuardCoin; name: string }) {
  const { coin } = props;
  const [price, setPrice] = useState("");
  const [error, setError] = useState("");
  const position = Number(coin.position);
  const stop = coin.oracle_stop;
  return (
    <div className="border-t border-line px-3 py-2">
      <div className="flex items-center gap-2">
        <span className="label shrink-0">Oracle-anchored stop</span>
        <PlacementBadge info={placementOfTask("guard-stop")} />
        {stop ? (
          <span className="num text-read text-amber">
            armed @ {fmtPx(stop.stop_px)} for the {stop.is_long ? "long" : "short"} {stop.manual ? "(yours)" : "(protective mode)"}
          </span>
        ) : (
          <span className="text-read text-fg-faint">{position === 0 ? "Needs an open position on this market" : "Not armed"}</span>
        )}
        <span className="flex-1" />
        <div className="w-28">
          <PriceInput id={`stop-${coin.coin}`} coin={coin.coin} label={`${props.name} oracle stop`} value={price} onChange={setPrice} placeholder={coin.sensors.oracle_px ? fmtPx(coin.sensors.oracle_px) : "price"} />
        </div>
        <ActionButton disabled={position === 0 || !(Number(price) > 0)} onError={setError} onClick={() => post("/api/guard/oracle-stop", { coin: coin.coin, stop_px: Number(price) })}>
          Arm
        </ActionButton>
        {stop && (
          <ActionButton className="btn-ghost" onError={setError} onClick={() => post("/api/guard/oracle-stop", { coin: coin.coin, stop_px: null })}>
            Clear
          </ActionButton>
        )}
      </div>
      <div className="mt-0.5 text-read text-fg-faint">Fires only when the oracle price crosses the level, so a one-print squeeze of the last price in a thin weekend book cannot trigger it.</div>
      <ErrorLine message={error} />
    </div>
  );
}

/** Cross-Deployer Oracle Guard reading: this deployer's oracle against the median of the others. */
function PeerOracleLine(props: { coin: GuardCoin; config: GuardConfig }) {
  const s = props.coin.sensors;
  const { config } = props;
  if (s.peers === 0 && !config.cross_deployer) return null;
  const dev = s.peer_oracle_dev_pct;
  const tripped = config.cross_deployer && dev != null && Math.abs(dev) >= config.cross_deployer_trip_pct;
  const near = config.cross_deployer && dev != null && Math.abs(dev) >= config.cross_deployer_trip_pct * 0.6;
  return (
    <div
      className="num flex flex-wrap items-baseline gap-x-2 border-t border-line px-3 py-1.5 text-read text-fg-dim"
      title="Cross-Deployer Oracle Guard: one deployer's oracle failing shows up as it moving away from the other deployers of the same asset. Listings quoted in another unit (unit mismatch) are never compared."
    >
      <span className="label">Deployer oracle</span>
      {s.peers === 0 ? (
        <span className="text-fg-dim">No other deployer lists this asset with fresh data</span>
      ) : !s.peer_units_ok ? (
        <span className="text-fg-dim">Other deployers quote another unit, so they are not compared</span>
      ) : (
        <>
          <span className={tripped ? "font-bold text-ask" : near ? "text-amber" : "text-fg"}>{fmtPct(dev, 2)}</span>
          <span>
            vs median {fmtPx(s.peer_oracle_median)} of {s.peers} other deployer{s.peers === 1 ? "" : "s"}
          </span>
        </>
      )}
      <span className="ml-auto text-fg-dim">{config.cross_deployer ? `Trips at +-${config.cross_deployer_trip_pct}%` : "Check off in this profile"}</span>
    </div>
  );
}

/** A 65 % depth drop reads "-65%" (typographic minus), a gain "+20%", under half a percent "+0%". */
function depthChange(dropPct: number): string {
  const drop = rounded(dropPct, 0);
  return `${drop > 0 ? "−" : "+"}${Math.abs(drop).toFixed(0)}%`;
}

function CoinCard(props: { coin: GuardCoin; config: GuardConfig }) {
  const { coin, config } = props;
  const s = coin.sensors;
  const [error, setError] = useState("");
  // the core lets a spot pair be watched too: HYPE/USDC, not @107
  const name = useStore((st) => nameOf(coin.coin, st.marketByCoin));
  const spreadLimit = s.spread_median_bps != null ? Math.max(s.spread_median_bps * config.spread_mult, config.spread_min_bps) : config.spread_min_bps;
  return (
    <div className={cx("panel", coin.status === "tripped" && "border-ask")}>
      <div className="flex items-center gap-2 border-b border-line px-3 py-2">
        <span className="min-w-0 truncate text-value font-bold text-fg" title={name !== coin.coin ? coin.coin : undefined}>
          {name}
        </span>
        <span className={cx("chip", STATUS_TONE[coin.status])}>
          {coin.status === "tripped" && <span className="h-1.5 w-1.5 bg-ask pulse" />}
          {coin.status === "warmup" ? `warm-up ${s.samples}/${config.min_samples}` : coin.status}
        </span>
        {coin.reduce_only && <span className="chip border-ask/60 text-ask">reduce-only</span>}
        <span className="flex-1" />
        {Number(coin.position) !== 0 && <span className="num text-read text-fg-dim">position {coin.position}</span>}
        <ActionButton className="btn-ghost" onError={setError} onClick={() => post("/api/guard/drill", { coin: coin.coin })} title="Raise a test alert (does not touch orders)">
          Drill
        </ActionButton>
        <ActionButton className="btn-ghost" onError={setError} onClick={() => post("/api/guard/watch", { coin: coin.coin, on: false })}>
          Unwatch
        </ActionButton>
      </div>
      <div className="grid grid-cols-3 gap-4 p-3">
        <Gauge
          label="Mark vs oracle"
          value={s.oracle_div_pct}
          display={s.oracle_div_pct != null ? fmtPct(s.oracle_div_pct, 3) : "-"}
          warn={config.oracle_warn_pct}
          trip={config.oracle_trip_pct}
          detail={`mark ${fmtPx(s.mark_px)} · oracle ${fmtPx(s.oracle_px)}`}
        />
        <Gauge
          label={`Depth +-${config.depth_window_pct}% vs median`}
          value={s.depth_drop_pct != null ? Math.max(0, s.depth_drop_pct) : null}
          display={s.depth_drop_pct != null ? depthChange(s.depth_drop_pct) : "-"}
          trip={config.depth_drop_pct}
          detail={`$${fmtCompact(s.depth_usd)} now · $${fmtCompact(s.depth_median_usd)} median`}
        />
        <Gauge
          label="Bid-ask spread"
          value={s.spread_bps}
          display={s.spread_bps != null ? fmtBps(s.spread_bps, 2) : "one-sided"}
          trip={spreadLimit}
          detail={`median ${fmtBps(s.spread_median_bps, 2)} · trips at ${fmtBps(spreadLimit, 1)}`}
        />
      </div>
      <PeerOracleLine coin={coin} config={config} />
      {coin.reasons.length > 0 && <div className="border-t border-ask/40 bg-ask/10 px-3 py-1.5 text-read text-ask">{coin.reasons.join(" · ")}</div>}
      <OracleStop coin={coin} name={name} />
      {error && (
        <div className="px-3 pb-2">
          <ErrorLine message={error} />
        </div>
      )}
    </div>
  );
}

// the form's custom thresholds as typed text (never a re-formatted number)
type ThresholdKey =
  | "oracle_warn_pct"
  | "oracle_trip_pct"
  | "depth_window_pct"
  | "depth_drop_pct"
  | "spread_mult"
  | "spread_min_bps"
  | "oracle_stop_pct"
  | "recover_ms"
  | "cross_deployer_trip_pct";

type ThresholdText = Record<ThresholdKey, string>;

const THRESHOLD_LABEL: Record<ThresholdKey, string> = {
  oracle_warn_pct: "Oracle warn",
  oracle_trip_pct: "Oracle trip",
  depth_window_pct: "Depth window",
  depth_drop_pct: "Depth drop",
  spread_mult: "Spread x median",
  spread_min_bps: "Spread floor",
  oracle_stop_pct: "Auto-stop dist.",
  recover_ms: "Recovery",
  cross_deployer_trip_pct: "Deployer oracle",
};

const THRESHOLD_KEYS = Object.keys(THRESHOLD_LABEL) as ThresholdKey[];

function thresholdText(config: GuardConfig): ThresholdText {
  return Object.fromEntries(THRESHOLD_KEYS.map((key) => [key, String(config[key])])) as ThresholdText;
}

/** The longest recovery the form accepts: one day (the engine keeps milliseconds as an integer). */
const MAX_RECOVER_MS = 86_400_000;

/**
 * The typed thresholds as numbers, plus why any of them would be refused: empty, non-finite or
 * non-positive values (a 0 % trip would trip every watched market at once), a warning that does
 * not come before the trip, a recovery time that is not whole milliseconds or is over a day. The
 * deployer-oracle threshold only counts while that check is on (otherwise the one in force stays).
 */
function parseThresholds(text: ThresholdText, crossDeployer: boolean): { values: Partial<Record<ThresholdKey, number>>; problems: Partial<Record<ThresholdKey, string>> } {
  const values: Partial<Record<ThresholdKey, number>> = {};
  const problems: Partial<Record<ThresholdKey, string>> = {};
  for (const key of THRESHOLD_KEYS) {
    if (key === "cross_deployer_trip_pct" && !crossDeployer) continue;
    const raw = text[key].trim();
    const value = Number(raw);
    if (raw === "") problems[key] = "enter a value";
    else if (!Number.isFinite(value)) problems[key] = "not a number";
    else if (!(value > 0)) problems[key] = "must be above 0";
    else if (key === "recover_ms" && !Number.isInteger(value)) problems[key] = "whole milliseconds";
    else if (key === "recover_ms" && value > MAX_RECOVER_MS) problems[key] = "at most a day (86400000 ms)";
    else values[key] = value;
  }
  if (values.oracle_warn_pct != null && values.oracle_trip_pct != null && values.oracle_warn_pct >= values.oracle_trip_pct) {
    problems.oracle_warn_pct = "must be below Oracle trip";
    delete values.oracle_warn_pct;
  }
  return { values, problems };
}

type SwitchKey = "auto_cancel" | "protective_mode";
// a switch change is merged into later requests until a state frame shows it (or for 5 s)
const PENDING_SWITCH_MS = 5_000;

/**
 * What the form edits: under AUTO the user's own (weekday) settings, which come back when the
 * weekend window ends, never Weekend strict standing in for them; otherwise the settings in force,
 * as before there was a weekend mode.
 */
function editedConfig(guard: Guard): GuardConfig {
  return guard.weekend?.mode === "auto" ? guard.weekend.weekday : guard.config;
}

/** A profile button's tooltip: the profile, and what a click does under the weekend mode. */
function weekendHint(profile: { key: GuardProfile; hint: string }, underneath: boolean, weekend: GuardWeekend | undefined): string {
  const mine = underneath ? " It is your weekday profile, under Weekend strict now." : "";
  if (!weekend || weekend.mode === "off") return profile.hint;
  if (profile.key === "weekend_strict") return weekend.mode === "auto" ? `${profile.hint} A click keeps it in force all week: the weekend mode goes from AUTO to ON.` : profile.hint;
  if (weekend.mode === "on") return `${profile.hint} A click puts it in force now and switches the weekend mode OFF.${mine}`;
  if (weekend.strict) return `${profile.hint} Weekend strict stays in force until the weekend window ends; a click makes this profile what comes back then.${mine}`;
  return `${profile.hint} Under AUTO it applies outside the weekend window.`;
}

export function GuardPanel() {
  const guard = useStore((s) => s.state?.guard);
  const profiles = useStore((s) => s.hello?.guard_profiles);
  const extProfiles = useStore((s) => s.extensions?.presets.guard_profiles);
  const selected = useStore((s) => s.state?.selected.coin) ?? "";
  // a spot pair by its name (HYPE/USDC), not its coin (@107)
  const selectedName = useStore((s) => nameOf(selected, s.marketByCoin));
  const [text, setText] = useState<ThresholdText | null>(null);
  const [crossDeployer, setCrossDeployer] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState("");
  // Switch clicks the state stream (4 Hz) does not show yet: a second click, or a preset, sends
  // them along instead of the older values of the last frame.
  const pendingSwitches = useRef<Partial<Record<SwitchKey, { value: boolean; at: number }>>>({});
  const [, redraw] = useState(0);

  // adopt the server's config until the user starts editing
  useEffect(() => {
    if (guard && !dirty) {
      setText(thresholdText(editedConfig(guard)));
      setCrossDeployer(editedConfig(guard).cross_deployer);
    }
  }, [guard, dirty]);
  useEffect(() => {
    if (!guard) return;
    const pending = pendingSwitches.current;
    for (const key of Object.keys(pending) as SwitchKey[]) {
      if (guard.config[key] === pending[key]?.value) delete pending[key];
    }
  }, [guard]);

  if (!guard || !text) return <Empty>Connecting…</Empty>;
  const watching = guard.coins.some((c) => c.coin === selected);
  const active = (profiles ?? []).find((p) => p.key === guard.profile);
  const config = editedConfig(guard);
  const weekend = guard.weekend;
  // Weekend strict stands in for a profile of the user's own: that one is marked, it comes back
  const standingIn = weekend?.strict && weekend.mode !== "off" ? weekend.weekday_profile : null;
  // config with the switch clicks still on their way merged in
  const latest = (): GuardConfig => {
    const merged = { ...config };
    const now = Date.now();
    for (const [key, entry] of Object.entries(pendingSwitches.current) as [SwitchKey, { value: boolean; at: number }][]) {
      if (now - entry.at < PENDING_SWITCH_MS) merged[key] = entry.value;
    }
    return merged;
  };
  const parsed = parseThresholds(text, crossDeployer);
  const firstProblem = THRESHOLD_KEYS.find((key) => parsed.problems[key]);

  const number = (key: ThresholdKey, suffix: string, label: string, hint?: string) => (
    <Field label={label} hint={hint} error={dirty ? parsed.problems[key] : undefined}>
      <NumberInput
        value={text[key]}
        suffix={suffix}
        invalid={dirty && !!parsed.problems[key]}
        onChange={(value) => {
          setDirty(true);
          setText((current) => current && { ...current, [key]: value });
        }}
      />
    </Field>
  );
  // switches and profiles apply at once; custom thresholds wait for "Apply"
  const toggle = (key: SwitchKey, label: string, hint: string) => (
    <Toggle
      checked={latest()[key]}
      label={label}
      hint={hint}
      onChange={(checked) => {
        const mine = { value: checked, at: Date.now() };
        pendingSwitches.current[key] = mine;
        redraw((n) => n + 1);
        post("/api/guard/config", latest()).catch((e: Error) => {
          if (pendingSwitches.current[key] === mine) delete pendingSwitches.current[key]; // not a newer click's
          redraw((n) => n + 1);
          setError(e.message);
        });
      }}
    />
  );
  const applyProfile = (profile: GuardProfile) =>
    post("/api/guard/profile", { profile })
      .then(() => {
        setDirty(false);
        setError("");
      })
      .catch((e: Error) => setError(e.message));

  return (
    <div className="split-box h-full min-h-0 overflow-y-auto">
    <div className="split flex h-full min-h-0 gap-[6px]">
      <section className="panel flex w-[310px] shrink-0 flex-col">
        <div className="panel-hd">
          <span className="panel-title">HIP-3 Guard</span>
          <span className="num min-w-0 truncate text-read text-fg-dim">{selectedName || "-"}</span>
        </div>
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
          <div>
            <div className="mt-0.5 text-read text-fg-dim">Watches oracle divergence, book depth and spread on the markets you add. On a trip the two switches below decide what happens to your orders there.</div>
          </div>
          <ActionButton className="btn-lime w-full" disabled={!selected || watching} onError={setError} onClick={() => post("/api/guard/watch", { coin: selected, on: true })}>
            {watching ? `Watching ${selectedName}` : `Watch ${selectedName || "market"}`}
          </ActionButton>
          <div>
            <div className="mb-1 flex items-baseline justify-between">
              <span className="label">Protection profile</span>
              {!active && <span className="text-caption font-semibold uppercase tracking-wider text-amber">custom</span>}
            </div>
            {/* each column at least as wide as its label (Weekend strict), the rest of the row shared */}
            <div className="seg-group w-full grid-cols-[repeat(3,minmax(max-content,1fr))]">
              {(profiles ?? []).map((profile) => {
                const on = profile.key === guard.profile;
                const underneath = profile.key === standingIn && !on;
                return (
                  <button
                    key={profile.key}
                    type="button"
                    title={weekendHint(profile, underneath, weekend)}
                    onClick={() => void applyProfile(profile.key)}
                    aria-pressed={on}
                    className={cx("seg px-1 text-caption", on && "seg-on", underneath && "border-dashed border-ink-600")}
                  >
                    {profile.label}
                  </button>
                );
              })}
            </div>
            {weekend && weekend.mode !== "off" ? (
              // the weekend mode decides what is in force: say what, and why
              <div className="mt-1" data-weekend-in-force>
                <WeekendCountdown />
                <div className="text-read text-fg-faint">{inForceText(guard)}</div>
              </div>
            ) : (
              <div className="mt-1 text-read text-fg-faint">{active ? active.hint : "Custom thresholds are in force - pick a profile to go back to a preset."}</div>
            )}
            {(extProfiles ?? []).length > 0 && (
              <div className="mt-1.5 flex flex-wrap gap-1">
                {(extProfiles ?? []).map((preset) => (
                  <button
                    key={`${preset.module}-${preset.name}`}
                    type="button"
                    className="num max-w-full truncate border border-dashed border-line px-1.5 py-0.5 text-read font-semibold text-fg-dim transition-colors hover:text-fg"
                    title={`${preset.name} - extension preset (${preset.module ?? "local module"}): ${Object.entries(preset.config).map(([k, v]) => `${k} = ${v}`).join(", ")} - your switches are kept`}
                    onClick={() => {
                      const now = latest();
                      return post("/api/guard/config", { ...now, ...preset.config, auto_cancel: now.auto_cancel, protective_mode: now.protective_mode })
                        .then(() => {
                          setDirty(false);
                          setError("");
                        })
                        .catch((e: Error) => setError(e.message));
                    }}
                  >
                    ⊕ {preset.name}
                  </button>
                ))}
              </div>
            )}
          </div>
          {toggle("auto_cancel", "Cancel resting orders on trip", "Pauses engines and pulls every order on the market")}
          {toggle("protective_mode", "Protective mode", "On trip: reduce-only + a stop anchored to the oracle price")}
          <WeekendSchedule guard={guard} />
          <Disclosure
            id="guard-custom"
            title={weekend?.mode === "auto" ? "Weekday thresholds" : "Custom thresholds"}
            summary={`Oracle ${config.oracle_warn_pct}/${config.oracle_trip_pct}% · Depth −${config.depth_drop_pct}% · Spread ${config.spread_mult}× · Deployer oracle ${config.cross_deployer ? `${config.cross_deployer_trip_pct}%` : "off"} · Back ${Math.round(config.recover_ms / 1000)} s`}
          >
            <div className="grid grid-cols-2 gap-2">
              {number("oracle_warn_pct", "%", "Oracle warn")}
              {number("oracle_trip_pct", "%", "Oracle trip")}
              {number("depth_window_pct", "%", "Depth window")}
              {number("depth_drop_pct", "%", "Depth drop")}
              {number("spread_mult", "×", "Spread x median")}
              {number("spread_min_bps", "bps", "Spread floor")}
              {number("oracle_stop_pct", "%", "Auto-stop dist.")}
              {number("recover_ms", "ms", "Recovery")}
            </div>
            <Toggle
              checked={crossDeployer}
              label="Cross-deployer oracle guard"
              hint="trip when this deployer's oracle leaves the median of the other deployers of the same asset"
              onChange={(checked) => {
                setDirty(true);
                setCrossDeployer(checked);
              }}
            />
            {crossDeployer && <div className="grid grid-cols-2 gap-2">{number("cross_deployer_trip_pct", "%", "Deployer oracle", "vs others")}</div>}
            <ActionButton
              className="w-full"
              disabled={!dirty}
              blocked={firstProblem ? `${THRESHOLD_LABEL[firstProblem]}: ${parsed.problems[firstProblem]}.` : null}
              onError={setError}
              onClick={async () => {
                // parse the text as it stands at the click, onto the latest config (switches included)
                const { values, problems } = parseThresholds(text, crossDeployer);
                const wrong = THRESHOLD_KEYS.find((key) => problems[key]);
                if (wrong) throw new Error(`${THRESHOLD_LABEL[wrong]}: ${problems[wrong]}.`);
                await post("/api/guard/config", { ...latest(), ...values, cross_deployer: crossDeployer });
                setDirty(false);
              }}
            >
              {dirty ? "Apply custom thresholds" : "Thresholds applied"}
            </ActionButton>
          </Disclosure>
          <ErrorLine message={error} />
          <div className="num text-read text-fg-dim">Trips this session: {guard.trips}</div>
        </div>
      </section>
      <div className="flex min-w-0 flex-1 flex-col gap-[6px]">
        <div className="flex min-h-0 flex-1 flex-col gap-[6px] overflow-y-auto">
          <MarketPulse />
          {guard.coins.length === 0 ? (
            // the card takes the room the pulse leaves (no void under it in a tall window) and is two short lines in a short one
            <div className="panel flex min-h-fit flex-1 items-center justify-center" data-guard-empty>
              <EmptyState className="!h-auto !min-h-0 !py-2" title="No market is being watched" hint="Select a HIP-3 market and press Watch." />
            </div>
          ) : (
            guard.coins.map((coin) => <CoinCard key={coin.coin} coin={coin} config={guard.config} />)
          )}
        </div>
        <section className="panel h-[130px] shrink-0">
          <div className="panel-hd min-h-[26px]">
            <span className="panel-title">Guard log</span>
          </div>
          <EventFeed events={guard.events} className="h-[102px]" />
        </section>
      </div>
    </div>
    </div>
  );
}
