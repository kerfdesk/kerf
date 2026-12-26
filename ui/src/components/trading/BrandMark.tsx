// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The mark of the Night layout's header: two slanted strokes with round ends, in the brand colour of the theme (the lime of the primary action).

export function BrandMark(props: { size?: number; className?: string }) {
  const size = props.size ?? 20;
  return (
    <svg
      width={size}
      height={Math.round((size * 18) / 22)}
      viewBox="0 0 22 18"
      className={props.className}
      aria-hidden="true"
    >
      <path
        d="M2 17L9 1M11 17L18 1"
        className="stroke-lime"
        strokeWidth="3.2"
        strokeLinecap="round"
        fill="none"
      />
    </svg>
  );
}
