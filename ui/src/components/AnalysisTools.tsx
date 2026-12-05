// The chart's analysis controls: the two tools that place a fixed range volume profile (drag a time
// range) and an anchored VWAP (click a candle), and the Studies menu that switches on the TPO
// profile, the footprint table and the derivative panes under the price. The toolbar puts the VWAP in its row of six tools
// and the profile under its More menu (ChartDock), so each is a button of its own here; `AnalysisTools` is both together.

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ANALYSIS_TOOLS, STUDY_MENU, type AnalysisTool, type StudyMenuId } from "../analysis";
import { analysisToolCell, toggleStudy, useAnalysisChoice } from "../analysisState";
import { cx } from "../format";
import { MENU_ITEM, MENU_PANEL, menuItemsOf, menuKey } from "./workspace/menuKit";

const GROUPS: { id: "profile" | "footprint" | "overlay" | "derivative"; label: string }[] = [
  { id: "profile", label: "Profile" },
  { id: "footprint", label: "Footprint" },
  { id: "overlay", label: "On the price" },
  { id: "derivative", label: "Panes under the price" },
];

function StudiesMenu(props: { anchor: HTMLElement | null; footprint: boolean; onClose: () => void }) {
  const choice = useAnalysisChoice();
  const ref = useRef<HTMLDivElement | null>(null);
  const [at, setAt] = useState<{ left: number; top: number } | null>(null);
  const { anchor, onClose } = props;

  // the keyboard is in the menu when it opens, and back on its button when it closes
  useEffect(() => {
    menuItemsOf(ref.current)[0]?.focus({ preventScroll: true });
    return () => {
      const active = document.activeElement;
      if (anchor?.isConnected && (!active || active === document.body || ref.current?.contains(active))) anchor.focus({ preventScroll: true });
    };
  }, [anchor]);

  // under its button, inside the window
  useLayoutEffect(() => {
    const box = anchor?.getBoundingClientRect();
    const own = ref.current?.getBoundingClientRect();
    if (!box) return;
    const width = own?.width ?? 280;
    const height = own?.height ?? 0;
    setAt({ left: Math.max(4, Math.min(box.left, window.innerWidth - width - 4)), top: Math.max(4, Math.min(box.bottom + 4, window.innerHeight - height - 4)) });
  }, [anchor, choice]);

  useEffect(() => {
    const outside = (event: MouseEvent) => {
      const target = event.target as Node;
      if (!ref.current?.contains(target) && !anchor?.contains(target)) onClose();
    };
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    window.addEventListener("mousedown", outside, true);
    window.addEventListener("keydown", key, true);
    window.addEventListener("blur", onClose);
    window.addEventListener("resize", onClose);
    return () => {
      window.removeEventListener("mousedown", outside, true);
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("blur", onClose);
      window.removeEventListener("resize", onClose);
    };
  }, [anchor, onClose]);

  return createPortal(
    <div ref={ref} data-overlay data-studies-menu role="menu" aria-label="Studies" className={cx("pop-in fixed z-[60] w-[280px] py-1", MENU_PANEL)} style={{ left: at?.left ?? -9999, top: at?.top ?? -9999 }} onKeyDown={(event) => menuKey(ref.current, event)}>
      {GROUPS.map((group) => (
        <div key={group.id}>
          <div className="label px-3 pb-0.5 pt-1.5">{group.label}</div>
          {STUDY_MENU.filter((study) => study.group === group.id).map((study) => {
            const needsFootprint = study.id === "footTable" && !props.footprint;
            const on = choice[study.id];
            return (
              <button
                key={study.id}
                type="button"
                role="menuitemcheckbox"
                aria-checked={on}
                aria-disabled={needsFootprint}
                data-study={study.id}
                title={needsFootprint ? "switch Footprint on in Flow first: the table is its candles" : study.title}
                className={cx(MENU_ITEM, "items-start gap-2")}
                onClick={() => {
                  if (needsFootprint) return;
                  toggleStudy(study.id as StudyMenuId);
                }}
              >
                <span className={cx("num mt-px inline-block w-3 text-center", on ? "text-accent" : "text-ink-500")} aria-hidden="true">
                  {on ? "✓" : "·"}
                </span>
                <span className="flex flex-col">
                  <span>{study.label}</span>
                  {needsFootprint && <span className="text-2xs text-amber">switch Footprint on in Flow first</span>}
                </span>
              </button>
            );
          })}
        </div>
      ))}
    </div>,
    document.body,
  );
}

/** What an analysis tool is called on a button of the toolbar. */
export const ANALYSIS_BUTTON: Record<AnalysisTool, string> = { avwap: "AVWAP", frvp: "FRVP" };

/** The button of one analysis tool: it arms the tool (a second press, or Esc, lets go of it). */
export function AnalysisToolButton(props: { tool: AnalysisTool; label?: string; menu?: boolean; onChoose?: () => void }) {
  const tool = analysisToolCell.use();
  const item = ANALYSIS_TOOLS.find((one) => one.tool === props.tool);
  if (!item) return null;
  const on = tool === item.tool;
  const press = () => {
    analysisToolCell.set(on ? null : item.tool);
    props.onChoose?.();
  };
  const title = `${item.title} (Esc or a right-click lets go of the tool; the x on its tag removes it)`;
  if (props.menu) {
    return (
      <button type="button" role="menuitemcheckbox" aria-checked={on} title={title} data-analysis-tool={item.tool} className={cx(MENU_ITEM, "items-center gap-2")} onClick={press}>
        <span className={cx("num inline-block w-3 text-center", on ? "text-accent" : "text-ink-500")} aria-hidden="true">
          {on ? "✓" : "·"}
        </span>
        <span>{props.label ?? item.label}</span>
      </button>
    );
  }
  return (
    <button type="button" title={title} aria-pressed={on} data-analysis-tool={item.tool} className={cx("seg px-1.5 py-0.5", on && "seg-on")} onClick={press}>
      {props.label ?? ANALYSIS_BUTTON[item.tool]}
    </button>
  );
}

/** The Studies menu's button. `footprint`: the Footprint flow view is on. */
export function StudiesButton(props: { footprint: boolean }) {
  const choice = useAnalysisChoice();
  const [open, setOpen] = useState(false);
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const on = STUDY_MENU.filter((study) => choice[study.id]).length;
  return (
    <>
      <button ref={setAnchor} type="button" aria-haspopup="menu" aria-expanded={open} data-studies-button title="TPO profile, footprint table, liquidation magnets, absorption and the derivative panes: open interest, funding, basis, mark minus oracle" className={cx("btn px-1.5 py-0.5", open && "border-ink-500 text-fg")} onClick={() => setOpen((was) => !was)}>
        Studies{on > 0 ? ` (${on})` : ""} ▾
      </button>
      {open && <StudiesMenu anchor={anchor} footprint={props.footprint} onClose={() => setOpen(false)} />}
    </>
  );
}

/** The analysis tools and the Studies menu together, in the chart's controls. `footprint`: the Footprint flow view is on. */
export function AnalysisTools(props: { footprint: boolean }) {
  const tool = analysisToolCell.use();
  const hint = ANALYSIS_TOOLS.find((item) => item.tool === tool)?.hint;
  return (
    <span className="flex items-center gap-1.5" data-analysis-tools>
      <span className="label">Analyze</span>
      <span className="seg-group grid-flow-col">
        {ANALYSIS_TOOLS.map((item) => (
          <AnalysisToolButton key={item.tool} tool={item.tool} />
        ))}
      </span>
      {tool && <span className="text-fg-faint">{hint}</span>}
      <StudiesButton footprint={props.footprint} />
    </span>
  );
}
