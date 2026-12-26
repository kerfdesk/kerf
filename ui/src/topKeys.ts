// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The keys of a window over a window (v1.3.1): the one opened last has them, and only it. Every window used to listen on its own, and the browser calls
// listeners in the order they were added: Esc in "How KERF earns", opened from Connect a bot, closed Connect a bot under it and left the top one there.

type Keys = (event: KeyboardEvent) => void;

const open: Keys[] = [];
const route = (event: KeyboardEvent): void => open[open.length - 1]?.(event);

/** Gives the keys of the page to a window from now until the returned function is called: before anything on the page hears them, and before the windows under it. */
export function holdKeys(keys: Keys): () => void {
  if (open.length === 0) window.addEventListener("keydown", route, true);
  open.push(keys);
  return () => {
    const at = open.lastIndexOf(keys);
    if (at >= 0) open.splice(at, 1);
    if (open.length === 0) window.removeEventListener("keydown", route, true);
  };
}
