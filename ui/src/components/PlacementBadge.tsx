// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// ON-EXCHANGE / LOCAL: a small, muted tag that says where an order or a task lives (src/placement.ts).
// Solid outline for what rests on Hyperliquid, dashed for what lives in KERF, so the two differ by more
// than a word; the tooltip has the one-line reason, and "paper" in paper mode. It takes the room of its
// text and nothing moves when it appears. The word is drawn by the stylesheet from `data-word`, so it
// is a mark on the row and not a part of its text: copying or searching a row does not pick it up.

import { cx } from "../format";
import { placementTitle, type PlacementInfo } from "../placement";
import { useStore } from "../store";

export function PlacementBadge(props: { info: PlacementInfo | null; /** the short word, for a table row */ compact?: boolean; className?: string }) {
  const paper = useStore((s) => s.hello?.exec_mode !== "live");
  const { info } = props;
  if (!info) return null;
  return (
    <span
      className={cx(
        "placement-badge inline-block shrink-0 cursor-help whitespace-nowrap rounded-[2px] border px-1 align-middle font-sans text-caption font-bold uppercase leading-[11px] tracking-[0.08em]",
        info.placement === "exchange" ? "border-line-strong text-fg-dim" : "border-dashed border-line-strong text-fg-faint",
        props.className,
      )}
      data-placement={info.placement}
      data-word={props.compact ? info.short : info.label}
      title={placementTitle(info, paper)}
      aria-label={info.label}
    />
  );
}
