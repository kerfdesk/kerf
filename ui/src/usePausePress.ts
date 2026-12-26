// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The button that pauses everything and, once it is paused, resumes it ("Pause all rules", "Pause all" of the bots). The core answers in 20 to 80 ms,
// so the second click of a double fell on the same button when it already said Resume, and what a person had just stopped ran on (v1.3.1). A pause is a
// safety: this holds with "Allow repeat clicks" on too, that switch is about orders.

import { useLayoutEffect, useRef } from "react";
import { REPEAT_HOLD_MS } from "./pressGuard";

/** `paused`: what the button shows now. The answer says whether a press of it counts: not the second click of a double, and no Resume within 0.4 s of the pause. */
export function usePausePress(paused: boolean): (event: { detail: number }) => boolean {
  const seen = useRef({ paused, at: -Infinity });
  useLayoutEffect(() => {
    if (seen.current.paused !== paused) seen.current = { paused, at: performance.now() };
  }, [paused]);
  return (event) => event.detail < 2 && !(paused && performance.now() - seen.current.at < REPEAT_HOLD_MS);
}
