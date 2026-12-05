// The first start: a desk that has no account, no agent key and has never shown the wallet wizard opens the Connect Wallet wizard
// (src/components/wizard/ConnectWizard.tsx) by itself, once, on its first step: Paper at once or a Hyperliquid wallet. The first
// `hello` of the page decides, after the saved settings were read (a later `hello` of the same page - a network switch, a restarted
// core - never pops a dialog up); that it was shown is kept in the settings section `setup` (`welcomed`), so it does not happen
// again. The sandbox does not open it by itself (a visitor of the website has not asked for a dialog), unless its address says
// `?firstrun=1`: the browser tests of the wizard use that. The rule is src/connectWizard.ts `opensWizardByItself`.

import { useEffect, useRef, useSyncExternalStore } from "react";
import { opensWizardByItself } from "../../connectWizard";
import { prefsStore } from "../../prefsStore";
import { currentSetupPrefs, markWelcomed } from "../../setupTab";
import { getSnapshot, useStore } from "../../store";
import { openConnectWizard } from "../../wizardStore";

/** The address of the page asks for the first start's behaviour, in the sandbox too. */
const firstRunAsked = (): boolean => {
  try {
    return new URLSearchParams(location.search).get("firstrun") === "1";
  } catch {
    return false;
  }
};

/**
 * Opens the wizard once when this is a first start. `_open` is what the page used to pass (it opened Setup): the wizard is the first
 * start now and Setup is one link in it, so the argument is not called any more.
 */
export function useFirstRun(_open?: () => void): void {
  const heard = useStore((s) => s.hello !== null);
  const version = useSyncExternalStore(prefsStore.subscribe, prefsStore.version);
  const decided = useRef(false);
  useEffect(() => {
    if (decided.current || !heard || !prefsStore.ready()) return;
    decided.current = true;
    const hello = getSnapshot().hello;
    if (!hello || !opensWizardByItself({ sandbox: hello.sandbox === true && !firstRunAsked(), account: hello.account, agent: hello.agent, welcomed: currentSetupPrefs().welcomed, prefsReady: true })) return;
    markWelcomed();
    openConnectWizard("mode");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [heard, version]);
}
