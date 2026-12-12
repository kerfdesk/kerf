// The build of the Select lab (tests/v123-select.test.mjs): the lab page and the desk's own stylesheet, so the primitive is drawn as it is in the desk.
import path from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
export default defineConfig({
  root: UI,
  plugins: [react()],
  build: { sourcemap: false, assetsInlineLimit: (file) => (file.endsWith(".woff2") ? false : undefined), rollupOptions: { input: path.join(UI, "tests/fixtures/select-lab/lab.html") } },
});
