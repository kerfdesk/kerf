import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// `npm run build:sandbox`: the desk on its simulated core (src/demo), built into dist-sandbox/ for
// the layout and error-boundary tests. It is not part of `npm run build`: dist/, which the engine
// embeds, never carries the simulator.
export default defineConfig({
  plugins: [react()],
  build: {
    outDir: "dist-sandbox",
    emptyOutDir: true,
    sourcemap: false,
    // the desk and its simulated core (src/demo, with the script engine as text) in one file: 2478 kB, about 9% of room
    chunkSizeWarningLimit: 2700,
    rollupOptions: { input: "sandbox.html" },
  },
});
