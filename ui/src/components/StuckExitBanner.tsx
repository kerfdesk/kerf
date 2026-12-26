// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The banner of an exit a network stall cut short (v1.2.0, `state.stuck_exits`): a Chase Exit, a Chase + IOC or a reduce-only close
// that did not finish while the position is still open. It stands at the top of the positions tab, in the panel's own flow (it pushes
// the table down and covers no button), and between the tabs and the body on every other tab of the bottom panel (the person may be
// reading the execution log when the link drops), for as long as the core lists the exit, with the core's sentence for each and two ways out:
// "Close HYPE" (the row's own 100% button: a reduce-only IOC for the whole position of that market) and FLATTEN ALL, the header's own button with
// its second click and its words about spot: it closes every market, not the one the sentence names. An exit the desk finishes by
// itself when the feed is back says so. The core raises a critical alert with the same sentence.

import { useState } from "react";
import { nameOf } from "../carry";
import { closeBody, closeToast, sharePercent } from "../closing";
import { cx } from "../format";
import { getSnapshot, post, useStore } from "../store";
import { orderToast } from "../toast";
import type { StuckExit } from "../types";
import { FlattenAllButton } from "./RiskControls";
import { plainWords } from "../plainWords";
import { ActionButton, ErrorLine } from "./ui";
import { BANNER_FRAME, BANNER_GLYPH } from "./header/Banner";
import { WarnIcon } from "./header/icons";

/** The words an exit the desk finishes by itself adds to its sentence (unless the core's sentence says it already). */
export const AUTO_NOTE = "the desk will finish it when the feed is back";

/** One exit's line: the core's sentence, and the note when the desk finishes it alone. */
export function stuckExitText(exit: Pick<StuckExit, "text" | "auto">): string {
  const said = plainWords(exit.text);
  // "the desk will finish it when the feed is back", "the desk finishes it by itself when the feed is back": said once is enough
  if (!exit.auto || /finish(es)?\s+it\b[^.]*\bfeed is back/i.test(said)) return said;
  return `${said.replace(/[.\s]+$/, "")} - ${AUTO_NOTE}`;
}

const StuckName = (props: { coin: string }) => <>{useStore((s) => nameOf(props.coin, s.marketByCoin))}</>;

export function StuckExitBanner() {
  const exits = useStore((s) => s.state?.stuck_exits);
  const [error, setError] = useState("");
  if (!exits || exits.length === 0) return null;
  return (
    <div role="alert" data-stuck-exit-banner={exits.length} className={cx(BANNER_FRAME.danger, "items-start justify-start text-left")}>
      <span className={cx("mt-0.5 inline-flex shrink-0 items-center", BANNER_GLYPH.danger)}>
        <WarnIcon size={14} />
      </span>
      <div className="min-w-0 flex-1 space-y-1">
        {exits.map((exit) => (
          <div key={`${exit.coin}|${exit.what}|${exit.id ?? ""}`} data-stuck-exit={exit.coin} className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="min-w-0 break-words font-semibold">{stuckExitText(exit)}</span>
            <ActionButton
              className="btn-sm btn-strong px-2.5 text-read"
              title={`Close the whole ${exit.coin} position now with a reduce-only IOC at market: the same as the 100% button of its row`}
              onError={setError}
              onClick={async () => {
                const answer = await post<{ size?: string }>("/api/positions/close", closeBody(exit.coin, 1));
                orderToast(closeToast(nameOf(exit.coin, getSnapshot().marketByCoin), sharePercent(1), answer?.size ?? ""));
              }}
            >
              Close <StuckName coin={exit.coin} />
            </ActionButton>
          </div>
        ))}
        {error && <ErrorLine message={error} />}
      </div>
      <FlattenAllButton className="btn-sm min-w-[112px] shrink-0 px-2.5 text-read" />
    </div>
  );
}
