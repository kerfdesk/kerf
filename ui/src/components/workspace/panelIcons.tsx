// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The small picture of each panel of the desk, for the Panels menu (v1.3.1): 14 px line drawings in the colour of the text around them.

import type { ReactNode } from "react";
import type { PanelKind } from "../../workspaceTree";

const PATHS: Record<PanelKind, ReactNode> = {
  // bars on a base line
  chart: <path d="M2 12h10M4 10V6M7 10V3M10 10V7" />,
  // rows of a book, each shorter
  dom: <path d="M2 3.5h10M2 7h7M2 10.5h5" />,
  // a ticket with a plus
  order: (
    <>
      <rect x="2" y="2" width="10" height="10" rx="2" />
      <path d="M7 4.8v4.4M4.8 7h4.4" />
    </>
  ),
  // rows of a table
  positions: <path d="M2 4h10M2 7h10M2 10h10" />,
  // prints of different size
  xray: <path d="M3 3v8M6.5 5v6M10 2v9" />,
  // cells
  footprint: (
    <>
      <rect x="2" y="2" width="4" height="4" rx="0.8" />
      <rect x="8" y="2" width="4" height="4" rx="0.8" />
      <rect x="2" y="8" width="4" height="4" rx="0.8" />
      <rect x="8" y="8" width="4" height="4" rx="0.8" />
    </>
  ),
  // a curve over a base
  derivs: <path d="M2 10c2.5 0 2.5-6 5-6s2.5 6 5 6" />,
  // a page of news
  pulse: (
    <>
      <rect x="2" y="2.5" width="10" height="9" rx="1.5" />
      <path d="M4.5 5.5h5M4.5 8.5h3" />
    </>
  ),
  // a fork: if this, then that
  rules: <path d="M7 12V7.5M7 7.5 3.5 3M7 7.5 10.5 3" />,
  // a turn back: a replay, a backtest
  script: (
    <>
      <path d="M3 7a4 4 0 1 0 1.3-2.9" />
      <path d="M3 2.5v2.2h2.2" />
    </>
  ),
  // a sweep
  radar: (
    <>
      <circle cx="7" cy="7" r="5" />
      <path d="M7 7 10.5 3.5" />
    </>
  ),
  // two legs
  pairs: <path d="M2 5h8l-2-2M12 9H4l2 2" />,
  // a shield
  guard: <path d="M7 1.8 11.5 3.5v3.3c0 2.7-1.9 4.6-4.5 5.4-2.6-.8-4.5-2.7-4.5-5.4V3.5z" />,
  // a line that rises
  analytics: <path d="M2 10.5 5.5 7l2.5 2 4-5" />,
  // a globe
  markets: (
    <>
      <circle cx="7" cy="7" r="5" />
      <path d="M2 7h10M7 2c2 2.2 2 7.8 0 10M7 2c-2 2.2-2 7.8 0 10" />
    </>
  ),
};

export function PanelIcon(props: { kind: PanelKind }) {
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {PATHS[props.kind]}
    </svg>
  );
}
