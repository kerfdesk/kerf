/** @type {import('tailwindcss').Config} */
// /demo renders the terminal's interface, so it is built with the terminal's own Tailwind config
// (ui/tailwind.config.js). Only the list of files to scan differs: the terminal's sources and
// this site's sandbox frame.
import terminal from "../ui/tailwind.config.js";

export default {
  ...terminal,
  content: ["./demo/index.html", "./src/demo/**/*.{ts,tsx}", "../ui/src/**/*.{ts,tsx}"],
};
