// The first start: a desk that has no account, no agent key and has never been welcomed shows the live desk at once, on the CLEAN
// workspace (the chart large, the order entry and the positions). No dialog opens over it: the lime CONNECT WALLET chip in the top
// bar is the one way in to a wallet (src/components/wizard/ConnectWizard.tsx), and the PAPER banner says what the desk is. That it
// was welcomed is kept in the settings section `setup` (`welcomed`), so this happens once. The first `hello` of the page decides,
// after the saved settings and the saved workspace were read (a later `hello` of the same page - a network switch, a restarted core -
// never changes the screen); a workspace the person saved, or any that is not the factory page, is never touched.
// The sandbox does not do it (a visitor of the website has not asked for a different screen), unless its address says `?firstrun=1`:
// the browser tests of the first start use that. The rule is src/connectWizard.ts `firstStartPlan`.

import { useEffect, useRef, useSyncExternalStore } from "react";
import { firstStartPlan } from "../../connectWizard";
import { cockpitPref } from "../../deskPrefs";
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

/** Does what the first start does, once: see `firstStartPlan`. */
export function useFirstRun(): void {
  const heard = useStore((s) => s.hello !== null);
  const version = useSyncExternalStore(prefsStore.subscribe, prefsStore.version);
  const ready = workspaceReady.use();
  const decided = useRef(false);
  useEffect(() => {
    if (decided.current || !heard || !prefsStore.ready() || !ready) return;
    decided.current = true;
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
    if (!plan.welcome) return;
    markWelcomed();
    if (plan.clean) enterMode("clean");
  }, [heard, version, ready]);
}
