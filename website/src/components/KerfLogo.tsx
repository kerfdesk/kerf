// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The KERF mark: two planes split by a thin diagonal cut (the kerf a blade leaves), lime on an ink tile. The same geometry as public/favicon.svg.

export function KerfMark(props: { size?: number; className?: string }) {
  const size = props.size ?? 30;
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" className={props.className} aria-hidden="true">
      <rect width="32" height="32" rx="7" className="fill-tile" />
      <polygon points="7,7 17,7 12.5,25 7,25" className="fill-mark" />
      <polygon points="20,7 25,7 25,25 15.5,25" className="fill-mark" />
    </svg>
  );
}

export function KerfLogo() {
  return (
    <span className="flex shrink-0 items-center gap-2.5">
      <KerfMark className="shrink-0" />
      <span className="cut block text-[22px] leading-none tracking-[-0.02em] text-fg-strong">KERF</span>
    </span>
  );
}
