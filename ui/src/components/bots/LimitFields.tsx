// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The limits of a bot's token as a person sets them: the same fields where a bot is made (Connect a bot) and on its card (Edit limits).

import { cx } from "../../format";
import { nothingSet, type BotField, type LimitsDraft } from "../../connectBot";

export function Field(props: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  /** the field a refusal is about: outlined, and told to a screen reader */
  invalid?: boolean;
  pre?: string;
  post?: React.ReactNode;
  aria: string;
  /** what an empty field means: "no limit", "off", "market max" */
  empty?: string;
}) {
  return (
    <label className="flex flex-col gap-1.5 text-read text-fg-dim">
      {props.label}
      <span
        className={cx(
          // `field-box`: the frame of a field of several parts (the check of what is pressed reads it)
          "field-box flex h-[34px] items-center gap-2 rounded-[8px] border bg-ink-900 px-3",
          props.invalid
            ? "border-ask focus-within:border-ask"
            : "border-line-strong focus-within:border-ink-550",
        )}
      >
        {props.pre && <span className="mono text-fg-faint">{props.pre}</span>}
        <input
          className="mono h-full min-w-0 flex-1 bg-transparent text-value text-fg outline-none placeholder:text-fg-faint"
          inputMode="decimal"
          value={props.value}
          onChange={(e) => props.onChange(e.target.value)}
          aria-label={props.aria}
          aria-invalid={props.invalid || undefined}
          placeholder={props.empty ?? "no limit"}
        />
        {props.post && (
          <span className="mono whitespace-nowrap text-read text-fg-faint">
            {props.post}
          </span>
        )}
      </span>
    </label>
  );
}

/** What each limit does when it is reached, in the core's own way: the day loss stops the bot, silence only takes its orders off. */
const THEN = {
  "day-loss": {
    name: "When the day's loss limit is reached",
    cancel: { word: "Pause", does: "the bot opens nothing until you press Resume; its orders that open are canceled, its position and stops stay" },
    close: { word: "Close", does: "the bot opens nothing until you press Resume; its orders are canceled and its position is closed at market" },
  },
  silence: {
    name: "When the bot goes silent",
    cancel: { word: "Cancel", does: "its orders that open are canceled; its position and stops stay" },
    close: { word: "Close", does: "its orders are canceled and its position is closed at market" },
  },
} as const;

/** Both choices in sight, under the limit's field: one button read "then close", like a caption (newcomer, 24.12). */
function Then(props: { value: "cancel" | "close"; onChange: (v: "cancel" | "close") => void; of: keyof typeof THEN }) {
  const words = THEN[props.of];
  return (
    <span className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-read text-fg-dim" role="radiogroup" aria-label={words.name} data-limit-then={props.of}>
      then
      <span className="flex gap-0.5 rounded-[8px] border border-frame bg-ink-900 p-0.5">
        {(["cancel", "close"] as const).map((way) => (
          <button
            key={way}
            type="button"
            role="radio"
            aria-checked={props.value === way}
            className={cx("h-[24px] cursor-pointer rounded-[6px] px-1.5 text-read font-medium", props.value === way ? "bg-ink-700 text-fg" : "text-fg-dim hover:text-fg")}
            title={`${words.name}: ${words[way].does}`}
            onClick={() => props.onChange(way)}
          >
            {words[way].word}
          </button>
        ))}
      </span>
    </span>
  );
}

/** MY LIMITS with its fields, or NO LIMITS. */
export function LimitFields(props: {
  draft: LimitsDraft;
  onChange: (draft: LimitsDraft) => void;
  /** the field a refusal is about */
  bad: BotField | null;
  noLimitsWords: string;
}) {
  const { draft, bad } = props;
  const set =
    <K extends keyof LimitsDraft>(key: K) =>
    (value: LimitsDraft[K]) =>
      props.onChange({ ...draft, [key]: value });
  return (
    <>
          <div className="flex items-center justify-between gap-3">
          <div className="flex min-w-0 flex-col">
            <span className="text-value font-semibold text-fg">Limits</span>
            <span className="text-read text-fg-dim">All optional. An empty field is no limit.</span>
          </div>
          <span
            className="flex shrink-0 gap-0.5 rounded-[9px] border border-frame bg-ink-900 p-0.5"
            role="radiogroup"
            aria-label="Limits"
            data-connect-bot="limits-mode"
          >
            {(["My limits", "No limits"] as const).map((word, i) => (
              <button
                key={word}
                type="button"
                role="radio"
                aria-checked={draft.noLimits === (i === 1)}
                className={cx(
                  "h-[24px] cursor-pointer rounded-[7px] px-2.5 text-read font-medium",
                  draft.noLimits === (i === 1)
                    ? "bg-ink-700 text-fg"
                    : "text-fg-dim hover:text-fg",
                )}
                onClick={() => set("noLimits")(i === 1)}
              >
                {word}
              </button>
            ))}
          </span>
        </div>
        {draft.noLimits ? (
          <p
            className="rounded-[9px] border border-amber/40 bg-amber/10 px-3 py-2.5 text-value text-amber"
            data-connect-bot="no-limits"
          >
            {props.noLimitsWords}
          </p>
        ) : (
          <>
            <div className="grid grid-cols-2 gap-x-3 gap-y-3">
              <Field
                label="Max order"
                pre="$"
                value={draft.maxUsd}
                onChange={set("maxUsd")}
                invalid={bad === "maxUsd"}
                aria="Largest order in USD"
              />
              <Field
                label="Max position per market"
                pre="$"
                value={draft.maxPosition}
                onChange={set("maxPosition")}
                invalid={bad === "maxPosition"}
                aria="Largest position in USD"
              />
              <div className="flex min-w-0 flex-col gap-1.5">
              <Field
                label="Day loss, from 00:00 UTC"
                pre="$"
                value={draft.maxLoss}
                onChange={set("maxLoss")}
                invalid={bad === "maxLoss"}
                aria="Daily loss limit in USD"
              />
                <Then value={draft.dayLoss} onChange={set("dayLoss")} of="day-loss" />
              </div>
              <Field
                label="Orders per minute"
                value={draft.ordersMin}
                onChange={set("ordersMin")}
                invalid={bad === "ordersMin"}
                aria="Orders per minute"
                post="/ min"
              />
              <div className="flex min-w-0 flex-col gap-1.5">
              <Field
                label="If it goes silent"
                value={draft.silentS}
                onChange={set("silentS")}
                invalid={bad === "silence"}
                aria="Seconds of silence"
                empty="off"
                post="s"
              />
                <Then value={draft.silent} onChange={set("silent")} of="silence" />
              </div>
              <Field
                label="Leverage"
                pre="≤"
                value={draft.leverage}
                onChange={set("leverage")}
                invalid={bad === "leverage"}
                aria="Largest leverage"
                empty="market max"
                post="×"
              />
            </div>
            <p className="text-read text-fg-faint">
              KERF enforces what you set; the bot can't raise it. Leave a
              field empty and that limit is off.
            </p>
            {nothingSet(draft) && (
              <p className="text-read text-amber" data-limits-empty>
                Every field is empty. If you want no limits, choose No limits: the checklist asks for one or the other.
              </p>
            )}
          </>
        )}
    </>
  );
}
