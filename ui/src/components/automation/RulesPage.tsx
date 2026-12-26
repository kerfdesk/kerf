// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The RULES page of AUTOMATION on the owner's layout of 19.12 (v130/design/automation-rules): the rules in one dense table (a switch, the rule, WHEN
// it fires, THEN what it does, its fires today and the last one), the fire log under it with what each action did, and the chosen rule's card
// on the right (WHEN, THEN, its caps, the fires of the last 24 hours on a strip). With no rule yet the page is one phrase and four ready ones (v1.3.1). Everything is the core's own state, pushed as it changes
// (src/rules.ts has the words); the editor that makes a rule is the one of the classic desk (RuleEditor).
//
// What the desk does not have and the page does not draw: a rule's "would have fired" over the last 24 hours (the strip shows the fires that
// happened, from the fire log, which keeps the last 100 of all rules) and a count of fires of "today" that does not come from that log.

import { Fragment, useEffect, useState } from "react";
import { deskClock, deskTimeHead, useDeskZone } from "../../deskTime";
import { useDesk } from "../../deskShell";
import { cx } from "../../format";
import { placementOfTask, placementTitle } from "../../placement";
import {
  ACTION_SPECS,
  DEFAULT_LIMITS,
  RULES_HELP,
  ACTION_KINDS,
  STATUS_LABEL,
  TRIGGER_KINDS,
  actionTitle,
  actionWords,
  cooldownText,
  countsNotional,
  draftOf,
  newDraft,
  notionalText,
  pauseNote,
  statusTone,
  triggerTitle,
  triggerWords,
  truthOf,
  type RuleDraft,
} from "../../rules";
import { botsApi } from "../../botsDeskApi";
import { RULE_EXAMPLES, botsHolding, exampleDraft, ownMarket, type RuleExampleId } from "../../ruleExamples";
import { ensureRules, getSnapshot, post, setRules, useStore } from "../../store";
import { toast, toastError } from "../../toast";
import { usePausePress } from "../../usePausePress";
import type { Fire, RulesView, RuleView } from "../../types";
import { useLabs } from "../../labs";
import { LabsTag } from "../Labs";
import { RuleEditor } from "../RuleEditor";
import { ReferenceConsent } from "../setup/ReferenceConsent";
import { Switch } from "../setup/shared";
import { Icon } from "../Rows";
import { ConfirmDialog, Modal } from "../ui";
import { DataTable, type Column } from "../kit";
import { Fold } from "../page/fold";
import { Empty, Notice, PagePanel, State } from "../page/parts";
import { BarRight } from "./frame";
import {
  actionLines,
  firesSince,
  lastFiredText,
  orderSide,
  rulesOfText,
  stripPosition,
  stripStart,
  dayStartMs,
} from "./words";

async function ask<T>(
  what: string,
  run: () => Promise<T>,
): Promise<T | undefined> {
  try {
    return await run();
  } catch (error) {
    toastError(what, error);
    return undefined;
  }
}

const TONE_INK = {
  lit: "bv-ink-lime",
  wait: "bv-ink-amber",
  dim: "bv-ink-dim",
} as const;

function RuleName(props: { rule: RuleView }) {
  const { rule } = props;
  const state = rule.state;
  // a rule whose Live switch is off acts on paper and only alerts on a live desk (the core's word for it is "dry"): a warning on a live desk alone
  const live = useStore((s) => s.rules?.live ?? false);
  const dry = state.status === "dry";
  const tone = dry && !live ? "dim" : statusTone(state.status);
  const name =
    useStore((s) => s.marketByCoin.get(rule.coin)?.name) || rule.coin;
  // a rule that listens for news stays in the table while the Labs switch is off (it is armed: never hidden), marked as a Labs one
  const labs = useLabs();
  const newsRule =
    !labs && rule.triggers.some((trigger) => trigger.kind === "news");
  return (
    <div
      className="min-w-0 font-sans"
      data-rule-row={rule.id}
      data-rule-status={state.status}
    >
      <div
        className="max-w-[220px] truncate text-value font-semibold"
        title={rule.name}
      >
        {rule.name}
      </div>
      <div
        className="mono flex max-w-[260px] items-center gap-1.5 text-read bv-ink-dim"
        title={`watches ${rule.coin}`}
      >
        <span className="truncate">
          {name} ·{" "}
          <span
            className={TONE_INK[tone]}
            data-rule-status-chip
            title={state.detail}
          >
            {tone === "wait" ? "! " : ""}
            {dry ? "Live is off" : (STATUS_LABEL[state.status] ?? String(state.status)).toLowerCase()}
          </span>
        </span>
        {rule.live && (
          <span
            data-rule-live
            title="LIVE: on a live desk this rule's order actions send real orders."
          >
            <State tone="live">Live</State>
          </span>
        )}
        {newsRule && (
          <LabsTag title="This rule listens for news: News-to-Trade is a Labs module (hidden while the switch is off), the rule itself keeps working" />
        )}
      </div>
    </div>
  );
}

function Trigger(props: { rule: RuleView; index: number }) {
  const trigger = props.rule.triggers[props.index];
  const truth = truthOf(props.rule.state.truth[props.index]);
  const reading = props.rule.state.readings[props.index] ?? "";
  const words =
    truth === "true" ? "true now" : truth === "false" ? "false now" : "no data";
  return (
    <span
      data-trigger-chip={truth}
      title={`${triggerTitle(trigger)}\n${words}${reading ? `: ${reading}` : ""}`}
    >
      {truth === "true" && (
        <span className="bv-dot bv-bg-lime mr-1.5 inline-block align-middle" />
      )}
      {truth === "nodata" && <span className="bv-ink-amber mr-1">?</span>}
      {triggerWords(trigger)}
    </span>
  );
}

function When(props: { rule: RuleView }) {
  const { rule } = props;
  return (
    <span className="block max-w-[300px] whitespace-normal font-sans text-value text-fg-dim">
      {rule.triggers.map((_, i) => (
        <Fragment key={i}>
          {i > 0 && (
            <span className="text-fg-faint">
              {" "}
              {rule.match === "all" ? "and" : "or"}{" "}
            </span>
          )}
          <Trigger rule={rule} index={i} />
        </Fragment>
      ))}
    </span>
  );
}

function Then(props: { rule: RuleView }) {
  const { rule } = props;
  return (
    <span className="block max-w-[260px] whitespace-normal font-sans text-value">
      {rule.actions.map((action, i) => {
        const side = orderSide(action);
        return (
          <Fragment key={i}>
            {i > 0 && <span className="text-fg-faint"> · </span>}
            <span
              className={cx(
                !rule.enabled
                  ? "bv-ink-dim"
                  : side === "buy"
                    ? "bv-ink-lime"
                    : side === "sell"
                      ? "bv-ink-sky"
                      : "bv-ink-fg",
              )}
              title={actionTitle(action)}
              data-action-chip={action.kind}
            >
              {actionWords(action)}
            </span>
          </Fragment>
        );
      })}
    </span>
  );
}

interface LogLine {
  key: string;
  fire: Fire;
  index: number;
}

/** The log as the layout has it: a row for each action of a fire, the fire's reason on the first. */
function logLines(log: readonly Fire[]): LogLine[] {
  const out: LogLine[] = [];
  log.forEach((fire, i) => {
    const count = Math.max(1, fire.actions.length);
    for (let j = 0; j < count; j += 1)
      out.push({
        key: `${fire.t_ms}-${fire.rule_id}-${i}-${j}`,
        fire,
        index: j,
      });
  });
  return out;
}

function FireTable(props: { log: Fire[] }) {
  const markets = useStore((s) => s.marketByCoin);
  const rows = logLines(props.log);
  const columns: Column<LogLine>[] = [
    {
      key: "t",
      head: deskTimeHead(),
      left: true,
      cell: ({ fire, index }) => (
        <span
          className="text-fg-faint"
          data-fire-row={index === 0 ? "" : undefined}
        >
          {deskClock(fire.t_ms)}
        </span>
      ),
    },
    {
      key: "rule",
      head: "Rule",
      left: true,
      cell: ({ fire, index }) => (
        <span
          className="font-sans font-semibold"
          title={`${fire.name} on ${markets.get(fire.coin)?.name || fire.coin}`}
        >
          {fire.name}
          {fire.paper && index === 0 && (
            <span
              className="ml-1.5 font-mono text-read font-normal text-fg-faint"
              title="The desk was on paper: nothing went to the exchange."
            >
              paper
            </span>
          )}
        </span>
      ),
    },
    {
      key: "why",
      head: "Why it fired",
      left: true,
      cell: ({ fire, index }) =>
        index === 0 ? (
          <span
            className="block max-w-[280px] truncate text-read text-fg-dim"
            title={fire.why}
          >
            {fire.why || "not recorded"}
          </span>
        ) : (
          <span className="text-read text-fg-faint">same fire</span>
        ),
    },
    {
      key: "action",
      head: "Action",
      left: true,
      cell: ({ fire, index }) => {
        const action = fire.actions[index];
        return (
          <span className="font-sans text-value text-fg-dim">
            {action ? (ACTION_SPECS[action.kind]?.label ?? action.kind) : "no action"}
          </span>
        );
      },
    },
    {
      key: "result",
      head: "Result",
      left: true,
      cell: ({ fire, index }) => {
        const action = fire.actions[index];
        if (!action) return <span className="bv-ink-dim">none</span>;
        const order =
          action.kind === "smart_maker" || action.kind === "close_position";
        return (
          <span
            className={cx(
              "block max-w-[340px] truncate font-sans text-value",
              action.ok ? (order ? "bv-ink-lime" : "bv-ink-fg") : "bv-ink-red",
            )}
            title={action.detail}
            data-fire-action={action.ok ? "ok" : "failed"}
          >
            {action.ok ? "" : "✕ "}
            {action.detail}
          </span>
        );
      },
    },
  ];
  return (
    <div data-fire-log>
      <DataTable
        label="Fire log"
        rows={rows}
        rowKey={(row) => row.key}
        columns={columns}
      />
    </div>
  );
}

function FireLog(props: { log: Fire[] }) {
  return (
    <PagePanel
      title="Fire log"
      sub="every fire, with what each action did"
      flush
      className="flex-1"
      bodyClass="pg-scroll"
      data={{ "data-kit-card": "fire-log" }}
    >
      {props.log.length === 0 ? (
        <div className="flex flex-1" data-fire-log-empty>
          <Empty title="No rule has fired yet">
            Each fire is listed here with what every action did.
          </Empty>
        </div>
      ) : (
        <FireTable log={props.log} />
      )}
    </PagePanel>
  );
}

/** The four ready rules, each a card that opens the editor filled in. */
function ExampleCards(props: { coin: string; className?: string; onUse: (id: RuleExampleId) => void }) {
  return (
    <ul className={cx("pg-start-cards", props.className)}>
      {RULE_EXAMPLES.map((example) => (
        <li key={example.id} data-rule-example={example.id}>
          <span className="pg-start-icon" aria-hidden="true">
            <Icon name={example.icon} size={18} />
          </span>
          <span className="mt-3 text-value text-fg-faint">When</span>
          <span className="text-title font-semibold text-fg-strong">
            <span data-public="prices">{example.when(props.coin)}</span>
          </span>
          <span className="mt-2 text-value text-fg-faint">Do</span>
          <span className="text-title font-semibold text-fg-strong">
            {example.then}
          </span>
          <button
            type="button"
            className="btn btn-lg w-full text-value"
            data-public="prices"
            aria-label={`Use this: when ${example.when(props.coin)}, ${example.then}`}
            title="Opens the editor filled in. Nothing is on until you press Add rule."
            onClick={() => props.onUse(example.id)}
          >
            Use this
          </button>
        </li>
      ))}
    </ul>
  );
}

/** What an empty rule offers: the kinds of triggers and actions, counted. */
const emptyOffer = (news: boolean) =>
  `${TRIGGER_KINDS.filter((kind) => kind !== "news" || news).length} things to watch, ${ACTION_KINDS.length} things to do`;

/** No rule yet: what a rule is in one line, four ready ones that open the editor filled in, and an empty one. The log of rules since removed stays, folded. */
function Start(props: {
  live: boolean;
  /** the market on the screen: the ready rules are for it */
  coin: string;
  log: Fire[];
  news: boolean;
  onUse: (id: RuleExampleId) => void;
  onNew: () => void;
}) {
  const last = props.log[0];
  return (
    <>
      <section
        className="pg-panel flex-1"
        aria-label="Rules"
        data-kit-card="rules"
      >
        <div className="bv-scroll min-h-0 flex-1 overflow-auto" data-rules-empty>
          <div className="pg-start">
            <h2 className="pg-start-title">When this happens, do that</h2>
            <p className="mt-1.5 text-title text-fg-dim">
              KERF watches the market for you, on this computer, and acts by
              your rule. No code.{" "}
              {props.live
                ? "No real order until you allow Live in the rule."
                : "Simulated money until you allow Live."}
            </p>
            <ExampleCards coin={props.coin} onUse={props.onUse} />
            <div className="mt-6 flex flex-wrap items-center gap-3">
              <button
                type="button"
                className="btn btn-lime btn-lg px-4 text-value"
                data-rule-new
                title="Make a rule: a market, its triggers and its actions."
                onClick={props.onNew}
              >
                + New rule
              </button>
              <span className="text-value text-fg-dim">
                Start from empty: {emptyOffer(props.news)}
              </span>
            </div>
          </div>
        </div>
      </section>
      {last && (
        <Fold
          id="rules-log"
          title="Fire log"
          summary={`last: ${last.name}, ${deskClock(last.t_ms)}`}
          flush
          bodyClass="max-h-[260px] pg-scroll"
        >
          <FireTable log={props.log} />
        </Fold>
      )}
    </>
  );
}

function Detail(props: {
  rule: RuleView;
  view: RulesView;
  now: number;
  onEdit: () => void;
  onRemove: () => void;
  onFeeds: () => void;
}) {
  const { rule, view, now } = props;
  const [help, setHelp] = useState(false);
  const fires = firesSince(view.log, rule.id, now - 86_400_000);
  const name =
    useStore((s) => s.marketByCoin.get(rule.coin)?.name) || rule.coin;
  return (
    <PagePanel
      as="aside"
      title={rule.name}
      sub={name}
      bodyClass="pg-scroll gap-3"
      data={{ "data-kit-card": "rule-detail", "data-rule-detail": rule.id }}
      right={
        <>
          <button
            type="button"
            className="btn btn-sm"
            title="Change this rule's market, triggers, actions or caps."
            onClick={props.onEdit}
          >
            Edit
          </button>
          <button
            type="button"
            className="btn btn-sm hover:!border-ask/50 hover:!text-ask-soft"
            title="Remove this rule. It asks first."
            onClick={props.onRemove}
          >
            Remove
          </button>
        </>
      }
    >
      <div className="inset rounded-ctl px-3 py-2">
        <div className="bv-cap mb-1">When</div>
        {rule.triggers.map((trigger, i) => {
          const truth = truthOf(rule.state.truth[i]);
          const reading = rule.state.readings[i];
          return (
            <div
              key={i}
              className="mono flex items-baseline gap-2 py-[3px] text-value"
              title={triggerTitle(trigger)}
            >
              {i > 0 && (
                <span className="text-fg-faint">
                  {rule.match === "all" ? "and" : "or"}
                </span>
              )}
              <span className="min-w-0 flex-1 truncate">
                {triggerWords(trigger)}
              </span>
              <span
                className={cx(
                  "shrink-0 text-read",
                  truth === "true"
                    ? "bv-ink-lime"
                    : truth === "nodata"
                      ? "bv-ink-amber"
                      : "bv-ink-dim",
                )}
              >
                {truth === "nodata"
                  ? "! no data"
                  : reading || (truth === "true" ? "true" : "false")}
              </span>
            </div>
          );
        })}
      </div>
      <div className="flex justify-center py-0.5">
        <svg
          width="12"
          height="16"
          viewBox="0 0 12 16"
          aria-hidden="true"
          className="text-ink-600"
        >
          <path
            d="M6 0v12M2 9l4 5 4-5"
            stroke="currentColor"
            strokeWidth="1.5"
            fill="none"
          />
        </svg>
      </div>
      <div className="inset rounded-ctl px-3 py-2">
        <div className="bv-cap mb-1">Then</div>
        {rule.actions.flatMap((action, i) =>
          actionLines(action).map((line, j) => (
            <div key={`${i}-${j}`} className="mono py-[3px] text-value">
              {line}
            </div>
          )),
        )}
      </div>
      <div className="inset rounded-ctl px-3 py-2">
        <div className="bv-cap mb-1">Your caps</div>
        <div className="bv-kv" title="The wait between two fires.">
          <span>cool-down</span>
          <span className="text-fg">{cooldownText(rule.cooldown_s)}</span>
        </div>
        <div
          className="bv-kv"
          title="Fires in the last hour, and the most the rule may fire an hour."
        >
          <span>fires an hour</span>
          <span className="text-fg">
            {rule.state.fires_hour} / {rule.max_fires_per_hour}
          </span>
        </div>
        {countsNotional(rule.actions) && <div
          className="bv-kv"
          title="What the rule's orders sent in the last hour, and the most it may send."
        >
          <span>sent an hour</span>
          <span className="text-fg">{notionalText(rule)}</span>
        </div>}
      </div>
      {rule.state.status === "needs_feeds" && (
        <Notice>
          <div className="flex items-center gap-2">
            <span className="min-w-0 flex-1">
              This rule reads a leading market on another venue. It never fires
              until the read-only market feeds are on.
            </span>
            <button
              type="button"
              className="btn btn-sm shrink-0"
              data-rule-feeds
              onClick={props.onFeeds}
            >
              Turn on
            </button>
          </div>
        </Notice>
      )}
      <div data-rule-strip>
        <div className="bv-cap mb-2">
          On the last 24 h · fired {fires.length}×
        </div>
        <div className="relative h-[28px] rounded-ctl inset">
          <div className="absolute left-2 right-2 top-1/2 h-px bg-line" />
          {fires.map((fire, i) => {
            const at = stripPosition(fire.t_ms, now);
            return at === null ? null : (
              <div
                key={i}
                className="bv-bg-lime absolute top-1/2 -mt-1 h-2 w-2 -ml-1 rounded-full ring-4 ring-bid/20"
                style={{ left: `${(at * 100).toFixed(1)}%` }}
                title={`${deskClock(fire.t_ms)} · ${fire.why}`}
                data-rule-tick
              />
            );
          })}
        </div>
        <div className="mono mt-1.5 flex justify-between text-read text-fg-faint">
          <span>{stripStart(now)}</span>
          <span>now</span>
        </div>
      </div>
      <p className="text-read leading-normal text-fg-faint">
        Rules run inside the desk on this machine. If the desk stops, they stop;
        orders already on the exchange stay.
      </p>
      <button
        type="button"
        aria-expanded={help}
        className="btn btn-sm self-start"
        title="When a rule fires, and what stops it from firing again at once."
        onClick={() => setHelp(!help)}
      >
        How a rule fires
      </button>
      {help && (
        <p className="text-read leading-normal text-fg-dim" data-rules-help>
          {RULES_HELP}
        </p>
      )}
    </PagePanel>
  );
}

export function RulesPage() {
  useDeskZone();
  const view = useStore((s) => s.rules);
  const selectedCoin = useStore((s) => s.state?.selected.coin ?? "");
  const now = useStore((s) => s.state?.now ?? Date.now());
  const paper = useStore((s) => s.hello?.exec_mode !== "live");
  const desk = useDesk();
  const [editing, setEditing] = useState<RuleDraft | null>(null);
  // + New rule beside other rules: the ready ones first, or an empty form
  const [choosing, setChoosing] = useState(false);
  const [removing, setRemoving] = useState<RuleView | null>(null);
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState(false);
  const labs = useLabs();
  const [pick, setPick] = useState<string | null>(null);
  const counts = usePausePress(view?.paused ?? false);
  useEffect(() => ensureRules(), []);
  if (!view) {
    return (
      <div className="flex min-h-0 flex-1 flex-col" data-rules-tab>
        <PagePanel title="Rules" flush className="flex-1">
          <Empty title="Reading the rules">
            Loading the rule list.
          </Empty>
        </PagePanel>
      </div>
    );
  }

  const limits = view.limits ?? DEFAULT_LIMITS;
  const chosen =
    view.rules.find((rule) => rule.id === pick) ?? view.rules[0] ?? null;
  const note = pauseNote(view);
  const full = view.rules.length >= limits.rules;
  // with no rule yet the empty list holds + New rule and the bar has none: one such button on the page
  const none = view.rules.length === 0;
  const create = () => setEditing(newDraft(selectedCoin));
  // an example is filled in from what the desk knows now: the market on the screen and its price, the market of the largest position
  const here = selectedCoin || "BTC";
  const start = async (id: RuleExampleId) => {
    // a position on a bot's market is the bot's, not one of mine
    const bots =
      id === "loss"
        ? await botsApi.state().then(
            (answer) => botsHolding(answer.bots, view.live),
            () => new Map<string, string>(),
          )
        : new Map<string, string>();
    const { marketByCoin, state } = getSnapshot();
    setChoosing(false);
    setEditing(
      exampleDraft(id, {
        coin: here,
        price: marketByCoin.get(here)?.mark,
        position: ownMarket(state?.positions ?? [], bots, here),
      }),
    );
  };
  const dayStart = dayStartMs(now, desk.dayStartH);
  const pause = async (paused: boolean) => {
    setBusy(true);
    const next = await ask(
      paused ? "Rules not paused" : "Rules not resumed",
      () => post<RulesView>("/api/rules/pause", { paused }),
    );
    setBusy(false);
    if (next) setRules(next);
  };
  const toggle = async (rule: RuleView) => {
    const next = await ask(
      `Rule "${rule.name}" not ${rule.enabled ? "switched off" : "switched on"}`,
      () =>
        post<RulesView>("/api/rules/enable", {
          id: rule.id,
          enabled: !rule.enabled,
        }),
    );
    if (next) setRules(next);
  };

  const columns: Column<RuleView>[] = [
    {
      key: "on",
      head: "",
      left: true,
      cell: (rule) => (
        <span onClick={(event) => event.stopPropagation()}>
          <Switch
            checked={rule.enabled}
            onChange={() => void toggle(rule)}
            label={`Rule ${rule.name}: ${rule.enabled ? "On" : "Off"}`}
            title={
              rule.enabled ? "Switch the rule off." : "Switch the rule on."
            }
          />
        </span>
      ),
    },
    {
      key: "rule",
      head: "Rule",
      left: true,
      cell: (rule) => <RuleName rule={rule} />,
    },
    {
      key: "when",
      head: "When",
      left: true,
      cell: (rule) => <When rule={rule} />,
    },
    {
      key: "then",
      head: "Then",
      left: true,
      cell: (rule) => <Then rule={rule} />,
    },
    {
      key: "today",
      head: "Today",
      title: () =>
        "Fires since the desk's day began, counted in the fire log (it keeps the last 100 fires of all rules).",
      cell: (rule) => firesSince(view.log, rule.id, dayStart).length,
    },
    {
      key: "last",
      head: "Last",
      cell: (rule) => (
        <span className="bv-ink-dim">
          {rule.state.last_fired_ms == null ? "never" : lastFiredText(rule.state.last_fired_ms, now, desk.dayStartH)}
        </span>
      ),
    },
  ];

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-1.5" data-rules-tab>
      <BarRight>
        {!none && <span
          className="pg-bar-note mono text-read bv-ink-dim"
          title={`The desk keeps at most ${limits.rules} rules, each with up to ${limits.triggers} triggers and ${limits.actions} actions, on at most ${limits.coins} markets at once. ${placementTitle(placementOfTask("rule")!, paper)}`}
        >
          {rulesOfText(view.rules.length, limits.rules)} · run on this machine ·
          desk {view.live ? "Live" : "Paper"}
        </span>}
        <button
          type="button"
          disabled={busy}
          className={cx(
            "btn",
            !view.paused && "!text-ask-soft",
          )}
          data-rules-pause={view.paused ? "resume" : "pause"}
          title={
            view.paused
              ? "Let the rules fire again."
              : "Stop every rule from firing at once. Rules keep being judged, so you can see what they would do."
          }
          onClick={(event) => counts(event) && void pause(!view.paused)}
        >
          {view.paused ? "Resume rules" : "Pause all rules"}
        </button>
        {!none && (
          <button
            type="button"
            className="btn btn-lime"
            data-rule-new
            disabled={full}
            title={
              full
                ? `${limits.rules} rules is the most.`
                : "Make a rule: a market, its triggers and its actions."
            }
            onClick={() => setChoosing(true)}
          >
            + New rule
          </button>
        )}
      </BarRight>
      {(note || view.hold?.holding) && (
        <Notice className="shrink-0">
          <div className="flex flex-wrap gap-x-4 gap-y-1">
            {note && (
              <span data-rules-paused-note title={note}>
                {note}
              </span>
            )}
            {view.hold?.holding && (
              <span
                data-rules-hold
                title="An Anti-Snipe Shield rule is holding the Smart Maker: quotes are pulled and nothing new is posted. Stops and positions are untouched. It resumes by itself."
              >
                Smart Maker held{" "}
                {Math.max(1, Math.ceil((view.hold.left_ms ?? 0) / 1000))} s
                {view.hold.by ? ` · ${view.hold.by}` : ""}
              </span>
            )}
          </div>
        </Notice>
      )}
      {!chosen ? (
        <Start
          live={view.live}
          coin={here}
          log={view.log}
          news={labs && view.news_allowed}
          onUse={(id) => void start(id)}
          onNew={create}
        />
      ) : (
        <div className="grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)_400px] gap-1.5 max-[1100px]:grid-cols-1">
          <div className="flex min-h-0 min-w-0 flex-col gap-1.5">
            <PagePanel
              title="Rules"
              sub="each watches one market"
              flush
              className="max-h-[60%] shrink-0"
              bodyClass="pg-scroll"
              data={{ "data-kit-card": "rules" }}
            >
              <div data-rules-matrix>
                <DataTable
                  label="Rules"
                  rows={view.rules}
                  columns={columns}
                  rowKey={(rule) => rule.id}
                  selected={chosen.id}
                  onSelect={(rule) => setPick(rule.id)}
                  minWidth={720}
                />
              </div>
            </PagePanel>
            <FireLog log={view.log} />
          </div>
          <Detail
            key={chosen.id}
            rule={chosen}
            view={view}
            now={now}
            onEdit={() => setEditing(draftOf(chosen))}
            onRemove={() => setRemoving(chosen)}
            onFeeds={() => setAsking(true)}
          />
        </div>
      )}
      {choosing && (
        <Modal
          title="New rule"
          sub="When this happens, do that"
          width="min(1040px, calc(100vw - 32px))"
          onClose={() => setChoosing(false)}
          data={{ "rule-choose": "" }}
          footer={
            <>
              <span className="mr-auto text-value text-fg-dim">
                {emptyOffer(labs && view.news_allowed)}
              </span>
              <button
                type="button"
                className="btn"
                data-rule-blank
                title="An empty form: a market, its triggers and its actions."
                onClick={() => {
                  setChoosing(false);
                  create();
                }}
              >
                Start from empty
              </button>
            </>
          }
        >
          <ExampleCards coin={here} className="!mt-0" onUse={(id) => void start(id)} />
        </Modal>
      )}
      {editing && (
        <RuleEditor
          draft={editing}
          limits={limits}
          newsAllowed={view.news_allowed}
          feedsOn={view.reference_allowed ?? view.news_allowed}
          onClose={() => setEditing(null)}
        />
      )}
      <ReferenceConsent open={asking} onClose={() => setAsking(false)} />
      {removing && (
        <ConfirmDialog
          title="Remove rule"
          confirmLabel="Remove"
          danger
          onClose={() => setRemoving(null)}
          onConfirm={async () => {
            setRules(
              await post<RulesView>("/api/rules/remove", { id: removing.id }),
            );
            setPick(null);
            toast(`Rule "${removing.name}" removed`, "ok");
          }}
        >
          <p>
            Remove the rule{" "}
            <span className="font-semibold text-fg">{removing.name}</span>? It
            stops at once; its fires stay in the log.
          </p>
        </ConfirmDialog>
      )}
    </div>
  );
}
