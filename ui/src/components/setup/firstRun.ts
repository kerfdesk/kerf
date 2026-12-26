// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The first start: a desk that has no account, no agent key and has never been welcomed shows the live desk at once, on the CLEAN
// workspace (the chart large, the order entry and the positions). No dialog opens over it: the lime CONNECT WALLET chip in the top
// bar is the one way in to a wallet (src/components/wizard/ConnectWizard.tsx), and the PAPER banner says what the desk is. That it
// was welcomed is kept in the settings section `setup` (`welcomed`), so this happens once. The first `hello` of the page decides,
// after the saved settings and the saved workspace were read (a later `hello` of the same page - a network switch, a restarted core -
// never changes the screen); a workspace the person saved, or any that is not the factory page, is never touched.
// The sandbox does not do it (a visitor of the website has not asked for a different screen), unless its address says `?firstrun=1`:
// the browser tests of the first start use that; what the sandbox does once is to offer the tour (owner 23.12). The rule is src/connectWizard.ts `firstStartPlan`.

import { useEffect, useRef, useSyncExternalStore } from "react";
import { firstStartPlan } from "../../connectWizard";
import { firstRunDecidedCell, newToKerfCell } from "../../deskGuide";
import { cockpitPref } from "../../deskPrefs";
import { currentDesk, firstQuestions, modesShell } from "../../deskShell";
import { enterMode, workspaceReady } from "../../layoutStore";
import { prefsStore } from "../../prefsStore";
import { currentSetupPrefs, markWelcomed } from "../../setupTab";
import { getSnapshot, useStore } from "../../store";
import { workspaceCell } from "../../workspace";
import { isClassic } from "../../workspaceTree";

/** The address of the page asks for the first start's behaviour, in the sandbox too. */
const firstRunAsked = (): boolean => {
  try {
    return new URLSearchParams(location.search).get("firstrun") === "1";
  } catch {
    return false;
  }
};

/** The address asks for one exact scene of the sandbox. */
const sceneAsked = (): boolean => {
  try {
    return new URLSearchParams(location.search).has("seed");
  } catch {
    return false;
  }
};

/** What the first start does: see `firstStartPlan`. */
function firstStart(ready: boolean): void {
  const hello = getSnapshot().hello;
  if (!hello) return;
  const now = workspaceCell.get();
  const plan = firstStartPlan({
    sandbox: hello.sandbox === true && !firstRunAsked(),
    account: hello.account,
    agent: hello.agent,
    welcomed: currentSetupPrefs().welcomed,
    prefsReady: true,
    workspaceReady: ready,
    workspaceSaved: prefsStore.get("workspace") !== undefined,
    factoryPage: isClassic(now.ws) && cockpitPref.get() === "none",
  });
  // a person who opens the sandbox by itself (the demo of the website, the preview file) has no questions to answer: the tour is offered at once,
  // once. Not in a page inside another page, nor in a scene that is asked for by its seed (the pictures of the site, the tests).
  if (hello.sandbox === true && !firstRunAsked() && modesShell() && !currentSetupPrefs().welcomed && !sceneAsked() && window.top === window) {
    markWelcomed();
    newToKerfCell.set(true);
    return;
  }
  if (!plan.welcome) return;
  markWelcomed();
  // v1.3, the new desk: three questions choose the layout (once); the classic desk opens on CLEAN, as it did
  if (modesShell()) {
    if (!currentDesk().asked) firstQuestions.set(true);
  } else if (plan.clean) enterMode("clean");
}

/** Does what the first start does, once, and says that it is decided: the chart's own first card waits for its turn. */
export function useFirstRun(): void {
  const heard = useStore((s) => s.hello !== null);
  const version = useSyncExternalStore(prefsStore.subscribe, prefsStore.version);
  const ready = workspaceReady.use();
  const decided = useRef(false);
  useEffect(() => {
    if (decided.current || !heard || !prefsStore.ready() || !ready) return;
    decided.current = true;
    firstStart(ready);
    firstRunDecidedCell.set(true);
  }, [heard, version, ready]);
}
