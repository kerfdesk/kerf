// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The small drawn glyphs of the top bar, banners and dialogs: one stroke weight, currentColor, so a glyph takes the colour of the text it stands in.

import type { ReactNode } from "react";

function Glyph(props: { size?: number; children: ReactNode; className?: string; fill?: boolean }) {
  const size = props.size ?? 16;
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill={props.fill ? "currentColor" : "none"} stroke={props.fill ? "none" : "currentColor"} strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" className={props.className} aria-hidden="true" focusable="false">
      {props.children}
    </svg>
  );
}

type IconProps = { size?: number; className?: string };

export const SearchIcon = (p: IconProps) => (
  <Glyph {...p}>
    <circle cx="7" cy="7" r="4.5" />
    <path d="m10.5 10.5 3.5 3.5" />
  </Glyph>
);

/** A heartbeat line: Desk Health. */
export const PulseIcon = (p: IconProps) => (
  <Glyph {...p}>
    <path d="M1.5 8.5h3l1.6-4.5 3 8 1.9-5.5 1 2h2.5" />
  </Glyph>
);

export const GearIcon = (p: IconProps) => (
  <Glyph {...p}>
    <circle cx="8" cy="8" r="2.2" />
    <path d="M8 1.6v1.6M8 12.8v1.6M1.6 8h1.6M12.8 8h1.6M3.5 3.5l1.1 1.1M11.4 11.4l1.1 1.1M12.5 3.5l-1.1 1.1M4.6 11.4l-1.1 1.1" />
  </Glyph>
);

export const HelpIcon = (p: IconProps) => (
  <Glyph {...p}>
    <circle cx="8" cy="8" r="6" />
    <path d="M6.2 6.2a1.9 1.9 0 1 1 2.7 1.7c-.6.3-.9.7-.9 1.4" />
    <path d="M8 11.5v.2" />
  </Glyph>
);

export const PowerIcon = (p: IconProps) => (
  <Glyph {...p}>
    <path d="M8 1.8v6" />
    <path d="M4.6 4.2a5 5 0 1 0 6.8 0" />
  </Glyph>
);

export const EyeIcon = (p: IconProps) => (
  <Glyph {...p}>
    <path d="M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8z" />
    <circle cx="8" cy="8" r="2" fill="currentColor" stroke="none" />
  </Glyph>
);

export const LockIcon = (p: IconProps) => (
  <Glyph {...p}>
    <rect x="3.2" y="7" width="9.6" height="6.5" rx="1.4" />
    <path d="M5.2 7V5.2a2.8 2.8 0 0 1 5.6 0V7" />
  </Glyph>
);

export const WarnIcon = (p: IconProps) => (
  <Glyph {...p}>
    <path d="M8 2 14.4 13H1.6z" />
    <path d="M8 6.4v3" />
    <path d="M8 11.2v.2" />
  </Glyph>
);

export const CaretIcon = (p: IconProps) => (
  <Glyph {...p}>
    <path d="m4.5 6.5 3.5 3.5 3.5-3.5" />
  </Glyph>
);

export const CheckIcon = (p: IconProps) => (
  <Glyph {...p}>
    <path d="m3.5 8.5 3 3 6-7" />
  </Glyph>
);

export const CloseIcon = (p: IconProps) => (
  <Glyph {...p}>
    <path d="m4 4 8 8M12 4l-8 8" />
  </Glyph>
);

export const SoundIcon = (props: IconProps & { on: boolean }) => (
  <Glyph size={props.size} className={props.className}>
    <path d="M2.5 6h2.5l3.5-3v10L5 10H2.5z" fill="currentColor" stroke="none" />
    {props.on ? (
      <>
        <path d="M10.5 5.5a3.5 3.5 0 0 1 0 5" />
        <path d="M12.3 3.6a6 6 0 0 1 0 8.8" />
      </>
    ) : (
      <path d="M10.5 6l4 4m0-4-4 4" />
    )}
  </Glyph>
);

/** A filled dot of a status. */
export function Dot(props: { className?: string }) {
  return <span aria-hidden="true" className={`inline-block h-2 w-2 shrink-0 rounded-full ${props.className ?? ""}`} />;
}
