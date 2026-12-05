// `npm run build` ends without a warning: the desk's own code is one file and vite.config.ts says how big it may be. The build goes to a folder
// of its own (never dist/, which the engine embeds). When the file outgrows the limit this fails with the sizes, and the limit is raised on
// purpose (with a line in vite.config.ts on what grew), not by accident.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("the desk builds with no chunk-size warning, and the main file keeps a margin under the limit", () => {
  const out = mkdtempSync(path.join(os.tmpdir(), "kerf-build-size-"));
  try {
    const built = spawnSync(process.execPath, [path.join(UI, "node_modules/vite/bin/vite.js"), "build", "--outDir", out, "--emptyOutDir"], { cwd: UI, encoding: "utf8" });
    const said = `${built.stdout}\n${built.stderr}`;
    assert.equal(built.status, 0, said);
    assert.doesNotMatch(said, /Some chunks are larger than/, said);
    const files = readdirSync(path.join(out, "assets")).filter((name) => name.endsWith(".js"));
    const sizes = Object.fromEntries(files.map((name) => [name, statSync(path.join(out, "assets", name)).size]));
    const main = files.find((name) => name.startsWith("index-"));
    assert.ok(main, `the desk's own file: ${files.join(", ")}`);
    const limit = Number(/chunkSizeWarningLimit:\s*(\d+)/.exec(readFileSync(path.join(UI, "vite.config.ts"), "utf8"))?.[1]);
    assert.ok(limit > 0, "the limit is in vite.config.ts");
    // the warning counts kilobytes of 1000 bytes; a margin of 3% is what the next small change may spend
    assert.ok(sizes[main] <= limit * 1000 * 0.97, `${main} is ${(sizes[main] / 1000).toFixed(0)} kB of the ${limit} kB limit: raise it with a note on what grew (vite.config.ts)`);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});
