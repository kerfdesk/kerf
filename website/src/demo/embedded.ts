// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

/**
 * The page stands in a frame and was asked for as `?embed=1`: the desk alone, without the strip above it and the text under it, for the picture's
 * place on the first page. The page around it says that the market is simulated. Opened by itself, the same address is the whole of /demo.
 */
export const embedded = window.parent !== window && new URLSearchParams(window.location.search).get("embed") === "1";
