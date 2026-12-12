// The build of the action lab (tests/v123-action-once.test.mjs): the lab page and the desk's own stylesheet, so the buttons are drawn as they are in the desk.
import path from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
export default defineConfig({
  root: UI,
  plugins: [react()],
  build: { sourcemap: false, assetsInlineLimit: (file) => (file.endsWith(".woff2") ? false : undefined), rollupOptions: { input: path.join(UI, "tests/fixtures/action-lab/lab.html") } },
});
