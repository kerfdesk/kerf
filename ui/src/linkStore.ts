// The panel links of the running page: the chips, the market of each colour, and the channel on which the
// windows of one desk (the desk page and its pop-outs) tell each other where a colour went. Blue is the
// desk's own selection and needs no channel: every window hears the core. The arithmetic is in links.ts.

import { linksPref, popLinksPref } from "./deskPrefs";
import { channelName, choose, choiceOf, formatLinks, marketOf, parseLinks, readMessage, withChoice, applyMessage, type Chosen, type LinkChoice, type LinkMessage, type LinkPanel, type LinkState } from "./links";
import { parsePop } from "./popout.ts";
import { createCell } from "./prefs";
import { post, useStore } from "./store";
import { toastError } from "./toast";

/** A pop-out window keeps its chips apart from the desk page's. */
const popWindow = typeof location !== "undefined" && parsePop(location.search) !== null;
const pref = popWindow ? popLinksPref : linksPref;

export const linksCell = createCell<LinkState>(parseLinks(pref.get()));

function keep(state: LinkState) {
  linksCell.set(state);
  pref.set(formatLinks(state));
}

let channel: BroadcastChannel | null | undefined;

/** The channel of this desk, made when the first window needs it; null where the browser has none. */
function link(): BroadcastChannel | null {
  if (channel !== undefined) return channel;
  try {
    channel = typeof BroadcastChannel === "undefined" || typeof location === "undefined" ? null : new BroadcastChannel(channelName(location.port));
  } catch {
    channel = null;
  }
  if (channel) {
    channel.onmessage = (event: MessageEvent) => {
      const message = readMessage(event.data);
      if (!message) return;
      // a window that has just opened asks where each colour is: the answer is what this window holds
      if (message.kind === "hello") {
        const markets = linksCell.get().markets;
        if (Object.keys(markets).length > 0) send({ kind: "markets", markets });
        return;
      }
      keep(applyMessage(linksCell.get(), message));
    };
    send({ kind: "hello" });
  }
  return channel;
}

function send(message: LinkMessage) {
  try {
    link()?.postMessage(message);
  } catch {
    // the other windows catch up the next time the colour moves
  }
}

// the links are opened with the page, so a window that opened after the others learns where the colours are
link();

export function useLinkChoice(panel: LinkPanel): LinkChoice {
  return choiceOf(linksCell.use(), panel);
}

/**
 * The market a panel shows: the one of its colour, the desk's selection for Blue, the panel's own with no
 * colour. `null` for the second to fourth chart with no colour: its market is in the dock's settings.
 */
export function useLinkedCoin(panel: LinkPanel): string | null {
  const selected = useStore((s) => s.state?.selected.coin ?? "");
  return marketOf(linksCell.use(), panel, selected);
}

/** Moves the chip of a panel; `shown` is the market the panel shows now, which a colour with none takes. */
export function setLinkChoice(panel: LinkPanel, choice: LinkChoice, shown: string) {
  const before = linksCell.get();
  const next = withChoice(before, panel, choice, shown);
  keep(next);
  // a colour that took the panel's market tells the other windows
  if (choice !== "blue" && choice !== "none" && next.markets[choice] !== before.markets[choice]) send({ kind: "market", color: choice, coin: next.markets[choice] as string });
}

/** A layout puts the chips of this window where the layout had them (the pop-outs keep their own). */
export function setLinkState(state: LinkState) {
  keep(state);
}

/**
 * A market chosen in a panel. Blue: the desk selects it. A colour: every panel of the colour follows, in
 * every window. No colour: the caller keeps it (the second chart's settings). Resolves with what it did.
 */
export function chooseLinked(panel: LinkPanel, coin: string): Chosen {
  const chosen = choose(linksCell.get(), panel, coin);
  if (chosen.to === "desk") {
    post("/api/select", { coin }).catch((error) => toastError(`Market ${coin} not selected`, error));
  } else {
    keep(chosen.state);
    if (chosen.to === "group") send({ kind: "market", color: chosen.color, coin });
  }
  return chosen;
}
