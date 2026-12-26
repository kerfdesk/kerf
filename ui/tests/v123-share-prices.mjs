// Every text with dollars that a price list (`data-public="prices"`) may show while share mode is on, letter for letter. A sum in such a place that is not
// here is somebody's, and the net says so (tests/v123-share-lib.mjs `scanPage`).
import { CONNECT_WHY, CONNECT_WHY_LINE } from "../src/connectBot.ts";
import { earnsRateText, earnsText, earnsUsd, FREE_WORK, PAID_WORK, PER_TEXT, REFERRAL_TEXT } from "../src/earns.ts";
import { REFERRAL_PERK, RULE_LINES } from "../src/feeTierRule.ts";
import { RULE_EXAMPLES } from "../src/ruleExamples.ts";

const COINS = ["BTC", "ETH", "HYPE", "SOL"];

export const PRICE_TEXTS = [
  ...RULE_LINES,
  REFERRAL_PERK,
  ...CONNECT_WHY.map((why) => why.name),
  CONNECT_WHY_LINE,
  REFERRAL_TEXT,
  PER_TEXT,
  earnsRateText(null),
  ...[...FREE_WORK, ...PAID_WORK].map((work) => earnsText(earnsUsd(work, null))),
  ...RULE_EXAMPLES.flatMap((example) => COINS.flatMap((coin) => [example.when(coin), `Use this: when ${example.when(coin)}, ${example.then}`])),
].filter((text) => text.includes("$"));
