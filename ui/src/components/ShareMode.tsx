// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Share mode on the page (the rules are src/shareMode.ts, the net src/shareScrub.ts): the SHARE MODE chip with its settings, the corner label, and the
// key the desk's root is drawn again with when share mode changes (so that nothing written before the change stays on screen). The switch itself is a row of
// Desk Health (the bar has no room for one more button), and the key (Alt+V) and the palette's row do the same.

import { useEffect, useRef } from "react";
import { cx } from "../format";
import { useBindings } from "../hotkeyBindings";
import { keyOf } from "../hotkeyCatalog";
import { setShare, startShareSync, toggleShare, useShare } from "../shareMode";
import { startShareScrub } from "../shareScrub";
import { HealthSwitch } from "./header/DeskHealth";
import { usePopover } from "./header/usePopover";
import { useInsideWindow } from "../placeMenu";

/** The mode of the page as a short word: the key of the desk's root, which is drawn again whenever it changes. */
export function useShareKey(): string {
  const state = useShare();
  // the page is drawn again when the mode changes, and when the agents' names are shown or hidden: what was written before the change must not stay on screen
  return state.on ? `${state.amounts ? "share-on" : "share-identity"}${state.agents ? "-agents" : ""}` : "share-off";
}

/** Starts the page's net (the DOM, the canvases and the terms of the account) and the talk with the other windows of the desk, for the life of the page. */
export function useShareNet(): void {
  useEffect(() => {
    const stopSync = startShareSync();
    const stopNet = startShareScrub();
    return () => {
      stopNet();
      stopSync();
    };
  }, []);
}

/** The chip that says share mode is on (nobody trades blind by accident), with its three settings. It is not drawn while share mode is off. */
export function ShareChip(props: { align?: "left" | "right"; /** the header gives way to a narrow window by a shorter word; a pop-out's header does not */ fits?: boolean }) {
  const state = useShare();
  const pop = usePopover();
  const card = useRef<HTMLDivElement>(null);
  useInsideWindow(pop.open, card);
  const bindings = useBindings();
  if (!state.on) return null;
  const key = keyOf(bindings, "toggle_share");
  return (
    <div ref={pop.root} className="relative shrink-0" data-share-chip-root>
      <button
        ref={pop.trigger}
        type="button"
        className="chip chip-act shrink-0 whitespace-nowrap border-accent/50 bg-accent/10 text-accent"
        data-share-chip
        aria-haspopup="dialog"
        aria-expanded={pop.open}
        title="Share mode is on: addresses, account names and paths are hidden on this screen, and so are balances, profit and loss and sizes unless you changed that. Click for its settings."
        onClick={pop.toggle}
      >
        <span className="h-1.5 w-1.5 rounded-full bg-accent" aria-hidden="true" />
        {props.fits === false ? (
          "Share mode"
        ) : (
          <>
            <span className="fit-long-1">Share mode</span>
            <span className="fit-short-1">Share</span>
          </>
        )}
      </button>
      {pop.open && (
        <div ref={card} data-overlay data-share-popover role="dialog" aria-label="Share mode" className={cx("absolute top-full z-50 mt-2 w-[340px] overflow-hidden rounded-card border border-line-strong bg-elevated shadow-[0_16px_40px_rgba(var(--k-shadow),0.55)]", props.align === "right" ? "right-0" : "left-0")}>
          <div className="border-b border-line px-4 py-2.5">
            <div className="text-read font-semibold text-fg-strong">Share mode</div>
            <div className="mt-0.5 text-read text-fg-faint">Hides what identifies you on this screen and in its pop-out windows: addresses, account names and file paths. Orders, CANCEL ALL and FLATTEN ALL work as always.</div>
          </div>
          <div className="flex min-h-[44px] items-center gap-3 border-b border-line px-4 py-2">
            <div className="min-w-0 flex-1">
              <div className="text-read font-medium text-fg-dim">Hide balances, P&amp;L and sizes</div>
              <div className="text-read text-fg-faint">Off: only who you are is hidden, your result stays on screen.</div>
            </div>
            <HealthSwitch checked={state.amounts} label="Hide balances, P&L and sizes" onChange={(amounts) => setShare({ amounts })} />
          </div>
          <div className="flex min-h-[44px] items-center gap-3 border-b border-line px-4 py-2">
            <div className="min-w-0 flex-1">
              <div className="text-read font-medium text-fg-dim">Show a KERF label in the corner</div>
              <div className="text-read text-fg-faint">A small "KERF - kerfdesk.app" mark on the screenshot.</div>
            </div>
            <HealthSwitch checked={state.corner} label="Show a KERF label in the corner" onChange={(corner) => setShare({ corner })} />
          </div>
          <div className="flex min-h-[44px] items-center gap-3 border-b border-line px-4 py-2">
            <div className="min-w-0 flex-1">
              <div className="text-read font-medium text-fg-dim">Show agent names</div>
              <div className="text-read text-fg-faint" data-share-agents-hint>
                Off: an agent's name is hidden like an account name. On: the names your agents gave themselves stay, cut to 32 characters, with any address or key in them hidden.
              </div>
            </div>
            <HealthSwitch checked={state.agents} label="Show agent names in share mode" onChange={(agents) => setShare({ agents })} />
          </div>
          <div className="flex items-center gap-3 px-4 py-2.5">
            <span className="min-w-0 flex-1 text-read text-fg-faint">Share mode is not remembered: the desk starts with it off.</span>
            <button type="button" className="btn btn-strong" data-share-off title={key ? `Turn share mode off (${key})` : "Turn share mode off"} onClick={toggleShare}>
              Turn off
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/** The small "KERF - kerfdesk.app" label in the bottom corner, while share mode is on and the setting is on. It takes no clicks. */
export function ShareCorner() {
  const state = useShare();
  if (!state.on || !state.corner) return null;
  return (
    <div className="pointer-events-none fixed bottom-1 right-2 z-[60] select-none text-caption font-semibold tracking-[0.08em] text-fg-faint" data-share-corner aria-hidden="true">
      KERF - kerfdesk.app
    </div>
  );
}

