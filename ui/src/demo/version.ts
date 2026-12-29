// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The one place the sandbox says which KERF it is: the hello (what About shows), the diagnostics and the simulated MCP server's name card.
// It is the version of ui/package.json (tests/diagnostics.test.mjs holds the two together); no import, so Node tests load it as it is.
export const SANDBOX_VERSION = "1.3.1";
