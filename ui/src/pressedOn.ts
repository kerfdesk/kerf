// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// A press of the ticket's button has a beginning and an end, 50 to 150 ms apart, and the order goes at the end (v1.3.1). The market of the desk can
// change in between: another window of the desk selects one, or a program does. The button is the same button, its words are the new market's, and
// the release sent an order the person never pressed: "Sell 77 XRP" went down, "Sell 15,286 kPEPE" went out. Now the press remembers what the button
// was for, and an order of another market, side or desk is not sent by it.
//
// Nor is another order of the same market. Max and a size in percent are counted by the core: its answer came while the button was down, and a press on
// "Buy 1.45 HYPE" sent $91,557. What a person has set in the form (the size, its unit, the stop, the price, the switches) is the same at the release as
// at the press, or nothing goes. What only follows the market (the coins the dollars make) is not part of it. No DOM and no React in here (tests/pressed-on.test.mjs).
import { deskMoved } from "./askedOn.ts";

/** What the button was for when it went down. */
export interface PressedOn {
  coin: string;
  /** the market as the page calls it */
  name: string;
  isBuy: boolean;
  /** all that a person has set in the form, as one text */
  form: string;
  /** the desk in the words of `windowShows`: mode, network, account */
  desk: string | null;
}

const CHANGED = "The order changed under your press: nothing was sent. Look at it and press again.";

/** The same for a button that is not the ticket's (Open pair, Send basket): what it is for is one text, all that a person has set in its form. */
export interface HeldPress {
  form: string;
  desk: string | null;
}
export function heldMoved(was: HeldPress, now: HeldPress): string | null {
  const desk = deskMoved(was.desk, now.desk);
  if (desk !== null) return desk.charAt(0).toUpperCase() + desk.slice(1);
  return was.form === now.form ? null : CHANGED;
}

/** Why the release of a press is not an order any more, or null when the button is still for the same one. */
export function pressMoved(was: PressedOn, now: PressedOn): string | null {
  const desk = deskMoved(was.desk, now.desk);
  if (desk !== null) return desk.charAt(0).toUpperCase() + desk.slice(1);
  if (was.coin === now.coin && was.isBuy === now.isBuy) return was.form === now.form ? null : CHANGED;
  const order = (one: PressedOn) => `${one.isBuy ? "Buy" : "Sell"} ${one.name}`;
  return `You pressed ${order(was)}, and the form went to ${order(now)} under the press: nothing was sent.`;
}
