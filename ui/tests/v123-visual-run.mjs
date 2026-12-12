// The command line of the visual gate (not a test): capture the gate's pictures from a built sandbox, compare two captures, accept the current
// build as the baselines.
//
//   node tests/v123-visual-run.mjs capture --out <dir> [--sandbox <built sandbox dir>] [--only <regex on the tour id>] [--workers 2]
//        writes <dir>/shots/*.png and <dir>/raw/gate.json (the scenes with the layout checks' findings). Without --sandbox the source as it stands is built.
//   node tests/v123-visual-run.mjs compare <dir A> <dir B> [--tolerance 0] [--diff <dir>]
//        compares the pictures of two captures by name; prints one line per scene that differs (differing pixels, largest channel delta, where).
//   node tests/v123-visual-run.mjs accept [--repeat 2] [--only <regex>]       (npm run visual:accept)
//        captures the current build `repeat` times, refuses a scene whose pictures differ between the captures (by name), and writes the baselines
//        (tests/visual-baseline, or KERF_VISUAL_BASELINE).

import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { comparePictures, decodePng, diffPicture, encodePng } from "./v123-png.mjs";
import { TOLERANCE, baselineDir, buildSandboxHere, captureGate, picturesIn } from "./v123-visual-lib.mjs";

const args = process.argv.slice(2);
const command = args[0];
const flag = (name, fallback) => {
  const at = args.indexOf(`--${name}`);
  return at >= 0 && args[at + 1] && !args[at + 1].startsWith("--") ? args[at + 1] : fallback;
};
const positional = args.slice(1).filter((a, i, all) => !a.startsWith("--") && !(i > 0 && all[i - 1].startsWith("--")));
const only = flag("only", "") ? new RegExp(flag("only", ""), "i") : null;

/** Compares the pictures of two folders by name. Returns { rows, onlyA, onlyB, same }. */
export function compareFolders(dirA, dirB, { tolerance = 0, diffDir = null } = {}) {
  const a = new Set(picturesIn(dirA));
  const b = new Set(picturesIn(dirB));
  const rows = [];
  let same = 0;
  for (const name of [...a].sort()) {
    if (!b.has(name)) continue;
    if (only && !only.test(name)) continue;
    const one = decodePng(readFileSync(path.join(dirA, name)));
    const two = decodePng(readFileSync(path.join(dirB, name)));
    const result = comparePictures(one, two, { tolerance });
    if (result.same) {
      same += 1;
      continue;
    }
    rows.push({ name, differing: result.differing, ratio: result.ratio, maxDelta: result.maxDelta, box: result.box, sizeDiffers: result.sizeDiffers });
    if (diffDir) {
      mkdirSync(diffDir, { recursive: true });
      if (!result.sizeDiffers) writeFileSync(path.join(diffDir, name.replace(/\.png$/, ".diff.png")), encodePng(diffPicture(one, result)));
    }
  }
  return { rows, same, onlyA: [...a].filter((n) => !b.has(n)), onlyB: [...b].filter((n) => !a.has(n)) };
}

async function main() {
  if (command === "capture") {
    const out = path.resolve(flag("out", path.join(os.tmpdir(), "kerf-visual-capture")));
    const given = flag("sandbox", "");
    const sandboxDir = given ? path.resolve(given) : buildSandboxHere();
    const started = Date.now();
    const scenes = await captureGate({ sandboxDir, out, workers: Number(flag("workers", "2")), only, log: console.log });
    mkdirSync(path.join(out, "raw"), { recursive: true });
    writeFileSync(path.join(out, "raw", "gate.json"), JSON.stringify({ at: new Date().toISOString(), seconds: Math.round((Date.now() - started) / 1000), asked: scenes.asked, scenes }, null, 1));
    const missing = scenes.filter((s) => !s.file && !s.unreachable && !s.skipped);
    console.log(`${scenes.length} scenes, ${scenes.filter((s) => s.file).length} pictures, ${scenes.filter((s) => s.unreachable).length} unreachable, ${missing.length} without a picture, in ${Math.round((Date.now() - started) / 1000)} s -> ${out}`);
    if (!given) rmSync(sandboxDir, { recursive: true, force: true });
  } else if (command === "compare") {
    const [one, two] = positional;
    if (!one || !two) throw new Error("compare <dir A> <dir B>");
    const result = compareFolders(path.join(path.resolve(one), "shots"), path.join(path.resolve(two), "shots"), { tolerance: Number(flag("tolerance", "0")), diffDir: flag("diff", "") ? path.resolve(flag("diff", "")) : null });
    for (const row of result.rows) console.log(`${row.name}: ${row.sizeDiffers ? "size differs" : `${row.differing} px (${(row.ratio * 100).toFixed(4)} %), max delta ${row.maxDelta}, box ${JSON.stringify(row.box)}`}`);
    for (const name of result.onlyA) console.log(`only in A: ${name}`);
    for (const name of result.onlyB) console.log(`only in B: ${name}`);
    console.log(`${result.same} scenes identical, ${result.rows.length} differ, ${result.onlyA.length} only in A, ${result.onlyB.length} only in B`);
    if (result.rows.length > 0 || result.onlyA.length > 0 || result.onlyB.length > 0) process.exitCode = 1;
  } else if (command === "accept") {
    const repeat = Number(flag("repeat", "2"));
    const sandboxDir = buildSandboxHere();
    const base = path.join(os.tmpdir(), `kerf-visual-accept-${process.pid}`);
    try {
      const captures = [];
      for (let i = 0; i < repeat; i += 1) {
        const out = path.join(base, `run${i + 1}`);
        console.log(`capture ${i + 1} of ${repeat}`);
        const scenes = await captureGate({ sandboxDir, out, workers: Number(flag("workers", "2")), only, log: () => {} });
        captures.push({ out, scenes });
      }
      // a scene whose pictures differ between two captures of one build cannot be a baseline: named and refused
      const flaky = [];
      for (const scene of captures[0].scenes) {
        if (!scene.file) continue;
        for (let i = 1; i < captures.length; i += 1) {
          const other = path.join(captures[i].out, "shots", scene.file);
          const result = comparePictures(decodePng(readFileSync(path.join(captures[0].out, "shots", scene.file))), decodePng(readFileSync(other)), { tolerance: TOLERANCE.channel });
          if (result.sizeDiffers || result.ratio > TOLERANCE.ratio) {
            flaky.push(`${scene.file}: ${result.sizeDiffers ? "size differs" : `${result.differing} px differ between capture 1 and ${i + 1}, max delta ${result.maxDelta}, box ${JSON.stringify(result.box)}`}`);
            break;
          }
        }
      }
      const unreachable = captures[0].scenes.filter((s) => s.unreachable).map((s) => `${s.id} at ${s.size.join("x")}@${s.dpr}: ${s.unreachable}`);
      if (flaky.length > 0 || unreachable.length > 0) {
        for (const line of flaky) console.error(`FLAKY ${line}`);
        for (const line of unreachable) console.error(`UNREACHABLE ${line}`);
        throw new Error(`${flaky.length} flaky and ${unreachable.length} unreachable scene(s): no baseline written`);
      }
      const dir = baselineDir();
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(dir, { recursive: true });
      let written = 0;
      for (const scene of captures[0].scenes) {
        if (!scene.file) continue;
        copyFileSync(path.join(captures[0].out, "shots", scene.file), path.join(dir, scene.file));
        written += 1;
      }
      console.log(`${written} baselines written to ${dir}`);
    } finally {
      rmSync(sandboxDir, { recursive: true, force: true });
      rmSync(base, { recursive: true, force: true });
    }
  } else {
    console.log("usage: node tests/v123-visual-run.mjs capture|compare|accept (see the head of this file)");
    process.exitCode = 2;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message ?? error);
    process.exit(1);
  });
}
