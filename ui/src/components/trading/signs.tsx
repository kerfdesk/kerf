// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The signs of the chart's menus: one line of 1.5 px in a box of 16, so that a row is known by its picture before it is read.

const PATHS = {
  // lines over the candles
  vwap: "M1.5 11c2-5 4-6 6-3s4 2 7-4M1.5 14h13",
  ema: "M1.5 12.5c5 0 5-8 13-9",
  sma: "M1.5 11c4 0 5-5 8-5s3 2 5 2",
  boll: "M1.5 5.5c4-4 9 1 13-2M1.5 8.5c4-3 9 1 13-1M1.5 13c4-4 9 1 13-2",
  rsi: "M1.5 4h13M1.5 12h13M1.5 9l3-3 3 5 3-6 4 3",
  // drawings
  hline: "M1.5 8h13M8 5.5v5",
  trend: "M2.5 13 13.5 3M2.5 13h.01M13.5 3h.01",
  channel: "M1.5 9.5 11 2M5 14l9.500-7.500",
  rect: "M2.500 4.500h11v7h-11z",
  measure: "M4 13V3M4 3 2 5M4 3l2 2M4 13l-2-2M4 13l2-2M9 5h5M9 8h3M9 11h5",
  note: "M3 2.500h7l3 3v8H3zM10 2.500v3h3M5.500 8.500h5M5.500 11h3",
  fib: "M1.5 3h13M1.5 6.500h13M1.5 9.500h13M1.5 13h13",
  fibext: "M1.5 13h13M1.5 9h13M1.5 3h13M8 9V3.500M6 5.500l2-2 2 2",
  long: "M3 8.500h10v-6H3zM3 8.500h10v5H3zM8 7V4M6.700 5.200 8 4l1.300 1.200",
  short: "M3 7.500h10v-5H3zM3 7.500h10v6H3zM8 9v3M6.700 10.800 8 12l1.300-1.200",
  avwap: "M8 5.500v8M4 9.500c0 2.500 2 4 4 4s4-1.500 4-4M5.500 7.500h5M8 5.500a1.500 1.500 0 1 0 0-3 1.500 1.500 0 0 0 0 3",
  frvp: "M2.500 2v12M2.500 4h5M2.500 7h9M2.500 10h7M2.500 13h3",
  // what only a live desk can draw
  walls: "M1.5 4h13M1.5 6h13M1.5 11h9M1.5 13h9",
  liq: "M8 2c3 4 4.500 5.500 4.500 7.500a4.500 4.500 0 0 1-9 0C3.500 7.500 5 6 8 2",
  ghost: "M1.5 10.500h2M5.500 8h2M9 9.500h2M12.500 5h2M1.5 13.500h13",
  bubbles: "M6 11.500a4 4 0 1 0 0-8 4 4 0 0 0 0 8M12 13.500a2 2 0 1 0 0-4 2 2 0 0 0 0 4",
  fills: "M4.500 13V7M2.500 9l2-2 2 2M11.500 3v6M9.500 7l2 2 2-2",
  top: "M5 2.500h6v4a3 3 0 0 1-6 0zM5 3.500H2.500c0 2.500 1 3.500 2.500 3.500M11 3.500h2.500c0 2.500-1 3.500-2.500 3.500M8 9.500v3M5.500 13.500h5",
  levels: "M1.5 4h9M1.5 8h13M1.5 12h7M13 2.500v3M11 10.500v3",
  // under the candles, and the flow
  cvd: "M2 13.500V9M5.500 13.500V6M9 13.500V8M12.500 13.500V3",
  oifund: "M1.5 9c3 0 3-5 6-5s3 3 7 1M3 13.500v-2M6.500 13.500v-1M10 13.500v-2.500M13.500 13.500v-2",
  footprint: "M2.500 2.500h11v11h-11zM8 2.500v11M2.500 6.200h11M2.500 9.800h11",
  vpvr: "M13.500 2v12M13.500 4h-4M13.500 7h-9M13.500 10H7M13.500 13h-3",
  heatmap: "M2.500 2.500h3v3h-3zM10.500 2.500h3v3h-3zM6.500 6.500h3v3h-3zM2.500 10.500h3v3h-3zM10.500 10.500h3v3h-3z",
  studies: "M2 13.500h12M3.500 11V8M6.500 11V4M9.500 11V6M12.500 11V2.500",
  spread: "M1.5 5.500c4-3 8 2 13-1M1.5 11.500c4-3 8 2 13-1M8 6v4",
  replay: "M3 8a5 5 0 1 0 1.700-3.700M3 2.500v3h3M7 6l3 2-3 2z",
  charts: "M2.500 2.500h11v11h-11zM8 2.500v11M2.500 8h11",
  window: "M2.500 4.500h7v8h-7zM6.500 4.500v-2h7v8h-4",
  // the menus of the chart's head where the room is short of their names
  pencil: "M2.500 13.500l.700-3L10.500 3.200a1.400 1.400 0 0 1 2 0l.300.300a1.400 1.400 0 0 1 0 2L5.500 12.800zM9.300 4.400l2.300 2.300",
  sliders: "M2 5h6.500M11.500 5H14M2 11h2.500M7.500 11H14M10 3.500v3M6 9.500v3",
  layers: "M8 2.500 14 5.500 8 8.500 2 5.500zM2.500 8.500 8 11.200l5.500-2.700M2.500 11.300 8 14l5.500-2.700",
} as const;

export type SignId = keyof typeof PATHS;

export function ToolSign(props: { id: SignId; className?: string }) {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={props.className}>
      <path d={PATHS[props.id]} />
    </svg>
  );
}
