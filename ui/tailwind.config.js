/** @type {import('tailwindcss').Config} */
// KERF design system (v1.2.1).
//
// Depth, three levels:
// * `canvas` (#05070A) shows through the 6 px gaps between cards;
// * `panel` (#0B0F15) is a card: a readable border (`line`), a light header (ink-800);
// * `elevated` (#131A26) is what stands over a card or inside it as a block of its own: popovers, menus, dialogs,
//   the cards of Setup. A field is an `input` (#070A0F): a step darker than its card, with the stronger border
//   (`line-strong`) and an accent ring while it (or anything inside it) has the focus.
//
// Text, three levels (all of them pass WCAG AA, 4.5:1, on every surface up to ink-700):
// * `fg` / `fg-strong`: numbers, prices, active tabs, the main value of a row;
// * `fg-dim`: the names of fields, descriptions;
// * `fg-faint`: secondary hints, units, the words of a separator. Never the only place something is said.
//   (#64748B itself is 4.0:1 on a card: it is `ink-500`, for separators, glyphs and disabled ink, not for text.)
//
// Meaning, one palette:
// * `bid` emerald: buy / long / profit / bids / funding received;
// * `ask` coral red: sell / short / loss / danger / asks / FLATTEN ALL;
// * `amber`: warning / paused / high RTT / view-only;
// * `accent` sky: information, the active selection of a navigation (tab underline, selected row), focus;
// * the KERF lime marks the logo, the one primary action of a screen that has no side, and a switch that is ON.
//   The order ticket's action is never lime: it is the solid colour of its side (`btn-buy` / `btn-sell`).
// * every other control (segments, presets, filters) is graphite and white.
export default {
  content: ["./index.html", "./src/**/*.{ts,tsx}"],
  theme: {
    extend: {
      colors: {
        ink: {
          950: "#05070a", // canvas
          900: "#080b10", // insets inside a card
          850: "#0b0f15", // card surface
          800: "#0f151f", // card header, hover
          750: "#141c28",
          700: "#1e293b", // active segment, strong hover
          600: "#334155", // strong border
          500: "#64748b", // separators, glyphs, disabled ink: not for text (4.0:1 on a card)
        },
        // the three surfaces by name, and the field
        canvas: "#05070a",
        panel: "#0b0f15",
        elevated: "#131a26",
        input: "#070a0f",
        line: { DEFAULT: "#1e2836", strong: "#2c394c" },
        fg: { DEFAULT: "#f1f5f9", strong: "#ffffff", dim: "#b6c2d1", faint: "#8391a6" },
        bid: "#10b981",
        // `soft`: red text on a red tint over an elevated surface, where the palette's own red reads at 4.2:1 (AA asks 4.5:1)
        ask: { DEFAULT: "#ef4444", soft: "#f87171" },
        // the solid fills of the ticket's action: dark ink on emerald (7.6:1), white on the deeper red (4.6:1)
        buy: { DEFAULT: "#10b981", hover: "#34d399", press: "#0ea371", ink: "#03130c" },
        sell: { DEFAULT: "#d63a3a", hover: "#c93232", press: "#b82c2c", ink: "#ffffff" },
        lime: "#b8ff2c",
        amber: "#f5b544",
        accent: { DEFAULT: "#38bdf8", soft: "#0e2a3a" },
        // informational, never an accent
        sky: "#8fa3ba",
        // the four colours of a panel link chip: a tag that says which panels follow one market, never a status
        link: { blue: "#60a5fa", lime: "#b8ff2c", amber: "#f5b544", violet: "#a78bfa" },
      },
      fontFamily: {
        // data: prices, sizes, bps, timers, tickers, PnL, the book and the log
        mono: ['"JetBrains Mono"', '"IBM Plex Mono"', '"Cascadia Mono"', "Consolas", "ui-monospace", "monospace"],
        // everything else: system UI stack only — no web fonts, no CDN
        sans: ["Inter", '"Segoe UI"', "system-ui", "-apple-system", "sans-serif"],
      },
      fontSize: { "2xs": ["10px", "14px"], xs: ["11px", "16px"], sm: ["12px", "18px"] },
      borderRadius: { card: "6px", ctl: "4px" },
      transitionDuration: { fast: "120ms" },
    },
  },
  plugins: [],
};
