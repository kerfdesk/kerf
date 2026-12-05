// Setup in five tabs - Account & Mode, Risk & Execution, Hotkeys, Workspace, Feeds & MCP - under a search over every
// setting and a Basic / Advanced switch. The tab and the level are remembered (src/setupTab.ts). A search hit in a control that
// Basic hides turns Advanced on, scrolls to the control and lights it for a moment. The tabs are in ./setup/.

import { useEffect, useMemo, useRef, useState } from "react";
import { cx } from "../format";
import { SETUP_TABS, groupHits, searchSetup, setupControlsFor, tabLabel, type SetupLevel, type SetupTabId } from "../setupSearch";
import { useLabs } from "../labs";
import { openSetupOn, saveSetupPrefs, setupFocus, setupTitleWord, useSetupPrefs } from "../setupTab";
import { SetupLevelProvider, focusShown } from "./setup/shared";
import { useStore } from "../store";
import { ErrorLine } from "./ui";
import { CloseIcon } from "./header/icons";
import { HotkeyEditor } from "./HotkeyEditor";
import { AccountTab } from "./setup/AccountTab";
import { FeedsTab } from "./setup/FeedsTab";
import { RiskTab } from "./setup/RiskTab";
import { WorkspaceTab } from "./setup/WorkspaceTab";

const HIT_MS = 1800;
/** How many frames the page waits for the control it was asked to show: a tab renders in the commit that switches to it, a filtered list one after. */
const FIND_FRAMES = 30;
/** How many frames a control that is only a place-holder (a step that is locked draws nothing of what it holds) may stay hidden before its card is shown instead. */
const HIDDEN_FRAMES = 4;

/** The control `id` of the body, by its attribute. */
const controlIn = (root: HTMLElement, id: string): HTMLElement | null => root.querySelector<HTMLElement>(`[data-setup-control="${CSS.escape(id)}"]`);

export function SetupModal(props: { onClose: () => void; onQuit: () => void }) {
  const hello = useStore((s) => s.hello);
  const { tab, level } = useSetupPrefs();
  const focus = setupFocus.use();
  const [query, setQuery] = useState("");
  const [at, setAt] = useState(0);
  const [error, setError] = useState("");
  const [browserNotice, setBrowserNotice] = useState("");
  const body = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const labs = useLabs();
  const hits = useMemo(() => searchSetup(query, setupControlsFor(labs)), [query, labs]);
  const groups = useMemo(() => groupHits(hits), [hits]);

  // Esc closes Setup (a dialog or the key recorder inside it has taken its own Esc already); Ctrl+F is the search
  const queryRef = useRef(query);
  queryRef.current = query;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) props.onClose();
      else if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === "f") {
        event.preventDefault();
        search.current?.focus();
        search.current?.select();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [props]);

  // a control the page was asked to show (the search, the palette, an old name): scroll to it and light it
  useEffect(() => {
    if (!focus) return;
    let frames = 0;
    let frame = 0;
    let timer = 0;
    let lit: HTMLElement | null = null;
    const find = () => {
      const root = body.current;
      let target = root ? controlIn(root, focus.control) : null;
      // a control inside something folded is on the page and not on screen: the fold opens for it (./setup/shared.tsx) a frame later
      if (target && target.offsetParent === null) target = target.hidden && frames >= HIDDEN_FRAMES ? (target.parentElement?.closest<HTMLElement>("[data-setup-control]") ?? null) : null;
      if (!target) {
        if ((frames += 1) < FIND_FRAMES) frame = requestAnimationFrame(find);
        return;
      }
      focusShown(focus.nonce);
      target.scrollIntoView({ block: "center" });
      target.classList.remove("setup-hit");
      // restarts the animation when the same control is asked for twice
      void target.offsetWidth;
      target.classList.add("setup-hit");
      lit = target;
      timer = window.setTimeout(() => target.classList.remove("setup-hit"), HIT_MS);
    };
    frame = requestAnimationFrame(find);
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
      lit?.classList.remove("setup-hit");
    };
  }, [focus]);

  useEffect(() => setAt(0), [query]);
  if (!hello) return null;

  const network = hello.network;
  const titleWord = setupTitleWord(hello);
  const goTo = (index: number) => {
    const hit = hits[index];
    if (!hit) return;
    setQuery("");
    openSetupOn(hit.control.tab, hit.control.id);
  };
  const setLevel = (next: SetupLevel) => saveSetupPrefs({ level: next });
  const setTab = (next: SetupTabId) => saveSetupPrefs({ tab: next });
  const shared = { level, onError: setError, onBrowser: setBrowserNotice };
  // the hits in the order they are listed (by tab), the one the arrow keys are on
  const listed = groups.flatMap((group) => group.hits);

  return (
    <div data-overlay data-setup className="modal-veil z-50 !items-start py-4" onMouseDown={props.onClose}>
      <div className="modal flex h-[min(860px,calc(100vh-32px))] w-[960px]" role="region" aria-label="Setup" onMouseDown={(e) => e.stopPropagation()}>
        <div className="modal-hd relative">
          <h2 className="modal-title shrink-0">
            Setup · <span className={network === "mainnet" && !hello.sandbox ? "text-amber" : "text-fg-dim"} data-setup-title-word>{titleWord}</span>
          </h2>
          <div className="relative min-w-0 flex-1">
            <input
              ref={search}
              className="field py-1.5 font-sans"
              placeholder="Search every setting: leverage, agent key, density..."
              aria-label="Search Setup"
              data-setup-search
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "ArrowDown") {
                  event.preventDefault();
                  setAt((i) => Math.min(listed.length - 1, i + 1));
                } else if (event.key === "ArrowUp") {
                  event.preventDefault();
                  setAt((i) => Math.max(0, i - 1));
                } else if (event.key === "Enter") {
                  event.preventDefault();
                  goTo(hits.indexOf(listed[at]));
                } else if (event.key === "Escape" && query !== "") {
                  // the first Esc clears the search; Setup stays
                  event.preventDefault();
                  event.stopPropagation();
                  setQuery("");
                }
              }}
            />
            {query.trim() !== "" && (
              <div className="absolute left-0 right-0 top-full z-20 mt-1 max-h-[46vh] overflow-y-auto rounded-card border border-line-strong bg-elevated shadow-[0_16px_40px_rgba(0,0,0,0.6)]" role="listbox" aria-label="Setup search results" data-setup-results>
                {listed.length === 0 && <div className="px-3 py-4 text-center text-xs text-fg-dim">Nothing in Setup matches "{query}".</div>}
                {groups.map((group) => (
                  <div key={group.tab}>
                    <div className="label sticky top-0 bg-elevated px-3 pb-0.5 pt-2">{tabLabel(group.tab)}</div>
                    {group.hits.map((hit) => {
                      const index = listed.indexOf(hit);
                      const hidden = hit.control.level === "advanced" && level === "basic";
                      return (
                        <button
                          key={hit.control.id}
                          type="button"
                          role="option"
                          aria-selected={index === at}
                          data-setup-hit={hit.control.id}
                          onMouseEnter={() => setAt(index)}
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={() => goTo(hits.indexOf(hit))}
                          className={cx("flex w-full items-baseline justify-between gap-3 px-3 py-1.5 text-left", index === at ? "bg-ink-700 shadow-[inset_3px_0_0_#38bdf8]" : "hover:bg-ink-800")}
                        >
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-xs font-medium text-fg-strong">{hit.control.label}</span>
                            <span className="block truncate text-2xs text-fg-dim">{hit.control.help}</span>
                          </span>
                          {hidden && <span className="shrink-0 text-2xs font-bold uppercase tracking-wider text-amber">Advanced</span>}
                        </button>
                      );
                    })}
                  </div>
                ))}
              </div>
            )}
          </div>
          <div className="seg-group seg-even shrink-0" role="group" aria-label="Basic or Advanced" data-setup-level={level}>
            {(["basic", "advanced"] as const).map((value) => (
              <button
                key={value}
                type="button"
                aria-pressed={level === value}
                data-level={value}
                title={value === "basic" ? "Basic: the settings most people need" : "Advanced: every setting. The search finds Advanced settings in Basic too, and switches to Advanced for them"}
                className={cx("seg seg-accent px-3 py-1 text-xs", level === value && "seg-on")}
                onClick={() => setLevel(value)}
              >
                {value === "basic" ? "Basic" : "Advanced"}
              </button>
            ))}
          </div>
          <button className="btn btn-ghost -mr-1 h-7 w-7 shrink-0 !px-0" onClick={props.onClose} aria-label="Close" title="Close Setup (Esc)" data-setup-close>
            <CloseIcon size={14} />
            <span className="sr-only">Close</span>
          </button>
        </div>
        <div className="flex shrink-0 overflow-x-auto border-b border-line px-4" role="tablist" aria-label="Setup">
          {SETUP_TABS.map((entry) => (
            <button key={entry.id} type="button" role="tab" aria-selected={tab === entry.id} data-setup-tab-button={entry.id} className={cx("tab whitespace-nowrap", tab === entry.id && "tab-on")} title={entry.hint} onClick={() => setTab(entry.id)}>
              {entry.label}
            </button>
          ))}
        </div>
        <div ref={body} className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden bg-panel px-6 py-5" data-setup-body>
          <SetupLevelProvider value={level}>
            {tab === "account" && <AccountTab {...shared} close={props.onClose} />}
            {tab === "risk" && <RiskTab {...shared} />}
            {tab === "hotkeys" && <HotkeyEditor />}
            {tab === "workspace" && <WorkspaceTab {...shared} close={props.onClose} />}
            {tab === "feeds" && <FeedsTab {...shared} onQuit={props.onQuit} />}
          </SetupLevelProvider>
        </div>
        {(browserNotice || error) && (
          <div className="modal-ft !block shrink-0 space-y-2 !justify-start" data-setup-foot>
            {browserNotice && (
              <div className="rounded-ctl border border-line-strong bg-elevated px-3 py-2 text-xs font-semibold text-fg-strong" data-approval-notice>
                {browserNotice}
              </div>
            )}
            <ErrorLine message={error} />
          </div>
        )}
      </div>
    </div>
  );
}
