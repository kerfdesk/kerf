// The KERF mark: two planes split by a thin diagonal cut (the kerf a blade leaves).
// Same geometry as the favicon and the icon embedded in kerf.exe (scripts/make-icon.mjs).

export function KerfMark(props: { size?: number; className?: string }) {
  const size = props.size ?? 22;
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" className={props.className} aria-hidden="true">
      <polygon points="6,6 17,6 12,26 6,26" className="fill-lime" />
      <polygon points="20,6 26,6 26,26 15,26" className="fill-lime" />
    </svg>
  );
}

export function KerfLogo(props: { subtitle?: boolean }) {
  return (
    <div className="flex shrink-0 items-center gap-2" title="KERF - Microstructure Execution Desk">
      <KerfMark size={22} className="shrink-0" />
      <div className="fit-gone-2 leading-none">
        <div className="text-hero-sm font-extrabold tracking-[0.28em] text-fg-strong">KERF</div>
        {props.subtitle !== false && (
          // only when the header is at least 2100 px wide (container query, see index.css): at
          // 1920 px it would push Setup and Quit off the screen
          <div className="hdr-from-2100 fit-gone-2 mt-[3px] whitespace-nowrap text-caption font-medium uppercase tracking-[0.16em] text-fg-faint">Microstructure execution desk</div>
        )}
      </div>
    </div>
  );
}
