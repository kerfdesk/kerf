// The link chip of a panel that follows a market: a small coloured dot. A click opens a few choices,
// Blue, Lime, Amber, Violet or no link, and, for a colour but Blue, the market that colour follows (Blue
// follows the market selected in the list). Panels of one colour follow one market. See src/links.ts.

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { cx, symbolOf } from "../format";
import { LINK_CHOICES, LINK_LABEL, chipTitle, type LinkChoice, type LinkPanel } from "../links";
import { chooseLinked, linksCell, setLinkChoice, useLinkChoice } from "../linkStore";
import { useKeyTip } from "../hotkeyBindings";
import { useStore } from "../store";
import { MENU_PANEL, menuKey } from "./workspace/menuKit";

/** The four colours are tags, never a status: the literal class names stay here so the stylesheet has them. */
const DOT: Record<LinkChoice, string> = { blue: "bg-link-blue", lime: "bg-link-lime", amber: "bg-link-amber", violet: "bg-link-violet", none: "border border-fg-faint bg-transparent" };

export function LinkChip(props: {
  panel: LinkPanel;
  /** the market the panel shows now */
  coin: string;
  /** the colour's name next to the dot, where there is room (the chart's tools row); a card header has the dot alone */
  labeled?: boolean;
  className?: string;
}) {
  const choice = useLinkChoice(props.panel);
  const markets = useStore((s) => s.markets);
  const name = useStore((s) => s.marketByCoin.get(props.coin)?.name) || symbolOf(props.coin) || "no market";
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState<{ left: number; top: number } | null>(null);
  const group = linksCell.use().markets;
  const paletteKey = useKeyTip("palette");

  useEffect(() => {
    if (!open) return;
    const box = button.current?.getBoundingClientRect();
    if (box) setAt({ left: Math.max(8, Math.min(box.left, window.innerWidth - 232)), top: box.bottom + 4 });
    const close = (event: MouseEvent) => {
      const target = event.target as Node;
      if (!menu.current?.contains(target) && !button.current?.contains(target)) setOpen(false);
    };
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
    };
    window.addEventListener("mousedown", close);
    window.addEventListener("keydown", key, true);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("keydown", key, true);
    };
  }, [open]);

  const options = [...markets].sort((a, b) => b.volume - a.volume).slice(0, 150);
  const held = choice !== "blue" && choice !== "none" ? (group[choice] ?? props.coin) : "";
  return (
    <>
      <button
        ref={button}
        type="button"
        data-link-chip={props.panel}
        data-link={choice}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`${LINK_LABEL[choice]} link of ${props.panel}`}
        title={chipTitle(props.panel, choice, name)}
        className={cx("inline-flex h-4 shrink-0 items-center gap-1 rounded-[3px] border border-line bg-ink-900 px-1 text-[9px] font-bold uppercase leading-none tracking-[0.06em] text-fg-faint hover:border-ink-600 hover:text-fg", open && "border-ink-600 text-fg", props.className)}
        onClick={() => setOpen(!open)}
      >
        <span className={cx("h-2 w-2 shrink-0 rounded-full", DOT[choice])} />
        {props.labeled && <span>{choice === "none" ? "free" : LINK_LABEL[choice]}</span>}
      </button>
      {open &&
        at &&
        createPortal(
          <div ref={menu} data-overlay data-link-menu role="menu" aria-label="Link" className={cx("pop-in fixed z-[58] w-[224px] p-1.5", MENU_PANEL)} style={at} onKeyDown={(event) => menuKey(menu.current, event)}>
            <div className="label px-1 pb-1">Follows</div>
            {LINK_CHOICES.map((value) => (
              <button
                key={value}
                type="button"
                role="menuitemradio"
                aria-checked={value === choice}
                data-link-choice={value}
                className={cx("flex w-full items-center gap-2 rounded-ctl px-1.5 py-1 text-left text-xs", value === choice ? "bg-ink-700 text-fg-strong" : "text-fg hover:bg-ink-700", "outline-none focus-visible:shadow-[inset_0_0_0_1px_#38bdf8]")}
                onClick={() => {
                  setLinkChoice(props.panel, value, props.coin);
                  if (value === "blue" || value === "none") setOpen(false);
                }}
              >
                <span className={cx("h-2.5 w-2.5 shrink-0 rounded-full", DOT[value])} />
                <span className="flex-1">{LINK_LABEL[value]}</span>
                <span className="text-2xs text-fg-faint">{value === "blue" ? "the selected market" : value === "none" ? "its own market" : (group[value] ? symbolOf(group[value] as string) : "")}</span>
              </button>
            ))}
            {choice !== "blue" && choice !== "none" && (
              <label className="mt-1 block border-t border-line px-1 pt-1.5">
                <span className="label mb-0.5 block">Market of every {LINK_LABEL[choice]} panel</span>
                <select
                  className="field py-1 text-xs"
                  data-link-market
                  aria-label={`Market of ${LINK_LABEL[choice]}`}
                  value={held}
                  onChange={(event) => {
                    chooseLinked(props.panel, event.target.value);
                  }}
                >
                  {!options.some((market) => market.coin === held) && held && <option value={held}>{symbolOf(held)}</option>}
                  {options.map((market) => (
                    <option key={market.coin} value={market.coin}>
                      {market.name || market.coin}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {choice === "blue" && <div className="px-1 pt-1.5 text-2xs leading-snug text-fg-faint">Pick the market in the list on the left, the palette{paletteKey} or any Blue panel: every Blue panel follows.</div>}
          </div>,
          document.body,
        )}
    </>
  );
}
