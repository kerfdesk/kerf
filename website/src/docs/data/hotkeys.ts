// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The default hotkeys of the release named in src/config.ts, as the Docs page shows them.
// The truth is ui/src/hotkeyCatalog.ts (every action, its default key, its group, when it works): tests/docs.test.mjs loads that
// file and checks that this list holds every one of its 79 actions exactly once, with the same default key, label and gate.
// No imports on purpose: Node loads this file as it is.

/** `exec`: only while "Execution hotkeys" is switched on. `always`: heard behind a dialog too. `free`: the switch does not matter. */
export type HotkeyGate = "exec" | "always" | "free";

export interface HotkeyRow {
  /** the ids of the catalogue's actions this row stands for (one, or the numbered run of a range) */
  ids: string[];
  /** the default key as the catalogue prints it; "to" joins the two ends of a range; "" when the action has none */
  keys: string;
  /** the action's label in the catalogue (a range: the common words) */
  action: string;
  what: string;
  gate: HotkeyGate;
}

export interface HotkeyGroup {
  /** the group of the catalogue */
  id: "trading" | "positions" | "chart" | "navigation";
  title: "Trading" | "Positions" | "Chart" | "Navigation";
  lead: string;
  rows: HotkeyRow[];
}

export const HOTKEY_GROUPS: HotkeyGroup[] = [
  {
    id: "trading",
    title: "Trading",
    lead: "These keys send or cancel orders. They work only while `Execution hotkeys` is on (Setup -> Risk & Execution, off by default). Cancel All and Reject agent proposal are the two that work either way.",
    rows: [
      { ids: ["buy_maker"], keys: "Ctrl+Alt+B", action: "Buy (Smart Maker)", what: "Smart Maker buy at the best bid, with the size and tuning of the Smart Maker form.", gate: "exec" },
      { ids: ["sell_maker"], keys: "Ctrl+Alt+S", action: "Sell (Smart Maker)", what: "Smart Maker sell at the best ask, the same way.", gate: "exec" },
      { ids: ["buy_market"], keys: "Ctrl+Shift+B", action: "Buy Market", what: "An IOC buy through the touch, capped at 50 bps of slippage, with the form's size.", gate: "exec" },
      { ids: ["sell_market"], keys: "Ctrl+Shift+S", action: "Sell Market", what: "An IOC sell through the touch, capped at 50 bps of slippage, with the form's size.", gate: "exec" },
      { ids: ["join_bid"], keys: "Ctrl+Alt+J", action: "Join Best Bid", what: "A post-only buy at the best bid with the form's size. Needs 1-click trading unlocked.", gate: "exec" },
      { ids: ["join_ask"], keys: "Ctrl+Alt+K", action: "Join Best Ask", what: "A post-only sell at the best ask with the form's size. Needs 1-click trading unlocked.", gate: "exec" },
      { ids: ["take_now"], keys: "Ctrl+Shift+M", action: "Take Now", what: "The working Smart Maker order on this market takes what is left at market. Its exchange stop and take-profit stay.", gate: "exec" },
      { ids: ["cancel_last"], keys: "Ctrl+Alt+Z", action: "Cancel Last Order", what: "Cancels the newest resting order on this market. Exchange stops and take-profits are never taken as the last order.", gate: "exec" },
      {
        ids: ["cancel_all"],
        keys: "Ctrl+Shift+X",
        action: "Cancel All Orders",
        what: "Cancels every resting order and pauses your bots: engines stop quoting, positions and their exchange stops stay. Heard behind a dialog or a menu too, never while you type in a field.",
        gate: "always",
      },
      { ids: ["cancel_market"], keys: "", action: "Cancel orders on this market", what: "Cancels KERF's working orders on the current market. Exchange stops stay.", gate: "exec" },
      { ids: ["toggle_one_click"], keys: "", action: "Arm / disarm 1-click", what: "Unlocks or locks 1-click trading in the order book.", gate: "exec" },
      { ids: ["size_half"], keys: "", action: "Halve the size", what: "Halves the size of the Smart Maker form. The key repeats while held.", gate: "exec" },
      { ids: ["size_double"], keys: "", action: "Double the size", what: "Doubles the size of the Smart Maker form. The key repeats while held.", gate: "exec" },
      { ids: ["proposal_confirm"], keys: "Ctrl+Alt+O", action: "Confirm agent proposal", what: "Confirms the oldest order an AI agent or a strategy proposed that waits for you. A size above the double-confirm limit needs the key twice within 3 seconds. Not heard in a pop-out window.", gate: "exec" },
      { ids: ["proposal_reject"], keys: "Ctrl+Alt+I", action: "Reject agent proposal", what: "Rejects the oldest proposal that waits for you. It sends nothing, so it works whatever the Execution switch says.", gate: "always" },
    ],
  },
  {
    id: "positions",
    title: "Positions",
    lead: "Closes and stops of an open position. Same switch as the trading keys. A key that cannot fire says why in a toast: no market, stale data, no size in the form, no position.",
    rows: [
      {
        ids: ["flatten_all"],
        keys: "Ctrl+Shift+F",
        action: "Flatten All",
        what: "Opens the confirmation of Flatten all and closes nothing until you confirm. With `Instant Flatten (no confirm)` on in Setup, the key flattens at once.",
        gate: "exec",
      },
      { ids: ["stop_to_be"], keys: "Ctrl+Alt+E", action: "Move Stop to Breakeven", what: "Moves the exchange stop of the position to breakeven after fees.", gate: "exec" },
      { ids: ["chase_exit"], keys: "Ctrl+Alt+Q", action: "Chase Exit", what: "Closes the whole position with a reduce-only Smart Maker that follows the touch. Never at market.", gate: "exec" },
      {
        ids: ["quick_close_25"],
        keys: "Ctrl+Alt+A",
        action: "Quick Close 25%",
        what: "Closes 25% the way the quick buttons do: a passive Chase Exit, or at market when the Chart's 25% / 50% buttons switch in the More popover of a position's row says so.",
        gate: "exec",
      },
      {
        ids: ["quick_close_50"],
        keys: "Ctrl+Alt+D",
        action: "Quick Close 50%",
        what: "Closes 50% the way the quick buttons do: a passive Chase Exit, or at market when the Chart's 25% / 50% buttons switch in the More popover of a position's row says so.",
        gate: "exec",
      },
      { ids: ["reverse"], keys: "", action: "Reverse Position", what: "Reverses the position on the current market. Asks first, unless 1-click is unlocked.", gate: "exec" },
      { ids: ["close_25"], keys: "", action: "Close 25%", what: "Closes 25% of the position at market, reduce-only.", gate: "exec" },
      { ids: ["close_50"], keys: "", action: "Close 50%", what: "Closes 50% of the position as a maker, reduce-only.", gate: "exec" },
      { ids: ["close_75"], keys: "", action: "Close 75%", what: "Closes 75% of the position at market, reduce-only.", gate: "exec" },
      { ids: ["close_100"], keys: "", action: "Close 100%", what: "Closes the whole position at market, reduce-only.", gate: "exec" },
    ],
  },
  {
    id: "chart",
    title: "Chart",
    lead: "Always on: the Execution switch does not matter. Silent behind a dialog and while you type in a field.",
    rows: [
      { ids: ["tf_1", "tf_2", "tf_3", "tf_4", "tf_5", "tf_6", "tf_7"], keys: "1 to 7", action: "Timeframe", what: "Shows the main chart at 1m, 5m, 15m, 30m, 1h, 4h, 1d.", gate: "free" },
      { ids: ["chart_reset"], keys: "Alt+R", action: "Reset Chart Scale", what: "Auto scale, the default bar width, the newest bar at the right.", gate: "free" },
      { ids: ["chart_auto"], keys: "Alt+S", action: "Auto-scale", what: "The price scale follows the candles again.", gate: "free" },
      { ids: ["chart_fit"], keys: "Alt+F", action: "Fit the chart", what: "The candles in view. Press again: every loaded candle.", gate: "free" },
      { ids: ["toggle_crosshair"], keys: "Alt+C", action: "Toggle Crosshair", what: "Shows or hides the crosshair of the chart.", gate: "free" },
      {
        ids: ["toggle_magnet"],
        keys: "M",
        action: "Toggle Magnet",
        what: "Snaps the crosshair and new drawings to the candle's open, high, low and close. Hold Ctrl while drawing to turn it over for one click.",
        gate: "free",
      },
      {
        ids: ["key_levels"],
        keys: "L",
        action: "Auto Key Levels",
        what: "Shows or hides the previous day's high and low, the Asia, London and New York ranges and POC / VAH / VAL of the visible range.",
        gate: "free",
      },
      { ids: ["tool_rr"], keys: "Alt+B", action: "R:R Box Tool", what: "Arms the Long R:R box: click the entry, drag its stop and targets.", gate: "free" },
      { ids: ["tool_hline"], keys: "Alt+H", action: "Horizontal Line", what: "Arms the horizontal line: click a price.", gate: "free" },
      {
        ids: ["toggle_sync"],
        keys: "Alt+Y",
        action: "Toggle Crosshair Sync",
        what: "With more than one chart on screen, the vertical line of the crosshair follows the pointer on the other charts too.",
        gate: "free",
      },
      { ids: ["chart_lock"], keys: "", action: "Lock price-to-bar ratio", what: "A time zoom then scales the prices by the same factor.", gate: "free" },
    ],
  },
  {
    id: "navigation",
    title: "Navigation",
    lead: "Pages, workspaces, accounts, the command palette and Setup. The hotkey list works on whatever the Execution switch says.",
    rows: [
      {
        ids: ["workspace_1", "workspace_2", "workspace_3", "workspace_4", "workspace_5", "workspace_6", "workspace_7", "workspace_8", "workspace_9"],
        keys: "Alt+1 to Alt+9",
        action: "Switch Workspace",
        what: "Applies your saved workspace of that number. With none saved, Alt+1 to Alt+4 open the classic pages: Edge Radar, Pairs / Spread, Smart Maker & Ladder, HIP-3 Guard.",
        gate: "free",
      },
      { ids: ["open_analytics"], keys: "Alt+A", action: "Results", what: "What your trading came to: a page of Review, the Analytics tab on the Classic desk.", gate: "free" },
      { ids: ["layouts_menu"], keys: "Alt+L", action: "Layouts", what: "The layouts menu: save, apply and remove layouts.", gate: "free" },
      { ids: ["pop_out_chart"], keys: "Alt+P", action: "Pop out the chart", what: "Pops the main chart out into a window of its own.", gate: "free" },
      { ids: ["toggle_share"], keys: "Alt+V", action: "Share mode", what: "Hides addresses, account names, paths and, by default, balances, P&L and sizes on the screen, so it can be shown; again: shows them. Heard behind a dialog and in a pop-out window. Orders and the safety keys work as always.", gate: "free" },
      { ids: ["mode_trading"], keys: "F2", action: "Trading mode", what: "The chart, the book, the ticket, and the strip of positions, orders and executions.", gate: "free" },
      { ids: ["mode_review"], keys: "F3", action: "Review mode", what: "Results, Costs, Journal and Replay.", gate: "free" },
      { ids: ["mode_automation"], keys: "F4", action: "Automation mode", what: "Rules, Strategies, AI assistant and Basket.", gate: "free" },
      { ids: ["mode_bots"], keys: "F8", action: "Bots mode", what: "The bots connected to the desk: their worlds, limits, checklist to Live, costs and journal. F5 to F7 belong to the browser.", gate: "free" },
      { ids: ["focus_mode"], keys: "F9", action: "Focus mode", what: "The chart, the book and the ticket take the whole window; again, or Esc: back. The top bar with Cancel all and Flatten all stays.", gate: "free" },
      { ids: ["drawer_markets"], keys: "Alt+M", action: "Markets panel", what: "Slides the list of markets over the grid: the price and the change over 24 h of each, your favourites under the star. Again, or Esc: away.", gate: "free" },
      { ids: ["drawer_xray"], keys: "Alt+X", action: "X-Ray panel", what: "Slides X-Ray over the grid: the large taker orders with the account behind each. Again, or Esc: away.", gate: "free" },
      { ids: ["drawer_dossier"], keys: "Alt+W", action: "Whale Dossier panel", what: "Slides the watched wallets over the grid: every position, the liquidation price and its distance.", gate: "free" },
      { ids: ["drawer_top"], keys: "Alt+T", action: "Top traders panel", what: "Slides the largest positions on this market over the grid.", gate: "free" },
      { ids: ["drawer_pulse"], keys: "Alt+U", action: "Perp Pulse panel", what: "Slides the same perp on the other venues over the grid: price, basis, funding, open interest.", gate: "free" },
      { ids: ["drawer_news"], keys: "Alt+N", action: "News panel", what: "Slides the headlines over the grid (a Labs module).", gate: "free" },
      {
        ids: ["account_1", "account_2", "account_3", "account_4", "account_5", "account_6", "account_7", "account_8", "account_9"],
        keys: "Ctrl+Alt+1 to Ctrl+Alt+9",
        action: "Switch account",
        what: "Switches to the saved account of that number. Refused while engines run.",
        gate: "free",
      },
      { ids: ["palette"], keys: "Ctrl+K", action: "Command palette", what: "Search any market or run any command of the desk. Cmd+K on macOS. The one key that works while you type in a field.", gate: "free" },
      { ids: ["hotkey_help"], keys: "?", action: "Hotkey list", what: "Shows or hides the list of hotkeys as they are bound now. `?` is Shift with the slash key.", gate: "always" },
      { ids: ["open_setup"], keys: "Ctrl+,", action: "Setup", what: "Opens Setup.", gate: "free" },
      { ids: ["tab_radar"], keys: "", action: "Edge Radar page", what: "The classic page Edge Radar (a Labs module).", gate: "free" },
      { ids: ["tab_pairs"], keys: "", action: "Pairs / Spread page", what: "The classic page Pairs / Spread (a Labs module).", gate: "free" },
      { ids: ["tab_smart"], keys: "", action: "Smart Maker & Ladder page", what: "The classic page Smart Maker & Ladder.", gate: "free" },
      { ids: ["tab_guard"], keys: "", action: "HIP-3 Guard page", what: "The classic page HIP-3 Guard.", gate: "free" },
    ],
  },
];
