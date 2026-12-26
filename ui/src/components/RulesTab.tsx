// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The RULES tab of the bottom panel: the matrix of the No-Code rules (one row a rule, a column a
// trigger slot, each trigger a chip coloured by what it is now), Pause all rules, the fire log, and the
// editor that makes a rule. A rule watches one market and fires its actions when its triggers turn
// true; what is said here is the core's own state, pushed as it changes (src/rules.ts has the words).

import { placementOfTask } from "../placement";
import { PlacementBadge } from "./PlacementBadge";
import { useEffect, useState } from "react";
import { cx, fmtTime } from "../format";
import { ACTION_SPECS, DEFAULT_LIMITS, RULES_HELP, STATUS_LABEL, actionChip, actionTitle, cooldownText, draftOf, firesText, newDraft, notionalText, pauseNote, statusTone, triggerChip, triggerTitle, truthOf, type Truth } from "../rules";
import { ensureRules, post, setRules, useStore } from "../store";
import { toast, toastError } from "../toast";
import { usePausePress } from "../usePausePress";
import type { Fire, RulesView, RuleView } from "../types";
import { useLabs } from "../labs";
import { LabsTag } from "./Labs";
import { RuleEditor } from "./RuleEditor";
import { ReferenceConsent } from "./setup/ReferenceConsent";
import { ConfirmDialog, EmptyState } from "./ui";
import type { RuleDraft } from "../rules";

const TRUTH_CLASS: Record<Truth, string> = {
  true: "border-accent/60 bg-accent/10 text-accent",
  false: "border-line text-fg-faint",
  nodata: "border-dashed border-amber/60 text-amber",
};

const TRUTH_WORD: Record<Truth, string> = { true: "true now", false: "false now", nodata: "no data" };

const STATUS_CLASS = { lit: "border-accent/60 bg-accent/10 text-accent", wait: "border-amber/60 bg-amber/10 text-amber", dim: "border-line text-fg-faint" } as const;

function TriggerChip(props: { rule: RuleView; index: number }) {
  const trigger = props.rule.triggers[props.index];
  const truth = truthOf(props.rule.state.truth[props.index]);
  const reading = props.rule.state.readings[props.index] ?? "";
  return (
    <span className={cx("chip max-w-[168px] truncate font-medium normal-case tracking-normal", TRUTH_CLASS[truth])} data-trigger-chip={truth} title={`${triggerTitle(trigger)}\n${TRUTH_WORD[truth]}${reading ? `: ${reading}` : ""}`}>
      <span className={cx("h-1.5 w-1.5 shrink-0 rounded-full", truth === "true" ? "bg-accent" : truth === "false" ? "bg-fg-faint" : "bg-amber")} />
      <span className="truncate">{triggerChip(trigger)}</span>
    </span>
  );
}

async function ask<T>(what: string, run: () => Promise<T>): Promise<T | undefined> {
  try {
    return await run();
  } catch (error) {
    toastError(what, error);
    return undefined;
  }
}

function Row(props: { rule: RuleView; slots: number; onEdit: () => void; onRemove: () => void; onFeeds: () => void }) {
  const { rule } = props;
  const state = rule.state;
  const tone = statusTone(state.status);
  const name = useStore((s) => s.marketByCoin.get(rule.coin)?.name) || rule.coin;
  // a rule that listens for news stays in the matrix while the Labs switch is off (it is armed: never hidden), marked as a Labs one
  const labs = useLabs();
  const newsRule = !labs && rule.triggers.some((trigger) => trigger.kind === "news");
  const toggle = async () => {
    const view = await ask(`Rule "${rule.name}" not ${rule.enabled ? "switched off" : "switched on"}`, () => post<RulesView>("/api/rules/enable", { id: rule.id, enabled: !rule.enabled }));
    if (view) setRules(view);
  };
  return (
    <tr className={cx("hover:bg-ink-800/60", !rule.enabled && "opacity-60")} data-rule-row={rule.id} data-rule-status={state.status}>
      <td className="td max-w-[200px]">
        <div className="truncate font-sans font-semibold text-fg-strong" title={rule.name}>
          {rule.name}
        </div>
        <div className="num flex items-center gap-1.5 truncate text-read text-fg-faint" title={`watches ${rule.coin}`}>
          <span className="truncate">{name}</span>
          {newsRule && <LabsTag title="This rule listens for news: News-to-Trade is a Labs module (hidden while the switch is off), the rule itself keeps working" />}
        </div>
      </td>
      {Array.from({ length: props.slots }, (_, i) => (
        <td key={i} className="td">
          {i < rule.triggers.length ? <TriggerChip rule={rule} index={i} /> : <span className="text-fg-faint">·</span>}
        </td>
      ))}
      <td className="td font-sans text-caption font-semibold uppercase tracking-[0.08em] text-fg-dim" title={rule.match === "all" ? "ALL: fires when every trigger is true." : "ANY: fires when one trigger is true."}>
        {rule.match === "all" ? "All" : "Any"}
      </td>
      <td className="td">
        <span className="flex max-w-[260px] flex-wrap gap-1">
          {rule.actions.map((action, i) => (
            <span key={i} className="chip border-ink-600 font-medium normal-case tracking-normal text-fg" title={actionTitle(action)} data-action-chip={action.kind}>
              {actionChip(action)}
            </span>
          ))}
        </span>
      </td>
      <td className="td text-fg-dim" title="The wait between two fires.">
        {cooldownText(rule.cooldown_s)}
      </td>
      <td className="td text-fg-dim" title="Fires in the last hour, and the most the rule may fire an hour.">
        {firesText(rule)}
      </td>
      <td className="td text-fg-dim" title="What the rule's orders sent in the last hour, and the most it may send.">
        {notionalText(rule)}
      </td>
      <td className="td">
        <span className={cx("chip", STATUS_CLASS[tone])} data-rule-status-chip title={state.detail}>
          {STATUS_LABEL[state.status] ?? String(state.status).toUpperCase()}
        </span>
        {state.status === "needs_feeds" && (
          <button type="button" className="btn btn-sm ml-1 px-1.5 text-read normal-case tracking-normal" data-rule-feeds title="This rule reads a leading market on another venue. It never fires until the read-only market feeds are on." onClick={props.onFeeds}>
            Needs Read-Only Market Feeds: turn on
          </button>
        )}
        {rule.live && (
          <span className="chip ml-1 border-amber/40 bg-amber/10 text-amber" data-rule-live title="LIVE: on a live desk this rule's order actions send real orders.">
            Live
          </span>
        )}
      </td>
      <td className="td text-right">
        <span className="inline-flex items-center gap-1">
          <button type="button" role="switch" aria-checked={rule.enabled} className={cx("btn btn-sm px-1.5 text-read", rule.enabled && "btn-strong")} title={rule.enabled ? "Switch the rule off." : "Switch the rule on."} onClick={() => void toggle()}>
            {rule.enabled ? "On" : "Off"}
          </button>
          <button type="button" className="btn btn-sm px-1.5 text-read" title="Change this rule's market, triggers, actions or limits." onClick={props.onEdit}>
            Edit
          </button>
          <button type="button" className="btn btn-sm px-1.5 text-read hover:text-ask" title="Remove this rule. It asks first." onClick={props.onRemove}>
            Remove
          </button>
        </span>
      </td>
    </tr>
  );
}

function FireLog(props: { log: Fire[] }) {
  const markets = useStore((s) => s.marketByCoin);
  if (props.log.length === 0) {
    return (
      <div data-fire-log-empty>
        <EmptyState className="min-h-0 py-4" title="No rule has fired yet" hint="Each fire is listed here with what every action did." />
      </div>
    );
  }
  return (
    <table className="w-full" data-fire-log>
      <thead>
        <tr>
          {["Time", "Rule", "Market", "Why it fired", "Actions"].map((head) => (
            <th key={head} className="th">
              {head}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {props.log.map((fire, i) => (
          <tr key={`${fire.t_ms}-${fire.rule_id}-${i}`} data-fire-row className="hover:bg-ink-800/60">
            <td className="td text-fg-faint">{fmtTime(fire.t_ms)}</td>
            <td className="td max-w-[160px] truncate font-sans font-semibold text-fg-strong" title={fire.name}>
              {fire.name}
              {fire.paper && (
                <span className="ml-1.5 font-mono text-read font-normal text-fg-faint" title="The desk was on paper: nothing went to the exchange.">
                  paper
                </span>
              )}
            </td>
            <td className="td text-fg-dim">{markets.get(fire.coin)?.name || fire.coin}</td>
            <td className="td max-w-[280px] truncate text-fg-dim" title={fire.why}>
              {fire.why || "-"}
            </td>
            <td className="td">
              <span className="flex flex-wrap gap-x-3 gap-y-0.5 whitespace-normal">
                {fire.actions.map((action, j) => (
                  <span key={j} className={cx("text-read", action.ok ? "text-fg-dim" : "text-ask")} title={action.detail} data-fire-action={action.ok ? "ok" : "failed"}>
                    <span className="font-sans font-semibold uppercase tracking-[0.05em]">{ACTION_SPECS[action.kind]?.label ?? action.kind}</span> {action.ok ? "ok" : "failed"}: {action.detail}
                  </span>
                ))}
              </span>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function RulesTab() {
  const view = useStore((s) => s.rules);
  const selected = useStore((s) => s.state?.selected.coin ?? "");
  const [editing, setEditing] = useState<RuleDraft | null>(null);
  const [removing, setRemoving] = useState<RuleView | null>(null);
  const [help, setHelp] = useState(false);
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState(false);
  const counts = usePausePress(view?.paused ?? false);
  useEffect(() => ensureRules(), []);
  if (!view) return <EmptyState name="rules" title="Reading the rules" hint="Loading the rule list." />;

  const limits = view.limits ?? DEFAULT_LIMITS;
  const slots = Math.max(1, ...view.rules.map((rule) => rule.triggers.length));
  const note = pauseNote(view);
  const pause = async (paused: boolean) => {
    setBusy(true);
    const next = await ask(paused ? "Rules not paused" : "Rules not resumed", () => post<RulesView>("/api/rules/pause", { paused }));
    setBusy(false);
    if (next) setRules(next);
  };

  return (
    <div className="flex min-h-full flex-col" data-rules-tab>
      <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-line px-3 py-2">
        <button
          type="button"
          disabled={busy}
          className={cx("btn btn-sm px-3 text-read", view.paused ? "btn-strong" : "btn-ask")}
          data-rules-pause={view.paused ? "resume" : "pause"}
          title={view.paused ? "Let the rules fire again." : "Stop every rule from firing at once. Rules keep being judged, so you can see what they would do."}
          onClick={(event) => counts(event) && void pause(!view.paused)}
        >
          {view.paused ? "Resume rules" : "Pause all rules"}
        </button>
        <button type="button" className="btn btn-sm px-3 text-read" data-rule-new disabled={view.rules.length >= limits.rules} title={view.rules.length >= limits.rules ? `${limits.rules} rules is the most.` : "Make a rule: a market, its triggers and its actions."} onClick={() => setEditing(newDraft(selected))}>
          New rule
        </button>
        <PlacementBadge info={placementOfTask("rule")} />
        <span className="num text-read text-fg-faint" title={`The desk keeps at most ${limits.rules} rules, each with up to ${limits.triggers} triggers and ${limits.actions} actions, on at most ${limits.coins} markets at once.`}>
          {view.rules.length} of {limits.rules} rules
        </span>
        {note && (
          <span className="min-w-0 truncate text-read font-semibold text-amber" data-rules-paused-note title={note}>
            {note}
          </span>
        )}
        {view.hold?.holding && (
          <span className="min-w-0 truncate text-read font-semibold text-amber" data-rules-hold title="An Anti-Snipe Shield rule is holding the Smart Maker: quotes are pulled and nothing new is posted. Stops and positions are untouched. It resumes by itself.">
            Smart Maker held {Math.max(1, Math.ceil((view.hold.left_ms ?? 0) / 1000))} s{view.hold.by ? ` · ${view.hold.by}` : ""}
          </span>
        )}
        <span className={cx("chip", view.live ? "border-amber/40 bg-amber/10 text-amber" : "border-line text-fg-faint")} title={view.live ? "The desk is LIVE: a rule marked LIVE sends real orders." : "The desk is on paper: a rule's orders are simulated."}>
          {view.live ? "Desk live" : "Desk paper"}
        </span>
        <span className="flex-1" />
        <button type="button" aria-expanded={help} className="btn btn-sm btn-ghost px-2 text-read" title="When a rule fires, and what stops it from firing again at once." onClick={() => setHelp(!help)}>
          How a rule fires
        </button>
      </div>
      {help && (
        <div className="shrink-0 border-b border-line bg-ink-900 px-3 py-2 text-read leading-snug text-fg-dim" data-rules-help>
          {RULES_HELP}
        </div>
      )}
      {view.rules.length === 0 ? (
        <div className="shrink-0" data-rules-empty>
          <EmptyState
            className="min-h-0 py-5"
            title="No rules yet"
            hint="A rule watches one market and raises an alert or starts an order when its triggers are true, within the caps you give it. Use New rule to make one."
          />
        </div>
      ) : (
        <table className="w-full" data-rules-matrix>
          <thead>
            <tr>
              <th className="th">Rule</th>
              {Array.from({ length: slots }, (_, i) => (
                <th key={i} className="th" title={`The ${i + 1}${["st", "nd", "rd"][i] ?? "th"} trigger of each rule.`}>
                  Trigger {i + 1}
                </th>
              ))}
              <th className="th">Match</th>
              <th className="th">Actions</th>
              <th className="th">Cooldown</th>
              <th className="th" title="Fires in the last hour, and the most an hour.">
                Fires / h
              </th>
              <th className="th" title="Sent in the last hour, and the cap.">
                Sent / h
              </th>
              <th className="th">Status</th>
              <th className="th text-right" />
            </tr>
          </thead>
          <tbody>
            {view.rules.map((rule) => (
              <Row key={rule.id} rule={rule} slots={slots} onEdit={() => setEditing(draftOf(rule))} onRemove={() => setRemoving(rule)} onFeeds={() => setAsking(true)} />
            ))}
          </tbody>
        </table>
      )}
      <div className="label shrink-0 border-t border-line px-3 pb-0.5 pt-2">Fire log</div>
      <FireLog log={view.log} />
      {editing && <RuleEditor draft={editing} limits={limits} newsAllowed={view.news_allowed} feedsOn={view.reference_allowed ?? view.news_allowed} onClose={() => setEditing(null)} />}
      <ReferenceConsent open={asking} onClose={() => setAsking(false)} />
      {removing && (
        <ConfirmDialog
          title="Remove rule"
          confirmLabel="Remove"
          danger
          onClose={() => setRemoving(null)}
          onConfirm={async () => {
            setRules(await post<RulesView>("/api/rules/remove", { id: removing.id }));
            toast(`Rule "${removing.name}" removed`, "ok");
          }}
        >
          <p>
            Remove the rule <span className="font-semibold text-fg">{removing.name}</span>? It stops at once; its fires stay in the log.
          </p>
        </ConfirmDialog>
      )}
    </div>
  );
}
