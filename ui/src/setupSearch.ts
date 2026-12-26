// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Setup's five tabs and every control on them, as an index: where a control lives, whether Basic shows it, what it is
// called, what it says and what else it is known by. The search over Setup and the command palette's Setup rows both read
// it, so a control found in one is found in the other. The fuzzy fit is src/fuzzy.ts. No DOM and no React in here, so it is
// tested on its own (tests/setup-search.test.mjs).

import { ACTIONS } from "./hotkeyCatalog.ts";
import { FUZZY_MIN, subsequenceScore, transposedFit, TRANSPOSED_SCORE, wordsOf } from "./fuzzy.ts";

export type SetupTabId = "account" | "risk" | "hotkeys" | "workspace" | "feeds";
export type SetupLevel = "basic" | "advanced";

export const SETUP_TABS: readonly { id: SetupTabId; label: string; hint: string }[] = [
  { id: "account", label: "Account & Mode", hint: "wallet, agent, approvals, Live or Paper" },
  { id: "risk", label: "Risk & Execution", hint: "size and risk defaults, protection, 1-click, the execution hotkeys" },
  { id: "hotkeys", label: "Hotkeys", hint: "every key of the desk, rebindable" },
  { id: "workspace", label: "Workspace", hint: "layouts, panel links, Keep Awake, density, sounds" },
  { id: "feeds", label: "Feeds & MCP", hint: "connections, reference feeds, the automation API, the MCP server" },
];

export const isSetupTab = (value: unknown): value is SetupTabId => SETUP_TABS.some((tab) => tab.id === value);
export const isSetupLevel = (value: unknown): value is SetupLevel => value === "basic" || value === "advanced";

export interface SetupControl {
  /** the id of the block on the page: `data-setup-control="<id>"` */
  id: string;
  tab: SetupTabId;
  /** Advanced controls are hidden in Basic, and found by the search all the same */
  level: SetupLevel;
  label: string;
  /** what it says, in a sentence: matched by the search */
  help: string;
  /** other words it is known by */
  keywords: string;
  /** the palette lists it as a "Setup: ..." row (the hotkey rows are the palette's own rows already) */
  palette: boolean;
}

const control = (id: string, tab: SetupTabId, level: SetupLevel, label: string, help: string, keywords: string, palette = true): SetupControl => ({ id, tab, level, label, help, keywords, palette });

const HOTKEY_CONTROLS: SetupControl[] = ACTIONS.map((action) => control(`hotkey:${action.id}`, "hotkeys", "basic", `Hotkey: ${action.label}`, action.what, `key binding shortcut ${action.group.toLowerCase()} ${action.id.replace(/_/g, " ")}`, false));

/** Every control of Setup. The order is the order of the tabs, top to bottom. */
export const SETUP_CONTROLS: readonly SetupControl[] = [
  // Account & Mode
  // the three steps: 1. Wallet (connect-wallet, with the account and how it holds its balances), 2. Trade-only agent (agent, with the builder fee), 3. Go Live (mode); under them the VIP Fee Tier card (vip-tier)
  control("network", "account", "advanced", "Network", "Testnet or mainnet: where market data and orders go. Switching to mainnet asks first.", "testnet mainnet switch hyperliquid environment next start"),
  control("connect-wallet", "account", "basic", "Connect wallet", "Step 1, Wallet: your wallet gives the address in the browser, or paste the public address of your Hyperliquid account.", "onboarding setup guided metamask rabby browser wallet step wizard skip paper"),
  control("account", "account", "basic", "Account address", "The public address KERF reads and trades for: no key is asked for. Its type and balance are shown before it is saved.", "wallet address master account 0x save add public use this account switch copy"),
  control("account-mode", "account", "basic", "Account mode", "Manual, unified or portfolio margin: how your balances are held and what is left available.", "abstraction unified portfolio margin collateral available balance"),
  control("agent", "account", "basic", "Trade-only agent wallet", "Step 2: a key made on this machine that can place and cancel orders and can never withdraw. Approve it once in your wallet.", "api wallet agent key approve generate trade only approveAgent permissions verified step"),
  control("builder-fee", "account", "basic", "Builder fee", "The small fee KERF's builder code earns on the fills of its algorithms' post-only orders (a manual order pays none), approved once in your wallet; every savings number is net of it.", "approve fee builder code max fee bps approveBuilderFee"),
  control("mode", "account", "basic", "Live or Paper", "Step 3, Go live: Paper trades real market data with simulated fills. Mainnet Live is unlocked here, with no file to edit and no restart.", "go live paper live mode switch real orders back to paper unlock lock mainnet step"),
  control("vip-tier", "account", "advanced", "VIP Fee Tier", "KERF's own fee by your 14-day volume: 0.5 bps under $25M, nothing for a wallet bound to the code KERF from $25M. Bind the code with one click.", "vip fee tier referral code kerf builder bps volume pro desk discount waiver apply setReferrer join 4% off", true),
  control("saved-accounts", "account", "advanced", "Saved accounts and sub-accounts", "Every account saved on this network, the sub-accounts of a master, and a way to find the ones a master owns.", "sub-account subaccount accounts list discover master switch remove wallets"),
  control("rotate-agent", "account", "advanced", "Rotate the agent key", "Makes a new agent key and drops the old one: the new key has to be approved again in your wallet.", "replace regenerate new agent key revoke rotate force import private key"),
  control("fee-tier", "account", "advanced", "Fee tier in every estimate", "The taker and maker rates every estimate uses: your account's tier once read, the base tier before.", "fees volume staking referral discount rates tier bps"),
  control("key-storage", "account", "advanced", "Where the agent key is stored", "The credential store or the file that holds the agent key, and whether it is encrypted.", "vault keystore encrypted password file credential storage secret"),
  control("leverage", "account", "advanced", "Leverage", "Leverage is per market: the Margin line of the Order panel opens it (the link does too).", "margin cross isolated leverage market selected"),
  control("mainnet-lock", "account", "advanced", "Mainnet Live lock", "The lock that keeps a mainnet desk in Paper: allow_mainnet_live in kerf.toml, switched from here with no restart.", "allow_mainnet_live kerf.toml config unlock lock mainnet live script"),
  control("start-flags", "account", "advanced", "Start flags", "The flags the desk can be started with, as lines to copy: the network, Paper, the reference feeds, the browser, no window.", "command line flags --network --paper --allow-reference-feeds --allow-top-traders --browser --headless start run cli"),
  control("api-tokens", "account", "advanced", "API and MCP tokens", "Where the tokens of the local automation API and of the MCP server are: on the Feeds & MCP tab.", "token tokens bearer automation api mcp read trade scope secret"),
  control("config-folder", "account", "advanced", "Config file and diagnostics", "Where kerf.toml is, a button that opens its folder, and the sanitized report for a bug ticket, and Report bug.", "kerf.toml config path folder open file manager diagnostics report bug issue github"),
  // Risk & Execution
  control(
    "tilt-guard",
    "risk",
    "basic",
    "Tilt Guard",
    "Discipline limits that lock new entries and never your exits: a daily loss limit in dollars and in percent, a losing-streak cooldown, a size limit after a loss. Off, Soft or Hard; off by default.",
    "tilt revenge trade discipline mode off soft hard daily max loss usd dollars percent pct consecutive losses losing streak cooldown revenge size multiplier window lock day start hour",
    // the palette has its own row for it ("Tilt Guard settings")
    false,
  ),
  control("size-mode", "risk", "basic", "Order size to start with", "The default size mode: how the Smart Maker form gives a size (Notional $, Size, Risk $, Risk % of equity) and the amounts it starts with.", "risk dollars notional usd size sizing default form risk percent equity max risk"),
  control("max-notional", "risk", "basic", "Largest hotkey order", "Max notional: a hotkey never sends an order worth more than this. Empty: no cap.", "cap limit maximum notional hotkey order size dollars safety"),
  control("auto-be", "risk", "advanced", "Breakeven stop", "Auto-BE defaults, what the Protect popover starts with: the trigger, its unit, the offset, the first take-profit.", "breakeven stop protect protector trigger offset after tp1 move stop"),
  control("trailing", "risk", "advanced", "Trailing stop", "Trailing defaults, what the Protect popover starts with: when it starts, how far it trails, the smallest step.", "trail trailing stop protect protector activate distance step"),
  control("one-click", "risk", "basic", "1-click trading", "Lets a click on a price in the order book place a post-only order. Locked at every start.", "one click arm unlock dom ladder book click order lock"),
  control("repeat-clicks", "risk", "advanced", "Allow repeat clicks", "Off by default: a double click on a button that sends, or on a price with 1-click trading on, is one order. On: every click is an order.", "double click twice repeat scalp scalping fast clicks order book dom one click button"),
  control("exec-hotkeys", "risk", "basic", "Execution hotkeys", "The switch for the keys that trade: Smart Maker, market orders, closes, cancels, flatten. Off by default.", "keyboard shortcuts trading keys enable switch execution on off"),
  control("smart-maker", "risk", "advanced", "Smart Maker defaults", "What every Smart Maker starts with: ticks from the touch, how far it may chase, Strict Zero-Overfill, the re-quote interval.", "maker offset chase max chase strict zero overfill requote re-quote interval join improve"),
  control("toxicity", "risk", "advanced", "Toxicity Guard", "Retreats a Smart Maker from toxic flow (VPIN, book imbalance). Experimental - off by default: the A/B run did not show a clear edge.", "vpin obi imbalance guard retreat pause thresholds flow smart maker"),
  control("dms", "risk", "basic", "Dead man's switch", "If KERF stops renewing it, the exchange cancels every open order of the account. Off at every start.", "dms scheduleCancel cancel on exit safety heartbeat"),
  control("flatten-cap", "risk", "advanced", "Flatten Slippage Cap", "How far the emergency close may chase the price: reduce-only IOC orders inside a cap (3 % by default) or escalating 2 % -> 5 % -> 10 %. What a thin book leaves is shown with a Force flatten (10% CAP) button.", "slippage cap ioc capped escalating residual position remains force panic close everything thin book emergency"),
  control("instant-flatten", "risk", "advanced", "Instant Flatten (no confirm)", "Off by default: the FLATTEN ALL key asks first. On: the key flattens every position at once, with no confirmation, for a crash. The button on the screen always asks.", "flatten all hotkey ctrl shift f no confirm confirmation instant crash panic close everything emergency"),
  control("flatten-unwind-spot", "risk", "advanced", "Unwind spot carry legs", "FLATTEN ALL also sells the spot legs of Cash & Carry pairs opened in KERF (capped IOC, no builder fee). Spot you hold outside a pair is never sold.", "spot carry unwind sell naked long hedge leg wallet tokens emergency close everything panic"),
  control("crash-mode", "risk", "advanced", "Crash Mode", "When market data surges the desk repaints its secondary panels slower and leaves the chart's heavy effects out; orders and the emergency buttons are never slowed. Auto, or always off.", "crash red candle storm surge freeze throttle frame rate fps lag slow badge"),
  control("anti-snipe", "risk", "advanced", "Anti-Snipe Shield", "Rules that watch the leading venues: when BTC or ETH moves fast on Binance or Coinbase, pull the resting maker orders and hold the Smart Maker for a few seconds. Off until you switch a preset on (needs the read-only market feeds).", "snipe shield binance coinbase btc eth lead lag cancel makers pause smart maker cross venue reference move rule preset bybit okx"),
  control("sounds-fills", "risk", "advanced", "Sounds for fills", "A click when a key fires, a tone for a fill, a retreat, a signal and an alarm. The same switch as Workspace's.", "audio sound beep fill alarm mute execution sounds"),
  // Hotkeys
  control("hotkey-editor", "hotkeys", "basic", "Hotkey editor", "Every action of the desk with its key: record a new one, see conflicts, reset one or all.", "keyboard shortcuts bindings rebind record conflict reset"),
  ...HOTKEY_CONTROLS,
  // Workspace
  control("labs", "workspace", "advanced", "Experimental / Labs modules", "One switch for the modules that are not the execution core: KERF Script, News-to-Trade, Pairs / Spread with Spot-Perp Cash & Carry, and the HIP-3 Cross-Deployer Arb (Edge Radar). Off by default; on, they appear at once, no restart.", "labs experimental modules script scripting news pairs spread carry cash radar edge arbitrage arb cross-deployer hip-3 show hide enable switch beta strategies"),
  control("layouts", "workspace", "advanced", "Layouts manager", "Rename, duplicate, delete, export and import your workspaces.", "workspace layout save apply manage presets arrangement"),
  control("panel-linking", "workspace", "advanced", "Panel Linking", "What the Blue, Lime, Amber and Violet chips mean, and a way to put every chip back on Blue.", "link chips colours colors blue lime amber violet follow market reset"),
  control("keep-awake", "workspace", "advanced", "Keep Awake", "Keeps this computer from sleeping while KERF runs, and the screen on if you want it.", "sleep caffeine power display screen stay awake laptop"),
  control("recording", "workspace", "advanced", "Market data recording", "The size of the ring the desk keeps the trades and books of the markets it follows in, 64 MiB to 20 GiB: what that holds in days, the disk left on the drive, and what a smaller ring would delete.", "record rec ring size disk space gb gigabytes storage history heatmap footprint volume profile replay trades books megabytes free"),
  control("appearance", "workspace", "basic", "Appearance", "The look of the desk: eight starter palettes (one of them light), or a theme file (kerf-theme.toml) for colours, fonts, corners and gaps that repaints when you save it. Back to default at any time.", "theme themes colors colours palette dark skin look style catppuccin tokyo night gruvbox nord rose pine dracula light kerf-light kerf-night night font fonts kerf-theme.toml repaint"),
  control("density", "workspace", "basic", "Density", "Compact, Comfortable or Large: the height of table rows, the tape and the DOM, and the padding of panels.", "theme compact comfortable large rows padding size dense spacing"),
  control("text-size", "workspace", "basic", "Text size", "12 to 15 px: the size of the desk's values and words, in every window and pop-out.", "font size text larger bigger smaller zoom scale readable accessibility"),
  control("time", "workspace", "basic", "Time", "Local or UTC: the clock of the chart, the tables and the tooltips, in every window. Files and the days of Results stay in UTC.", "time zone timezone clock local utc gmt hours offset journal execution"),
  control("reduce-motion", "workspace", "advanced", "Reduce motion", "No flowing orders and no pulses. Starts as your system says.", "motion animation animations reduce calm pulse flow accessibility vestibular"),
  control("book-refresh", "workspace", "advanced", "Book refresh", "Calm (4/s) or Live (every update): how often the order book and the DOM are drawn. Orders and their prices always use the live book.", "book dom ladder refresh rate calm live redraw flicker jumpy jumps fps updates per second order book smooth slide"),
  control("pro", "workspace", "advanced", "Pro metrics", "Show or hide the advanced microstructure readouts: OBI and VPIN on the order book card and in the chart's legend, and the reference quotes. Off in a new folder, on for a desk that was used before; the desk computes them either way.", "pro advanced metrics microstructure obi vpin order book imbalance toxicity reference quotes ref flow readout show hide clutter"),
  control("sounds", "workspace", "basic", "Sounds", "Switch the desk's sounds on or off, and test the four cues.", "audio test audio sound mute speakers cues fill retreat signal alarm"),
  control("notifications", "workspace", "basic", "Desktop notifications", "Off, Critical Only or All: which alerts KERF also sends as Windows notifications. Also says where the desk is shown.", "window system desktop windows notifications toast alerts off critical all mute silence native browser shown in headless"),
  // Feeds & MCP
  control("zero-trust", "feeds", "advanced", "Connections", "Where the desk connects: Hyperliquid directly, plus optional public CEX feeds for the Anti-Snipe Shield, and no telemetry. The allowed hosts, the hosts it contacted, and how to check it yourself.", "network lock zero trust hosts allowed telemetry verified signing check yourself dockerfile headless sha-256 vps repository"),
  control("reference-feeds", "feeds", "basic", "Enable Read-Only Market Feeds", "Public Binance, Coinbase, Bybit and OKX quotes, off until you agree: a switch here with a short consent, no restart. Keys and orders still go only to Hyperliquid.", "read-only market feeds reference binance coinbase bybit okx consent ghost quotes allow-reference-feeds flag enable switch"),
  control("read-endpoints", "feeds", "advanced", "Read endpoints", "More reads for your bots: your own node (--serve-info) or a provider's info API, each with its budget a minute and a Test against Hyperliquid. Orders always go to Hyperliquid.", "read endpoints node serve-info provider info api rate limit weight budget bots reads quicknode rpc url key header"),
  control("top-traders", "feeds", "basic", "Top traders", "The best traders of Hyperliquid's leaderboard by profit and what they hold: off until you agree, one more public file from stats-data.hyperliquid.xyz. A switch here with a short consent, no restart.", "top traders leaderboard best traders whales positions copy x-ray stats-data allow-top-traders flag consent enable switch"),
  control("perp-pulse", "feeds", "advanced", "Aggregated Perp Pulse", "Hyperliquid's premium and funding against the other venues' (needs the read-only market feeds).", "pulse premium funding open interest venues aggregate basis"),
  control("news-to-trade", "feeds", "advanced", "News-to-Trade", "Headlines from your own senders reach the desk through the signed webhook, and a rule can trade on them.", "news headlines webhook rules feed sender"),
  control("extensions", "feeds", "basic", "Extensions & API", "The local automation API with two scoped tokens, limits, a connection test, the activity log and the modules folder.", "api automation token scripts extension modules limits max order read trade scope"),
  control("connect-bot", "feeds", "basic", "Connect a bot", "Opens the window that gives a bot its address: an AI wrote it, Freqtrade, your own code, or a sample.", "bot connect token hl gateway freqtrade ccxt sdk python typescript curl", false),
  control("quick-start", "feeds", "advanced", "Python starter client", "A ready Python client for the local automation API, copied in one click: it reads the token file, places a Smart Maker intent in Paper, polls it, cancels it, pauses and flattens. Standard library only.", "python client example script bot headless daemon intents quick start copy kerf_client automation api curl"),
  control("webhook", "feeds", "advanced", "Signed webhook", "A webhook that takes signed requests from your own programs (HMAC-SHA256, a replay window).", "hook secret signature hmac replay window curl"),
  control("mcp", "feeds", "basic", "MCP server", "A local MCP server so an AI assistant can read the desk and, with Read-only off, propose orders that you confirm. No tool places an order by itself.", "mcp ai assistant cursor model context protocol server tools token audit inspector propose proposal", false),
  control("agent-proposals", "feeds", "basic", "Proposals from AI assistants", "What an AI agent may propose: the size per proposal and per hour, how many may wait, when a confirm needs two presses, how long a proposal waits, and Auto-confirm in Paper (never in Live).", "agent agents proposals propose order confirm reject limit usd hour pending double ttl wait auto-confirm paper mcp", false),
  control("diagnostics", "feeds", "advanced", "Copy sanitized diagnostics", "Copies a report for a bug ticket: version, OS, network, connection state, the last engine errors. Never keys, addresses or balances. Report bug opens the bug form with the version and the mode filled in.", "bug report support debug copy errors report bug issue github form"),
  control("about", "feeds", "basic", "About KERF", "The version, the config file, the documentation, the releases and the source of the code that signs.", "version config path docs releases github source license"),
  control("quit", "feeds", "advanced", "Quit engine", "Cancels KERF's working orders and closes the local engine. Exchange stop orders stay on Hyperliquid.", "exit close shutdown stop engine"),
];

/**
 * The controls of Setup that belong to a Labs module (src/labs.ts): the News-to-Trade block and the keys of the Edge Radar and Pairs pages.
 * With the Experimental / Labs switch off the search, the palette's Setup rows and Setup itself leave them out.
 */
export const LABS_CONTROLS: readonly string[] = ["news-to-trade", "hotkey:tab_radar", "hotkey:tab_pairs"];
export const isLabsControl = (id: string): boolean => LABS_CONTROLS.includes(id);

/** The controls Setup shows and finds: all of them with the switch on, without the Labs ones with it off. */
export function setupControlsFor(labs: boolean): readonly SetupControl[] {
  return labs ? SETUP_CONTROLS : SETUP_CONTROLS.filter((item) => !isLabsControl(item.id));
}

export const controlById = (id: string): SetupControl | undefined => SETUP_CONTROLS.find((candidate) => candidate.id === id);
export const tabOfControl = (id: string): SetupTabId | undefined => controlById(id)?.tab;
export const tabLabel = (tab: SetupTabId): string => SETUP_TABS.find((candidate) => candidate.id === tab)?.label ?? tab;

// ---- the search ----

export interface SetupHit {
  control: SetupControl;
  score: number;
}

/** What each control is matched on, lowercased once. */
interface Prepared {
  label: string;
  rest: string;
  words: string[];
}

const prepared = new WeakMap<SetupControl, Prepared>();

function prepare(item: SetupControl): Prepared {
  let value = prepared.get(item);
  if (!value) {
    const label = item.label.toLowerCase();
    const rest = `${item.help} ${item.keywords}`.toLowerCase();
    value = { label, rest, words: wordsOf(label) };
    prepared.set(item, value);
  }
  return value;
}

/** The fit of one word of the query to a control: the label first (its start, a word's start, a part, letters in order), then what it says. */
function wordScore(item: SetupControl, word: string): number {
  const text = prepare(item);
  if (text.label === word) return 100;
  if (text.label.startsWith(word)) return 80;
  if (text.words.some((candidate) => candidate.startsWith(word))) return 60;
  if (text.label.includes(word)) return 50;
  if (text.rest.includes(word)) return 30;
  if (word.length >= FUZZY_MIN) {
    const fuzzy = subsequenceScore(text.label, word);
    if (fuzzy > 0) return fuzzy;
    if (text.words.some((candidate) => transposedFit(candidate, word)) || wordsOf(text.rest).some((candidate) => transposedFit(candidate, word))) return TRANSPOSED_SCORE;
  }
  return 0;
}

/** Several words of the query found side by side in what a control says of itself: above a word met alone (30), under a word of the label (50). */
const PHRASE_SCORE = 40;

/** How well the query fits a control: 0 for none. Every word of the query has to fit; the weakest word sets the score. */
export function setupScore(item: SetupControl, query: string): number {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return 0;
  let worst = Infinity;
  for (const word of words) {
    const score = wordScore(item, word);
    if (score === 0) return 0;
    worst = Math.min(worst, score);
  }
  // the words said together ("max notional") name the control better than the same words met apart
  if (words.length > 1 && prepare(item).rest.includes(words.join(" "))) worst = Math.max(worst, PHRASE_SCORE);
  return worst;
}

/** The controls that fit the query, best first (the order of Setup among equals), grouped by tab by the caller. */
export function searchSetup(query: string, controls: readonly SetupControl[] = SETUP_CONTROLS): SetupHit[] {
  if (query.trim() === "") return [];
  return controls
    .map((item, at) => ({ control: item, score: setupScore(item, query), at }))
    .filter((hit) => hit.score > 0)
    .sort((a, b) => b.score - a.score || a.at - b.at)
    .map(({ control: item, score }) => ({ control: item, score }));
}

/** The hits grouped by tab, tabs in their order, each tab's best hit first; a tab with no hit is left out. */
export function groupHits(hits: readonly SetupHit[]): { tab: SetupTabId; hits: SetupHit[] }[] {
  return SETUP_TABS.map((tab) => ({ tab: tab.id, hits: hits.filter((hit) => hit.control.tab === tab.id) })).filter((group) => group.hits.length > 0);
}

// ---- the saved choice and the old names ----

export const SETUP_SECTION = "setup";
export const SETUP_VERSION = 1;

export interface SetupPrefs {
  v: 1;
  tab: SetupTabId;
  level: SetupLevel;
  /** the wallet wizard was shown once on this desk (a first start opened it, or it was skipped): it never opens by itself again */
  welcomed: boolean;
}

export const DEFAULT_SETUP_PREFS: SetupPrefs = { v: 1, tab: "account", level: "basic", welcomed: false };

/** The section as it was saved, read leniently: a version this page does not know, or a value it cannot use, is the default of that field. */
export function parseSetupPrefs(section: unknown): SetupPrefs {
  if (typeof section !== "object" || section === null || (section as { v?: unknown }).v !== SETUP_VERSION) return { ...DEFAULT_SETUP_PREFS };
  const own = section as { tab?: unknown; level?: unknown; welcomed?: unknown };
  return { v: 1, tab: isSetupTab(own.tab) ? own.tab : DEFAULT_SETUP_PREFS.tab, level: isSetupLevel(own.level) ? own.level : DEFAULT_SETUP_PREFS.level, welcomed: own.welcomed === true };
}

/** Setup opened by a name of the three sections it had before: "setup" is Account & Mode, "extensions" and "mcp" are Feeds & MCP, scrolled to that panel. */
export const OLD_SETUP_NAMES: Record<string, { tab: SetupTabId; control?: string }> = {
  setup: { tab: "account" },
  extensions: { tab: "feeds", control: "extensions" },
  mcp: { tab: "feeds", control: "mcp" },
};
