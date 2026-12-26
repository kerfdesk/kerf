// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The timeframe of the chart of a pop-out window, from its address: the palette's timeframe
// commands and the window's own header change it from different places.

import { parsePop } from "./popout.ts";
import { createCell } from "./prefs";

export const popInterval = createCell(parsePop(typeof location === "undefined" ? "" : location.search)?.interval ?? "1m");

/** A chart pop-out follows the market selected on the desk until it is pinned to its own. */
export const popFollow = createCell(true);
