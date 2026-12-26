# KERF themes (`kerf-theme.toml`)

The look of the desk is a text file next to `kerf.toml`. Setup -> Workspace -> Theme lists the default look and eight starter
palettes; a click writes one to the file. The desk looks at the file about once a second, and a saved change repaints every window
of the desk, charts included, with no restart; on Linux and macOS `kill -HUP <pid>` looks at it at once. Every key is optional: a
missing key keeps the default look.

The file is untrusted input. The core reads it as TOML (at most 64 KiB, UTF-8, a regular file), validates every value against the
bounds below and sends the page only what passed. A value that is wrong is left out and listed with its line number in the
Theme section; the other values still apply. A file that is not TOML at all leaves the last good look. Nothing in it is CSS text.

| Section | Keys | Rule |
| --- | --- | --- |
| top level | `name`, `author` | text, at most 60 characters, control and format characters removed |
| `[colors]` | a token name `[a-z][a-z0-9-]{0,39}` to a colour | `#rgb`, `#rrggbb` or `#rrggbbaa` in quotes; at most 128 names; the page's tokens are listed in `ui/src/theme/tokens.css`, and a name it does not know is reported |
| `[colors]`, new in 1.3 | `bar` (the bar of the desk and its status line), `frame` and `frame-focus` (the frame of a panel, and of the one in focus), `ctl` (the surface of a button) | a file that leaves them out gets them from its own `panel`, `elevated`, `line-strong` and `ink-750` |
| `[chart]` | the chart's colour names (`up`, `down`, `grid`, ...) | as `[colors]` |
| `[fonts.numbers]`, `[fonts.labels]`, `[fonts.headings]` | `family`, `size_px`, `weight` | `family`: a list of one to four names (letters, digits, spaces, hyphens; `monospace`, `sans-serif` and `system-ui` allowed): `Inter` and `JetBrains Mono`, which the desk ships, or fonts installed on the computer; `size_px` 9 to 20 (the page keeps it within 80 % to 125 % of the desk's own); `weight` one of 300, 400, 500, 600, 700, 800 |
| `[shape]` | `radius_card_px`, `radius_control_px`, `gap_px` | 0 to 16 |
| `[borders]` | `width_px`, `color`, `gradient` | width 0 to 3; `gradient` is exactly two colours |
| `[panels]` | `opacity` | 0.5 to 1: the share of a panel's colour that is kept, so the picture behind it shows through; 1 (or no key) is an opaque panel. Below 1 it is applied after the frame-rate check below |
| `[background]` | `image`, `dim`, `blur_px` | `image`: a plain file name in the config folder, `.png`, `.jpg`, `.jpeg` or `.webp`, 1 byte to 8 MiB, with the first bytes of its kind; `dim` 0 to 0.95; `blur_px` 0 to 24: the blur of the picture behind the panels, which needs `image` and a `panels.opacity` below 1 (otherwise there is nothing to see through, and the Theme section says so); a gradient border needs an opaque panel, so with `borders.gradient` neither is drawn. Applied after the frame-rate check below |
| `[effects]` | `animations`, `price_flash` | true or false; a missing key is on |

Panel opacity and blur are off unless the file sets them, and they cost frames: a translucent panel with a blur behind it is blurred again on
every frame the panel repaints, and a panel that holds a live chart repaints all the time. So the desk checks itself. When a theme that asks for them
arrives, the desk draws the panels opaque for a second and counts frames, puts the effects on, lets the browser settle for a second and counts for
three. If it then runs under 40 frames a second where it ran at 40 or more a moment before (or lost more than a third of a rate that was already under
40), it switches the effects off itself, says so in a line under Setup -> Workspace -> Theme and in one line of the page's log (kept in a bug
report), and leaves them off until the theme file changes (a saved file is a new theme to check). The check runs in each window of the desk, and only
while the window is visible. The first second of a theme with effects is therefore drawn without them.

Contrast is the person's to choose, with two guards. A theme that would leave text, or the focus ring (`focus`), under 3:1 on
the main surfaces, or buy and sell colours that look alike, or a primary colour (`lime`: Connect wallet, the logo, a switch that
is on) that looks like its sell or buy colour, is applied and the card names the pair. If it would leave the words of Cancel all
or Flatten all under 4.5:1 those two buttons keep the desk's own colours.

## A theme an agent proposes

An AI agent connected over MCP can propose a theme (`propose_theme`) and a layout (`propose_layout`). It is the rule of the whole desk:
an agent proposes, a person decides. Nothing about the look changes until you apply it.

- The two tools are offered only when MCP is on, Read-only is off, and the switch `May propose themes and layouts` (Setup -> Feeds & MCP,
  Agent proposals; on unless you switch it off) is on. Turning that switch off leaves the agent's order proposals alone.
- The theme an agent sends has the structure of the file above and is checked, at the call, exactly as a theme you save from Setup is: the
  same validator, the same words. If anything in it would be refused there it is refused here and no proposal is made; so is a key the
  desk does not know (a file leaves it out with a warning, a proposal is refused so the agent is told what it got wrong), a theme over
  64 KiB, text with `<` or `>` in a name, an author or a reason, and a `[background] image` that is a URL, a path, a folder or a
  file that is not an image in the config folder. An agent cannot make the desk fetch an address or read a file outside the config folder.
- A proposal waits like an order's (5 to 300 seconds, 45 by default) and is cancelled by Pause bots, Cancel all and Flatten all. It is
  not an order: it never counts toward the dollar limits or the Agent Scorecard; it does count toward the number of proposals that may
  wait, and an agent has one theme waiting at a time.
- On the desk the notice shows the name and the colours that tell most about the theme, what the page will not use of it, and three
  buttons. `Preview` puts it on this page only, with a bar that says whose theme it is, with `Apply` and `Discard`; nothing is saved, it
  ends by itself after a minute (or when the proposal runs out) and a picture the theme names is shown only after `Apply`. `Apply`
  writes it as `kerf-theme.toml` by the same save Setup uses: the file you had is kept as `kerf-theme.toml.bak` and every window repaints.
  `Reject` changes nothing. Auto-confirm never applies one.
- `Undo` (on the line that says it was applied, and on the AI assistant page of Automation) puts the earlier theme back in one click: the file and its
  `.bak` change places. It works only while the file is still exactly the one the proposal wrote; a theme you changed since is yours.
- The Execution log and the audit file say who proposed it and who applied it. The agent reads what became of it with `get_proposals`
  (`pending`, `applied`, `rejected`, `expired`, `cancelled`, or `refused` with the reason).

A layout is proposed the same way and is applied as a NEW saved layout, named after the agent and the title it gave, never over one of
yours; you switch to it when you choose. The wire is in [api-spec.md](api-spec.md), 3.32.

`examples/themes/` holds the eight starter palettes as files (KERF Night is KERF's own dark one; KERF Light is the light one: on a light page the browser's own parts, scroll bars and lists, turn light too). `Back to default` renames the file to `kerf-theme.toml.bak`; so does
a new palette over an old file. The routes are in [api-spec.md](api-spec.md), section 9. The short description is under
[Themes](features.md#themes) in the features.
