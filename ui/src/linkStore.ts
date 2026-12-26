// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The panel links of the running page: the chips, the market of each colour, and the channel on which the
// windows of one desk (the desk page and its pop-outs) tell each other where a colour went. Blue is the
// desk's own selection and needs no channel: every window hears the core. The arithmetic is in links.ts.

import { linksPref, popLinksPref } from "./deskPrefs";
import { channelName, choose, choiceOf, formatLinks, marketOf, parseLinks, readMessage, withChoice, applyMessage, type Chosen, type LinkChoice, type LinkMessage, type LinkPanel, type LinkState } from "./links";
import { parsePop } from "./popout.ts";
import { createCell } from "./prefs";
import { getSnapshot, post, ticketMoved, useStore, whenTicketStays } from "./store";
import { toastError } from "./toast";

/** A pop-out window keeps its chips apart from the desk page's. */
const pop = typeof location === "undefined" ? null : parsePop(location.search);
const popWindow = pop !== null;
/** The order entry stands in this window: on the desk page, or alone in a window of its own. */
const ownTicket = pop === null || pop.kind === "order";
const pref = popWindow ? popLinksPref : linksPref;

export const linksCell = createCell<LinkState>(parseLinks(pref.get()));

function keep(state: LinkState) {
  const stood = ownTicket ? ticketCoin() : "";
  linksCell.set(state);
  pref.set(formatLinks(state));
  // what was typed for the market the ticket was on is not for the next one
  if (stood !== "" && ticketCoin() !== stood) ticketMoved();
}

// the desk's selection moves the ticket too, unless a chip has given it a market of its own; a window with no order entry of its own shows the
// desk page's form, which is told to it
whenTicketStays(() => !ownTicket || (choiceOf(linksCell.get(), "entry") !== "blue" && Boolean(marketOf(linksCell.get(), "entry", ""))));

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

// the market of the ticket: what takes its size from the order entry's form (a key, a row of the palette) takes its market too, so that what goes
// out is what the ticket's button says. A window with no order entry of its own is told it by the desk page, with the form (src/formSync.ts)
const deskTicket = createCell("");
export const hearDeskTicket = (coin: string) => deskTicket.set(coin);

const ticketOf = (state: LinkState, selected: string, desk: string) => (ownTicket ? marketOf(state, "entry", selected) || selected : desk);

/** The market of the order entry that stands in this window; "" in a window with none (it shows the desk page's). */
export const ownTicketCoin = (): string => (ownTicket ? ticketCoin() : "");

/** The market on the button of the order entry; "" while a window has not heard of the desk page's. */
export function ticketCoin(): string {
  return ticketOf(linksCell.get(), getSnapshot().state?.selected.coin ?? "", deskTicket.get());
}

export function useTicketCoin(): string {
  const selected = useStore((s) => s.state?.selected.coin ?? "");
  return ticketOf(linksCell.use(), selected, deskTicket.use());
}

/**
 * Waits until the order entry stands on `coin`; false when it did not come there. What writes a price into its form asks this, not whether the
 * desk has selected the market: a ticket with a chip of its own moves a moment after the desk, and the move empties the prices written before it.
 */
export async function whenTicketOn(coin: string): Promise<boolean> {
  for (let i = 0; i < 40; i += 1) {
    if (ticketCoin() === coin) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

/** Calls the listener when a chip or the market of a colour has moved. */
export const subscribeLinks = (listener: () => void) => linksCell.subscribe(listener);

/** The order entry is asked to open on a market: a chip that is not Blue takes it there (the desk's own selection moves with `POST /api/select`). */
export function moveTicket(coin: string) {
  const state = linksCell.get();
  if (ownTicket && choiceOf(state, "entry") !== "blue" && marketOf(state, "entry", "") !== coin) chooseLinked("entry", coin);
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
