// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// FLATTEN ALL, step 2 (a banner of the same family as the others under the header: a glyph, one sentence, one button). When the closing rounds are spent inside the Flatten Slippage Cap and the account still shows a position (a
// thin book did not take it), the core keeps the position in `state.flatten.residual` and this strip says so, in red, under the
// header: RESIDUAL POSITION REMAINS, each position with its size and about what it is worth, "as last seen" when the account could not
// be read after the last round, and one click - Force flatten (10% CAP) - that closes it at the widest cap (`POST /api/flatten/force`).
// It is drawn only while there is a residual: nothing in the header or the work area moves when there is none. A refusal of the
// request is said here, in the core's words. When every position left is dust (under Hyperliquid's $10 minimum order: `dust` on each row,
// src/startup.ts) nothing can close it: the strip is a calm amber status, DUST (< $10), with no Force flatten, and a normal row among them
// keeps the red alert.
//
// v1.2.1: a run that ended without a residual but could not read a dex of the account (`state.flatten.unread_dexs`) is not "flat": the
// strip says FLATTEN ALL UNVERIFIED in amber and names the dexes, until they are read or the next run starts.

import { useEffect, useState } from "react";
import { explainError } from "../errors";
import { cx, fmtUsd, symbolOf } from "../format";
import { allDust, DUST_TITLE, DUST_WHY } from "../startup";
import { post, useStore } from "../store";
import { toast } from "../toast";
import type { FlattenForceAnswer } from "../types";
import { BANNER_FRAME, BANNER_GLYPH } from "./header/Banner";
import { WarnIcon } from "./header/icons";

/** A dex as the strip names it: the validator-operated perps have no name of their own (the core says them the same way). */
export const dexWords = (dex: string): string => (dex === "" ? "Hyperliquid's own perps" : `the ${dex} dex`);

/** FLATTEN ALL ended, and a dex of the account was never read: a position may still be open there. */
function UnverifiedAlert(props: { dexs: string[] }) {
  const names = props.dexs.map(dexWords).join(", ");
  return (
    <div className={cx(BANNER_FRAME.warn, "gap-x-4")} role="alert" data-flatten-unverified data-unread-dexs={props.dexs.join(",")}>
      <span className={cx("inline-flex shrink-0 items-center", BANNER_GLYPH.warn)}>
        <WarnIcon size={14} />
      </span>
      <span className="font-semibold" data-unverified-title>
        FLATTEN ALL unverified
      </span>
      <span className="min-w-0 text-fg" data-unverified-why>
        KERF could not read {names}, so a position may still be open there. Check it on Hyperliquid, or press FLATTEN ALL again.
      </span>
    </div>
  );
}

/** The positions listed in the strip; the rest are counted, so the strip never grows past a line or two. */
const SHOWN_ROWS = 4;

export function ResidualAlert() {
  const flatten = useStore((s) => s.state?.flatten);
  const names = useStore((s) => s.marketByCoin);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const rows = flatten?.residual ?? [];
  // the residual is gone: so is what was said about it
  useEffect(() => {
    if (rows.length === 0) setError("");
  }, [rows.length]);
  const unread = flatten?.unread_dexs ?? [];
  if (!flatten) return null;
  // nothing left that the desk saw, but a dex it could not see: not a clean end
  if (rows.length === 0) return unread.length > 0 && flatten.running === null ? <UnverifiedAlert dexs={unread} /> : null;
  const dust = allDust(rows);
  // the closes were sent and the account was not read since: what is left is not known
  const unverified = !dust && !flatten.last?.refused_429 && rows.every((row) => row.dust || !row.confirmed);

  // a forced run is closing it now: the button is held until the core says how it ended
  const closing = busy || flatten.running !== null;
  const cap = flatten.force_cap_pct;
  const force = async () => {
    setBusy(true);
    setError("");
    try {
      const answer = await post<FlattenForceAnswer>("/api/flatten/force", {});
      toast(`Force flatten: closing ${answer.positions} position${answer.positions === 1 ? "" : "s"} with reduce-only IOC orders capped at ${answer.cap_pct} % of the touch`, "warn", "Force flatten");
    } catch (failed) {
      setError(explainError(failed));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className={cx(BANNER_FRAME[dust ? "warn" : "danger"], "gap-x-4")}
      role={dust ? "status" : "alert"}
      data-residual-alert
      data-residual-count={rows.length}
      data-residual-kind={dust ? "dust" : "residual"}
    >
      <span className={cx("inline-flex shrink-0 items-center", BANNER_GLYPH[dust ? "warn" : "danger"])}>
        <WarnIcon size={14} />
      </span>
      <span className="font-semibold" data-residual-title>
        {dust ? DUST_TITLE : unverified ? "FLATTEN ALL unverified" : "Residual position remains"}
      </span>
      <ul className="flex min-w-0 flex-wrap items-baseline gap-x-4 gap-y-0.5" data-residual-rows>
        {rows.slice(0, SHOWN_ROWS).map((row) => {
          const size = Number(row.szi);
          return (
            <li key={row.coin} className="whitespace-nowrap text-fg" data-residual-row={row.coin} data-confirmed={row.confirmed ? "yes" : "no"}>
              <span className="font-semibold">{names.get(row.coin)?.name || symbolOf(row.coin)}</span>{" "}
              <span className="num" data-residual-size>
                {row.szi}
              </span>
              {/* a spot leg of a carry FLATTEN ALL could not sell: tokens in the wallet, no perp position */}
              {size !== 0 && (
                <span className="text-fg-dim" data-residual-side={row.spot ? "spot" : size < 0 ? "short" : "long"}>
                  {" "}
                  {row.spot ? "spot" : size < 0 ? "short" : "long"}
                </span>
              )}
              {row.usd != null && (
                <span className="num text-fg-dim" data-residual-usd>
                  {" "}
                  ~{fmtUsd(row.usd, 0)}
                </span>
              )}
              {!row.confirmed && (
                <span className="text-fg-dim" data-residual-unconfirmed>
                  {" "}
                  as last seen
                </span>
              )}
            </li>
          );
        })}
        {rows.length > SHOWN_ROWS && <li className="text-fg-dim">+{rows.length - SHOWN_ROWS} more</li>}
      </ul>
      <span className="min-w-0 text-read text-fg-dim" data-residual-why>
        {dust ? DUST_WHY : unverified ? "The close was sent, and the account could not be read since. KERF goes on asking." : flatten.residual_cap_pct > 0 ? `The book did not take it within ${flatten.residual_cap_pct} % of the price at the press.` : "The book did not take it inside the cap."}
      </span>
      {!dust && (
        <span className="ml-auto flex shrink-0 items-center gap-2">
          {error && (
            <span className="max-w-[420px] truncate text-read font-semibold text-fg" title={error} data-residual-error>
              {error}
            </span>
          )}
          <button
            type="button"
            className="btn btn-sm btn-sell whitespace-nowrap px-2.5"
            disabled={closing}
            title={`Closes ${rows.length === 1 ? "this position" : "these positions"} now with reduce-only IOC orders capped at ${cap} % of the touch. It adds no exposure.`}
            data-force-flatten
            onClick={() => void force()}
          >
            {closing ? "Closing…" : `Force flatten (${cap}% cap)`}
          </button>
        </span>
      )}
    </div>
  );
}
