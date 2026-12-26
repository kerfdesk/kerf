// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The receipt of an order (v1.3): the estimate it was sent with next to what its fills cost, line by line. Opened from a fill of
// the Execution log (the strip under the chart, and Review > Journal).

import { useEffect, useState } from "react";
import { explainError } from "../errors";
import { cx, fmtTime, pxText } from "../format";
import { receiptFacts, receiptHead, receiptRows, receiptUrl, type Receipt } from "../receipt";
import { get } from "../store";
import { Modal } from "./header/Modal";

const TONE = { worse: "text-ask", better: "text-bid", even: "text-fg-dim" } as const;

export function ReceiptDialog(props: { est: number; onClose: () => void }) {
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    setReceipt(null);
    setError(null);
    get<Receipt>(receiptUrl(props.est))
      .then((data) => alive && setReceipt(data))
      .catch((e: unknown) => alive && setError(explainError(e)));
    return () => {
      alive = false;
    };
  }, [props.est]);
  return (
    <Modal title="Receipt" onClose={props.onClose} width={460}>
      <div className="space-y-3 text-read" data-receipt={props.est}>
        {error && <div className="text-ask">{error}</div>}
        {!receipt && !error && <div className="text-fg-faint">Reading the journal…</div>}
        {receipt && (
          <>
            <div className="flex items-baseline justify-between gap-2">
              <span className="min-w-0 truncate font-semibold text-fg-strong" data-receipt-head>
                {receiptHead(receipt)}
              </span>
              <span className="num shrink-0 text-fg-faint" title={`mid ${pxText(receipt.mid)} when the order was sent`}>
                {fmtTime(receipt.t_ms)}
              </span>
            </div>
            <table className="w-full">
              <thead>
                <tr className="text-caption text-fg-faint">
                  <th className="py-1 text-left font-normal" />
                  <th className="py-1 text-right font-normal" title="What the desk expected when the order was sent, for the part that filled">
                    Estimate
                  </th>
                  <th className="py-1 text-right font-normal" title="What the fills of the order came to">
                    Actual
                  </th>
                  <th className="py-1 text-right font-normal" title="Actual less estimate: a plus is worse than expected">
                    Difference
                  </th>
                </tr>
              </thead>
              <tbody className="num">
                {receiptRows(receipt).map((row) => (
                  <tr key={row.id} className="border-t border-line" title={row.hint} data-receipt-row={row.id}>
                    <td className={cx("py-1 font-sans", row.id === "cost" ? "font-semibold text-fg-strong" : "text-fg-dim")}>{row.label}</td>
                    <td className="py-1 text-right text-fg-dim">{row.estimate}</td>
                    <td className={cx("py-1 text-right", row.id === "cost" ? "font-semibold text-fg-strong" : "text-fg")}>{row.actual}</td>
                    <td className={cx("py-1 text-right", TONE[row.tone])}>{row.diff}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <ul className="space-y-1 text-fg-dim" data-receipt-facts>
              {receiptFacts(receipt).map((fact) => (
                <li key={fact}>{fact}</li>
              ))}
            </ul>
            <div className="text-caption text-fg-faint">The estimate is the one Order showed when the order was sent: an estimate, not a quote.</div>
          </>
        )}
      </div>
    </Modal>
  );
}
