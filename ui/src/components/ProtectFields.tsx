// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The fields of an Auto-BE, shared by the Protect popover of the positions table and the protection
// section of the Breakout entry form: when it fires (a profit, in % or bps of the entry, and/or the
// first take-profit) and how far beyond the fee breakeven the stop goes.

import { cx } from "../format";
import { triggerInUnit, type ProtectDraft, type TriggerUnit } from "../protect";
import { NumberInput, Toggle } from "./ui";

const UNITS: { value: TriggerUnit; label: string; title: string }[] = [
  { value: "pct", label: "%", title: "the profit in % of the entry" },
  { value: "bps", label: "bps", title: "the profit in basis points of the entry (100 bps = 1%)" },
];

export const TRIGGER_TITLE = "profit, in % or bps of the entry, at which the stop goes to breakeven";
export const AFTER_TP1_TITLE = "as soon as the first take-profit of the ladder fills; with a profit trigger: whichever comes first";
export const OFFSET_TITLE = "how far beyond the fee breakeven (the entry and the round-trip fees at your rates) the stop goes; empty or 0 = exactly the fee breakeven";

/** The Auto-BE rows: Trigger with its unit, After TP1, Offset. `noTakeProfit`: the position has none that could fill, so After TP1 would wait for ever. */
export function AutoBeFields(props: { draft: ProtectDraft; onChange: (patch: Partial<ProtectDraft>) => void; noTakeProfit?: boolean }) {
  const { draft, onChange } = props;
  const bps = draft.triggerUnit === "bps";
  const alone = draft.afterTp1 && draft.trigger.trim() === "";
  return (
    <div className="space-y-1.5" data-auto-be-fields>
      <div className="grid grid-cols-[1fr_108px] items-center gap-2" title={TRIGGER_TITLE}>
        <span className="flex min-w-0 items-center justify-between gap-1">
          <span className="label truncate">Trigger</span>
          <span className="seg-group seg-group-sm shrink-0 grid-flow-col" role="group" aria-label="Trigger unit">
            {UNITS.map((unit) => (
              <button
                key={unit.value}
                type="button"
                title={unit.title}
                aria-pressed={draft.triggerUnit === unit.value}
                className={cx("seg px-1.5", draft.triggerUnit === unit.value && "seg-on")}
                onClick={() => draft.triggerUnit !== unit.value && onChange({ triggerUnit: unit.value, trigger: triggerInUnit(draft, unit.value) })}
              >
                {unit.label}
              </button>
            ))}
          </span>
        </span>
        <NumberInput value={draft.trigger} onChange={(trigger) => onChange({ trigger })} suffix={bps ? "bps" : "+%"} placeholder={draft.afterTp1 ? "TP1 only" : undefined} />
      </div>
      <Toggle
        checked={draft.afterTp1}
        onChange={(afterTp1) => onChange({ afterTp1 })}
        label="After TP1"
        hint={draft.afterTp1 ? (alone ? "the first take-profit alone fires it" : "or the profit above, whichever comes first") : undefined}
        title={AFTER_TP1_TITLE}
      />
      {draft.afterTp1 && props.noTakeProfit && <div className="text-read text-amber">no take-profit is set: After TP1 waits for one</div>}
      <label className="block" title={OFFSET_TITLE}>
        <span className="mb-1 flex items-baseline justify-between gap-2">
          <span className="label">Offset</span>
          <span className="text-read text-fg-faint">bps beyond fee BE</span>
        </span>
        <NumberInput value={draft.offset} onChange={(offset) => onChange({ offset })} suffix="bps" placeholder="0 = fee breakeven" />
      </label>
    </div>
  );
}
