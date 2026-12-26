// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The editor of one rule: its name and market, ALL / ANY, the triggers and the actions as typed
// fields, the limits and the LIVE switch. The fields are drawn from the table in src/rules.ts, so a
// kind the core knows is a kind the editor offers. The page checks the draft with the core's limits
// (`buildRule`); what the core answers to a save is final and is shown under the editor as it comes.

import { useEffect, useMemo, useRef, useState } from "react";
import { cx } from "../format";
import {
  ACTION_KINDS,
  ACTION_SPECS,
  LIVE_WARNING,
  MAX_NAME_CHARS,
  TRIGGER_KINDS,
  TRIGGER_SPECS,
  WHALE_INTENTS,
  buildRule,
  countsNotional,
  newAction,
  newTrigger,
  placesOrders,
  printsNote,
  type ActionKind,
  type Draft,
  type FieldSpec,
  type RuleDraft,
  type TriggerKind,
} from "../rules";
import { botsApi } from "../botsDeskApi";
import { isSpot } from "../carry";
import { botsHolding, followMarket, type WrittenFor } from "../ruleExamples";
import { useLabs } from "../labs";
import { post, setRules, useStore } from "../store";
import { toast } from "../toast";
import type { RulesLimits, RulesView } from "../types";
import { MoreSettings, openFold } from "./page/fold";
import { Notice } from "./page/parts";
import { ReferenceConsent } from "./setup/ReferenceConsent";
import { ActionButton, ErrorLine, Modal, NumberInput, Segmented, Toggle } from "./ui";
import { Select } from "./Select";

/** the fold of the settings few people change: its state is remembered */
const MORE = "rule-more";

/** One field of a trigger or an action, drawn from its spec. */
function FieldInput(props: { spec: FieldSpec; value: string; onChange: (value: string) => void }) {
  const { spec, value } = props;
  if (spec.type === "number") return <NumberInput value={value} onChange={props.onChange} suffix={spec.suffix} placeholder={spec.optional ? "none" : undefined} title={spec.title ?? spec.label} />;
  if (spec.type === "choice") {
    return <Segmented small value={value} onChange={props.onChange} options={(spec.choices ?? []).map((choice) => ({ value: choice.value, label: choice.label }))} />;
  }
  if (spec.type === "intents") {
    const on = new Set(value.split(",").filter(Boolean));
    return (
      <span className="flex flex-wrap gap-1" role="group" aria-label={spec.label}>
        {WHALE_INTENTS.map((intent) => (
          <button
            key={intent}
            type="button"
            aria-pressed={on.has(intent)}
            className={cx("seg-group seg-group-sm px-1.5 text-read font-medium", on.has(intent) ? "seg-on" : "text-fg-dim hover:text-fg")}
            onClick={() => {
              const next = new Set(on);
              if (next.has(intent)) next.delete(intent);
              else next.add(intent);
              props.onChange(WHALE_INTENTS.filter((name) => next.has(name)).join(","));
            }}
          >
            {intent.replace("_", " ")}
          </button>
        ))}
      </span>
    );
  }
  return <input className="field" value={value} title={spec.title ?? spec.label} aria-label={spec.label} placeholder={spec.placeholder} maxLength={spec.type === "time" ? 5 : 240} spellCheck={false} onChange={(event) => props.onChange(event.target.value)} />;
}

function FieldRow(props: { specs: readonly FieldSpec[]; values: Record<string, string>; onChange: (key: string, value: string) => void }) {
  return (
    <div className="flex flex-wrap items-start gap-x-3 gap-y-1.5">
      {props.specs.map((spec) => (
        <label key={spec.key} className={cx("block", spec.type === "intents" || spec.type === "text" ? "min-w-[260px] flex-1" : spec.type === "choice" ? "min-w-[120px]" : "w-[116px]")} title={spec.title}>
          <span className="label mb-0.5 block">{spec.label}</span>
          <FieldInput spec={spec} value={props.values[spec.key] ?? ""} onChange={(value) => props.onChange(spec.key, value)} />
        </label>
      ))}
    </div>
  );
}

function ItemShell(props: { index: number; title: string; onRemove: () => void; removable: boolean; kindPicker: React.ReactNode; hint: string; children: React.ReactNode }) {
  return (
    <div className="rounded-ctl inset p-2" data-editor-item>
      <div className="mb-1.5 flex items-center gap-2">
        <span className="num w-4 shrink-0 text-read text-fg-faint">{props.index + 1}</span>
        {props.kindPicker}
        <span className="min-w-0 flex-1 truncate text-read text-fg-faint" title={props.hint}>
          {props.hint}
        </span>
        <button type="button" className="btn btn-sm btn-ghost px-1.5 text-read" disabled={!props.removable} title={props.removable ? `Remove this ${props.title}.` : `A rule needs at least one ${props.title}.`} onClick={props.onRemove}>
          Remove
        </button>
      </div>
      {props.children}
    </div>
  );
}

export function RuleEditor(props: { draft: RuleDraft; limits: RulesLimits; newsAllowed: boolean; /** the read-only market feeds are on (default: as `newsAllowed`) */ feedsOn?: boolean; onClose: () => void }) {
  const [draft, setDraft] = useState<RuleDraft>(props.draft);
  const [error, setError] = useState("");
  const [asking, setAsking] = useState(false);
  const markets = useStore((s) => s.markets);
  const live = useStore((s) => s.rules?.live ?? false);
  const coins = useMemo(() => [...markets].sort((a, b) => b.volume - a.volume).map((market) => market.coin), [markets]);
  const { limits } = props;
  const set = (patch: Partial<RuleDraft>) => {
    setError("");
    setDraft((current) => ({ ...current, ...patch }));
  };
  // what X-Ray sees of the market: a whale trigger is offered only what can come
  const xray = useStore((s) => s.xray?.config);
  const market = markets.find((m) => m.coin === draft.coin);
  const prints = xray && market ? { on: xray.enabled, from: xray.min_print_usd, watched: xray.watch.length > 0, perp: !isSpot(market) } : undefined;
  // the markets where a bot holds a position: a rule reads and closes the whole of it
  const [botsHold, setBotsHold] = useState<ReadonlyMap<string, string>>(new Map());
  useEffect(() => {
    let open = true;
    botsApi.state().then(
      (answer) => open && setBotsHold(botsHolding(answer.bots, live)),
      () => {}, // a desk without bots has no such answer
    );
    return () => {
      open = false;
    };
  }, [live]);
  const holder = botsHold.get(draft.coin);
  const closes = draft.actions.some((action) => action.kind === "close_position");
  const readsPosition = closes || draft.triggers.some((trigger) => ["pnl_above", "pnl_below", "position"].includes(trigger.kind));
  const built = buildRule(draft, { limits, newsAllowed: props.newsAllowed, coins, prints });
  const problems = built.ok ? [] : built.problems;
  const orders = placesOrders(draft.actions);
  const capped = countsNotional(draft.actions);
  const trades = orders || draft.live;
  // what is still missing is said after the first press of Add rule, not over a form nobody has filled in yet
  const [tried, setTried] = useState(false);
  const wrong = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (tried) wrong.current?.scrollIntoView({ block: "nearest" });
  }, [tried]);
  const editing = draft.id !== undefined;
  // the news trigger is News-to-Trade's: offered only with the Experimental / Labs switch on (one the rule already holds stays listed, below)
  const labs = useLabs();
  const kinds = TRIGGER_KINDS.filter((kind) => kind !== "news" || (props.newsAllowed && labs));
  // a rule that reads a leading market on another venue waits for the read-only market feeds
  const readsLeader = draft.triggers.some((trigger) => trigger.kind === "reference_move");

  // the words and the price an example wrote for its market are written again when the market changes; the person's own are left alone
  const written = useRef<WrittenFor>({ coin: props.draft.coin, px: props.draft.triggers.find((trigger) => trigger.kind === "price_above")?.values.px ?? "" });
  const setMarket = (coin: string) => {
    if (editing || coin === written.current.coin || !coins.includes(coin)) return set({ coin });
    const moved = followMarket(draft, written.current, coin, markets.find((market) => market.coin === coin)?.mark);
    written.current = moved.written;
    set(moved.draft);
  };

  const setTrigger = (index: number, next: Draft<TriggerKind>) => set({ triggers: draft.triggers.map((trigger, i) => (i === index ? next : trigger)) });
  const setAction = (index: number, next: Draft<ActionKind>) => set({ actions: draft.actions.map((action, i) => (i === index ? next : action)) });

  const save = async () => {
    if (!built.ok) {
      if (built.problems.some((problem) => /^(Cooldown|Fires an hour):/.test(problem))) openFold(MORE);
      setTried(true);
      return;
    }
    const view = await post<RulesView>("/api/rules/save", { rule: built.rule });
    setRules(view);
    toast(`Rule "${built.rule.name}" ${editing ? "saved" : "added"}`, "ok");
    props.onClose();
  };

  const cap = (
    <label className="block" data-rule-cap title="The most the rule's Smart Maker may send in any 60 minutes, in dollars. Closing a position only reduces and is not counted.">
      <span className="label mb-0.5 block">Most it may send an hour</span>
      <NumberInput value={draft.maxNotional} onChange={(maxNotional) => set({ maxNotional })} suffix="USD" placeholder="10 to 1,000,000" />
    </label>
  );

  return (
    <>
      <Modal
        title={editing ? `Edit rule ${draft.id}` : "New rule"}
        label={editing ? "Edit rule" : "New rule"}
        width={760}
        onClose={props.onClose}
        data={{ "rule-editor": "" }}
        footer={
          <>
            <button type="button" className="btn" title="Close the editor without saving." onClick={props.onClose}>
              Cancel
            </button>
            <ActionButton className="btn-lime px-3" title={editing ? "Saves the rule as it stands here." : "Saves the rule. It starts to watch at once."} blocked={tried && problems.length > 0 ? `${problems[0]}${problems.length > 1 ? ` (and ${problems.length - 1} more)` : ""}` : null} onError={(message) => built.ok && setError(message)} onClick={save}>
              {editing ? "Save rule" : "Add rule"}
            </ActionButton>
          </>
        }
      >
        <div className="space-y-3">
          <div className="grid grid-cols-[1fr_200px] items-end gap-3 max-[860px]:grid-cols-1">
            <label className="block">
              <span className="label mb-0.5 block">Name</span>
              <input className="field" value={draft.name} maxLength={MAX_NAME_CHARS + 20} placeholder="Whale buy at the zone" aria-label="Rule name" title="What the rule is called in the list and in the fire log." onChange={(event) => set({ name: event.target.value })} />
            </label>
            <label className="block">
              <span className="label mb-0.5 block">Market</span>
              <input className="field" list="rule-markets" value={draft.coin} aria-label="Market the rule watches" title="The market this rule watches, as Hyperliquid names it: BTC, ETH, xyz:NVDA, HYPE/USDC." spellCheck={false} onChange={(event) => setMarket(event.target.value.trim())} />
              <datalist id="rule-markets">
                {coins.slice(0, 400).map((coin) => (
                  <option key={coin} value={coin} />
                ))}
              </datalist>
            </label>
          </div>

          <section data-editor-triggers>
            <div className="mb-1 flex items-center justify-between">
              <span className="text-value font-semibold text-fg">When <span className="font-normal text-fg-faint">{draft.triggers.length} of {limits.triggers}</span></span>
              <button type="button" className="btn btn-sm px-2 text-read" title={draft.triggers.length >= limits.triggers ? `${limits.triggers} triggers is the most a rule has.` : "Add a condition the rule watches."} disabled={draft.triggers.length >= limits.triggers} onClick={() => set({ triggers: [...draft.triggers, newTrigger("price_above")] })}>
                Add trigger
              </button>
            </div>
            <div className="space-y-1.5">
              {draft.triggers.map((trigger, index) => {
                const spec = TRIGGER_SPECS[trigger.kind];
                return (
                  <ItemShell
                    key={index}
                    index={index}
                    title="trigger"
                    removable={draft.triggers.length > 1}
                    onRemove={() => set({ triggers: draft.triggers.filter((_, i) => i !== index) })}
                    hint={spec.hint}
                    kindPicker={
                      // a news trigger already in the rule stays listed, so the select shows it
                      <Select className="w-[190px]" label={`Trigger ${index + 1} kind`} title="What this trigger watches for." value={trigger.kind} options={(kinds.includes(trigger.kind) ? kinds : [...kinds, trigger.kind]).map((kind) => ({ value: kind, label: TRIGGER_SPECS[kind].label }))} onChange={(kind) => setTrigger(index, newTrigger(kind))} />
                    }
                  >
                    <FieldRow specs={spec.fields} values={trigger.values} onChange={(key, value) => setTrigger(index, { ...trigger, values: { ...trigger.values, [key]: value } })} />
                    {trigger.kind === "whale_print" && prints && (
                      <p className="mt-1.5 text-read text-fg-faint" data-editor-prints>
                        {printsNote(prints)}
                      </p>
                    )}
                  </ItemShell>
                );
              })}
            </div>
          </section>

          <section data-editor-actions>
            <div className="mb-1 flex items-center justify-between">
              <span className="text-value font-semibold text-fg">Do <span className="font-normal text-fg-faint">{draft.actions.length} of {limits.actions}</span></span>
              <button type="button" className="btn btn-sm px-2 text-read" title={draft.actions.length >= limits.actions ? `${limits.actions} actions is the most a rule has.` : "Add something the rule does when it fires."} disabled={draft.actions.length >= limits.actions} onClick={() => set({ actions: [...draft.actions, newAction("alert")] })}>
                Add action
              </button>
            </div>
            <div className="space-y-1.5">
              {draft.actions.map((action, index) => {
                const spec = ACTION_SPECS[action.kind];
                return (
                  <ItemShell
                    key={index}
                    index={index}
                    title="action"
                    removable={draft.actions.length > 1}
                    onRemove={() => set({ actions: draft.actions.filter((_, i) => i !== index) })}
                    hint={spec.hint}
                    kindPicker={
                      <Select className="w-[190px]" label={`Action ${index + 1} kind`} title="What the rule does when it fires." value={action.kind} options={ACTION_KINDS.map((kind) => ({ value: kind, label: ACTION_SPECS[kind].label }))} onChange={(kind) => setAction(index, newAction(kind))} />
                    }
                  >
                    {spec.fields.length > 0 ? <FieldRow specs={spec.fields} values={action.values} onChange={(key, value) => setAction(index, { ...action, values: { ...action.values, [key]: value } })} /> : <div className="text-read text-fg-faint">Nothing to set.</div>}
                  </ItemShell>
                );
              })}
            </div>
          </section>

          {capped && <div className="max-w-[260px]">{cap}</div>}
          <MoreSettings id={MORE} data={{ "data-editor-more": "" }} now={[`${draft.cooldown || "?"} s between fires`, `at most ${draft.maxFires || "?"} fires an hour`, draft.match === "all" ? "all triggers must be true" : "any one trigger is enough"]}>
            <div className="grid grid-cols-[repeat(3,minmax(0,1fr))] items-end gap-3 max-[860px]:grid-cols-1" data-editor-limits>
              <label className="block" title="After it fires, the rule waits this long before it can fire again: 0 to 86,400 s.">
                <span className="label mb-0.5 block">Cooldown</span>
                <NumberInput value={draft.cooldown} onChange={(cooldown) => set({ cooldown })} suffix="s" step="1" />
              </label>
              <label className="block" title="The most times the rule fires in any 60 minutes: 1 to 60.">
                <span className="label mb-0.5 block">Fires an hour, at most</span>
                <NumberInput value={draft.maxFires} onChange={(maxFires) => set({ maxFires })} suffix="/h" step="1" />
              </label>
            <div className="min-w-0">
                <span className="label mb-0.5 block">Triggers must be</span>
                <Segmented
                  small
                  value={draft.match}
                  onChange={(match) => set({ match })}
                  options={[
                    { value: "all", label: "All true", title: "ALL: the rule fires when every trigger is true" },
                    { value: "any", label: "Any true", title: "ANY: the rule fires when one trigger is true" },
                  ]}
                />
              </div>
            </div>
          </MoreSettings>

          {/* Live is about real orders: a rule that sends none has nothing to allow (a switch left on stays in sight) */}
          <section className={cx("grid gap-3", trades && "grid-cols-2 max-[860px]:grid-cols-1")}>
            <div className="rounded-ctl inset px-3 py-2">
              <Toggle checked={draft.enabled} onChange={(enabled) => set({ enabled })} label={`Enabled: ${draft.enabled ? "On" : "Off"}`} hint="A switched-off rule is not watched." />
            </div>
            {trades && (
              <div className={cx("rounded-ctl border px-3 py-2", draft.live ? "border-amber/40 bg-amber/10" : "inset")} data-rule-live-switch>
                <Toggle checked={draft.live} onChange={(value) => set({ live: value })} label={`Live: ${draft.live ? "On" : "Off"}`} hint="Lets the rule trade real money on a live desk." title={LIVE_WARNING} />
                <div className={cx("mt-1 text-read leading-snug", draft.live ? "text-amber" : "text-fg-faint")}>{live ? "This desk is LIVE. " : "This desk is on paper. "}Live lets the rule send real orders on a live desk{capped ? ", within its hourly cap" : ""}. Off: on a live desk its order actions are skipped and an alert says what would have been sent.</div>
              </div>
            )}
          </section>

          {holder && readsPosition && (
            <Notice data={{ "data-editor-bot-holds": holder }}>
              {holder}, a bot, holds the position on {market?.name || draft.coin}. This rule {closes ? "closes" : "reads"} the whole position of the market, the bot's included. A bot has limits of its own on its card in Bots.
            </Notice>
          )}
          {readsLeader && !(props.feedsOn ?? props.newsAllowed) && (
            <Notice data={{ "data-editor-needs-feeds": "" }}>
              <div className="flex items-center gap-2">
              <span className="flex-1">This rule reads a leading market on another venue. It needs the read-only market feeds: it can be saved, and it never fires until they are on.</span>
              <button type="button" className="btn btn-sm shrink-0 px-2 text-read" onClick={() => setAsking(true)}>
                Turn on
              </button>
              </div>
            </Notice>
          )}
          {tried && problems.length > 0 && (
            <div ref={wrong}>
              <Notice tone="bad" role="alert" data={{ "data-editor-problems": "" }}>
                {problems.map((problem) => (
                  <div key={problem}>{problem}</div>
                ))}
              </Notice>
            </div>
          )}
          <ErrorLine message={error} />
        </div>
      </Modal>
      <ReferenceConsent open={asking} onClose={() => setAsking(false)} />
    </>
  );
}
