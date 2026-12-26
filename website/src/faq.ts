// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The questions people and search engines ask first. One list, read by the section of the product page (components/InShort.tsx), by the FAQPage
// data the build puts in its head (site-build.ts) and by llms.txt; tests/faq.test.mjs holds the built page to it word for word. README.md opens
// with the same facts.

import { AUDIENCE, IS_NOT, NOT_FOR, ONE_LINE } from "./words.ts";

export interface Answer {
  q: string;
  a: string;
}

export const FAQ: readonly Answer[] = [
  {
    q: "What is KERF for Hyperliquid?",
    a: `${ONE_LINE} A Freqtrade, CCXT or Hyperliquid SDK bot keeps its code and changes the address it sends to.`,
  },
  {
    q: "Who is it for?",
    a: `${AUDIENCE.map(({ who }, i) => `${i + 1}. ${who}`).join(" ")} ${NOT_FOR}`,
  },
  {
    q: "Why use it instead of the Hyperliquid website?",
    a: "Your bots are on one screen, you test them before they go live, one button stops everything, and Smart Maker works your order for a maker fill, which pays a lower exchange fee than a market order. If you trade rarely and by hand, the Hyperliquid website is enough.",
  },
  {
    q: "Does my Freqtrade, CCXT or SDK bot need changes?",
    a: "Not in its code. A CCXT or SDK bot changes the address it sends to; Freqtrade takes one config file more, kerf.json. If your library wants a wallet address and a private key, made-up ones of the right length will do: KERF signs with its own key and the bot never holds it.",
  },
  {
    q: "What does it cost?",
    a: "Nothing on your own orders: market, limit, Smart Maker, ladders, stops and the emergency exits. At most 0.5 bps on the maker fills of Passive TWAP and of a bot's Smart Maker. Hyperliquid's own fees apply as usual. There is no subscription.",
  },
  {
    q: "Is KERF a bot, a token or an exchange?",
    a: `None of the three. ${IS_NOT[0]} ${IS_NOT[1]} ${IS_NOT[3]}`,
  },
  {
    q: "Is it related to KerfDesk (laser, CNC)?",
    a: "No. KerfDesk is a different product by different people: laser and CNC software at kerfdesk.com. KERF for Hyperliquid is at kerfdesk.app.",
  },
  {
    q: "Can it withdraw my money?",
    a: "No. KERF signs with an agent key kept on your machine. That key can trade and cannot withdraw: Hyperliquid enforces it. A stolen agent key is still dangerous, because an attacker can drain the deposit through trades on illiquid markets. Start with a small sub-account.",
  },
  {
    q: "Which systems does it run on?",
    a: "Windows 10 and 11 (64-bit), macOS on Apple silicon, and Linux (x86-64).",
  },
  {
    q: "Is there a web version?",
    a: "Only a demo. kerfdesk.app/demo is a sandbox on a simulated market: no wallet and no real orders. Trading needs the program on your machine.",
  },
  {
    q: "Can I read the source code?",
    a: "Yes. It is public under the Business Source License 1.1 (source-available): you can read it and build the program yourself. It is not an OSI-approved license.",
  },
];
