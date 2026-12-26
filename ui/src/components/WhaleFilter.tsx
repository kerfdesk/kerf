// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The tape's whale filter: the smallest print shown (presets of $10k, $25k and $100k, or a size typed),
// remembered in this browser. The chart's Whale VWAP counts prints from the same size.

import { whaleMinUsdPref } from "../deskPrefs";
import { cx } from "../format";
import { parseUsd, presetLabel, usdShort, WHALE_DEFAULT_USD, WHALE_PRESETS } from "../whale";

export function WhaleFilter(props: { /** prints the tape holds, and how many of them the filter lets through */ held: number; shown: number; /** what the tape lists: prints, or rows of one aggressor's prints */ unit?: "prints" | "rows" }) {
  const unit = props.unit ?? "prints";
  const text = whaleMinUsdPref.use();
  const value = parseUsd(text);
  return (
    <div data-whale-filter className="flex min-h-6 shrink-0 flex-wrap items-center gap-x-1.5 gap-y-1 px-2">
      <span className="label" title={`${unit === "rows" ? "Rows" : "Prints"} under this size are hidden. The chart's Whale VWAP counts prints from the same size (${usdShort(WHALE_DEFAULT_USD)} while none is set).`}>
        Min
      </span>
      <span className="seg-group seg-group-sm seg-even" role="group" aria-label="Smallest print shown">
        <button type="button" aria-pressed={value === null} data-whale-preset="all" className={cx("seg px-1", value === null && "seg-on")} onClick={() => whaleMinUsdPref.set("")} title="Every print">
          All
        </button>
        {WHALE_PRESETS.map((usd) => (
          <button key={usd} type="button" aria-pressed={value === usd} data-whale-preset={usd} className={cx("seg num px-1", value === usd && "seg-on")} onClick={() => whaleMinUsdPref.set(String(usd))} title={`Prints of ${usdShort(usd)} or more`}>
            {presetLabel(usd)}
          </button>
        ))}
      </span>
      <div className="relative w-[5.7em] shrink-0 text-read">
        <input
          className="field field-sm pl-3.5 pr-1 text-read"
          type="number"
          inputMode="decimal"
          min={0}
          step="any"
          value={text}
          placeholder="custom"
          onChange={(event) => whaleMinUsdPref.set(event.target.value)}
          aria-label="Smallest print shown, USD"
          data-whale-custom
        />
        <span className="pointer-events-none absolute left-1.5 top-1/2 -translate-y-1/2 text-read text-fg-faint">$</span>
      </div>
      <span data-whale-count className="num shrink-0 whitespace-nowrap text-read text-fg-faint" title={`${props.shown} of the ${props.held} ${unit} the tape holds are ${value === null ? "shown" : `${usdShort(value)} or more`}`}>
        {value === null ? "" : `${props.shown}/${props.held}`}
      </span>
    </div>
  );
}
