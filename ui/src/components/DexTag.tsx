// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The dex of a HIP-3 market, pale, beside a name that stands alone (v1.3.1, K.6). Two HIP-3 exchanges can list a market of the same name
// (`xyz:TSLA` and `cash:TSLA`): where the page writes the symbol without its prefix ("Protect · TSLA") the two read the same, and a person
// acts on one believing it is the other. A market of Hyperliquid's own (BTC, a spot pair) has no dex and gets no tag.

import { cx, dexOf } from "../format";

export function DexTag(props: { coin: string; className?: string }) {
  const dex = dexOf(props.coin);
  if (!dex) return null;
  return (
    <span className={cx("font-sans text-caption font-normal text-fg-faint", props.className)} title={`On the HIP-3 exchange (dex) "${dex}". Another dex can list a market of the same name.`} data-dex-tag={dex}>
      {dex}
    </span>
  );
}
