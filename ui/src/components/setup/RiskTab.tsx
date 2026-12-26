// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Setup, Risk & Execution: what a new order starts with (the size mode and the risk, the Smart Maker's tuning, the Toxicity
// Guard), what a protection starts with (Auto-BE and trailing), the cap on a hotkey order, 1-click trading, the execution hotkeys,
// the dead man's switch and the sounds. Every feature is one row: its name, one line of plain words, its switch or control on the
// right with a clear on / off state, and the technical text folded under Details. Every default is kept in the settings section
// `trading` and put on the Smart Maker form at once; the forms and the hotkeys read them from there.

import { useEffect, useState } from "react";
import { explainError } from "../../errors";
import { SIZE_MODES, type SizeMode } from "../../plan";
import { TRIGGER_DEFAULT, protectConfig, type TrailStart, type TriggerUnit } from "../../protect";
import { armOneClick } from "../../oneClickArm";
import { setSoundEnabled, useSoundEnabled } from "../../sound";
import { post, setExecHotkeys, setMakerForm, useStore } from "../../store";
import { toast } from "../../toast";
import { DEFAULT_TOXICITY, HOLD_MAX_S, HOLD_MIN_S, TOXICITY_HELP, TOXICITY_TAG, toxicityProblems, type ToxicityForm } from "../../toxicity";
import type { FlattenConfigRequest, FlattenView } from "../../types";
import { MAKER_OFFSETS, MAX_CAP_USD, MIN_CAP_USD, REQUOTE_RANGE, capText, protectDraftOf, saveTrading, useTrading, type ProtectDefaults } from "../../tradingDefaults";
import { DMS_WARNING } from "../TopBar";
import { TiltGuardSettings } from "../TiltGuard";
import { AntiSnipeBlock } from "./AntiSnipeBlock";
import { CrashBlock } from "./CrashBlock";
import { FlattenBlock } from "./FlattenBlock";
import { ConfirmDialog, Field, NumberInput, Segmented } from "../ui";
import { dmsConfirmNote, dmsLabel, dmsRequirementText } from "../../notices";
import { Block, Callout, GROUPS_GAP, Group, Line, Note, StateWord, Switch, Tag, shows, type TabProps } from "./shared";
import { useBindings } from "../../hotkeyBindings";

const positive = (text: string, max = 1_000_000_000): boolean => text.trim() !== "" && Number(text) > 0 && Number(text) <= max;

function SizeModeBlock() {
  const trading = useTrading();
  // what is typed stays as typed until it is a number the form takes
  const [usd, setUsd] = useState<string | null>(null);
  const [risk, setRisk] = useState<string | null>(null);
  const [riskPct, setRiskPct] = useState<string | null>(null);
  const shownUsd = usd ?? trading.usd;
  const shownRisk = risk ?? trading.risk;
  const shownPct = riskPct ?? trading.risk_pct;
  const usdBad = !positive(shownUsd);
  const riskBad = !positive(shownRisk);
  const pctBad = !positive(shownPct, 100);
  return (
    <Block
      id="size-mode"
      title="Order size to start with"
      hint="Every new order and every hotkey starts with this size."
      details={<Note>A new page starts its Smart Maker form with these, and so does a hotkey that sends the form's size. A risk mode sizes the order from the stop-loss price of the form.</Note>}
    >
      <Field label="Size is given as" hint="Same as the form's switch">
        <Segmented<SizeMode>
          value={trading.sizing}
          options={SIZE_MODES.map((mode) => ({ value: mode.value, label: mode.label, title: mode.title }))}
          onChange={(sizing) => {
            saveTrading({ sizing });
            setMakerForm({ sizing });
          }}
        />
      </Field>
      <div className="grid grid-cols-3 gap-3">
        <Field label="Notional $" error={usdBad ? "Above 0" : null}>
          <NumberInput
            value={shownUsd}
            suffix="USD"
            invalid={usdBad}
            title="Notional in dollars the form starts with"
            onChange={(value) => {
              setUsd(value);
              if (positive(value)) {
                saveTrading({ usd: value.trim() });
                setMakerForm({ usd: value.trim() });
              }
            }}
          />
        </Field>
        <Field label="Risk $" error={riskBad ? "Above 0" : null}>
          <NumberInput
            value={shownRisk}
            suffix="USD"
            invalid={riskBad}
            title="The dollars lost if the stop-loss fills, fees included: Risk $ mode sizes the order to it"
            onChange={(value) => {
              setRisk(value);
              if (positive(value)) {
                saveTrading({ risk: value.trim() });
                setMakerForm({ risk: value.trim() });
              }
            }}
          />
        </Field>
        <Field label="Risk % of equity" error={pctBad ? "Above 0, at most 100" : null}>
          <NumberInput
            value={shownPct}
            suffix="%"
            invalid={pctBad}
            title="The loss at the stop-loss as a share of the account's equity: Risk % Eq. mode sizes the order to it"
            onChange={(value) => {
              setRiskPct(value);
              if (positive(value, 100)) {
                saveTrading({ risk_pct: value.trim() });
                setMakerForm({ riskPct: value.trim() });
              }
            }}
          />
        </Field>
      </div>
    </Block>
  );
}

function MaxNotionalBlock() {
  const trading = useTrading();
  const [typed, setTyped] = useState<string | null>(null);
  const text = typed ?? (trading.max_notional_usd === null ? "" : String(trading.max_notional_usd));
  const parsed = capText(text);
  return (
    <Block
      id="max-notional"
      title="Largest hotkey order"
      hint={parsed.problem ? <span className="text-ask">{parsed.problem}</span> : "A hotkey never sends more than this. Leave it empty for no cap."}
      aside={
        <div className="w-[150px]">
          <NumberInput
            value={text}
            suffix="USD"
            placeholder="no cap"
            invalid={parsed.problem !== null}
            title={`A hotkey order worth more than this is not sent: $${MIN_CAP_USD} to $${MAX_CAP_USD.toLocaleString("en-US")}, or empty for no cap`}
            onChange={(value) => {
              setTyped(value);
              const next = capText(value);
              if (next.problem === null) saveTrading({ max_notional_usd: next.value });
            }}
          />
        </div>
      }
      details={
        <Note>
          Smart Maker, Buy and Sell Market, Join Best Bid and Ask: an order the form would size above this is refused with a toast, nothing is sent. The cap is checked against the order's notional, a risk mode's included. The automation API has a cap of its own (Max Order USD, in Feeds & MCP).
        </Note>
      }
    />
  );
}

const MAX_TRIGGER = { pct: 100, bps: 10_000 } as const;

function ProtectBlocks() {
  const trading = useTrading();
  const protect = trading.protect;
  const [error, setError] = useState<{ be: string; trail: string }>({ be: "", trail: "" });
  const [typed, setTyped] = useState<Partial<Record<keyof ProtectDefaults, string>>>({});
  const value = (key: keyof ProtectDefaults): string => typed[key] ?? String(protect[key]);
  /** Keeps a change if the popover could arm with it, else says why not (the same ranges as its Arm button) */
  const change = (key: keyof ProtectDefaults, text: string, group: "be" | "trail", next: ProtectDefaults) => {
    setTyped((all) => ({ ...all, [key]: text }));
    const draft = protectDraftOf(next);
    const config = protectConfig({ ...draft, mode: group === "be" ? "auto_be" : "trail" });
    if (typeof config === "string") {
      setError((all) => ({ ...all, [group]: config }));
      return;
    }
    setError((all) => ({ ...all, [group]: "" }));
    saveTrading({ protect: next });
  };
  const setUnit = (unit: TriggerUnit) => {
    // the same +0.8% in the other unit
    const trigger = TRIGGER_DEFAULT[unit];
    setTyped((all) => ({ ...all, trigger_unit: unit, trigger }));
    setError((all) => ({ ...all, be: "" }));
    saveTrading({ protect: { ...protect, trigger_unit: unit, trigger } });
  };
  return (
    <>
      <Block
        id="auto-be"
        title="Breakeven stop"
        hint="What Protect on a position starts with. Auto-BE moves the stop to breakeven once the profit reaches the trigger."
        advanced={
          <>
            <div className="grid grid-cols-2 gap-3">
              <Field label="Trigger unit">
                <Segmented<TriggerUnit> value={protect.trigger_unit} options={[{ value: "pct", label: "%" }, { value: "bps", label: "bps" }]} onChange={setUnit} />
              </Field>
              <Field label="Offset" hint="Bps past the fees">
                <NumberInput value={value("offset")} suffix="bps" placeholder="fees only" title="Basis points beyond the fee breakeven; empty is exactly the fee breakeven" onChange={(text) => change("offset", text, "be", { ...protect, offset: text })} />
              </Field>
            </div>
            <Line
              label="Also when the first take-profit fills"
              hint="With the trigger empty, the first take-profit alone moves the stop."
              lead={<Switch checked={protect.after_tp1} onChange={(after_tp1) => change("after_tp1", String(after_tp1), "be", { ...protect, after_tp1 })} label="Also when the first take-profit fills" />}
            />
          </>
        }
        details={
          <Note>
            Max trigger {MAX_TRIGGER[protect.trigger_unit]} {protect.trigger_unit === "bps" ? "bps" : "%"}. An unprotected position's Protect popover opens with these; a position that is protected shows what it is armed with.
          </Note>
        }
      >
        <Field label="Protect opens on">
          <Segmented<"auto_be" | "trail">
            value={protect.mode}
            options={[
              { value: "auto_be", label: "Auto-BE", title: "one move: the stop goes to breakeven once the position is in profit by the trigger" },
              { value: "trail", label: "Step Trailing", title: "the stop follows the best price at a set distance, in steps" },
            ]}
            onChange={(mode) => saveTrading({ protect: { ...protect, mode } })}
          />
        </Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Trigger" hint="Profit that moves the stop" error={error.be || null}>
            <NumberInput value={value("trigger")} suffix={protect.trigger_unit === "bps" ? "bps" : "%"} invalid={error.be !== ""} title="The profit, counted from the entry, at which the stop goes to breakeven" onChange={(text) => change("trigger", text, "be", { ...protect, trigger: text })} />
          </Field>
        </div>
      </Block>
      <Block
        id="trailing"
        title="Trailing stop"
        hint="What Protect on a position starts with. The stop follows the best price at the distance you set."
        advanced={
          <div className="grid grid-cols-2 gap-3">
            <Field label="Distance unit">
              <Segmented<"pct" | "bps">
                value={protect.trail_unit === "usd" ? "pct" : protect.trail_unit}
                options={[{ value: "pct", label: "%" }, { value: "bps", label: "bps" }]}
                onChange={(trail_unit) => {
                  const trail = trail_unit === "bps" ? "50" : "0.5";
                  setTyped((all) => ({ ...all, trail_unit, trail }));
                  setError((all) => ({ ...all, trail: "" }));
                  saveTrading({ protect: { ...protect, trail_unit, trail } });
                }}
              />
            </Field>
            <Field label="Smallest step" hint="Bps worth a move">
              <NumberInput value={value("min_step")} suffix="bps" title="The smallest improvement of the stop worth moving it for" onChange={(text) => change("min_step", text, "trail", { ...protect, min_step: text })} />
            </Field>
          </div>
        }
        details={<Note>A trail that starts when the mark reaches a price names the price of one market: set that one in the popover of the position.</Note>}>
        <div className="grid grid-cols-3 gap-3">
          <Field label="Starts" hint="When the trail begins">
            <Segmented<Exclude<TrailStart, "px">>
              value={protect.start === "px" ? "pct" : protect.start}
              options={[{ value: "now", label: "at once", title: "starts with the first mark it sees" }, { value: "pct", label: "at a profit", title: "starts once the position is in profit by the percent" }]}
              onChange={(start) => change("start", start, "trail", { ...protect, start })}
            />
          </Field>
          <Field label="Profit that starts it" error={error.trail || null}>
            <NumberInput value={value("activate")} suffix="%" invalid={error.trail !== ""} title="Profit in percent of the entry at which the trail starts" onChange={(text) => change("activate", text, "trail", { ...protect, activate: text })} />
          </Field>
          <Field label="Trails behind" hint="From the best mark">
            <NumberInput value={value("trail")} suffix={protect.trail_unit === "bps" ? "bps" : "%"} title="How far behind the best mark the stop follows" onChange={(text) => change("trail", text, "trail", { ...protect, trail: text })} />
          </Field>
        </div>
      </Block>
    </>
  );
}

function OneClickBlock(props: TabProps) {
  const oneClick = useStore((s) => s.state?.one_click ?? false);
  const live = useStore((s) => s.hello?.exec_mode === "live");
  return (
    <Block
      id="one-click"
      title="1-click trading"
      hint="A click on a price in the order book places an order. Locked at every start."
      aside={
        <>
          <StateWord on={oneClick} warn={oneClick}>
            {oneClick ? "Unlocked" : "Locked"}
          </StateWord>
          <Switch
            checked={oneClick}
            label="1-click trading"
            onChange={(on) =>
              armOneClick(on)
                .then(() => props.onError(""))
                .catch((error) => props.onError(`1-click not ${on ? "unlocked" : "locked"}: ${explainError(error)}`))
            }
          />
        </>
      }
      details={<Note>A left click on a price in the order book places a post-only order with the quick size, a right click cancels yours at that price. {live ? "Live: real orders." : "Paper: simulated."} Locked at every start.</Note>}
    />
  );
}

function ExecHotkeysBlock() {
  const execHotkeys = useStore((s) => s.execHotkeys);
  return (
    <Block
      id="exec-hotkeys"
      title="Execution hotkeys"
      hint="The keys that place orders, close and cancel. Off by default."
      aside={
        <>
          <StateWord on={execHotkeys} />
          <Switch checked={execHotkeys} onChange={setExecHotkeys} label="Execution hotkeys" />
        </>
      }
      details={<Note>The keys that trade: Smart Maker and market orders, joining the touch, the closes, Chase Exit, Reverse, the cancels and Flatten All's confirmation (Flatten All flattens at once when Instant Flatten is on, below). Off by default and remembered in this browser. Which key does what is in the Hotkeys tab.</Note>}
    />
  );
}

function SmartMakerBlock() {
  const trading = useTrading();
  const maker = trading.maker;
  const [chase, setChase] = useState<string | null>(null);
  const [requote, setRequote] = useState<string | null>(null);
  const chaseText = chase ?? maker.max_chase;
  const requoteText = requote ?? maker.requote_ms;
  const chaseBad = !(chaseText.trim() !== "" && Number(chaseText) >= 0 && Number(chaseText) <= 10_000);
  const requoteNumber = Number(requoteText);
  const requoteBad = requoteText.trim() !== "" && !(Number.isInteger(requoteNumber) && requoteNumber >= REQUOTE_RANGE[0] && requoteNumber <= REQUOTE_RANGE[1]);
  const OFFSET_WORDS: Record<number, string> = { [-1]: "improve", 0: "join", 1: "+1 tick", 2: "+2 ticks" };
  return (
    <Block id="smart-maker" title="Smart Maker defaults" hint="What every Smart Maker you start begins with.">
      {/* in a narrow window the four offsets take a row of their own */}
      <div className="grid grid-cols-2 gap-3 min-[1100px]:grid-cols-3">
        <Field label="Price offset" hint="Ticks from the touch" className="col-span-2 min-[1100px]:col-span-1">
          <Segmented<number>
            value={maker.offset}
            options={MAKER_OFFSETS.map((offset) => ({ value: offset, label: OFFSET_WORDS[offset] }))}
            small
            onChange={(offset) => {
              saveTrading({ maker: { ...maker, offset } });
              setMakerForm({ offset });
            }}
          />
        </Field>
        <Field label="Max chase" hint="Bps from the start" error={chaseBad ? "0 to 10000" : null}>
          <NumberInput
            value={chaseText}
            suffix="bps"
            invalid={chaseBad}
            title="How far the order may follow the touch before it stops"
            onChange={(value) => {
              setChase(value);
              if (!(value.trim() !== "" && Number(value) >= 0 && Number(value) <= 10_000)) return;
              saveTrading({ maker: { ...maker, max_chase: value.trim() } });
              setMakerForm({ maxChase: value.trim() });
            }}
          />
        </Field>
        <Field label="Re-quote interval" hint={`${REQUOTE_RANGE[0]} to ${REQUOTE_RANGE[1]} ms`} error={requoteBad ? `${REQUOTE_RANGE[0]} to ${REQUOTE_RANGE[1]}` : null}>
          <NumberInput
            value={requoteText}
            suffix="ms"
            placeholder="engine's own"
            invalid={requoteBad}
            step="1"
            title="The shortest time between two re-quotes; empty keeps the engine's own pace"
            onChange={(value) => {
              setRequote(value);
              const number = Number(value);
              if (value.trim() !== "" && !(Number.isInteger(number) && number >= REQUOTE_RANGE[0] && number <= REQUOTE_RANGE[1])) return;
              saveTrading({ maker: { ...maker, requote_ms: value.trim() } });
              setMakerForm({ requoteMs: value.trim() });
            }}
          />
        </Field>
      </div>
      <Line
        label="Strict Zero-Overfill"
        hint="Re-quotes by cancelling and replacing, so a fill on its way can never over-fill the size."
        lead={
          <Switch
            checked={maker.strict}
            label="Strict Zero-Overfill"
            onChange={(strict) => {
              saveTrading({ maker: { ...maker, strict } });
              setMakerForm({ strict });
            }}
          />
        }
      />
    </Block>
  );
}

function ToxicityBlock() {
  const trading = useTrading();
  const guard = trading.toxicity;
  const [typed, setTyped] = useState<Partial<ToxicityForm>>({});
  const shown: ToxicityForm = { ...guard, ...typed };
  const problems = toxicityProblems(shown);
  const edit = (patch: Partial<ToxicityForm>) => {
    const next: ToxicityForm = { ...shown, ...patch };
    setTyped((all) => ({ ...all, ...patch }));
    const bad = Object.values(toxicityProblems(next)).some((problem) => problem !== null);
    // the switch itself is always taken; a threshold only once all four are fine
    if (bad && !("enabled" in patch && Object.keys(patch).length === 1)) return;
    const kept: ToxicityForm = bad ? { ...DEFAULT_TOXICITY, enabled: next.enabled } : next;
    saveTrading({ toxicity: kept });
    setMakerForm({ toxicity: kept });
  };
  return (
    <Block
      id="toxicity"
      title="Toxicity Guard"
      tag={
        <Tag tone="amber" title={TOXICITY_HELP}>
          {TOXICITY_TAG}
        </Tag>
      }
      hint="Steps a Smart Maker back from one-sided flow; the A/B run did not show a clear edge."
      aside={
        <>
          <StateWord on={shown.enabled} />
          <Switch checked={shown.enabled} onChange={(enabled) => edit({ enabled })} label="Toxicity Guard" title={TOXICITY_HELP} />
        </>
      }
      details={
        <>
          <Note>{TOXICITY_HELP}</Note>
          <Note>Off by default. It is on the Smart Maker form when you start the desk, and the form's own switch changes it for the session.</Note>
        </>
      }
      detailsLabel="What the A/B run showed"
    >
      <div className="grid grid-cols-4 gap-3">
        <Field label="VPIN high" hint="One tick back" error={problems.vpinHigh}>
          <NumberInput value={shown.vpinHigh} dim={!shown.enabled} invalid={problems.vpinHigh !== null} title="VPIN at or above this, with the book against the order: one tick back" onChange={(vpinHigh) => edit({ vpinHigh })} />
        </Field>
        <Field label="VPIN pause" hint="Off the book" error={problems.vpinPause}>
          <NumberInput value={shown.vpinPause} dim={!shown.enabled} invalid={problems.vpinPause !== null} title="VPIN at or above this, with the book against the order: off the book" onChange={(vpinPause) => edit({ vpinPause })} />
        </Field>
        <Field label="Book against" hint="Imbalance, 0 to 1" error={problems.obiAgainst}>
          <NumberInput value={shown.obiAgainst} dim={!shown.enabled} invalid={problems.obiAgainst !== null} title="How far the weighted book imbalance must lean against the order" onChange={(obiAgainst) => edit({ obiAgainst })} />
        </Field>
        <Field label="Hold" hint={`${HOLD_MIN_S} to ${HOLD_MAX_S} s`} error={problems.hold}>
          <NumberInput value={shown.holdS} suffix="s" dim={!shown.enabled} invalid={problems.hold !== null} title="Seconds a step back or a pause holds at least" onChange={(holdS) => edit({ holdS })} />
        </Field>
      </div>
    </Block>
  );
}

function DmsBlock(props: TabProps) {
  const dms = useStore((s) => s.state?.dms);
  const [confirming, setConfirming] = useState(false);
  if (!dms) {
    return (
      <Block id="dms" title="Dead man's switch" hint="The desk has not said yet." />
    );
  }
  const enabled = dms.enabled ?? true;
  return (
    <Block
      id="dms"
      title="Dead man's switch"
      hint="If KERF stops renewing it, the exchange cancels every open order. Off at every start."
      aside={
        <>
          <span className="num text-read text-fg-dim">{dmsLabel(dms)}</span>
          <Switch
            checked={enabled}
            label="Dead man's switch"
            onChange={(on) => {
              if (on) setConfirming(true);
              else
                post("/api/dms", { on: false })
                  .then(() => props.onError(""))
                  .catch((error) => props.onError(`Dead man's switch: ${explainError(error)}`));
            }}
          />
        </>
      }
      details={
        <>
          <Note>While an engine works, KERF arms Hyperliquid's scheduleCancel 35 s ahead and renews it every 10 s. Off at every start.</Note>
          <Note>{dmsRequirementText(dms.requirement)}</Note>
        </>
      }
    >
      {/* the warning sits right under the switch it is about, in amber, not folded away */}
      <Callout data="dms">
        <span className="font-bold text-amber">Warning. </span>
        {DMS_WARNING}
      </Callout>
      {confirming && (
        <ConfirmDialog title="Turn on the dead man's switch" confirmLabel="Turn on" danger onClose={() => setConfirming(false)} onConfirm={() => post("/api/dms", { on: true })}>
          <p>While an engine works, KERF arms Hyperliquid's scheduleCancel 35 s ahead and renews it every 10 s.</p>
          <p className="mt-2 rounded-ctl border border-amber/60 bg-amber/10 px-3 py-2 text-fg" data-callout="dms">
            <span className="font-bold text-amber">Warning. </span>
            {DMS_WARNING}
          </p>
          <p className="mt-2 text-fg-dim">{dmsConfirmNote(dms.requirement)}</p>
        </ConfirmDialog>
      )}
    </Block>
  );
}

/**
 * Instant Flatten (no confirm). Off by default: the FLATTEN ALL key opens the same confirmation as the button. On: the key flattens
 * every position at once, with no question, for a crash. The button on the screen and the palette keep their confirmation either way.
 */
function InstantFlattenBlock() {
  const trading = useTrading();
  const bindings = useBindings();
  const execHotkeys = useStore((s) => s.execHotkeys);
  const on = trading.instant_flatten;
  const key = bindings.flatten_all || "its key";
  return (
    <Block
      id="instant-flatten"
      title="Instant Flatten (no confirm)"
      hint={on ? `On: ${key} flattens everything at once, with no question asked.` : `Off: ${key} opens the FLATTEN ALL confirmation, like the button. Turn it on for a crash.`}
      aside={
        <>
          <StateWord on={on} warn={on} />
          <Switch checked={on} onChange={(instant_flatten) => saveTrading({ instant_flatten })} label="Instant Flatten (no confirm)" />
        </>
      }
      details={
        <>
          <Note>Off by default. The key is the Flatten All hotkey of the Hotkeys tab (Ctrl+Shift+F unless you moved it) and, like every trading key, it works only while Execution hotkeys are on and the market data is fresh.</Note>
          <Note>On, it sends FLATTEN ALL with the Flatten Slippage Cap above, and sells the spot leg of carry pairs too, unless Unwind spot carry legs is off. The FLATTEN ALL button and the command palette still ask first.</Note>
        </>
      }
    >
      {on && (
        <Callout data="instant-flatten">
          <span className="font-bold text-amber">Warning. </span>
          {key} now closes every position of the account at once, without asking. One wrong press ends every trade you hold, at the slippage cap's prices. Use it for a crash only.
          {!execHotkeys && <span className="mt-1 block text-fg-dim">It does nothing yet: Execution hotkeys are off (switch them on above).</span>}
        </Callout>
      )}
    </Block>
  );
}

/**
 * Allow repeat clicks. Off by default: a double click on a button that sends, or on a price with 1-click trading on, is one order, and so is an
 * entry key pressed twice at once. On: every click and every press of a key is an order (../../pressGuard.ts).
 */
function RepeatClicksBlock() {
  const on = useTrading().allow_repeat_clicks;
  return (
    <Block
      id="repeat-clicks"
      title="Allow repeat clicks"
      hint={on ? "On: every click is an order, a double click is two." : "Off: a double click is one order. Turn it on to click one price many times in a row."}
      aside={
        <>
          <StateWord on={on} warn={on} />
          <Switch checked={on} onChange={(allow_repeat_clicks) => saveTrading({ allow_repeat_clicks })} label="Allow repeat clicks" />
        </>
      }
      details={
        <Note>
          Off, one press is one entry: the second click of a double, a click in the same place or on the same row of the order book within 0.5 s, and the same button or
          key within 0.4 s of its answer send nothing, also when the price or the market has changed in between. Quick clicks on different rows all go. A key held down is
          one press either way.
        </Note>
      }
    />
  );
}

/**
 * Unwind spot carry legs: what FLATTEN ALL does about the spot leg of a carry when nothing is asked (the Instant Flatten key, a request with
 * no choice). On by default: the spot leg of a carry pair opened in KERF is sold with a capped IOC order and the perp short bought back, so a crash never leaves a naked long
 * spot. Spot outside a pair is never sold, whatever this says. The confirmation of the on-screen button shows the same choice (RiskControls.tsx). The core keeps it (`state.flatten.unwind_spot`).
 */
function UnwindSpotBlock(props: TabProps) {
  const view: FlattenView | undefined = useStore((s) => s.state?.flatten);
  const saved = view?.unwind_spot ?? true;
  // what was just asked shows at once; the core's own value takes over when it comes with the next state
  const [asked, setAsked] = useState<boolean | null>(null);
  useEffect(() => {
    if (asked !== null && asked === saved) setAsked(null);
  }, [asked, saved]);
  const on = asked ?? saved;
  const change = (unwind_spot: boolean) => {
    setAsked(unwind_spot);
    const body: FlattenConfigRequest = { unwind_spot };
    post<FlattenView>("/api/flatten/config", body).then(
      () => props.onError(""),
      (failed) => {
        setAsked(null);
        props.onError(`Unwind spot carry legs: ${explainError(failed)}`);
      },
    );
  };
  return (
    <Block
      id="flatten-unwind-spot"
      title="Unwind spot carry legs"
      // both sentences stay in view: what is sold, and what never is
      hint={<>FLATTEN ALL also sells the spot legs of Cash & Carry pairs opened in KERF (capped IOC, no builder fee). Spot you hold outside a pair is never sold.</>}
      aside={
        <>
          <StateWord on={on} warn={!on} />
          <Switch checked={on} onChange={change} label="Unwind spot carry legs" disabled={!view} />
        </>
      }
      details={
        <>
          <Note>The spot leg of a carry is long spot against a short perp. Closing only the perp leaves you naked long in a fall, so this is on by default. Off, only the perps are closed and the carry's spot stays in the wallet. The FLATTEN ALL confirmation starts with this choice and asks while a carry leg of a KERF pair is held, or spot outside a pair stands under an open perp short (it says so; that spot is never sold).</Note>
          <Note>It applies whenever FLATTEN ALL is sent without a choice: the Instant Flatten key (Ctrl+Shift+F when Instant Flatten is on), the emergency button of a failed header, a caller of the automation API. The spot is sold inside the Flatten Slippage Cap; a thin book can leave some, and the desk says so.</Note>
        </>
      }
    />
  );
}

function SoundsFillsBlock() {
  const sound = useSoundEnabled();
  return (
    <Block
      id="sounds-fills"
      title="Sounds for fills"
      hint="A click when a key fires, a tone for a fill and an alarm. The same switch as Sounds in Workspace."
      aside={
        <>
          <StateWord on={sound} />
          <Switch checked={sound} onChange={(on) => (setSoundEnabled(on), on ? toast("Sounds on", "ok") : undefined)} label="Execution sounds" />
        </>
      }
      details={<Note>A click when a hotkey fires, a tone for a fill, a retreat, a radar signal and an alarm.</Note>}
    />
  );
}

export function RiskTab(props: TabProps) {
  const level = props.level;
  return (
    <div className={GROUPS_GAP} data-setup-tab="risk">
      <Group id="execution" title="Execution" hint="What a new order and a hotkey start with.">
        {shows(level, "size-mode") && <SizeModeBlock />}
        {shows(level, "max-notional") && <MaxNotionalBlock />}
        {shows(level, "smart-maker") && <SmartMakerBlock />}
        {shows(level, "auto-be") && <ProtectBlocks />}
        {shows(level, "one-click") && <OneClickBlock {...props} />}
        {shows(level, "repeat-clicks") && <RepeatClicksBlock />}
        {shows(level, "exec-hotkeys") && <ExecHotkeysBlock />}
      </Group>
      <Group id="safety" title="Safety" hint="Limits and guards that protect the account.">
        {shows(level, "tilt-guard") && <TiltGuardSettings />}
        {shows(level, "toxicity") && <ToxicityBlock />}
        {shows(level, "dms") && <DmsBlock {...props} />}
        {shows(level, "flatten-cap") && <FlattenBlock {...props} />}
        {shows(level, "flatten-unwind-spot") && <UnwindSpotBlock {...props} />}
        {shows(level, "instant-flatten") && <InstantFlattenBlock />}
        {shows(level, "crash-mode") && <CrashBlock {...props} />}
        {shows(level, "anti-snipe") && <AntiSnipeBlock {...props} />}
      </Group>
      <Group id="alerts" title="Sound">
        {shows(level, "sounds-fills") && <SoundsFillsBlock />}
      </Group>
    </div>
  );
}
