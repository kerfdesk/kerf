// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// What the pages of AUTOMATION share beyond the kit (src/components/page/parts.tsx): a row with a name, a line of words and a switch.

import type { ReactNode } from "react";
import { cx } from "../../format";
import { Switch } from "../setup/shared";

/** A name, one line of words under it, and the switch of what they are about. `attrs` are the row's data attributes (tests and the search use them). */
export function SwitchRow(props: {
  name: ReactNode;
  note: ReactNode;
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: string;
  title?: string;
  disabled?: boolean;
  attrs?: Record<string, string>;
  noRule?: boolean;
  className?: string;
}) {
  return (
    <div
      className={cx(
        "flex items-center gap-3 py-2",
        !props.noRule && "border-t border-line",
        props.className,
      )}
      {...props.attrs}
    >
      <div className="min-w-0 flex-1">
        <div className="text-value font-semibold text-fg">{props.name}</div>
        <div className="mt-0.5 whitespace-normal text-read text-fg-faint">
          {props.note}
        </div>
      </div>
      <Switch
        checked={props.checked}
        onChange={props.onChange}
        label={props.label}
        title={props.title}
        disabled={props.disabled}
      />
    </div>
  );
}
