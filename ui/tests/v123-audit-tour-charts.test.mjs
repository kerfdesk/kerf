// v1.2.3, the UI audit's classic chart tour (tests/v123-audit-run.mjs, tour "chart-classic") reaches its three layout screens: 2 charts, 4 charts and back to 1.
//
// The tour used to look for the Charts switch inside [data-classic-tools-line], the one sideways-scrolling line of a SHORT card with ONE chart. A taller
// card (1920x1080 and up) and the card with two or four charts lay the same tools out in their own wrapped row, so the tour found no button "2", "4" or "1"
// there and reported those screens "unreachable" at every size in every run: the multi-chart layouts were never looked at, and the audit's "0 P0, 0 P1" did
// not cover them. The walk here is the audit's own tour at a size with the line (1280x720) and at sizes without it (1920x1080, 2560x1440): every one of the
// three screens must be reached, and a reached screen is one the tour saw its switch press on (the tour waits for aria-pressed before it looks).
//
// The visual gate (tests/v123-visual.test.mjs) fails on any unreachable screen now that nothing is let through as known-unreachable, so the same three
// screens hold at the gate's size too.
//
// Needs Chrome, Chromium or Edge; skipped without one.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { skip } from "./desk-page.mjs";
import { buildMoreTours, buildTours, config, runJobs } from "./v123-audit-run.mjs";
import { buildSandboxHere } from "./v123-visual-lib.mjs";

test("the audit's classic chart tour reaches the 2, 4 and 1 charts screens at a short card and at tall ones", { skip, timeout: 300_000 }, async (t) => {
  const sandboxDir = buildSandboxHere("kerf-tour-charts-");
  const out = mkdtempSync(path.join(os.tmpdir(), "kerf-tour-charts-out-"));
  t.after(() => {
    rmSync(sandboxDir, { recursive: true, force: true });
    rmSync(out, { recursive: true, force: true });
  });
  config.out = out;
  config.shots = false;
  config.pinClock = false;
  config.asked = new Set();
  const tour = [...buildTours(), ...buildMoreTours()].find((candidate) => candidate.id === "chart-classic");
  assert.ok(tour, "the audit has a classic chart tour");
  const sizes = [
    [1280, 720],
    [1920, 1080],
    [2560, 1440],
  ];
  const scenes = await runJobs(
    sizes.map((size) => ({ tour, size, dpr: 1 })),
    { workers: 2, sandboxDir, log: () => {} },
  );
  for (const size of sizes) {
    const here = scenes.filter((scene) => scene.size.join("x") === size.join("x"));
    for (const view of ["charts-2", "charts-4", "charts-1"]) {
      const scene = here.find((candidate) => candidate.view === view);
      assert.ok(scene, `${view} was walked at ${size.join("x")}`);
      assert.equal(scene.unreachable, undefined, `${view} at ${size.join("x")} is reached (${scene.unreachable ?? "ok"})`);
    }
  }
});
