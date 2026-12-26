// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The link from an alert or a line of the Execution Log to the trader it is about: a change of position of a top trader is written `#3 BobbyBigSize opened LONG
// BTC 12.4 at 47,100`, and the rank is what ties it to the TOP view of X-Ray. The button opens that view with the trader's row open (src/topTradersFocus.ts).
// It stands in the line that was clicked open, so the one-line rows of the log keep their height.

import { rankOfAlert } from "../topTraders";
import { openTopTraders } from "../topTradersFocus";

export function TopTraderLink(props: { text: string }) {
  const rank = rankOfAlert(props.text);
  if (rank === null) return null;
  return (
    <button
      type="button"
      className="btn btn-sm mt-1 px-1.5 text-read"
      onClick={(event) => {
        event.stopPropagation();
        openTopTraders(rank);
      }}
      title={`Opens Top traders in X-Ray with trader #${rank} of the ranking open (the ranking may have moved since this line was written)`}
      data-log-top-trader={rank}
    >
      Show #{rank} in Top traders
    </button>
  );
}
