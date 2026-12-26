// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Setup, Risk & Execution: the Anti-Snipe Shield. Three presets of the rules engine for the milliseconds in which a leading venue
// moves before Hyperliquid does: when BTC (or ETH) moves fast on Binance or Coinbase, pull the resting maker orders and hold the
// Smart Maker for a few seconds, so a stale quote is not picked off. A preset is an ordinary rule (the Rules tab shows and edits
// it too), off until its switch is on, and it needs the read-only market feeds: without them it waits and never fires. Stops,
// take-profits and positions are never touched (src/snipePresets.ts has what each one is).

import { useEffect, useMemo, useRef, useState } from "react";
import { explainError } from "../../errors";
import { cx } from "../../format";
import { useReferenceFeeds } from "../../referenceFeeds";
import { STATUS_LABEL } from "../../rules";
import { antiSnipeFacts } from "../../shieldStatus";
import { SNIPE_PRESETS, presetDoes, presetHint, snipeNumbers, snipeProblem, snipeRule, type SnipePreset } from "../../snipePresets";
import { ensureRules, post, setRules, useStore } from "../../store";
import { toast } from "../../toast";
import type { RulesView, RuleView } from "../../types";
import { NumberInput } from "../ui";
import { ReferenceConsent } from "./ReferenceConsent";
import { Block, Line, Note, StateWord, Switch, type TabProps } from "./shared";

/** How long a typed number waits before it is saved into the rule. */
const SAVE_AFTER_MS = 600;

function PresetRow(props: { preset: SnipePreset; rule: RuleView | undefined; live: boolean; onError: (message: string) => void }) {
  const { preset, rule, live } = props;
  const numbers = snipeNumbers(rule, preset);
  const [bps, setBps] = useState(String(numbers.bps));
  const [windowS, setWindowS] = useState(String(numbers.windowS));
  const [busy, setBusy] = useState(false);
  // the rule changed elsewhere (the Rules tab): the typed numbers follow it
  const saved = `${numbers.bps}/${numbers.windowS}`;
  const seen = useRef(saved);
  // the numbers this row sent itself: their coming back (the answer, or the push) is not a change made elsewhere
  const own = useRef(new Set<string>());
  useEffect(() => {
    if (seen.current === saved) return;
    seen.current = saved;
    // the row's own save: the fields hold that number already, or a newer one the person is typing, which is not wiped
    if (own.current.delete(saved)) return;
    own.current.clear();
    setBps(String(numbers.bps));
    setWindowS(String(numbers.windowS));
  }, [saved, numbers.bps, numbers.windowS]);
  const on = rule?.enabled ?? false;
  const problem = snipeProblem(bps, windowS);

  const save = async (enabled: boolean) => {
    const made = snipeRule(preset, Number(bps), Number(windowS), { id: rule?.id, enabled, live, actions: rule?.actions });
    const sent = `${Number(bps)}/${Number(windowS)}`;
    // numbers the rule has already come back as no change: nothing to recognise later
    if (sent !== saved) own.current.add(sent);
    try {
      const view = await post<RulesView>("/api/rules/save", { rule: made });
      setRules(view);
    } catch (error) {
      own.current.delete(sent);
      throw error;
    }
  };
  const toggle = () => {
    if (busy) return;
    setBusy(true);
    const run = on && rule ? post<RulesView>("/api/rules/enable", { id: rule.id, enabled: false }).then(setRules) : problem ? Promise.reject(new Error(problem)) : save(true).then(() => toast(`${preset.title} is on`, "ok"));
    run
      .then(() => props.onError(""))
      .catch((error) => props.onError(`${preset.title}: ${explainError(error)}`))
      .finally(() => setBusy(false));
  };

  // a number typed while the preset is on is saved into its rule a moment after the last key
  useEffect(() => {
    if (!on || !rule || problem) return;
    if (Number(bps) === numbers.bps && Number(windowS) === numbers.windowS) return;
    const timer = setTimeout(() => {
      save(true).then(() => props.onError("")).catch((error) => props.onError(`${preset.title}: ${explainError(error)}`));
    }, SAVE_AFTER_MS);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bps, windowS, on, problem]);

  // the row prints the rule's own status, as the core judges it (ARMED, DRY, PAUSED...): never a word of its own, so it cannot say ARMED
  // while the Shield chip says DRY or PAUSED. Amber for what keeps it from acting: no feeds, not armed for live, the book paused.
  const state = rule?.state;
  const waiting = on && state != null && (state.status === "needs_feeds" || state.status === "dry" || state.status === "paused");
  return (
    <div data-snipe-preset={preset.id} data-snipe-on={on ? "1" : "0"} data-snipe-status={on ? (state?.status ?? "") : "off"}>
      <Line
        className="border-b border-line last:border-b-0"
        lead={<Switch checked={on} onChange={toggle} label={`${preset.title}: ${on ? "On" : "Off"}`} disabled={busy} title={presetDoes(preset, rule)} />}
        label={preset.title}
        hint={presetHint(preset, rule)}
        error={!on || !problem ? null : problem}
        control="w-[236px]"
      >
        <div className="grid grid-cols-2 gap-2">
          <NumberInput value={bps} onChange={setBps} suffix="bps" invalid={problem !== null && snipeProblem(bps, "1") !== null} title={`${preset.title}: the move that fires it, in bps`} />
          <NumberInput value={windowS} onChange={setWindowS} suffix="s" step="0.1" invalid={problem !== null && snipeProblem("1", windowS) !== null} title={`${preset.title}: the time it has to happen in, in seconds`} />
        </div>
      </Line>
      {on && state && (
        <div className={cx("pb-1.5 pl-[44px] text-read", waiting ? "text-amber" : "text-fg-dim")} data-snipe-state={state.status}>
          {STATUS_LABEL[state.status] ?? String(state.status).toUpperCase()} · {state.detail}
        </div>
      )}
    </div>
  );
}

export function AntiSnipeBlock(props: TabProps) {
  const rules = useStore((s) => s.rules);
  const feeds = useReferenceFeeds();
  const [asking, setAsking] = useState(false);
  useEffect(() => ensureRules(), []);
  // the same reading the Shield chip of the forms uses (src/shieldStatus.ts): the feeds, the rule of each preset, how many are on
  // and whether they are armed for a live desk (one switch for the presets; each one is a rule with the usual LIVE switch)
  const feedsEnabled = feeds?.enabled ?? null;
  const { feedsOn, found, active, live } = useMemo(() => antiSnipeFacts(rules, feedsEnabled), [rules, feedsEnabled]);
  const holding = rules?.hold?.holding ? rules.hold : null;
  const setLive = (value: boolean) => {
    const changed = SNIPE_PRESETS.flatMap((preset, i) => {
      const rule = found[i];
      return rule ? [snipeRule(preset, snipeNumbers(rule, preset).bps, snipeNumbers(rule, preset).windowS, { id: rule.id, enabled: rule.enabled, live: value, actions: rule.actions })] : [];
    });
    (async () => {
      let view: RulesView | null = null;
      for (const rule of changed) view = await post<RulesView>("/api/rules/save", { rule });
      if (view) setRules(view);
    })()
      .then(() => props.onError(""))
      .catch((error) => props.onError(`Anti-Snipe Shield: ${explainError(error)}`));
  };
  return (
    <Block
      id="anti-snipe"
      title="Anti-Snipe Shield"
      hint="When BTC or ETH moves fast on Binance or Coinbase, it pulls your resting maker orders for a few seconds. Off until you switch a preset on."
      aside={
        <>
          {!feedsOn && (
            <button type="button" className="btn" data-snipe-feeds title="The presets read the public quotes of Binance and Coinbase: they need the read-only market feeds" onClick={() => setAsking(true)}>
              Turn on market feeds
            </button>
          )}
          <StateWord on={active > 0}>{active > 0 ? `${active} on` : "Off"}</StateWord>
        </>
      }
      details={
        <>
          <Note>
            Each switch makes an ordinary rule you can also see, edit and count in the Rules tab (its name starts with Anti-Snipe). The rule is judged on every quote of the leading venue, so it reacts in the milliseconds the quote takes to reach the desk, not once a second. It never fires while the read-only market feeds are off: the Rules tab says NEEDS FEEDS.
          </Note>
          <Note>Pulled orders are the resting maker orders of Smart Makers, ladders, pairs and TWAP slices, and your own plain limit orders. Exchange stops, take-profits, reduce-only orders and positions are never touched. The hold ends by itself; a new quote asked for meanwhile waits for it.</Note>
          <Note>On a live desk a rule acts only if it is armed for live (the same Live switch every rule has): the switch below arms the presets that are on. Off, it alerts what it would have done.</Note>
        </>
      }
    >
      {holding && (
        <div className="rounded-ctl border border-amber/50 bg-amber/10 px-3 py-2 text-read text-amber" data-snipe-holding>
          Smart Maker held for {Math.max(1, Math.ceil((holding.left_ms ?? 0) / 1000))} s{holding.by ? ` by ${holding.by}` : ""}: quotes pulled, stops and positions untouched.
        </div>
      )}
      <div data-snipe-presets>
        {SNIPE_PRESETS.map((preset, i) => (
          <PresetRow key={preset.id} preset={preset} rule={found[i]} live={live} onError={props.onError} />
        ))}
      </div>
      <Line label="Armed for a live desk" hint="On a live desk the presets that are on act for real. Off, they only alert what they would have done." lead={<Switch checked={live} onChange={setLive} label={`Anti-Snipe presets armed for live: ${live ? "On" : "Off"}`} disabled={found.every((rule) => !rule)} />} />
      <ReferenceConsent open={asking} onClose={() => setAsking(false)} />
    </Block>
  );
}
