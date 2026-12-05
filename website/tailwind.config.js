/** @type {import('tailwindcss').Config} */
// The KERF design system, the same tokens as the terminal (ui/tailwind.config.js).
//
// Depth: the canvas (#05070A) shows between cards; a card is a surface (#0B0F15) with a readable
// border (#1B2330) and a light header (#0F151F); fields and insets sit a step darker.
//
// Colour discipline on this page:
// * the KERF lime marks the logo and the primary download buttons, nothing else;
// * emerald / red carry market meaning only: here, the calculator's savings numbers;
// * every other control (tabs, segments, presets) is graphite and white.
export default {
  content: ["./index.html", "./docs/index.html", "./src/**/*.{ts,tsx}"],
  theme: {
    extend: {
      colors: {
        ink: {
          950: "#05070a", // canvas
          900: "#080b10", // fields and insets inside a card
          850: "#0b0f15", // card surface
          800: "#0f151f", // card header, hover
          750: "#141c28",
          700: "#1e293b", // active segment, strong hover
          600: "#334155", // strong border
        },
        line: "#1b2330",
        fg: { DEFAULT: "#f1f5f9", strong: "#f8fafc", dim: "#b6c2d1", faint: "#94a3b8" },
        bid: "#10b981",
        ask: "#ef4444",
        lime: "#b8ff2c",
        amber: "#f5b544",
        sky: "#8fa3ba",
      },
      fontFamily: {
        // data: numbers, metrics, file paths, code. System fonts only, nothing is downloaded.
        mono: ['"JetBrains Mono"', '"IBM Plex Mono"', '"Cascadia Mono"', "Consolas", "ui-monospace", "Menlo", "monospace"],
        sans: ["Inter", '"Segoe UI"', "system-ui", "-apple-system", "sans-serif"],
      },
      fontSize: { "2xs": ["10px", "14px"], xs: ["11px", "16px"], sm: ["12px", "18px"] },
      borderRadius: { card: "6px", ctl: "4px" },
      transitionDuration: { fast: "120ms" },
      maxWidth: { page: "1280px" },
    },
  },
  plugins: [],
};
