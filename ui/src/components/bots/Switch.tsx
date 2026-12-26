// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The switch of the BOTS screen (v1.3.1): a track that is green when on and empty when off, with its word beside it. What is on is seen
// without reading.

import { cx } from "../../format";

/** A switch: green when it is on. */
export function Switch(props: { checked: boolean; onChange: (v: boolean) => void; label: string; title?: string; disabled?: boolean; /** the small text of a column head */ small?: boolean; data?: Record<string, string> }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={props.checked}
      disabled={props.disabled}
      title={props.title}
      className={cx("target-sm inline-flex shrink-0 cursor-pointer items-center gap-2 whitespace-nowrap bg-transparent font-sans text-fg-dim hover:text-fg disabled:cursor-default disabled:text-ink-500 disabled:hover:text-ink-500", props.small ? "text-read" : "text-value")}
      onClick={() => props.onChange(!props.checked)}
      {...props.data}
    >
      <span className={cx("relative h-[14px] w-[26px] rounded-full transition-colors duration-150", props.checked ? "bg-bid" : "bg-ink-650")}>
        <span className={cx("absolute left-0 top-[2px] h-[10px] w-[10px] rounded-full bg-fg-strong transition-transform duration-150", props.checked ? "translate-x-[14px]" : "translate-x-[2px]")} />
      </span>
      {props.label}
    </button>
  );
}
