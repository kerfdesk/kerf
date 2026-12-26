// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Setup in five tabs - Account & Mode, Risk & Execution, Hotkeys, Workspace, Feeds & MCP - under a search over every
// setting and a Basic / Advanced switch. The tab and the level are remembered (src/setupTab.ts). A search hit in a control that
// Basic hides turns Advanced on, scrolls to the control and lights it for a moment. The tabs are in ./setup/.
// It is a modal dialog for the keyboard (v1.2.3): the focus moves into it (on the search) when it opens, Tab goes round its controls and then
// CANCEL ALL and FLATTEN ALL of the page behind it (which its veil leaves open: header/killPass.ts), Esc closes it, and the focus goes back to
// the button that opened it. The desk's hotkeys are silent behind it (its veil is a `data-overlay`) and in any field of it.

import { useEffect, useMemo, useRef, useState } from "react";
import { cx } from "../format";
import { SETUP_TABS, groupHits, searchSetup, setupControlsFor, tabLabel, type SetupLevel, type SetupTabId } from "../setupSearch";
import { useLabs } from "../labs";
import { recordingKey } from "../hotkeyBindings";
import { openSetupOn, saveSetupPrefs, setupFocus, setupTitleWord, useSetupPrefs } from "../setupTab";
import { SetupLevelProvider, focusShown } from "./setup/shared";
import { useMcp } from "../mcpStore";
import { useStore } from "../store";
import { readExtensionsAhead } from "./ExtensionsTab";
import { ErrorLine } from "./ui";
import { CloseIcon } from "./header/icons";
import { IconTile, Row, Rows, type IconName } from "./Rows";
import { trapTab, useKillPass } from "./header/killPass";
import { restoreFocus } from "./popFocus";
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

/** A section in the column at the left: its icon and the few words of what is in it. */
const NAV: Record<SetupTabId, { icon: IconName; hint: string }> = {
  account: { icon: "account", hint: "wallet, key, Paper or Live" },
  risk: { icon: "shield", hint: "sizes, stops, limits" },
  hotkeys: { icon: "keyboard", hint: "every key of the desk" },
  workspace: { icon: "layout", hint: "theme, text size, sounds" },
  feeds: { icon: "feed", hint: "data, bots, AI assistant" },
};

/** The control `id` of the body, by its attribute. */
const controlIn = (root: HTMLElement, id: string): HTMLElement | null => root.querySelector<HTMLElement>(`[data-setup-control="${CSS.escape(id)}"]`);

/** The two answers of Feeds & Automation, asked for as Setup opens: the section comes with its rows, and nothing under a pointer moves down when they arrive. */
function ReadAhead() {
  useMcp();
  useEffect(() => readExtensionsAhead(), []);
  return null;
}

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
  const veil = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const labs = useLabs();
  const hits = useMemo(() => searchSetup(query, setupControlsFor(labs)), [query, labs]);
  const groups = useMemo(() => groupHits(hits), [hits]);

  // the two kill switches of the page stay open over the veil
  useKillPass(veil);
  // the focus moves in when Setup opens (on the search, where a person starts) and goes back to the button that opened it when it closes; with
  // no such button on the page any more (the palette, a hotkey or the first-run start opened it) it goes to SETUP in the bar
  const shown = Boolean(hello);
  useEffect(() => {
    if (!shown) return;
    const before = document.activeElement;
    search.current?.focus({ preventScroll: true });
    return () => restoreFocus(before, () => document.querySelector<HTMLElement>("[data-setup-button]"));
  }, [shown]);

  // Esc closes Setup (a dialog or the key recorder inside it has taken its own Esc already); Ctrl+F is the search; Tab goes round the dialog
  // and the two kill switches (a dialog on top of Setup, and the key recorder, take their own Tab first: they have said so with preventDefault)
  const queryRef = useRef(query);
  queryRef.current = query;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      // the Connect wallet window over Setup (its last check opens from Setup's step 3) has the keys: its Esc closes it and Setup stays
      if (document.querySelector("[data-connect-wizard]") !== null) return;
      if (event.key === "Escape" && !event.defaultPrevented) props.onClose();
      else if (event.key === "Tab" && !event.defaultPrevented && !recordingKey.get()) trapTab(event, panel.current, true);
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
  // what Basic leaves out of the open tab
  const more = setupControlsFor(labs).filter((item) => item.tab === tab && item.level === "advanced").length;
  // the hits in the order they are listed (by tab), the one the arrow keys are on
  const listed = groups.flatMap((group) => group.hits);

  return (
    <div ref={veil} data-overlay data-setup className="modal-veil z-50 !items-start pb-4 pt-14" onMouseDown={(event) => event.detail < 2 && props.onClose()}>
      <ReadAhead />
      {/* below the bar (56 px): the dialog does not lie over CANCEL ALL and FLATTEN ALL, which stay open above the veil */}
      <div ref={panel} data-setup-panel className="modal flex h-[min(860px,calc(100vh-72px))] w-[min(1080px,calc(100vw-48px))] outline-none" role="dialog" aria-modal="true" aria-label="Setup" tabIndex={-1} onMouseDown={(e) => e.stopPropagation()}>
        <div className="modal-hd relative">
          <h2 className="modal-title shrink-0">
            Setup · <span className={network === "mainnet" && !hello.sandbox ? "text-amber" : "text-fg-dim"} data-setup-title-word>{titleWord}</span>
          </h2>
          <div className="relative min-w-0 flex-1">
            <input
              ref={search}
              className="field font-sans"
              placeholder="Find a setting: leverage, agent key, text size"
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
              <div className="absolute left-0 right-0 top-full z-20 mt-1 max-h-[46vh] overflow-y-auto rounded-card border border-line-strong bg-elevated shadow-[0_16px_40px_rgba(var(--k-shadow),0.6)]" role="listbox" aria-label="Setup search results" data-setup-results>
                {listed.length === 0 && <div className="px-3 py-4 text-center text-read text-fg-dim">Nothing in Setup matches "{query}".</div>}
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
                          className={cx("flex w-full items-baseline justify-between gap-3 px-3 py-1.5 text-left", index === at ? "bg-ink-700 shadow-[inset_3px_0_0_rgb(var(--k-accent))]" : "hover:bg-ink-800")}
                        >
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-read font-medium text-fg-strong">{hit.control.label}</span>
                            <span className="block truncate text-read text-fg-dim">{hit.control.help}</span>
                          </span>
                          {hidden && <span className="shrink-0 text-caption font-bold text-fg-dim">All settings</span>}
                        </button>
                      );
                    })}
                  </div>
                ))}
              </div>
            )}
          </div>
          <div className="seg-group seg-even shrink-0" role="group" aria-label="Basic or All settings" data-setup-level={level}>
            {(["basic", "advanced"] as const).map((value) => (
              <button
                key={value}
                type="button"
                aria-pressed={level === value}
                data-level={value}
                title={value === "basic" ? "Basic: the settings most people need" : "All settings: every setting there is. The search finds all of them from Basic too"}
                className={cx("seg seg-accent px-3 text-read", level === value && "seg-on")}
                onClick={() => setLevel(value)}
              >
                {value === "basic" ? "Basic" : "All settings"}
              </button>
            ))}
          </div>
          <button className="btn btn-icon btn-ghost -mr-1 shrink-0" onClick={props.onClose} aria-label="Close" title="Close Setup (Esc)" data-setup-close>
            <CloseIcon size={14} />
            <span className="sr-only">Close</span>
          </button>
        </div>
        {/* 1.3.0: the sections in a column on the left, as the layout draws Setup */}
        <div className="flex min-h-0 flex-1">
        <div className="flex w-[236px] shrink-0 flex-col gap-1 overflow-y-auto border-r border-frame px-3 py-3.5" role="tablist" aria-orientation="vertical" aria-label="Setup">
          {SETUP_TABS.map((entry) => {
            const on = tab === entry.id;
            return (
              <button key={entry.id} type="button" role="tab" aria-selected={on} aria-label={entry.label} data-setup-tab-button={entry.id} className={cx("nav-row", on && "nav-row-on")} title={entry.hint} onClick={() => setTab(entry.id)}>
                <IconTile icon={NAV[entry.id].icon} />
                <span className="min-w-0 flex-1">
                  <span className={cx("grp-name", on && "font-semibold")}>{entry.label}</span>
                  <span className="grp-hint" aria-hidden>
                    {NAV[entry.id].hint}
                  </span>
                </span>
              </button>
            );
          })}
        </div>
        <div ref={body} className="relative min-h-0 min-w-0 flex-1 overflow-y-auto overflow-x-hidden bg-panel px-6 py-5" data-setup-body>
          <SetupLevelProvider value={level}>
            {tab === "account" && <AccountTab {...shared} close={props.onClose} />}
            {tab === "risk" && <RiskTab {...shared} />}
            {tab === "hotkeys" && <HotkeyEditor />}
            {tab === "workspace" && <WorkspaceTab {...shared} close={props.onClose} />}
            {tab === "feeds" && <FeedsTab {...shared} onQuit={props.onQuit} />}
          </SetupLevelProvider>
          {level === "basic" && more > 0 && (
            <Rows className="mt-[22px]">
              <Row icon="gear" name={`${more} more in All settings`} hint="Rarely changed. The search above finds them too." onClick={() => setLevel("advanced")} end={<span className="btn btn-sm">Show all</span>} data={{ "data-setup-more": "" }} />
            </Rows>
          )}
        </div>
        </div>
        {(browserNotice || error) && (
          <div className="modal-ft !block shrink-0 space-y-2 !justify-start" data-setup-foot>
            {browserNotice && (
              <div className="rounded-ctl border border-line-strong bg-elevated px-3 py-2 text-read font-semibold text-fg-strong" data-approval-notice>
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
