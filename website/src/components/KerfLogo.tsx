// The KERF mark: two planes split by a thin diagonal cut (the kerf a blade leaves).
// The same geometry and wordmark as the terminal header (ui/src/components/KerfLogo.tsx).

export function KerfMark(props: { size?: number; className?: string }) {
  const size = props.size ?? 22;
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" className={props.className} aria-hidden="true">
      <polygon points="6,6 17,6 12,26 6,26" fill="#b8ff2c" />
      <polygon points="20,6 26,6 26,26 15,26" fill="#b8ff2c" />
    </svg>
  );
}

export function KerfLogo(props: { subtitle?: boolean }) {
  return (
    <span className="flex shrink-0 items-center gap-2">
      <KerfMark size={22} className="shrink-0" />
      <span className="block leading-none">
        <span className="block text-[15px] font-extrabold tracking-[0.28em] text-fg">KERF</span>
        {props.subtitle && (
          <span className="mt-[3px] hidden whitespace-nowrap text-[8.5px] font-medium uppercase tracking-[0.16em] text-fg-faint sm:block">Microstructure execution desk</span>
        )}
      </span>
    </span>
  );
}
