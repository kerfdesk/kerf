// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Connect a bot (T-034): the words and the snippets of the dialog that makes a bot's token. The token is shown once; the snippets carry it.

import { createCell } from "./prefs.ts";

/** Whether the Connect a bot dialog is open. */
export const connectBotOpen = createCell(false);

/**
 * The one question of Connect a bot (v1.3.1, look-131: simple-bots5 for the first screen, clear-connect3 for the steps after a
 * press): how the bot was made. "ai": an assistant wrote it, and takes one text; "freqtrade": one file; "code": the person's own
 * code takes one address; "sample": no bot yet, KERF's own small bot trades.
 */
export type ConnectWay = "ai" | "freqtrade" | "code" | "sample";

/** A screen of the dialog: its question, one of the four ways, or the bot that runs on another machine. */
export type ConnectScreen = "ask" | ConnectWay | "cloud";

/** What the dialog does as it opens: a card pressed on the empty Bots screen is the same press as the card of the dialog. */
export const connectBotStart = createCell<ConnectScreen>("ask");

/** Opens the dialog at its question. */
export function openConnectBot(): void {
  connectBotStart.set("ask");
  connectBotOpen.set(true);
}

/** Opens the dialog and does at once what the card of that way does. */
export function openConnectWay(way: ConnectScreen): void {
  connectBotStart.set(way);
  connectBotOpen.set(true);
}

export function closeConnectBot(): void {
  connectBotOpen.set(false);
  connectBotStart.set("ask");
}

/** The bot the Bots screen is asked to choose ("Watch it"): the screen takes it and empties the cell. */
export const watchBot = createCell<number | null>(null);

/** How long the sample bot trades before it stops by itself. */
export const SAMPLE_MINUTES = 10;

/**
 * The four ways in the words of their rows (look-131, part I: simple-bots5). Each line says what the person does with what the
 * button gives, so the row answers "what do I do with my hands" before anything is pressed. The order is the owner's: the bot an
 * assistant wrote, the person's own code, Freqtrade, and no bot yet.
 */
export const CONNECT_WAYS: { id: ConnectWay; title: string; line: string; press: string; hint: string }[] = [
  {
    id: "ai",
    title: "An AI wrote it for me",
    line: "Copy a text into the chat with your AI. It does the rest.",
    press: "Copy the text",
    hint: "Makes your bot's address in Paper and copies the text for your AI",
  },
  {
    id: "code",
    title: "I wrote it myself",
    line: "Put KERF's address in place of Hyperliquid's.",
    press: "Get the address",
    hint: "Makes your bot's address in Paper and copies it. CCXT, the Python SDK, TypeScript or anything else",
  },
  {
    id: "freqtrade",
    title: "It is Freqtrade",
    line: "Put one file next to your config.json.",
    press: "Get the file",
    hint: "Freqtrade: makes your bot's address in Paper and saves kerf.json with it",
  },
  {
    id: "sample",
    title: "I have no bot yet",
    line: `See KERF's own small bot trade for ${SAMPLE_MINUTES} minutes.`,
    press: "Show me",
    hint: `Starts KERF's sample bot in Paper for ${SAMPLE_MINUTES} minutes: simulated money, it stops by itself`,
  },
];

/** What a person reads first: what connecting changes, in one line. */
export const CONNECT_LEAD = "Your bot stays as it is. Its orders go through KERF first.";

/** The question over the four rows, and how long an answer takes. */
export const CONNECT_QUESTION = "How was your bot made?";
export const CONNECT_TAKES = "takes about a minute";

/** What happens to an order of a connected bot, top to bottom: the bot sends it as before, KERF signs and checks it, the exchange gets it. */
export const CONNECT_FLOW: { id: "bot" | "kerf" | "exchange"; name: string; line: string }[] = [
  { id: "bot", name: "Your bot", line: "sends its orders as before" },
  { id: "kerf", name: "KERF", line: "signs them, checks your limits, shows each one" },
  { id: "exchange", name: "Hyperliquid", line: "gets the order" },
];

/**
 * Why connect at all, and whether it is for a fee (owner 23.12). Each line is what the docs say: a bot's own orders pay KERF nothing
 * and pay the exchange its own fee (docs/bots.md, docs/fees.md); no limit is on until the person sets one, so the line says who
 * sets them (docs/bots.md); a new bot is in PAPER, the live market with simulated money, until the person moves it.
 */
export const CONNECT_WHY: { id: "fee" | "limits" | "practice"; name: string; line: string }[] = [
  { id: "fee", name: "$0 from KERF on your bot's own orders", line: "You pay only Hyperliquid's usual fee." },
  { id: "limits", name: "The bot can't pass your limits", line: "You set the most it may hold, lose or send." },
  { id: "practice", name: "Simulated money first", line: "Move it to Live when you like what you see." },
];

/** The same three in one line: the dialog has no room for the column of them. */
export const CONNECT_WHY_LINE = "$0 from KERF on your bot's own orders. It can't pass the limits you set. Simulated money first.";

/** The question of the fee and its button: it opens the desk's one window of it, How KERF earns (components/HowKerfEarns, look-131 part G). */
export const EARNS_ASK = "What does KERF earn on?";
export const EARNS_PRESS = "See the fees";
/** The short answer, for the button's hint: docs/fees.md and docs/bots.md ("KERF's fee"). */
export const EARNS_ANSWER =
  "Up to 0.5 bps, and only when your bot asks KERF to work an order for it (a Smart Maker or a slice): on the limit part that filled. Everything else pays KERF 0.";

/** The question of a bot that does not run on this computer, and its button. */
/** A bot and the AI assistant are told apart in one line, with the way to the other (the first-timer's audit, 17). */
export const NOT_A_BOT = "A bot is a program that trades by itself. An AI assistant proposes, you confirm.";
export const TO_ASSISTANT = "AI assistant";
export const ELSEWHERE_ASK = "Is the bot on a server or another computer?";
export const ELSEWHERE = "Set it up there";

/** One step of the screen after a press: what it is called and what to do. */
export interface ConnectStep {
  name: string;
  line: string;
}

/**
 * The two steps a person does after a press, before the desk waits for the bot (clear-connect3). The first is done by the press
 * itself (`got`: the text or the address is in the clipboard, the file is saved); when the clipboard refused, it says what to press.
 * `paste` is the keys of Paste on this computer.
 */
export function connectSteps(way: Exclude<ConnectWay, "sample">, got: boolean, paste: string): [ConnectStep, ConnectStep] {
  if (way === "ai")
    return [
      got
        ? { name: "The text is copied", line: "It tells the AI which address to put into your bot." }
        : { name: "Copy the text", line: "It tells the AI which address to put into your bot. It was not copied by itself: press Copy the text." },
      { name: "Open the chat where the AI wrote your bot", line: `Press ${paste}, send it, and let the AI start the bot.` },
    ];
  if (way === "freqtrade")
    return [
      { name: "The file is saved", line: "kerf.json is in your downloads. Your strategy and your config.json stay as they are." },
      { name: "Put it next to config.json and start the bot", line: "Start the bot with this command: it reads both files." },
    ];
  return [
    got
      ? { name: "The address is copied", line: "It is the only thing that changes. Any made-up key will do: KERF signs with its own." }
      : { name: "Copy the address", line: "It is the only thing that changes. It was not copied by itself: press Copy the address." },
    { name: "Put it in place of Hyperliquid's address", line: "In the file your bot starts from. Your key comes out of the bot." },
  ];
}

/** The keys of Paste: Cmd on a Mac, Ctrl elsewhere. */
export function pasteKeys(platform: string): string {
  return /mac|iphone|ipad/i.test(platform) ? "Cmd+V" : "Ctrl+V";
}

/** What the desk answers to "Start the sample": the bot it made and runs itself, its market and when it stops by itself. */
export interface SampleMade {
  bot: BotMade["bot"];
  coin: string;
  ends_ms: number;
}

/**
 * The sample bot was not started because the Paper account holds its market by hand (the desk's refusal `account_holds`; a bot opens
 * nothing beside a person's position). The market, the side and the size are read from the desk's words; null: another refusal.
 */
export interface SampleHeld {
  coin: string;
  side: "long" | "short";
  size: string;
}
export function sampleHeld(error: { message?: unknown } | null | undefined): SampleHeld | null {
  const m = /^the PAPER account is (long|short) ([\d.]+) ([A-Za-z0-9:]+), and that is not the sample bot's/.exec(String(error?.message ?? ""));
  return m ? { side: m[1] as "long" | "short", size: m[2], coin: m[3] } : null;
}

/** That refusal as the screen says it, beside the sample's button: a whole sentence, and the size left out when the amounts are hidden. */
export function sampleHeldLine(held: SampleHeld, hideAmounts = false): string {
  return `Not started: you are ${held.side}${hideAmounts ? "" : ` ${held.size}`} ${held.coin} in Paper, and a bot opens nothing beside your position.`;
}

/** The button under that sentence: it closes the person's Paper position on the sample's market and starts the sample. */
export const sampleHeldPress = (held: SampleHeld): string => `Close ${held.coin} and start`;

/** The name a bot gets when nobody is asked for one: bot-1, or the first bot-N no bot has. */
export function nextBotName(taken: readonly string[]): string {
  for (let n = 1; ; n += 1) if (!taken.includes(`bot-${n}`)) return `bot-${n}`;
}

/**
 * What a bot made with one press starts with: no limit and no rule of silence, as the desk's own default is (docs/bots.md: "not
 * chosen: off"). The limits are a row of the next screen, and of the bot's card after that.
 */
export const ONE_PRESS_LIMITS: LimitsDraft = {
  maxUsd: "",
  maxPosition: "",
  maxLoss: "",
  dayLoss: "cancel",
  ordersMin: "",
  silentS: "",
  silent: "close",
  leverage: "",
  noLimits: false,
};

export interface BotMade {
  bot: {
    id: number;
    name: string;
    mode: "paper" | "live";
    coins: string[];
    max_order_usd: number;
  };
  token: string;
  base_url: string;
}

/** What a person writes in the limits' fields (components/bots/LimitFields.tsx). An empty field is no limit. */
export interface LimitsDraft {
  maxUsd: string;
  maxPosition: string;
  maxLoss: string;
  /** what the day loss does besides stopping the bot */
  dayLoss: "cancel" | "close";
  ordersMin: string;
  /** seconds without a request; empty: silence does nothing */
  silentS: string;
  silent: "cancel" | "close";
  leverage: string;
  /** NO LIMITS (owner 19.12): any size and leverage the account allows; the fields are not read */
  noLimits: boolean;
}

/** What Connect a bot starts with. */
export const NEW_LIMITS: LimitsDraft = {
  maxUsd: "",
  maxPosition: "",
  maxLoss: "",
  dayLoss: "cancel",
  ordersMin: "",
  silentS: "60",
  silent: "close",
  leverage: "",
  noLimits: false,
};

export interface BotForm extends Partial<LimitsDraft> {
  name: string;
  coins: string;
  /** "cancel_60", "close_300", "off": what silence of so many seconds does, in one word */
  silence?: string;
}

/** The fields of the dialog a refusal can be about (the dialog outlines the one named). */
export type BotField = "maxUsd" | "maxPosition" | "maxLoss" | "ordersMin" | "silence" | "leverage";

/** A refusal of the form in words, with the field it is about. */
export class BotFormError extends Error {
  field: BotField;
  constructor(message: string, field: BotField) {
    super(message);
    this.name = "BotFormError";
    this.field = field;
  }
}

/** `what` is the label the field has in the dialog, so the words name what the person sees. */
function dollars(text: string, what: string, field: BotField): number {
  const value = text.trim() === "" ? 0 : Number(text.replace(/[$\s]/g, ""));
  if (!Number.isFinite(value) || value < 0)
    throw new BotFormError(`${what}: "${text}" is not an amount in USD`, field);
  // (audit of 1.3.0, finding 6) the server reads 0 as "no limit": a person who types it means the opposite
  if (value === 0 && text.trim() !== "")
    throw new BotFormError(`${what}: 0 is not a limit. Leave it empty if you need none`, field);
  return value;
}

/** Whether MY LIMITS is chosen with no limit in it: nobody can tell that from a form left as it was. */
export const nothingSet = (d: LimitsDraft): boolean =>
  !d.noLimits &&
  [d.maxUsd, d.maxPosition, d.maxLoss, d.ordersMin, d.silentS, d.leverage].every((text) => text.trim() === "");

/** The highest leverage the bot may set; null: the market's own. Throws in words. */
export function leverageOf(d: LimitsDraft): number | null {
  if (d.noLimits || d.leverage.trim() === "") return null;
  const n = Number(d.leverage.trim());
  if (!Number.isInteger(n) || n < 1)
    throw new BotFormError(`Leverage: "${d.leverage}" is not a whole number of 1 or more`, "leverage");
  return n;
}

/** The limits as the desk takes them. Throws in words what is wrong: a number that cannot be read is not "no limit". */
export function limitsRequest(d: LimitsDraft): { max_order_usd: number; limits: Record<string, unknown> } {
  if (d.noLimits)
    return {
      max_order_usd: 0,
      limits: {
        no_limits: true,
        max_position_usd: 0,
        max_day_loss_usd: 0,
        max_price_bps: 0,
        max_orders_min: 0,
        silence_s: 0,
        silence: "stay",
      },
    };
  const maxOrder = dollars(d.maxUsd, "Max order", "maxUsd");
  const maxPosition = dollars(d.maxPosition, "Max position per market", "maxPosition");
  const maxLoss = dollars(d.maxLoss, "Day loss", "maxLoss");
  const seconds = d.silentS.trim() === "" ? 0 : Number(d.silentS);
  if (d.silentS.trim() !== "" && !(seconds > 0))
    throw new BotFormError(`If it goes silent: "${d.silentS}" is not a number of seconds`, "silence");
  // empty: no limit (0), not the desk's default
  const ordersMin = d.ordersMin.trim() === "" ? 0 : Number(d.ordersMin);
  if (d.ordersMin.trim() !== "" && (!Number.isInteger(ordersMin) || ordersMin <= 0))
    throw new BotFormError(`Orders per minute: "${d.ordersMin}" is not a whole number`, "ordersMin");
  return {
    max_order_usd: maxOrder,
    limits: {
      max_position_usd: maxPosition,
      max_day_loss_usd: maxLoss,
      day_loss: d.dayLoss,
      max_orders_min: ordersMin,
      silence_s: seconds,
      silence: seconds > 0 ? d.silent : "stay",
    },
  };
}

/**
 * The body of `POST /api/bots`. A bot is always made in PAPER: it reaches LIVE only by a move in the Bots mode (the server refuses a
 * LIVE bot made at once). NO LIMITS is every market too.
 */
export function botRequest(form: BotForm) {
  const coins = form.coins
    .split(",")
    .map((coin) => coin.trim())
    .filter(Boolean);
  const [silent, seconds] = (form.silence || "off").split("_");
  const draft: LimitsDraft = {
    ...NEW_LIMITS,
    ...form,
    silentS: silent === "off" ? "" : (seconds ?? ""),
    silent: silent === "cancel" ? "cancel" : "close",
  };
  return {
    name: form.name,
    mode: "paper",
    coins: draft.noLimits ? [] : coins,
    ...limitsRequest(draft),
  };
}

/** The limits a bot has, as its card's form shows them. What the form has no field for (hours, all markets, the price) stays as it is. */
export function limitsDraft(bot: {
  max_order_usd: number;
  max_leverage: number;
  limits: { max_position_usd: number; max_day_loss_usd: number; day_loss: string; max_orders_min: number; silence_s: number | null; silence: string; no_limits?: boolean };
}): LimitsDraft {
  const text = (n: number | null | undefined) => (n ? String(n) : "");
  const l = bot.limits;
  return {
    maxUsd: text(bot.max_order_usd),
    maxPosition: text(l.max_position_usd),
    maxLoss: text(l.max_day_loss_usd),
    dayLoss: l.day_loss === "close" ? "close" : "cancel",
    ordersMin: text(l.max_orders_min),
    silentS: text(l.silence_s),
    silent: l.silence === "cancel" ? "cancel" : "close",
    leverage: text(bot.max_leverage),
    noLimits: l.no_limits === true,
  };
}

/** The body of `POST /api/bots/:id/options` that saves them. */
export const limitsChange = (d: LimitsDraft) => {
  const made = limitsRequest(d);
  return { ...made, limits: d.noLimits ? { no_limits: true } : made.limits, max_leverage: leverageOf(d) ?? 0 };
};

/** Saves a text as a file of the browser's downloads (the two clients of the dialog). */
export function downloadText(name: string, text: string): void {
  const url = URL.createObjectURL(
    new Blob([text], { type: "text/plain;charset=utf-8" }),
  );
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** The clients a bot is written with; the dialog's choice opens its tab of the address. */
export type ClientKind = "freqtrade" | "ccxt" | "sdk" | "ts" | "other";

/** `sub`: what the client is, in two words, for a person who is not sure which of them their bot is. */
export const CLIENT_KINDS: { id: ClientKind; label: string; sub: string }[] = [
  { id: "freqtrade", label: "Freqtrade", sub: "config file" },
  { id: "ccxt", label: "CCXT", sub: "Python or JS" },
  { id: "sdk", label: "Python SDK", sub: "hyperliquid" },
  { id: "ts", label: "TypeScript", sub: "nktkas" },
  { id: "other", label: "Other", sub: "any HTTP client" },
];

/** A line of a client's change: "-" what goes, "+" what comes, "#" a note. */
export interface DiffLine {
  mark: "-" | "+" | "#";
  text: string;
}

/** The one change a bot of each client makes: its address becomes KERF's, nothing else. */
export function clientChange(kind: ClientKind, url: string): DiffLine[] {
  const ws = `ws${url.slice(4)}/ws`;
  switch (kind) {
    case "freqtrade":
      return [
        { mark: "#", text: "# config.json → exchange.ccxt_config.urls.api" },
        { mark: "-", text: '"api": "https://api.hyperliquid.xyz"' },
        { mark: "+", text: `"api": {"public": "${url}",` },
        { mark: "+", text: `  "private": "${url}",` },
        { mark: "+", text: `  "ws": {"public": "${ws}"}}` },
        {
          mark: "#",
          text: "# walletAddress, privateKey: any made-up pair, KERF signs",
        },
      ];
    case "ccxt":
      return [
        { mark: "#", text: "# any made-up pair will do: KERF signs with its own key" },
        { mark: "+", text: "ex = ccxt.hyperliquid({" },
        { mark: "+", text: '    "walletAddress": "0x" + "0" * 39 + "1",' },
        { mark: "+", text: '    "privateKey": "0x" + "0" * 63 + "1",' },
        { mark: "+", text: '    "options": {"fetchMarkets": {"types": ["swap"]}}})' },
        { mark: "-", text: 'ex.urls["api"]  # api.hyperliquid.xyz' },
        { mark: "+", text: 'ex.urls["api"] = {' },
        { mark: "+", text: `    "public": "${url}",` },
        { mark: "+", text: `    "private": "${url}"}` },
        {
          mark: "#",
          text: "# CCXT needs both; your real key stays in KERF",
        },
      ];
    case "sdk":
      return [
        { mark: "#", text: "# hyperliquid-python-sdk: this one line" },
        { mark: "-", text: "base_url = constants.MAINNET_API_URL" },
        { mark: "+", text: `base_url = "${url}"` },
        {
          mark: "#",
          text: "# Info(base_url), Exchange(wallet, base_url); /ws works too",
        },
      ];
    case "ts":
      return [
        { mark: "#", text: "# @nktkas/hyperliquid" },
        { mark: "-", text: "new HttpTransport()" },
        { mark: "+", text: "new HttpTransport({" },
        { mark: "+", text: `  apiUrl: "${url}" })` },
        { mark: "+", text: "new WebSocketTransport({" },
        { mark: "+", text: `  url: "${ws}" })` },
      ];
    case "other":
      return [
        { mark: "#", text: "# any client of Hyperliquid's API:" },
        { mark: "#", text: "# POST /info, /exchange and the /ws socket" },
        { mark: "-", text: "https://api.hyperliquid.xyz" },
        { mark: "+", text: url },
        {
          mark: "#",
          text: "# a signature is ignored: KERF signs with its own key",
        },
      ];
  }
}

/** The lines as text (what Copy of a tab puts on the clipboard: the new lines only). */
export function changeText(lines: DiffLine[]): string {
  return lines
    .filter((l) => l.mark === "+")
    .map((l) => l.text)
    .join("\n");
}

// ---- Connect a bot, for a person who does it the first time (v1.3.1, look-131: clear-connect) ----

/** A wallet and a key that are nobody's: a client asks for a pair, and KERF signs with its own key whatever the bot sends. */
export const MADE_UP_ADDRESS = "0x0000000000000000000000000000000000000001";
export const MADE_UP_KEY = "0x0000000000000000000000000000000000000000000000000000000000000001";

/** The socket's address of a bot's address. */
export const socketOf = (url: string): string => `ws${url.slice(4)}/ws`;

/**
 * Freqtrade's second config file, whole: examples/bots/freqtrade/kerf.json with the bot's address in its three places. Every setting
 * of the example is in it (the swap markets, the rate limit, the socket off): a fragment with the addresses alone starts a bot that
 * cannot load the markets.
 */
export function freqtradeFile(url: string): string {
  const file = {
    exchange: {
      name: "hyperliquid",
      walletAddress: MADE_UP_ADDRESS,
      privateKey: MADE_UP_KEY,
      enable_ws: false,
      ccxt_config: {
        urls: { api: { public: url, private: url, ws: { public: socketOf(url) } } },
        options: { fetchMarkets: { types: ["swap"] }, hip3TokensByName: {}, cachedCurrenciesById: {} },
        enableRateLimit: true,
        rateLimit: 600,
      },
    },
    dry_run: false,
  };
  return `${JSON.stringify(file, null, 2)}\n`;
}

/** What a person does after Create, for one client: where the address goes, how the bot is started, and how long its start takes. */
export interface ClientGuide {
  /** thing 1, in a line */
  put: string;
  /** the file to save, when the client takes one (Freqtrade) */
  file?: { name: string; text: string };
  /** what is shown and copied: the file, or the lines of code. It runs as it is */
  code: string;
  /** the language of `code`, for the reader's eye */
  lang: "json" | "python" | "js" | "shell";
  /** thing 2, in a line */
  start: string;
  /** the command that starts the bot, when one command does */
  command?: string;
  /** under "Waiting for the first request": what to expect */
  wait: string;
}

export function clientGuide(kind: ClientKind, url: string): ClientGuide {
  switch (kind) {
    case "freqtrade":
      return {
        put: "Save this file next to your config.json",
        file: { name: "kerf.json", text: freqtradeFile(url) },
        code: freqtradeFile(url),
        lang: "json",
        start: "Start your bot with it",
        command: "freqtrade trade -c config.json -c kerf.json",
        wait: "Freqtrade needs about 40 s to start",
      };
    case "ccxt":
      return {
        put: "Make the exchange like this in your bot",
        code: [
          "import ccxt",
          "",
          `URL = "${url}"`,
          'KEY = "0x" + "0" * 63 + "1"  # any key will do: KERF signs with its own',
          "ex = ccxt.hyperliquid({",
          '    "walletAddress": "0x" + "0" * 39 + "1",',
          '    "privateKey": KEY,',
          '    "options": {"fetchMarkets": {"types": ["swap"]}},',
          "})",
          'ex.urls["api"] = {"public": URL, "private": URL}',
          "",
          'print(ex.fetch_ticker("ETH/USDC:USDC")["last"])  # the bot\'s first request',
        ].join("\n"),
        lang: "python",
        start: "Start your bot the way you always do",
        wait: "the first request shows here at once",
      };
    case "sdk":
      return {
        put: "Give the SDK this address instead of its own",
        code: [
          "import eth_account",
          "from hyperliquid.exchange import Exchange",
          "from hyperliquid.info import Info",
          "",
          "# instead of constants.MAINNET_API_URL",
          `URL = "${url}"`,
          "wallet = eth_account.Account.create()  # any key: KERF signs with its own",
          "info = Info(URL, skip_ws=True)",
          "exchange = Exchange(wallet, URL, account_address=wallet.address)",
          "",
          'print(info.all_mids()["ETH"])  # the bot\'s first request',
        ].join("\n"),
        lang: "python",
        start: "Start your bot the way you always do",
        wait: "the first request shows here at once",
      };
    case "ts":
      return {
        put: "Give the transport this address",
        code: [
          'import { ExchangeClient, HttpTransport, InfoClient } from "@nktkas/hyperliquid";',
          'import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";',
          "",
          `const URL = "${url}";`,
          "// any key will do: KERF signs with its own",
          "const wallet = privateKeyToAccount(generatePrivateKey());",
          "const http = new HttpTransport({ apiUrl: URL });",
          "const info = new InfoClient({ transport: http });",
          "const exchange = new ExchangeClient({ transport: http, wallet });",
          "// a socket, if your bot uses one:",
          `// new WebSocketTransport({ url: "${socketOf(url)}" })`,
          "",
          "console.log((await info.allMids()).ETH); // the bot's first request",
        ].join("\n"),
        lang: "js",
        start: "Start your bot the way you always do",
        wait: "the first request shows here at once",
      };
    case "other":
      return {
        put: "Send your requests to this address instead of api.hyperliquid.xyz",
        code: [`curl -s -X POST ${url}/info \\`, `  -H "Content-Type: application/json" -d '{"type":"allMids"}'`].join("\n"),
        lang: "shell",
        start: "Start your bot the way you always do",
        wait: "the line above is a first request: run it in a terminal",
      };
  }
}

/**
 * The message a person gives to the assistant that wrote their bot: the whole of what "My AI wrote it" copies. Where the address
 * goes, that any made-up key will do and the real one leaves the bot and is printed nowhere, what to leave alone, that the address is
 * this computer's only, and to start the bot and say so. It carries the bot's address with its token: the dialog says so beside it.
 */
export function assistantNote(url: string): string {
  return [
    "Connect my trading bot to KERF, a gateway for Hyperliquid on this computer.",
    "",
    "1. Find where the bot sets the Hyperliquid address",
    "   (https://api.hyperliquid.xyz, or its library's default) and put this instead:",
    `   ${url}`,
    `   Websocket, if the bot uses one: ${socketOf(url)}`,
    '   Freqtrade and CCXT take it as urls.api, both "public" and "private".',
    "2. KERF signs the orders. Take my private key out of the bot and put any",
    "   made-up key of the same length in its place. Never print my real key.",
    "3. Do not change the strategy, the markets or the sizes.",
    "4. This address works on this computer only. If the bot runs somewhere",
    "   else, stop and tell me.",
    "5. Start the bot and tell me when it is running.",
  ].join("\n");
}

/** The line of the Limits row before anything is set: they are optional, and nothing is promised that is not on. */
export const LIMITS_OPTIONAL = "Limits are optional. Set them now or later on the bot's card.";

/** What the limits say in one line: the closed Limits row of Connect a bot. Silence is named only when a person turned it on. */
export function limitsLine(d: LimitsDraft): string {
  if (d.noLimits) return "No limits: any market, any size and leverage the account allows";
  const usd = (text: string) => `$${text.trim().replace(/^\$/, "")}`;
  const set = [
    d.maxUsd.trim() && `order up to ${usd(d.maxUsd)}`,
    d.maxPosition.trim() && `position up to ${usd(d.maxPosition)} a market`,
    d.maxLoss.trim() && `day loss ${usd(d.maxLoss)}, then ${d.dayLoss === "close" ? "close" : "pause"}`,
    d.ordersMin.trim() && `${d.ordersMin.trim()} orders a minute`,
    d.leverage.trim() && `leverage up to ${d.leverage.trim()}×`,
    d.silentS.trim() && `silent for ${d.silentS.trim()} s: ${d.silent === "close" ? "close its positions" : "pause it and cancel its orders"}`,
  ].filter(Boolean);
  return set.length ? set.join(" · ") : LIMITS_OPTIONAL;
}

/** A position the account holds now, as the desk's state has it. */
export interface HeldNow {
  coin: string;
  szi: string;
}

/**
 * What to say before Create when the account holds a position on a market the new bot may trade: the gateway refuses a bot's order
 * on a market where the account holds what is not the bot's ("the account holds 0.011 of BTC that is not this bot's: close it"), and
 * a person learned that from the bot's first refusal. `coins` empty: the bot may trade every market.
 */
export function heldWarning(coins: readonly string[], held: readonly HeldNow[]): string | null {
  const open = held.filter((p) => Number(p.szi) !== 0 && (coins.length === 0 || coins.includes(p.coin)));
  if (!open.length) return null;
  const said = open.slice(0, 3).map((p) => `${String(Math.abs(Number(p.szi)))} ${p.coin}`);
  const more = open.length > 3 ? ` and ${open.length - 3} more` : "";
  const there = open.length === 1 ? "there" : "on these markets";
  return `The account holds ${said.join(", ")}${more} now. KERF refuses a bot's orders on a market where the account holds a position that is not the bot's: close ${open.length === 1 ? "it" : "them"} first, or give the bot other markets. Until then its orders ${there} are refused.`;
}

/** What the desk knows of a new bot's first steps (a row of /api/bots/state, or none yet). */
export interface FirstSteps {
  heard_ms: number | null;
  now_ms: number;
  flow?: { kind: string; at_ms?: number; coin?: string; buy?: boolean; sz?: string }[];
  orders?: { coin?: string; buy?: boolean }[];
}

/** The newest events of a bot the desk keeps (`PULSES_KEPT` in crates/kerf/src/bot_flow.rs). */
export const FLOW_KEPT = 64;

/**
 * The first order of a bot in words: "buy 0.02 ETH, resting". None yet: null. The flow carries no order id, so a fill is taken for the first
 * order's only on its market and side and before the bot's next order there; when it cannot be told, nothing is said of how it ended.
 */
export function firstOrder(state: FirstSteps, hideSizes = false): string | null {
  return orderAt(state, (state.flow ?? []).findIndex((p) => p.kind === "order"), hideSizes);
}

/**
 * The line under "Your bot is connected": its first order since `since`, the start of this run. The desk keeps the newest events only, and a bot that
 * quotes fills them in a minute and a half: the oldest one left was called the first, another one every few seconds. From then on it is the latest order,
 * and is called so. None yet: null.
 */
export function orderLine(state: FirstSteps, since = 0): string | null {
  const kept = state.flow ?? [];
  const flow = kept.filter((p) => (p.at_ms ?? since) >= since);
  const run = { ...state, flow };
  // all of this run is there while there is room for more, or while something older than it is still kept
  if (kept.length < FLOW_KEPT || flow.length < kept.length) {
    const first = firstOrder(run);
    return first && `First order: ${first}`;
  }
  const latest = orderAt(run, flow.map((p) => p.kind).lastIndexOf("order"));
  return latest ? `Latest order: ${latest}` : `No order among its last ${FLOW_KEPT} events`;
}

function orderAt(state: FirstSteps, at: number, hideSizes = false): string | null {
  const flow = state.flow ?? [];
  if (at < 0) return null;
  const order = flow[at];
  const same = (p: { coin?: string; buy?: boolean }) => p.coin === order.coin && p.buy === order.buy;
  const next = flow.slice(at + 1).find((p) => (p.kind === "order" || p.kind === "fill") && same(p));
  const what = `${order.buy === false ? "sell" : "buy"}${order.sz && !hideSizes ? ` ${order.sz}` : ""}${order.coin ? ` ${order.coin}` : ""}`;
  const end = next?.kind === "fill" ? ", filled" : !next && state.orders?.some(same) ? ", resting" : "";
  return `${what}${end}`;
}

/** After this long with no request the dialog opens "Nothing happens?" by itself. */
export const NOTHING_AFTER_MS = 60_000;

/** Why a bot that was given its address makes no request: the three a first-timer meets, each with what to do. */
export function nothingReasons(way: ConnectWay, host: string): { why: string; then: string }[] {
  const file = way === "freqtrade";
  return [
    { why: "The bot is not running", then: file ? "Start it with the command above and wait for its first lines: Freqtrade takes about 40 s." : "Start it and look at its own output: an error there stops it before its first request." },
    {
      why: file ? "The bot does not read kerf.json" : "Another file was changed",
      then: file
        ? "The command names both files, config.json first: -c config.json -c kerf.json. Save kerf.json into the folder you start the bot from."
        : "The file the bot is started from must hold this address. If the bot still names api.hyperliquid.xyz anywhere, it talks to the exchange and KERF sees nothing.",
    },
    { why: "The bot runs on another computer", then: `${host} is this computer only: a bot on a server or in a container of its own cannot reach it. KERF runs where the bot runs.` },
  ];
}

// ---- a bot that runs somewhere else (look-131: clear-cloud; docs/server.md) ----

/** The port of a KERF installed beside a bot on another machine: not this computer's 8787, so a tunnel to it never meets the desk here. */
export const SERVER_PORT = 8790;

/**
 * The message for the machine the bot runs on, for an assistant with a shell there or for a person who pastes the commands: what the
 * machine has to be, the install with its checksum, the bot, the key, what never to do, and to say when it runs. `version` is this
 * desk's ("1.3.0"); without one the commands take the latest release, as docs/server.md does.
 */
export function serverNote(version: string | undefined, name: string): string {
  const v = (version ?? "").replace(/^v/, "");
  const released = /^\d+\.\d+\.\d+$/.test(v);
  const fetched = released
    ? [
        `   b=https://github.com/kerfdesk/kerf/releases/download/v${v}`,
        `   curl -LO $b/kerf-v${v}-linux-x64.tar.gz -O $b/SHA256SUMS.txt`,
        "   sha256sum -c SHA256SUMS.txt --ignore-missing",
        `   tar -xzf kerf-v${v}-linux-x64.tar.gz`,
        `   cd kerf-v${v}-linux-x64 && sudo ./kerf server install --port ${SERVER_PORT}`,
      ]
    : [
        "   v=$(curl -sL -o /dev/null -w '%{url_effective}' https://github.com/kerfdesk/kerf/releases/latest); v=${v##*/}",
        "   f=kerf-$v-linux-x64.tar.gz; b=https://github.com/kerfdesk/kerf/releases/download/$v",
        "   curl -LO $b/$f -O $b/SHA256SUMS.txt && sha256sum -c SHA256SUMS.txt --ignore-missing && tar -xzf $f",
        `   cd kerf-$v-linux-x64 && sudo ./kerf server install --port ${SERVER_PORT}`,
      ];
  return [
    "Install KERF on this machine and connect my trading bot to it.",
    "",
    "1. This has to be Linux (x86-64) with systemd and sudo.",
    "   If it is not, stop and tell me.",
    `2. Install KERF${released ? ` ${v}` : ""}. If the checksum does not match, stop and tell me.`,
    ...fetched,
    `3. Make the bot: sudo kerf server as bots new --name ${name}`,
    "   It prints an address. Put it where the bot sets",
    "   https://api.hyperliquid.xyz (or its library's default).",
    "4. KERF signs the orders. Take my private key out of the bot and put any",
    "   made-up key of the same length in its place. Never print my real key.",
    `5. Simulated money only. Never switch LIVE on, never open port ${SERVER_PORT}`,
    "   to the internet, do not change the strategy, the markets or the sizes.",
    "6. Start the bot and tell me when it is running.",
  ].join("\n");
}

/** The tunnel a person opens on this computer to see the KERF of that machine in a browser here. */
export const tunnelCommand = (): string => `ssh -N -L ${SERVER_PORT}:127.0.0.1:${SERVER_PORT} you@your-server`;

/** What that machine prints the sign-in link with, once the tunnel is open. */
export const SERVER_LINK_COMMAND = "sudo kerf server as attach --print";

/**
 * The refusal under the steps: the bot's newest (the journal is newest first). The exchange's no to a post-only order is the everyday of a quoting
 * bot, so the sample does not open with it. The sample's bot is used again: what was refused before `since`, the start of this run, is not shown.
 */
export function shownRefusal<T extends { kind: string; at_ms: number }>(journal: readonly T[], sample: boolean, since = 0): T | undefined {
  return journal.find((j) => (j.kind === "refusal" || (j.kind === "rejected" && !sample)) && j.at_ms >= since);
}

/** The line under the steps when a request of the bot was refused, in the name of who refused it: KERF, or the exchange (its simulator outside Live). */
export function refusedLine(said: { kind: string; text: string }, mode: string | undefined): string {
  if (said.kind !== "rejected") return `KERF refused a request of the bot: ${said.text}`;
  return `${mode === "live" ? "The exchange" : "The simulated exchange"} rejected an order of the bot: ${said.text}`;
}
