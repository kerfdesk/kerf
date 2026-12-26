// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// A table that gives way a level at a time, in any font, before it scrolls sideways.
//
// The positions' table does it with its own hook (BottomPanel.tsx, `useTableFits`): the table first, then the table with its cells' side padding
// halved, then a card each. A table whose row carries a decision (the PROPOSALS tab's Confirm and Reject) has more to give up and in an order of its own:
// the reason, then the key chips, then the table itself. A fixed width of panel cannot say where each step belongs (the same panel holds the words of
// one font and not of another), so the room measures itself.
//
// The room is the box the table sits in (a section of the tab); the table is marked `data-fit-table`. When the table asks for more than the room has
// it takes the next level; index.css says what each level gives up (`[data-fit="n"]` on the room), and the last level is for the caller to draw as
// cards. A level is left again once the room is as wide as the table asked for at the level below. Measured before the paint, so no frame shows the
// wide table first, and again when the room changes, when the table's content changes (every render) and when a font finishes loading.

import { useEffect, useLayoutEffect, useRef, useState } from "react";

/** Puts the room at the loosest of the levels 0..`last` whose table fits; `last` has no table to measure (it is what the caller draws instead). */
export function useRoomLevels(last: number): [(element: HTMLElement | null) => void, number] {
  const [room, setRoom] = useState<HTMLElement | null>(null);
  const [level, setLevel] = useState(0);
  // only so that a change of the room (or of a font) draws again and the check below runs
  const [, setSpace] = useState(0);
  // the width the table asked for when it was left, per level
  const asked = useRef<number[]>([]);
  useEffect(() => {
    if (!room) return;
    const observer = new ResizeObserver(() => setSpace((n) => n + 1));
    observer.observe(room);
    // a font that arrives after the first paint changes the words' widths, not the room's
    const fonts = typeof document !== "undefined" ? document.fonts : undefined;
    const again = () => setSpace((n) => n + 1);
    fonts?.addEventListener?.("loadingdone", again);
    return () => {
      observer.disconnect();
      fonts?.removeEventListener?.("loadingdone", again);
    };
  }, [room]);
  useLayoutEffect(() => {
    // a room that is not on screen has no widths to measure
    if (!room || room.clientWidth === 0) return;
    const table = room.querySelector<HTMLElement>("[data-fit-table]");
    if (level < last && table && table.offsetWidth > room.clientWidth + 1) {
      asked.current[level] = table.offsetWidth;
      setLevel(level + 1);
    } else if (level > 0 && room.clientWidth >= (asked.current[level - 1] ?? Infinity)) {
      setLevel(level - 1);
    }
  });
  return [setRoom, level];
}
