// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// A button that opens a few rows under it (Export: the days, the fills). One press opens it, a row does its work and closes it, Esc and a press
// outside close it (ChartPopover.tsx, the same as under the chart's buttons).

import { useRef, useState } from "react";
import { cx } from "../../format";
import { ChartPopover } from "../ChartPopover";
import { Arrow, Rows } from "../Rows";

export interface MenuItem {
  id: string;
  name: string;
  /** one short sentence */
  hint?: string;
  title?: string;
  disabled?: boolean;
  /** a file of the core: the row is a link that saves it */
  href?: string;
  onClick?: () => void;
}

export function MenuButton(props: { label: string; items: readonly MenuItem[]; title?: string; disabled?: boolean; width?: number; data?: Record<`data-${string}`, string> }) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement | null>(null);
  const close = () => {
    setOpen(false);
    button.current?.focus({ preventScroll: true });
  };
  return (
    <>
      <button ref={button} type="button" className="btn" aria-haspopup="dialog" aria-expanded={open} disabled={props.disabled} title={props.title} onClick={() => setOpen((was) => !was)} {...props.data}>
        {props.label}
        <Arrow open={open} />
      </button>
      {open && (
        <ChartPopover anchor={button.current} name={props.label} onClose={() => setOpen(false)} width={props.width ?? 300}>
          <Rows className="my-1">
            {props.items.map((item) => {
              const inside = (
                <span className="min-w-0 flex-1">
                  <span className="grp-name">{item.name}</span>
                  {item.hint && <span className="grp-hint">{item.hint}</span>}
                </span>
              );
              const row = { className: cx("grp-row"), title: item.title, "data-menu-item": item.id };
              return item.href && !item.disabled ? (
                <a key={item.id} href={item.href} download onClick={close} {...row}>
                  {inside}
                </a>
              ) : (
                <button
                  key={item.id}
                  type="button"
                  aria-disabled={item.disabled || undefined}
                  onClick={() => {
                    if (item.disabled) return;
                    close();
                    item.onClick?.();
                  }}
                  {...row}
                >
                  {inside}
                </button>
              );
            })}
          </Rows>
        </ChartPopover>
      )}
    </>
  );
}
