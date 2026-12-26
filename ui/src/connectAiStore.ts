// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Connect your AI, the page's side: whether the panel is open (the Desk Health row, the command palette and Setup open it), and the status word of
// the entry in the Desk Health popover. The rules and the words are in connectAi.ts; the desk's MCP settings are in mcpStore.ts.

import { entryMark, type EntryMark } from "./connectAi";
import { useMcp } from "./mcpStore";
import { createCell } from "./prefs";
import { useStore } from "./store";

/** Whether the Connect your AI panel is open. */
export const connectAiOpen = createCell(false);

/** Counts the requests for one test of the connection: "Turn on" asks for it once the switches are set, and the panel's Check step runs it. */
export const connectTestRequest = createCell(0);

export function requestConnectTest(): void {
  connectTestRequest.set(connectTestRequest.get() + 1);
}

export function openConnectAi(): void {
  connectAiOpen.set(true);
}

export function closeConnectAi(): void {
  connectAiOpen.set(false);
}

/**
 * The status word of the entry: what an assistant could do now, and how many proposals wait. It reads the desk's MCP settings while the
 * component that calls it is on screen (the Desk Health popover is open), so a closed popover costs no request.
 */
export function useConnectMark(): EntryMark {
  const { view, error } = useMcp();
  const sandbox = useStore((s) => s.hello?.sandbox === true);
  // what waits for the person: orders, and the themes and layouts an agent proposed
  const waiting = useStore((s) => (s.state?.proposals?.pending?.length ?? 0) + ((s.state?.proposals?.looks as { pending?: unknown[] } | undefined)?.pending?.length ?? 0));
  return entryMark(view, { sandbox, unreadable: error !== "", waiting });
}
