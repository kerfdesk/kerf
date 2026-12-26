/** @type {import('tailwindcss').Config} */
// The look of the site. The colours are names here and numbers in src/tokens.css: the page's own under :root, and the same names turned over inside `.on-ink`
// (the band with the fees, a piece of code, the end of every page).
//
// Colour: the page is graphite, the band and the ground behind the program are ink. Lime is the line of the cut, the first button and KERF's own figures, on
// a screen no more than a twentieth of it; what is written on lime is ink. Green and red are the program's own, and the page has them only in the two lines of
// code before and after. Letters: Geologica 700 with cut ends for headings, large figures and the name; Inter for the rest; monospace for code only.
const v = (name) => `rgb(var(--${name}) / <alpha-value>)`;
const FALLBACK = ['"Inter Fallback"', "system-ui", "-apple-system", '"Segoe UI"', "sans-serif"];

export default {
  content: ["./index.html", "./404.html", "./docs/index.html", "./check/index.html", "./bots/index.html", "./features/index.html", "./src/**/*.{ts,tsx}"],
  theme: {
    extend: {
      colors: {
        ink: {
          950: v("page"),
          900: v("field"), // a field, a band inside a card
          850: v("card"),
          800: v("hover"), // a row or a button under the pointer
          700: v("chosen"), // the chosen part of a switch
          600: v("frame"), // the frame of a button
        },
        well: "rgb(11 13 15 / <alpha-value>)", // the ground of a picture of the desk while it loads: the desk's own, in any light
        line: v("line"),
        edge: v("edge"),
        fg: { DEFAULT: v("fg"), strong: v("fg"), dim: v("dim"), faint: v("faint") },
        lime: { DEFAULT: v("lime"), text: v("lime-text") },
        code: v("code"),
        tile: v("tile"),
        mark: "rgb(184 255 44 / <alpha-value>)", // the mark is lime on paper too
        plane: v("plane"),
        del: { DEFAULT: v("del"), text: v("del-text") },
        ins: { DEFAULT: v("ins"), text: v("ins-text") },
        bar: { DEFAULT: v("bar"), maker: v("bar-maker") },
      },
      borderColor: { DEFAULT: v("line") },
      fontFamily: {
        cut: ["Geologica", '"Geologica Fallback"', ...FALLBACK],
        mono: ['"JetBrains Mono"', '"Cascadia Mono"', "Consolas", "ui-monospace", "Menlo", "monospace"],
        sans: ["Inter", ...FALLBACK],
      },
      fontSize: { "2xs": ["12px", "16px"], xs: ["13px", "18px"], sm: ["14px", "20px"] },
      borderRadius: { card: "12px", ctl: "9px" },
      transitionDuration: { fast: "120ms" },
      maxWidth: { page: "1360px" },
    },
  },
  plugins: [],
};
