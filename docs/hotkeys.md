# Hotkeys

Every key below is a default: Setup -> Hotkeys lists all 82 actions and rebinds any of them
(press `Record`, then the combination; Backspace clears it). A combination already used by another
action is shown on both rows and is not saved until you choose `Replace`; combinations the browser
or the system keeps (Ctrl+W, Ctrl+T, Alt+F4, F5 ...) are refused; an action that sends an order
cannot sit on a bare letter. Bindings are kept by the desk in `kerf-prefs.json` and shared by
every window. Keys are matched by their position on the keyboard (the physical key, `KeyboardEvent.code`),
so they work the same on an EN and a RU layout, on a Greek or AZERTY one, with CapsLock on and after the
layout was switched in the middle of a chord. A key pressed with AltGr (Windows reports it as `Ctrl + Alt`
and a German layout types `@` with `AltGr + Q`) is not a hotkey and is not recorded as one.

No key fires while you type in a field or while a dialog is open, with two exceptions: `Ctrl + K`
toggles the palette, and `Ctrl + Shift + X` (Cancel all) works behind a dialog or a menu too (so does
`Alt + V`, Share mode, because Setup shows addresses). Cancel
all never fires while you type in a field, though: click outside the field first, or use the Cancel
all button of the top bar, which is always there. (Before 1.1.3 Cancel all was `Shift + C`, a
combination that is also a capital letter typed in a field.)

Since 1.1.4 no key that trades sits on a bare key or on a single `Shift` by default. Since 1.2.0 none sits
on `Alt + Shift` either, and none on a digit: on Windows `Alt + Shift` switches the keyboard layout and `Alt`
alone focuses the window menu, so pressing a trading key flipped the layout of the person pressing it (and
`Alt + Shift + 1`, a close at market, sat one stray `Shift` from `Alt + 1`, the workspace). The passive keys
(Smart Maker, joins, Cancel Last, Move Stop to Breakeven, Chase Exit, the quick closes) are
`Ctrl + Alt + letter` combinations; the market orders, Flatten all and Cancel all are `Ctrl + Shift + letter`
ones. Close 25% / 50% / 75% / 100% and Reverse Position have no default key (bind one in Setup -> Hotkeys):
every digit chord has a navigation neighbour one modifier away, and `Ctrl + Alt + X` would sit next to Cancel
all. A saved key that is still an old default of its own action (`Shift + B` of 1.1.3, `Alt + Shift + B` of
1.1.4, for the Smart Maker buy) is read once as the new default and saved that way; a key you chose yourself,
an `Alt + Shift` chord included, is kept as it is, and Setup -> Hotkeys shows an amber note on such a row.

| Key | Action |
| --- | --- |
| `Ctrl + K` (`Cmd + K`) | The command palette: any market, timeframe, workspace, chart layer, order action or setting, by fuzzy search |
| `Ctrl + Shift + X` | Cancel all orders and pause your bots, if any are connected (every engine stops quoting; positions and their exchange stops stay). Never fires while you type in a field |
| `Esc` | Close the open menu or dialog, cancel a drawing in progress, clear the selection. It no longer cancels orders: `Cancel orders on this market` has no default key (bind one in Setup -> Hotkeys) |
| `?` | Show / hide the hotkeys as they are bound now |
| `Ctrl + ,` | Setup |

Chart and navigation, always on:

| Key | Action |
| --- | --- |
| `1` .. `7` | Timeframe 1m, 5m, 15m, 30m, 1h, 4h, 1d of the main chart |
| `Alt + R` | Reset the chart under the pointer: Auto scale, default bar width, newest bar at the right |
| `Alt + S` / `Alt + F` | Auto-scale / Fit |
| `Alt + C` | Crosshair on and off |
| `M` | Magnet on and off (it was `Alt + M`): the crosshair, new drawings and a dragged order line snap to a candle's open, high, low and close; `Ctrl` held while drawing or dragging turns it over for that gesture |
| `L` | Auto Key Levels: the previous day's high and low, the Asia, London and New York ranges, and POC / VAH / VAL of the visible range |
| `Alt + Y` | Crosshair Sync: with two or four charts on screen, the vertical line of the crosshair follows the pointer on the other charts too |
| `Alt + B` / `Alt + H` | The R:R box tool / a horizontal line |
| `Alt + 1` .. `Alt + 9` | The saved workspace of that number; with none saved, `Alt + 1` .. `Alt + 4` are Edge Radar, Pairs / Spread, Smart Maker & Ladder, HIP-3 Guard as before |
| `Alt + A` | Results |
| `Alt + L` | The layouts menu |
| `Alt + P` | Pop out the main chart in a window of its own |
| `Alt + V` | Share mode on and off: hides addresses, account names, paths and, by default, balances, P&L and sizes on the screen (see [Share mode](features.md#share-mode)). Sends nothing; heard behind a dialog and in a pop-out |
| `F2` / `F3` / `F4` / `F8` | The desk's modes: Trading (chart, book, order, the strip of positions, orders and executions), Review (Results, Costs, Journal, Replay), Automation (Rules, Strategies, AI assistant, Basket), Bots (the bots connected to the desk: worlds, limits, checklist to Live, costs, journal; F5 to F7 belong to the browser). On the Classic layout a mode key brings the new desk back |
| `F9` | Focus mode: the chart, the book and the ticket take the whole window; again, or Esc: back. The top bar with Cancel all and Flatten all stays |
| `Alt + M` | The markets, as a panel that slides over the grid: every market with its price and its change over 24 h, the search, the classes, your favourites under the star. A press on a market opens it; the same key, or Esc: away |
| `Alt + X` / `Alt + W` / `Alt + T` / `Alt + U` / `Alt + N` | Panels that slide over the grid: X-Ray, Whale Dossier, Top traders, Perp Pulse, News (a Labs module). The same key, or Esc: away |
| `Ctrl + Alt + 1` .. `Ctrl + Alt + 9` | Switch to the saved account of that number (the core refuses while engines run, and the toast says so) |
| `Ctrl + Alt + I` | Reject the oldest agent proposal that waits for you. Always on: it sends nothing |

With Execution hotkeys switched on in Setup (they are off by default). The keys that place an order with the
order entry's size place it on the order entry's market: what goes out is what its button says, also while the
desk shows another market (the order entry says so then). The other keys act on the market on the desk.

In a pop-out window the keys that enter go only while the order entry is on the market that window shows; on
another one nothing is sent and the window says which market the order entry is on. The keys that cancel, close,
reverse or move a stop act on the market the window shows, whatever the order entry is on; Flatten all is of the
whole account everywhere.

One press is one entry: a key held down sends one order, and the same key pressed again within 0.4 s of the
answer sends nothing, also when the market has changed in between. `Allow repeat clicks` in Setup -> Risk & Execution
gives every press its order; a held key stays one press.

| Key | Action |
| --- | --- |
| `Ctrl + Alt + B` / `Ctrl + Alt + S` | Smart Maker buy / sell at the best bid / ask, with the Smart Maker form's size |
| `Ctrl + Shift + B` / `Ctrl + Shift + S` | Buy / sell at market: an IOC through the touch, capped at 50 bps of slippage |
| `Ctrl + Alt + J` / `Ctrl + Alt + K` | Join the best bid / the best ask with a resting limit order (needs 1-click trading armed). With Reduce only on in the order entry it is reduce-only, as a click in the book is; the exchange stop of the order entry does not go with it, and the notice says so |
| `Ctrl + Alt + Z` | Cancel the last order placed on the current market (a task's order stops that task; exchange stops are never taken) |
| `Ctrl + Shift + M` | Take now: the working Smart Maker order on the current market takes what is left at market. The task stays the same task, so its exchange stop and take-profit stay |
| `Ctrl + Alt + E` | Move the stop to breakeven |
| no default key | Reverse the position (asks first unless 1-click trading is unlocked); bind a key in Setup -> Hotkeys |
| no default key | Close 25% / 75% / 100% of the position at market, and 50% as a maker (reduce-only); bind a key in Setup -> Hotkeys |
| `Ctrl + Alt + A` / `Ctrl + Alt + D` | Quick Close 25% / 50%: what the `25%` and `50%` quick buttons of a position do. By default a Chase Exit of that share (passive, reduce-only, never at market); a market reduce-only close when the `Chart's 25% / 50% buttons` switch in the `More` popover of a position's row is flipped |
| `Ctrl + Alt + Q` | Chase Exit: close the position passively, reduce-only, never at market |
| `Ctrl + Alt + O` | Confirm the oldest agent proposal that waits for you (a size above the double-confirm limit needs the key twice within 3 seconds). Follows the Execution hotkeys switch like every key that sends an order; typing in a field never confirms. Heard on the desk page, not in a pop-out |
| `Ctrl + Shift + F` | Flatten all: opens the same two-step confirmation its button does. With `Instant Flatten (no confirm)` switched on in Setup -> Risk & Execution (off by default) the key flattens at once, without the dialog |

A blocked key says why in a toast (no market, stale data, no size in the form, no position).
`Cancel orders on this market` (cancels KERF's working orders on the current market; exchange stops
stay) has no default key any more: `Esc` only closes menus, cancels a drawing and clears the
selection. Arming 1-click, halving and doubling the form's size, locking the price-to-bar ratio and
the four classic pages have actions without a default key.
