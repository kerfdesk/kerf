// Desk Health & Guardrails: the one popover that holds what the top bar used to show all the time (the dead man's switch, Crash Mode, the API
// budget, the recorder, the fee savings, sound, the Tilt Guard, Keep Awake, the bots and the rest). Each row is a name, its state and the one
// control it had in the bar. A readout comes back into the bar as a chip only while it is active or needs attention (HealthChips.tsx); the button
// wears an amber dot with a count while anything needs it. Nothing the bar could do is gone: every control is here, one click from the button.

import { useState, type ReactNode } from "react";
import { botsChip, setBotsPaused, useBots } from "../../bots";
import { crashTitle, useCrashMode } from "../../crashMode";
import { backgroundLive, deskCount } from "../../desks";
import { notifyHint } from "../../deskNotify";
import { cx, fmtCompact } from "../../format";
import { awakeChip, awakeSetting } from "../../keepAwake";
import { dmsRequirementText, dmsConfirmNote } from "../../notices";
import { setBottomTab } from "../../prefs";
import { recordingChip, referenceOn } from "../../recording";
import { strategiesChip } from "../../scriptStrategy";
import { setLabs } from "../../labs";
import { sideCell, strategiesCell } from "../../scriptStore";
import { openSetupOn } from "../../setupTab";
import { setSoundEnabled, useSoundEnabled } from "../../sound";
import { post, setTab, useStore } from "../../store";
import { feeSavingsText } from "../../tca";
import { tiltChip, tiltRoom } from "../../tilt";
import { useTilt, useTiltNow } from "../../tiltStore";
import { toast, toastError } from "../../toast";
import { weekendCountdown } from "../../weekend";
import { setKeepAwake } from "../KeepAwake";
import { NotifySwitch } from "../NotifyControl";
import { scorecardOpen, ScorecardPopover, tone as savingsTone } from "../Scorecard";
import { ConfirmDialog } from "../ui";
import { DMS_WARNING } from "./dms";
import { apiShare } from "./health";
import type { Health } from "./useHealth";
import { PulseIcon } from "./icons";
import type { Popover } from "./usePopover";

/** A switch: ON is the knob at the right of the lime track (`sw-on`), the one look of every switch of the app. */
export function HealthSwitch(props: { checked: boolean; onChange: (checked: boolean) => void; label: string; disabled?: boolean; title?: string }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={props.checked}
      aria-label={props.label}
      aria-disabled={props.disabled || undefined}
      title={props.title ?? `${props.label}: ${props.checked ? "on" : "off"}`}
      onClick={() => !props.disabled && props.onChange(!props.checked)}
      className={cx("group flex h-6 shrink-0 items-center", props.disabled && "cursor-not-allowed")}
    >
      <span className={cx("flex h-[18px] w-8 items-center rounded-full border px-0.5 transition-colors", props.checked ? "sw-on justify-end" : "sw-off justify-start", props.disabled ? "opacity-40" : !props.checked && "group-hover:border-fg-faint")}>
        <span className={cx("h-3 w-3 rounded-full", props.checked ? "sw-knob-on" : "sw-knob-off")} />
      </span>
    </button>
  );
}

type RowTone = "plain" | "warn" | "alarm";
const VALUE_TONE: Record<RowTone, string> = { plain: "text-fg-strong", warn: "text-amber", alarm: "text-ask" };

/** One row: its name (level 2) and what it is for (level 3) on the left, its state (level 1) and its control on the right. */
function Row(props: { id: string; name: string; hint?: ReactNode; value?: ReactNode; tone?: RowTone; control?: ReactNode; title?: string; onClick?: () => void }) {
  const inner = (
    <>
      <div className="min-w-0 flex-1">
        <div className="text-xs font-medium text-fg-dim">{props.name}</div>
        {props.hint && <div className="truncate text-2xs text-fg-faint">{props.hint}</div>}
      </div>
      {props.value != null && (
        <div className={cx("max-w-[170px] shrink-0 truncate text-right text-xs font-semibold", typeof props.value === "string" && !/d/.test(props.value) ? "font-sans" : "num", VALUE_TONE[props.tone ?? "plain"])} data-health-value>
          {props.value}
        </div>
      )}
    </>
  );
  const frame = "flex min-h-[44px] items-center gap-3 border-b border-line px-4 py-2 last:border-b-0";
  if (props.onClick) {
    // the whole row is the control (Fee savings opens the scorecard)
    return (
      <button type="button" data-health-row={props.id} title={props.title} onClick={props.onClick} className={cx(frame, "w-full text-left hover:bg-ink-800 focus-visible:bg-ink-800 focus-visible:outline-none")}>
        {inner}
        {props.control}
      </button>
    );
  }
  return (
    <div data-health-row={props.id} title={props.title} className={frame}>
      {inner}
      {props.control}
    </div>
  );
}

/**
 * Desktop notifications, next to the sounds: Off, Critical Only, All. The three words need the row's whole width, so the switch stands
 * under the name (a row of two lines); Setup -> Workspace has the same switch with the test notification.
 */
function NotifyRow() {
  const shown = useStore((s) => s.hello?.window);
  return (
    <div data-health-row="notifications" className="border-b border-line px-4 py-2 last:border-b-0">
      <div className="flex items-baseline justify-between gap-3">
        <div className="shrink-0 text-xs font-medium text-fg-dim">Desktop notifications</div>
        <div className="min-w-0 truncate text-2xs text-fg-faint" title="What KERF sends to Windows as a notification. More in Setup, Workspace.">
          {notifyHint(shown)}
        </div>
      </div>
      <NotifySwitch compact className="mt-1.5" />
    </div>
  );
}

function Section(props: { title: string; children: ReactNode }) {
  const kids = Array.isArray(props.children) ? props.children.filter(Boolean) : props.children;
  if (Array.isArray(kids) && kids.length === 0) return null;
  return (
    <section aria-label={props.title}>
      <div className="label border-b border-line bg-ink-900/60 px-4 py-1.5">{props.title}</div>
      {props.children}
    </section>
  );
}

const SetupButton = (props: { tab: "risk"; control: string; onSetup: () => void; label?: string; close: () => void }) => (
  <button
    type="button"
    className="btn h-7 shrink-0 px-2.5 text-2xs"
    onClick={() => {
      props.close();
      openSetupOn(props.tab, props.control);
      props.onSetup();
    }}
  >
    {props.label ?? "Setup"}
  </button>
);

export function DeskHealth(props: { health: Health; pop: Popover; onSetup: () => void }) {
  const { pop } = props;
  const [confirmDms, setConfirmDms] = useState(false);
  const state = useStore((s) => s.state);
  const hello = useStore((s) => s.hello);
  const feed = useStore((s) => s.desks);
  const sandbox = hello?.sandbox === true;
  const crash = useCrashMode();
  const tilt = useTilt();
  const now = useTiltNow();
  const sound = useSoundEnabled();
  const bots = useBots();
  const strategies = strategiesCell.use().items;
  const { health } = props;
  const close = () => pop.setOpen(false);

  const dms = state?.dms;
  const dmsEnabled = dms ? (dms.enabled ?? true) : false;
  const dmsWord = !dms ? "n/a" : !dmsEnabled ? "Off" : dms.error ? "Error" : dms.unavailable ? "Unavailable" : dms.held_for_stop ? "Held for stop" : dms.armed ? "Armed" : "On";
  const dmsTone: RowTone = dms && dmsEnabled && dms.error ? "alarm" : dms && dmsEnabled && dms.unavailable ? "warn" : "plain";

  const session = state?.session;
  const share = apiShare(session);
  const apiChip = health.chips.find((chip) => chip.id === "api");
  const rec = state?.recording;
  const recChip = recordingChip(rec);
  const recWord = !recChip || !rec ? "Off" : rec.on ? recChip.label.replace(/^REC /, "") : recChip.label;
  const recTone: RowTone = recChip?.tone === "error" ? "alarm" : health.chips.some((chip) => chip.id === "rec") ? "warn" : "plain";

  const lock = tiltChip(tilt, now);
  const room = lock ? null : tiltRoom(tilt, now);
  const tiltWord = lock ? lock.text : room ? (room.mode === "soft" ? `soft ${room.text}` : room.text) : "Off";
  const tiltTone: RowTone = lock ? (lock.tone === "ask" ? "alarm" : "warn") : room && room.tone !== "calm" ? (room.tone === "ask" ? "alarm" : "warn") : "plain";

  const awake = awakeSetting(state?.keep_awake, sandbox);
  const awakeOn = awake.checked;
  const exposure = state?.exposure;
  const savings = session?.fee_savings_usd ?? null;
  const weekend = weekendCountdown(state?.guard?.weekend, state?.now);
  const botsInfo = botsChip(bots);
  const refOn = referenceOn(hello?.zero_trust, state?.reference);
  const desks = deskCount(feed);
  const strategyChip = strategiesChip(strategies, hello?.exec_mode === "live");
  const retreats = session?.toxic_retreats ?? 0;
  const confirmed = session?.retreats_confirmed ?? 0;

  const open = () => {
    scorecardOpen.set(false);
    pop.toggle();
  };

  return (
    <div ref={pop.root} className="relative shrink-0" data-health-root>
      <button
        ref={pop.trigger}
        type="button"
        data-desk-health
        aria-label="Desk Health"
        aria-haspopup="dialog"
        aria-expanded={pop.open}
        title={health.count > 0 ? `Desk Health & Guardrails: ${health.count} ${health.count === 1 ? "item needs" : "items need"} your eye` : "Desk Health & Guardrails: the Dead Man's Switch, Crash Mode, API budget, recording, fee savings, sound and the rest"}
        className={cx("btn btn-ghost relative h-8 w-8 shrink-0 !px-0 text-fg-dim hover:text-fg", pop.open && "bg-ink-800 text-fg")}
        onClick={open}
      >
        <PulseIcon size={16} />
        {health.count > 0 && (
          <span
            data-health-dot
            data-health-count={health.count}
            data-tone={health.tone ?? "warn"}
            className={cx("absolute right-0 top-0 flex h-[15px] min-w-[15px] items-center justify-center rounded-full px-1 text-[9px] font-bold leading-none", health.tone === "alarm" ? "bg-ask text-white" : "bg-amber text-ink-950")}
          >
            {health.count}
          </span>
        )}
      </button>
      {pop.open && (
        <div data-overlay role="dialog" aria-label="Desk Health & Guardrails" className="absolute right-0 top-full z-50 mt-2 flex max-h-[calc(100vh-72px)] w-[380px] flex-col overflow-hidden rounded-card border border-line-strong bg-elevated shadow-[0_16px_40px_rgba(0,0,0,0.55)]">
          <div className="flex shrink-0 items-baseline justify-between gap-3 border-b border-line px-4 py-3">
            <span className="text-[13px] font-semibold text-fg-strong">Desk Health &amp; Guardrails</span>
            <span className={cx("text-2xs font-medium", health.count > 0 ? "text-amber" : "text-fg-dim")} data-health-summary>
              {health.count > 0 ? `${health.count} ${health.count === 1 ? "item needs" : "items need"} your eye` : "All clear"}
            </span>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto">
            <Section title="Guardrails">
              <Row
                id="dms"
                name="Dead Man's Switch (DMS)"
                hint="Cancels every order if KERF goes silent"
                value={dmsWord}
                tone={dmsTone}
                title={dms ? `${dmsEnabled ? "Dead Man's Switch is on" : "Dead Man's Switch is off (it is off at every start)"}. ${dmsRequirementText(dms.requirement)}` : undefined}
                control={
                  dms ? (
                    <HealthSwitch
                      checked={dmsEnabled}
                      label="Dead Man's Switch"
                      onChange={(on) => {
                        if (on) setConfirmDms(true);
                        else post("/api/dms", { on: false }).catch((e) => toastError("Dead Man's Switch", e));
                      }}
                    />
                  ) : null
                }
              />
              <Row
                id="crash"
                name="Crash mode"
                hint="Slows secondary panels while market data surges"
                value={crash.on ? "On" : crash.override === "off" ? "Never" : "Off"}
                tone={crash.on ? "warn" : "plain"}
                title={crash.on ? crashTitle(crash) : "Crash Mode starts by itself when market data surges. Setup, Risk & Execution turns it off for good."}
                control={<SetupButton tab="risk" control="crash-mode" onSetup={props.onSetup} close={close} />}
              />
              <Row
                id="tilt"
                name="Tilt Guard"
                hint="Locks new entries after a bad run"
                value={tiltWord}
                tone={tiltTone}
                title={lock?.title ?? room?.title ?? "The Tilt Guard is off. Setup, Risk & Execution turns it on."}
                control={<SetupButton tab="risk" control="tilt-guard" onSetup={props.onSetup} close={close} />}
              />
              <Row
                id="api"
                name="API budget"
                hint={share != null ? "Used / cap of your Hyperliquid address" : "Actions sent this session"}
                value={share != null ? `${fmtCompact(session?.rate_used)} / ${fmtCompact(session?.rate_cap)}` : state?.rate_guard ? `ACT ${fmtCompact(state.rate_guard.sent)}` : "n/a"}
                tone={apiChip ? (apiChip.tone === "alarm" ? "alarm" : "warn") : "plain"}
                title={apiChip?.title ?? "Hyperliquid address-based request budget: 1 request per 1 USDC traded, plus a 10,000 buffer"}
              />
              <Row
                id="awake"
                name="Keep awake"
                hint={awake.disabled ? awake.note : "Stops the computer sleeping while KERF runs"}
                value={awakeOn ? (state?.keep_awake?.active ? "On" : "Not active") : "Off"}
                tone={awakeOn && !state?.keep_awake?.active ? "warn" : "plain"}
                title={awakeChip(state?.keep_awake, sandbox)?.title}
                control={<HealthSwitch checked={awakeOn} disabled={awake.disabled} label="Keep this computer awake" onChange={(on) => void setKeepAwake(on)} />}
              />
            </Section>
            <Section title="Session">
              <Row
                id="fees"
                name="Fee savings"
                hint="This session. Opens the Execution Scorecard"
                value={<span className={savingsTone(savings)} data-savings-value>{feeSavingsText(savings)}</span>}
                title="Session fee savings: what every maker fill of this session saved against the taker rate, whatever order made it (the exchange's fee only: KERF's own fee is the same either way). Click for the Execution Scorecard."
                onClick={() => {
                  close();
                  scorecardOpen.set(true);
                }}
              />
              <Row
                id="session"
                name="Session volume"
                hint={`${retreats} Anti-Snipe Shield ${retreats === 1 ? "retreat" : "retreats"}${confirmed > 0 ? `, ${confirmed} confirmed` : ""}`}
                value={`$${fmtCompact(session?.volume_usd)} · ${session?.fills ?? 0} ${session?.fills === 1 ? "fill" : "fills"}`}
                title={`Session volume $${fmtCompact(session?.volume_usd)} in ${session?.fills ?? 0} fills. Anti-Snipe Shield: ${retreats} retreats, ${confirmed} confirmed by the price moving against the order within 3 s.`}
              />
              {exposure && (
                <Row
                  id="exposure"
                  name="Exposure"
                  hint={`${exposure.positions} open ${exposure.positions === 1 ? "position" : "positions"}`}
                  value={
                    <>
                      <span className="text-bid">L ${fmtCompact(exposure.long_usd)}</span> <span className="text-fg-faint">/</span> <span className="text-ask">S ${fmtCompact(exposure.short_usd)}</span>
                    </>
                  }
                />
              )}
              <Row id="rec" name="Recording" hint="Market data recorder" value={recWord} tone={recTone} title={recChip?.title ?? "The market data recording is off"} />
              <Row id="sound" name="Execution sounds" hint="A cue on fills, retreats and alarms" value={sound ? "On" : "Off"} control={<HealthSwitch checked={sound} label="Execution sounds" onChange={setSoundEnabled} />} />
              <NotifyRow />
            </Section>
            <Section title="Running now">
              {weekend && (
                <Row
                  id="weekend"
                  name="Weekend strict"
                  hint="The HIP-3 Guard's weekend window"
                  value={weekend.replace(/^WEEKEND STRICT( - )?/, "") || "Auto"}
                  control={
                    <button type="button" className="btn h-7 shrink-0 px-2.5 text-2xs" onClick={() => (close(), setTab("guard"))}>
                      Guard
                    </button>
                  }
                />
              )}
              {botsInfo && bots && (
                <Row
                  id="bots"
                  name="Bots"
                  hint="Programs trading through the local API"
                  value={botsInfo.label}
                  tone={botsInfo.tone === "amber" ? "warn" : "plain"}
                  title={botsInfo.title}
                  control={
                    <button
                      type="button"
                      className="btn h-7 shrink-0 px-2.5 text-2xs"
                      onClick={() => {
                        setBotsPaused(!bots.paused).then(
                          () => toast(bots.paused ? "Bots resumed" : "Bots paused: their orders are pulled, new intents are refused", "ok"),
                          (e) => toastError(bots.paused ? "Resume bots" : "Pause bots", e),
                        );
                      }}
                    >
                      {bots.paused ? "Resume" : "Pause"}
                    </button>
                  }
                />
              )}
              {refOn && <Row id="reference" name="Reference feeds" hint="Binance and Coinbase prices, read-only" value="On" />}
              {desks >= 2 && (
                <Row
                  id="desks"
                  name="Desks"
                  hint={backgroundLive(feed) ? "A desk in the background trades LIVE" : "One desk per account"}
                  value={`${desks} desks`}
                  tone={backgroundLive(feed) ? "warn" : "plain"}
                  control={
                    <button type="button" className="btn h-7 shrink-0 px-2.5 text-2xs" onClick={() => (close(), setBottomTab("desks"))}>
                      Open
                    </button>
                  }
                />
              )}
              {strategyChip && (
                <Row
                  id="strategies"
                  name="Strategies"
                  hint={strategyChip.tone === "live" ? "Scripts placing real orders" : "Scripts running on the desk"}
                  value={strategyChip.label.replace(/^(\d+) STRATEG(Y|IES)$/, (_all, n: string) => `${n} running`)}
                  tone={strategyChip.tone === "live" ? "warn" : "plain"}
                  title={strategyChip.title}
                  control={
                    <button
                      type="button"
                      className="btn h-7 shrink-0 px-2.5 text-2xs"
                      onClick={() => {
                        close();
                        setLabs(true);
                        sideCell.set("strategies");
                        setBottomTab("scripts");
                      }}
                    >
                      Open
                    </button>
                  }
                />
              )}
            </Section>
          </div>
        </div>
      )}
      <ScorecardPopover />
      {confirmDms && (
        <ConfirmDialog title="Turn on the Dead Man's Switch" confirmLabel="Turn on" danger onClose={() => setConfirmDms(false)} onConfirm={() => post("/api/dms", { on: true })}>
          <p>While an engine works, KERF arms Hyperliquid's scheduleCancel 35 s ahead and renews it every 10 s.</p>
          <p className="mt-2 rounded-ctl border border-amber/60 bg-amber/10 px-3 py-2 text-fg" data-callout="dms">
            <span className="font-bold text-amber">Warning. </span>
            {DMS_WARNING}
          </p>
          <p className="mt-2 text-fg-dim">{dmsConfirmNote(dms?.requirement)}</p>
        </ConfirmDialog>
      )}
    </div>
  );
}
