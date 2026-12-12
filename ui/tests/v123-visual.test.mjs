// The visual gate. The desk's screens (the four workspaces at four sizes and three pixel ratios, every bottom tab, Setup, the main dialogs and menus,
// the chart dock, the states that carry known defects) are walked on the simulated core in headless Chrome with the clock pinned, and two layers run on
// what the walk saw:
//
//   1. automatic checks, always: nothing overflows, no text is cut, nothing overlaps, CANCEL ALL and FLATTEN ALL are inside the window and uncovered, no
//      console or page error, no panel that tripped its boundary, no dialog that keeps the keyboard to itself badly (the audit's checks, tests/v123-audit-lib.mjs).
//      The defects the UI audit found (ui-audit.md) are listed by name in KNOWN below: they do not fail the gate until they are fixed, and then the gate fails
//      until the entry is removed, so the list can only shrink.
//   2. pixel comparison, where baselines exist: each scene's picture against tests/visual-baseline/<scene>.png (per channel at most TOLERANCE.channel, at most
//      TOLERANCE.ratio of the pixels over it). The baselines are not committed (font rendering differs from machine to machine); without them this layer is
//      skipped with one line. `npm run visual:accept` writes them from the build as it stands, after two captures that agree; KERF_VISUAL_BASELINE points the
//      folder elsewhere. A failure writes <name>.actual.png and <name>.diff.png (differing pixels red) under <baselines>/_failures/.
//
// KERF_VISUAL_SANDBOX names a built sandbox to use instead of building the source as it stands (the zero-change proof of the design tokens compares two builds).

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { skip } from "./desk-page.mjs";
import { comparePictures, decodePng, diffPicture, encodePng } from "./v123-png.mjs";
import { KNOWN, TOLERANCE, baselineDir, buildSandboxHere, captureGate, classify, jobKey, picturesIn, sceneJobKey, staleKnown } from "./v123-visual-lib.mjs";

test("the visual gate: the audit's checks on every screen, and the pictures against the baselines where there are any", { skip, timeout: 1_200_000 }, async (t) => {
  const given = process.env.KERF_VISUAL_SANDBOX ? path.resolve(process.env.KERF_VISUAL_SANDBOX) : null;
  const sandboxDir = given ?? buildSandboxHere();
  const out = mkdtempSync(path.join(os.tmpdir(), "kerf-visual-gate-"));
  t.after(() => {
    if (!given) rmSync(sandboxDir, { recursive: true, force: true });
    rmSync(out, { recursive: true, force: true });
  });
  const started = Date.now();
  const scenes = await captureGate({ sandboxDir, out, workers: 2 });
  // A screen that fails is walked once more before it is reported: what is not there the second time is a race of the walk (a ladder that re-centres while the
  // picture is taken, a keyboard walk that outruns its dialog), not a change of the desk. A real change fails both times.
  let recheckDir = null;
  const recheck = async (sceneList) => {
    const keys = new Set(sceneList.map(sceneJobKey));
    recheckDir ??= mkdtempSync(path.join(os.tmpdir(), "kerf-visual-recheck-"));
    const again = await captureGate({ sandboxDir, out: recheckDir, workers: 2, filter: (job) => keys.has(jobKey(job)) });
    t.diagnostic(`walked again: ${[...keys].join(", ")}`);
    return again;
  };
  t.after(() => recheckDir && rmSync(recheckDir, { recursive: true, force: true }));
  t.diagnostic(`${scenes.length} scenes captured in ${Math.round((Date.now() - started) / 1000)} s`);

  await t.test("every screen could be walked and has a picture", () => {
    const lost = scenes.filter((s) => s.unreachable).map((s) => `${s.id} at ${s.size.join("x")}@${s.dpr}: ${s.unreachable}`);
    assert.deepEqual(lost, [], "screens the walk could not reach");
    const noPicture = scenes.filter((s) => !s.unreachable && !s.skipped && !s.file).map((s) => `${s.id} at ${s.size.join("x")}@${s.dpr}: ${s.shot ?? "no picture"}`);
    assert.deepEqual(noPicture, [], "screens with no picture");
    assert.ok(scenes.filter((s) => s.file).length >= 200, "the gate walks the screens it names");
  });

  await t.test("automatic checks: no new overflow, cut text, overlap, covered kill switch, console error or crashed panel; every known defect still reproduces", async () => {
    const { loose: first, matched } = classify(scenes);
    let loose = first;
    if (first.length > 0) {
      const second = classify(await recheck(first.flatMap((g) => g.scenes))).loose;
      const again = new Set(second.map((g) => g.key));
      for (const g of first) if (!again.has(g.key)) t.diagnostic(`not reproduced on the second walk (a race): ${g.severity} ${g.kind} ${g.where.join(", ")}`);
      loose = first.filter((g) => again.has(g.key));
    }
    const lines = loose.map((g) => `${g.severity} ${g.kind}: ${g.text} | ${g.detail} | ${g.where.slice(0, 3).join(", ")}${g.where.length > 3 ? ` (+${g.where.length - 3})` : ""}`);
    assert.deepEqual(lines, [], "defects the gate does not know (fix them, or if they are real and accepted add a named entry to KNOWN)");
    assert.deepEqual(staleKnown(scenes, matched), [], "a known defect no longer reproduces: it is fixed, so remove its entry from KNOWN");
  });

  await t.test("pictures against the baselines", async (sub) => {
    const dir = baselineDir();
    const have = new Set(picturesIn(dir));
    if (have.size === 0) {
      sub.skip(`no baselines in ${dir}: the pixel comparison is skipped (npm run visual:accept writes them from this build)`);
      console.log(`visual gate: no baselines in ${dir}, pixel comparison skipped (npm run visual:accept)`);
      return;
    }
    const failures = [];
    const fresh = [];
    const measure = (name, actualPath) => {
      const baseline = decodePng(readFileSync(path.join(dir, name)));
      const actual = decodePng(readFileSync(actualPath));
      const result = comparePictures(baseline, actual, { tolerance: TOLERANCE.channel });
      return { baseline, result, moved: result.sizeDiffers || result.ratio > TOLERANCE.ratio };
    };
    const first = [];
    for (const scene of scenes) {
      if (!scene.file) continue;
      if (!have.has(scene.file)) {
        fresh.push(scene.file);
        continue;
      }
      if (measure(scene.file, path.join(out, "shots", scene.file)).moved) first.push(scene);
    }
    // a picture that moved is taken once more (see recheck): only one that moves both times has moved
    const second = first.length > 0 ? await recheck(first) : [];
    const secondDir = recheckDir;
    for (const scene of first) {
      const again = second.find((s) => s.file === scene.file && s.file);
      const now = again ? measure(scene.file, path.join(secondDir, "shots", scene.file)) : null;
      if (now && !now.moved) {
        sub.diagnostic(`${scene.file} differed once and matched on the second walk (a race of the walk)`);
        continue;
      }
      const shown = measure(scene.file, path.join(out, "shots", scene.file));
      const failed = path.join(dir, "_failures");
      mkdirSync(failed, { recursive: true });
      writeFileSync(path.join(failed, scene.file.replace(/\.png$/, ".actual.png")), readFileSync(path.join(out, "shots", scene.file)));
      if (!shown.result.sizeDiffers) writeFileSync(path.join(failed, scene.file.replace(/\.png$/, ".diff.png")), encodePng(diffPicture(shown.baseline, shown.result)));
      const r = shown.result;
      failures.push(`${scene.file}: ${r.sizeDiffers ? `size ${r.width}x${r.height} against ${r.other.width}x${r.other.height}` : `${r.differing} px (${(r.ratio * 100).toFixed(3)} %) over ${TOLERANCE.channel}/255, largest difference ${r.maxDelta}, in ${JSON.stringify(r.box)}`}`);
    }
    assert.deepEqual(failures, [], `pictures that moved (diff images in ${path.join(dir, "_failures")}; if the change is wanted: npm run visual:accept)`);
    assert.deepEqual(fresh, [], `screens with no baseline (npm run visual:accept)`);
  });
});
