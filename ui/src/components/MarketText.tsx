// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// A market's name in a place that may be too narrow for it. The name is cut in the MIDDLE with an ellipsis (the dex prefix "xyz:" first, the
// last characters last) and the whole name is the tooltip, so two long names are told apart and the box around it never grows or runs under
// the controls next to it: the name takes what is left (`min-w-0`), its neighbours keep theirs (`shrink-0`).

import { cx, splitMarketName } from "../format";

export function MarketText(props: { name: string; className?: string; /** a tooltip of its own, said instead of the name */ title?: string }) {
  const { head, tail } = splitMarketName(props.name);
  const title = props.title ?? props.name;
  return (
    // the tooltip is on the cut part as well: a hover on the ellipsis, and a check that finds the cut text, read the title of that very box
    <span className={cx("inline-flex min-w-0 items-baseline", props.className)} title={title} data-market-text>
      <span className="min-w-0 truncate" title={title}>
        {head}
      </span>
      {tail && <span className="shrink-0">{tail}</span>}
    </span>
  );
}
