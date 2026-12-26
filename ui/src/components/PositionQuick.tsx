// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The position's "muscle memory" buttons on the chart: BE, 25%, 50% and Flip, in a small cluster at the right end of the
// entry line (it shows while the pointer is near the line, see ChartView.syncCluster). They are the table's own actions:
// BE is the table's BreakevenButton (its price, its "in profit" test and its tooltip are the core's own, `position.be`), 25% and 50% are a Chase Exit of that share
// or, when the switch next to +IOC in the table says so, a market reduce-only IOC, and Flip is Reverse. A close asks
// first unless 1-click is unlocked, with the dialogs of the table.

import { useId, useState } from "react";
import { nameOf } from "../carry";
import { chaseExitProblem, chaseExitWorking, closeShare, parseShare } from "../closing";
import { cx } from "../format";
import { percentOf, quickClosePref, quickCloseProblem, quickCloseTitle, QUICK_FRACTIONS } from "../quickClose";
import { reverseNeedsConfirm, reverseWorking } from "../reverse";
import { useStore } from "../store";
import { BreakevenButton } from "./BottomPanel";
import { CloseDialog, closeAsked, requestReverse, ReverseDialog, startQuickClose } from "./PositionActions";

export function PositionQuick(props: { coin: string }) {
  const coin = props.coin;
  const position = useStore((s) => s.state?.positions.find((p) => p.coin === coin && Number(p.szi) !== 0));
  const owner = useId();
  const market = useStore((s) => s.marketByCoin.get(coin));
  const name = useStore((s) => nameOf(coin, s.marketByCoin));
  const oneClick = useStore((s) => s.state?.one_click ?? false);
  const working = useStore((s) => chaseExitWorking(s.state?.chases, s.state?.chase_exits, coin));
  const reversing = useStore((s) => reverseWorking(s.state?.reverses, coin) !== undefined);
  const way = quickClosePref.use();
  const asked = closeAsked.use();
  const [sending, setSending] = useState(false);
  const [flipAsk, setFlipAsk] = useState(false);
  const szd = market?.sz_decimals ?? 2;
  const spot = market?.kind === "spot";
  const szi = position ? Number(position.szi) : 0;
  const mark = position?.mark_px ?? market?.mark ?? null;
  const wayProblem = quickCloseProblem(way, spot);
  // the line goes with its position: nothing to act on once it is closed (a dialog that is open for it says so itself)
  if (!position) return asked && asked.owner === owner ? <CloseDialog request={asked} /> : null;
  return (
    <span className="flex items-center gap-[3px]" data-pos-quick={coin} data-quick-way={way}>
      <BreakevenButton position={position} market={market} szd={szd} className="bg-ink-850/90" />
      {QUICK_FRACTIONS.map((fraction) => {
        const share = closeShare(Math.abs(szi), mark, szd, parseShare(fraction));
        const problem = wayProblem ?? (way === "chase" ? (working ? `A Chase Exit is working on ${name}: cancel it in the positions table first` : chaseExitProblem(share)) : share.reason);
        return (
          <button
            key={fraction}
            type="button"
            data-quick-close={percentOf(fraction)}
            aria-disabled={problem !== null}
            disabled={sending}
            className={cx("btn bg-ink-850/90 px-1.5 py-0 text-read", problem !== null && "cursor-not-allowed opacity-40")}
            title={problem ?? quickCloseTitle(way, fraction, oneClick)}
            onClick={() => {
              if (problem !== null) return;
              startQuickClose(coin, fraction, way, owner, oneClick, setSending);
            }}
          >
            {percentOf(fraction)}%
          </button>
        );
      })}
      <button
        type="button"
        data-quick-flip
        disabled={reversing || spot}
        className="btn bg-ink-850/90 px-1.5 py-0 text-read"
        title={`Flip: reverse the ${szi > 0 ? "long" : "short"} (close it and open the other side for the size closed). ${oneClick ? "1-click is unlocked: it goes at once." : "It asks first."}`}
        onClick={() => {
          // the table's dialog may not be on this screen: the cluster brings its own
          if (reverseNeedsConfirm(oneClick)) setFlipAsk(true);
          else requestReverse(coin, false);
        }}
      >
        Flip
      </button>
      {asked && asked.owner === owner && <CloseDialog request={asked} />}
      {flipAsk && <ReverseDialog coin={coin} onClose={() => setFlipAsk(false)} />}
    </span>
  );
}
