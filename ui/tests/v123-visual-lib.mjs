// The visual gate, library part: which screens the gate looks at, how they are captured so that two captures of one build are the same
// picture, and where the baselines live. Not a test file itself: tests/v123-visual.test.mjs is the gate, tests/v123-visual-run.mjs the
// command line (capture, compare, accept).
//
// The screens are the tours of the UI audit (tests/v123-audit-run.mjs), at the sizes the gate names. A capture is `scenes`: one record per
// screen, with the audit's findings (the layout checks) and the picture written under `config.out/shots`.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PALETTES } from "../src/theme/palettes.ts";
import { signature } from "./v123-audit-lib.mjs";
import { buildMoreTours, buildTours, config, runJobs, severityOf } from "./v123-audit-run.mjs";

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** The window sizes of the workspaces' matrix. */
export const GATE_SIZES = [
  [1366, 768],
  [1280, 720],
  [1920, 1080],
  [2560, 1440],
];
const AT = [1366, 768];

/** The four workspaces: the fixed page and the three cockpit modes. Every one at every size at DPR 1, and at 1366x768 at DPR 1.5 and 2. */
export const WORKSPACE_TOURS = ["ws-classic", "ws-clean", "ws-scalper", "ws-orderflow"];

/**
 * The other screens, at 1366x768 and DPR 1 (`sizes` says more where a defect needs a second size to show): every bottom tab, the main tabs, Setup
 * (as the sandbox and as a real desk), the main dialogs and menus with their keyboard walks, the chart dock and the classic chart (one, two and four
 * charts, every overlay), the left column, the banners, and the states that carry the defects the gate knows (stale data, a long market name, a
 * refused order).
 */
export const SCREEN_TOURS = [
  { id: "bottom-classic" },
  { id: "bottom-clean" },
  { id: "main-classic" },
  { id: "setup" },
  { id: "setup-real" },
  { id: "dialogs-header" },
  { id: "dialogs-live" },
  { id: "dialogs-workspace" },
  { id: "dialogs-bottom" },
  { id: "dialogs-flatten" },
  { id: "dialogs-setup" },
  { id: "dialogs-wizard" },
  { id: "chart-dock" },
  { id: "chart-classic" },
  { id: "left-panel" },
  { id: "banners" },
  { id: "state-stale" },
  { id: "state-long-names" },
  { id: "state-error", sizes: [AT, [1280, 720]] },
];

/**
 * The themes the gate looks at: the default look and the six starter palettes (src/theme/palettes.ts), each on the four workspaces and on the bottom
 * tabs and Setup at 1366x768 (the screens that carry every colour of the desk: the book, the ladder, the tape, the chart, the tables, the proposals, the
 * scorecard, the forms). A palette is applied the way a person applies one: Setup > Appearance posts it to the core's theme route, the core says the
 * theme, and the page applies it (the sandbox answers the route as the real core does); the pictures are named `<scene>--theme-<name>.png`.
 */
export const THEME_TOURS = [...WORKSPACE_TOURS, "bottom-classic", "setup"];
export const GATE_THEMES = ["default", ...PALETTES.map((p) => p.id)];
const applier = (palette) => async (page) => {
  const canvas = palette.theme.colors.canvas;
  const wanted = [1, 3, 5].map((i) => parseInt(canvas.slice(i, i + 2), 16)).join(", ");
  await page.evaluate((theme) => window.__KERF_SANDBOX__.post("/api/theme", { theme }), palette.theme);
  await page.waitFor((value) => document.documentElement.style.getPropertyValue("--k-canvas") === value, { args: [wanted], what: `the palette ${palette.id} applied` });
};
export const THEME_APPLIERS = Object.fromEntries(PALETTES.map((palette) => [palette.id, applier(palette)]));

/** The name of a scene's picture (and of its baseline file): tour, view, size and ratio. The runner writes exactly this name. */
export const sceneFile = (tour, view, size, dpr) => `${tour}--${view}-${size[0]}x${size[1]}@${dpr}.png`.replace(/[^A-Za-z0-9._@+-]+/g, "-");

/** Every job of the gate ({ tour, size, dpr }), the tours taken from the audit's lists. */
export function gateJobs({ only = null } = {}) {
  const all = new Map([...buildTours(), ...buildMoreTours()].map((tour) => [tour.id, tour]));
  const get = (id) => {
    const tour = all.get(id);
    if (!tour) throw new Error(`the gate names a tour the audit does not have: ${id}`);
    return tour;
  };
  const jobs = [];
  for (const id of WORKSPACE_TOURS) {
    for (const size of GATE_SIZES) jobs.push({ tour: get(id), size, dpr: 1 });
    for (const dpr of [1.5, 2]) jobs.push({ tour: get(id), size: AT, dpr });
  }
  for (const spec of SCREEN_TOURS) for (const size of spec.sizes ?? [AT]) jobs.push({ tour: get(spec.id), size, dpr: 1 });
  for (const name of GATE_THEMES.filter((n) => n !== "default")) for (const id of THEME_TOURS) jobs.push({ tour: get(id), size: AT, dpr: 1, theme: name });
  return only ? jobs.filter((job) => only.test(job.tour.id)) : jobs;
}

/** The identity of a job (a tour at a size, a ratio and a theme), and of the job a scene came from: a screen that failed is walked again by it. */
export const jobKey = (job) => `${job.tour.id}|${job.size.join("x")}|${job.dpr}|${job.theme ?? ""}`;
export const sceneJobKey = (scene) => `${scene.tour}|${scene.size.join("x")}|${scene.dpr}|${scene.theme ?? ""}`;

/** Builds the sandbox of the source as it stands now into a folder of its own (about 12 s). Returns the folder. */
export function buildSandboxHere(prefix = "kerf-visual-") {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  const built = spawnSync(process.execPath, [path.join(UI, "node_modules/vite/bin/vite.js"), "build", "--config", "vite.sandbox.config.ts", "--outDir", dir, "--emptyOutDir", "--logLevel", "error"], { cwd: UI, encoding: "utf8" });
  if (built.status !== 0) throw new Error(`the sandbox build failed:\n${built.stdout}\n${built.stderr}`);
  return dir;
}

/**
 * Captures the gate: runs every job on `sandboxDir` with the clock pinned and writes the pictures under `out/shots`. Returns the scenes (each with
 * `shot`, the picture's path relative to `out`, and `file`, its name).
 */
export async function captureGate({ sandboxDir, out, workers = 2, only = null, filter = null, log = () => {} }) {
  config.out = path.resolve(out);
  config.shots = true;
  config.pinClock = true;
  config.asked = new Set();
  config.applyTheme = (page, name) => {
    const apply = THEME_APPLIERS[name];
    if (!apply) throw new Error(`the gate names the theme ${name} and nothing applies it (THEME_APPLIERS)`);
    return apply(page);
  };
  rmSync(path.join(config.out, "shots"), { recursive: true, force: true });
  mkdirSync(path.join(config.out, "shots"), { recursive: true });
  const jobs = gateJobs({ only }).filter((job) => !filter || filter(job));
  const scenes = await runJobs(jobs, { workers, sandboxDir, log });
  for (const scene of scenes) scene.file = scene.shot && !String(scene.shot).startsWith("shot failed") ? path.basename(scene.shot) : null;
  scenes.asked = [...config.asked].sort();
  return scenes;
}

/**
 * What counts as the same picture: a pixel is the same when no channel differs by more than `channel` (the anti-aliasing of a rounded corner is
 * not rasterised identically twice: seen, at most 3 on a handful of pixels of a 1366x768 picture), and a picture is the same when no more than
 * `ratio` of its pixels are over that. Two captures of one build agree within this on every scene of the gate.
 */
export const TOLERANCE = { channel: 3, ratio: 0.0005 };

/** Where the baselines are kept (not committed: font rendering differs from one machine to the next). */
export const baselineDir = () => path.resolve(process.env.KERF_VISUAL_BASELINE || path.join(UI, "tests", "visual-baseline"));

/** The names of the pictures in a folder. */
export const picturesIn = (dir) => (existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith(".png")) : []);

/**
 * The defects of ui-audit.md that the gate lets through, by name. `row`: the row of the audit's table. `scenes`: the scenes (`tour/view@size@ratio`) where
 * it shows, so that an entry is only held to reproduce when one of them was walked. `match(finding, scene)`: which findings are this defect. `flaky`: shows
 * only sometimes (a race of the keyboard walk), so it is let through and never required. Later briefs (C5) fix a row and delete its entry.
 */
export const KNOWN = [
  // Rows 3, 7 and 12 of the audit are fixed and their entries are gone (1.2.3: v123-fix-layout, v123-fix-modal-keys, v123-fix-visual). What the gate
  // let through under their names was not them: the Scripts tab saying one sentence twice when every request fails (fixed in ScriptsTab.tsx,
  // v123-scripts-error-once), the DOM ladder's traded-volume bars at 45 % over the light inks of five themes (now 30 %), and the audit harness's own
  // injected error text containing the word "simulated" (see FETCH_FAIL). What is left is accepted or backlog, and each entry says exactly what it lets through.
  // Rows 8 and 21 are fixed too (1.2.3: v123-audit2-fixes): a simulated desk says so in the bar's chip and on at most one figure of a screen, and the
  // Analytics calendar's days read at the audit's ratio in every palette. No entry is left: every finding of the checks fails the gate.
];

const sceneKey = (scene) => `${scene.id}@${scene.size.join("x")}@${scene.dpr}${scene.theme ? `@${scene.theme}` : ""}`;

/** The known defects that no finding matched although a scene they show in was walked: they are fixed, and their entries are to go. */
export function staleKnown(scenes, matched, known = KNOWN) {
  const walked = scenes.map(sceneKey);
  return known.filter((k) => !k.flaky && !matched.has(k.name) && walked.some((key) => k.scenes.test(key))).map((k) => `${k.name} (audit row ${k.row})`);
}

/** The findings of one capture that are P0 or P1 and no known defect: [{ key, text, where }]; and the known entries that matched something. */
export function classify(scenes, known = KNOWN) {
  const matched = new Set();
  const loose = new Map();
  for (const scene of scenes) {
    for (const finding of scene.findings) {
      const severity = severityOf(finding, scene.id);
      if (severity === "skip" || severity === "tool" || severity === "P2") continue;
      const hit = known.find((k) => k.match(finding, scene));
      if (hit) {
        matched.add(hit.name);
        continue;
      }
      const key = `${severity} ${signature(finding)}`;
      const entry = loose.get(key) ?? { key, severity, kind: finding.kind, text: String(finding.full || finding.text || finding.detail || "").slice(0, 90), detail: String(finding.detail || "").slice(0, 120), where: [], scenes: [] };
      entry.where.push(`${scene.id}@${scene.size.join("x")}@${scene.dpr}`);
      entry.scenes.push(scene);
      loose.set(key, entry);
    }
  }
  return { loose: [...loose.values()], matched };
}

