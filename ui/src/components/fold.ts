// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// A row that gives way by what it measures: it takes the first of its steps at which nothing in it is cut. The step is the row's `data-gives`, and the
// classes of its parts read it (`group-data-[gives=menu]/head:hidden`). Any text size, count or name has the same order, with no width written down.

import { useCallback, useRef } from "react";

/** Something of the row is outside it. */
const overflows = (row: HTMLElement): boolean => row.scrollWidth > row.clientWidth;

/**
 * Folds the row to the first of `steps` at which all of it is seen. It is measured before a frame is painted: when the row or a part of it changes its
 * size, and when a part comes or goes. Give functions and lists that stay the same between renders.
 */
export function useFold(steps: readonly string[], options: { /** what "it does not fit" means here */ cut?: (row: HTMLElement) => boolean; /** the row does not unfold now */ hold?: (row: HTMLElement) => boolean } = {}, /** what is in the row in a word: another one measures it again */ content = ""): (row: HTMLElement | null) => void {
  const stop = useRef<(() => void) | null>(null);
  const { cut = overflows, hold } = options;
  return useCallback((row: HTMLElement | null) => {
    stop.current?.();
    stop.current = null;
    if (!row) return;
    const fit = () => {
      const least = hold?.(row) ? Math.max(0, steps.findIndex((step) => step === row.dataset.gives)) : 0;
      for (const step of steps.slice(least)) {
        row.dataset.gives = step;
        if (!cut(row)) return;
      }
    };
    const sizes = new ResizeObserver(fit);
    const watch = () => {
      sizes.disconnect();
      for (const part of [row, ...row.children]) sizes.observe(part);
    };
    const parts = new MutationObserver(() => {
      watch();
      fit();
    });
    parts.observe(row, { childList: true });
    watch();
    fit();
    stop.current = () => {
      sizes.disconnect();
      parts.disconnect();
    };
  }, [steps, cut, hold, content]); // eslint-disable-line react-hooks/exhaustive-deps
}
