// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The preview of the Multi-Account Desk: for the leader's last fill (or an example you give), exactly what each follower would do and why
// something is cut or left out - its multiplier or share of equity, the cap per trade, the largest position, the $10 minimum, what holds
// an order back, and the fee its own VIP tier puts on it. Each follower's own desk works the order out the way it does for a real one
// and sends nothing. It reads the form as it stands, saved or not.

import { useState } from "react";
import { nameOf } from "../carry";
import { configOf, staggerLine, type CopyDraft } from "../desks";
import { cx } from "../format";
import { leaderEquityLine, parsePreview, previewTitle, rowReasons, rowSummary, VERDICT_WORDS } from "../multiDesk";
import { sizeForUsd } from "../order";
import { post, useStore } from "../store";
import type { CopyPreview as Preview, PreviewVerdict } from "../types";
import { ActionButton, ErrorLine, Segmented, useAmountField } from "./ui";

const VERDICT_TONE: Record<PreviewVerdict, string> = {
  sends: "border-ink-600 text-fg-strong",
  cut: "border-amber/60 text-amber",
  nothing: "border-line text-fg-dim",
  held: "border-amber/60 text-amber",
  off: "border-line text-fg-faint",
  no_desk: "border-line text-fg-faint",
  error: "border-ask/60 text-ask",
};

type Source = "last" | "example";

export function CopyPreview(props: { draft: CopyDraft }) {
  const coin = useStore((s) => s.state?.selected.coin ?? "");
  const mid = useStore((s) => (coin ? s.mids[coin] : undefined));
  const market = useStore((s) => (coin ? s.marketByCoin.get(coin) : undefined));
  const marketByCoin = useStore((s) => s.marketByCoin);
  const [source, setSource] = useState<Source>("last");
  const [side, setSide] = useState<"buy" | "sell">("buy");
  const [usd, setUsd] = useState("100");
  const usdField = useAmountField(usd);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [error, setError] = useState("");
  const marketName = coin ? nameOf(coin, marketByCoin) : "";
  // what the form holds for the Copy Stagger, and how many followers are on (auto reads from three)
  const stagger = { value: props.draft.stagger?.trim() && Number.isFinite(Number(props.draft.stagger)) ? Number(props.draft.stagger) : null, enabled: props.draft.followers.filter((row) => row.enabled).length };

  const show = async () => {
    const parsed = configOf(props.draft);
    if ("error" in parsed) throw new Error(parsed.error);
    const body: Record<string, unknown> = { config: parsed.config };
    if (source === "example") {
      const amount = Number(usd);
      if (!coin || !market || !mid) throw new Error("the example needs the price of the selected market: pick a market with a live price");
      if (!(amount > 0)) throw new Error("the example's size is a positive amount in USD");
      const sz = sizeForUsd(amount, mid, market.sz_decimals);
      if (!(sz > 0)) throw new Error("that amount is less than one lot of this market");
      body.example = { coin, is_buy: side === "buy", sz };
    }
    const answer = parsePreview(await post<unknown>("/api/copy/preview", body));
    if (!answer) throw new Error("the desk's preview could not be read");
    setPreview(answer);
  };

  return (
    <div className="space-y-1.5" data-copy-preview>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="label" title="Each follower's own desk works out the order for this trade exactly as it would for a real one, and sends nothing.">
          Preview
        </span>
        <Segmented
          small
          className="w-[250px]"
          value={source}
          onChange={setSource}
          options={[
            { value: "last", label: "Leader's last fill", title: "What each follower would do with the leader's most recent fill of this session" },
            { value: "example", label: "An example", title: "A trade of your own on the selected market" },
          ]}
        />
        {source === "example" && (
          <>
            <Segmented
              small
              className="w-[120px]"
              value={side}
              onChange={setSide}
              options={[
                { value: "buy", label: "Buy", tone: "bid" },
                { value: "sell", label: "Sell", tone: "ask" },
              ]}
            />
            <label className="flex items-center gap-1 text-read text-fg-faint">
              <span>$</span>
              <input className="field field-sm w-[80px] text-read" type="number" inputMode="decimal" min="0" step="any" aria-label="Size of the example in USD" value={usd} onChange={(event) => setUsd(event.target.value)} {...usdField} />
              <span className="num text-fg-dim">of {marketName || "-"}</span>
            </label>
          </>
        )}
        <ActionButton className="btn-sm px-2 text-read" title="Asks each follower's desk what it would send for this trade: nothing is sent" onError={(message) => setError(message)} onClick={show}>
          Show what each follower would do
        </ActionButton>
      </div>
      <ErrorLine message={error} />
      {preview && (
        <div className="space-y-1" data-preview-result>
          <div className="num text-read text-fg-dim" data-preview-title>
            {previewTitle(preview, preview.fill.coin ? nameOf(preview.fill.coin, marketByCoin) : "")}
          </div>
          {props.draft.followers.some((row) => row.enabled && row.mode === "equity") && (
            <div className="text-read text-fg-faint" data-preview-equity>
              {leaderEquityLine(preview.leader_equity)}
            </div>
          )}
          <div className="text-read text-fg-faint" data-preview-stagger>
            Copy Stagger: {staggerLine(stagger.value, stagger.enabled)}
          </div>
          <div className="overflow-x-auto border border-line">
            <table className="w-full">
              <thead>
                <tr>
                  <th className="th">Follower</th>
                  <th className="th">Verdict</th>
                  <th className="th">It would</th>
                  <th className="th">Why</th>
                </tr>
              </thead>
              <tbody>
                {preview.rows.map((row) => (
                  <tr key={row.address} data-preview-row={row.address} data-verdict={row.verdict}>
                    <td className="td align-top font-sans font-semibold text-fg">{row.name}</td>
                    <td className="td align-top">
                      <span className={cx("chip py-0", VERDICT_TONE[row.verdict])}>{VERDICT_WORDS[row.verdict]}</span>
                    </td>
                    <td className="td whitespace-normal break-words align-top text-fg">{rowSummary(row, preview.fill.is_buy)}</td>
                    <td className="td min-w-[220px] whitespace-normal break-words align-top font-sans text-read text-fg-dim" data-preview-why>
                      {rowReasons(row).map((line) => (
                        <div key={line}>{line}</div>
                      ))}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
