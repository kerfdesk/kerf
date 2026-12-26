// The looks on the 1.3 desk: the six starter palettes and the Theme Pack, on the screens of the new top bar and its modes. Not a test file.
//
//   node tests/v130-looks.mjs --out <folder> [--sandbox dist-sandbox] [--workers 3]
//       the six palettes (src/theme/palettes.ts) on the audit's tours of the new desk (the bar, the ticket, the modes, the drawers) at
//       1600x900: the audit's own rules (contrast 4.5:1, nothing cut, nothing over another), a picture of every screen, and the findings
//       grouped in <folder>/looks-grouped.json. A palette is applied the way Setup applies one (the theme route of the sandbox).
//
//   node tests/v130-looks.mjs --out <folder> --url http://127.0.0.1:<port> --secret <file> --pack <folder> --desk <the desk's folder>
//       the Theme Pack on a real PAPER desk: each look's two files (kerf-theme.toml and its picture) are copied into the desk's folder
//       the way the pack's README says, the desk repaints, and TRADING, the ticket's "More", REVIEW and a drawer are measured (the text
//       colours against the panels' colour) and photographed at 1920x1080. The theme file is taken away at the end.

import { copyFileSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { probeAll } from "./v123-audit-lib.mjs";
import { buildMoreTours, buildTours, config, groupFindings, runJobs, severityOf } from "./v123-audit-run.mjs";
import { THEME_APPLIERS } from "./v123-visual-lib.mjs";
import { parseToml } from "./v123-theme-toml.mjs";
import { openDesk, options } from "./v130-desk.mjs";

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const opts = options();
const OUT = path.resolve(opts.out ?? "looks");
mkdirSync(OUT, { recursive: true });

const TOURS = ["desk-trading", "desk-ticket", "desk-bar", "desk-review", "desk-automation", "desk-drawers"];
const line = (g) => `${g.sev} ${g.kind} | ${g.hook} | ${String(g.detail).slice(0, 150)} | ${g.scenes.map((s) => s.where).join(", ").slice(0, 120)}`;

async function palettes() {
  config.out = OUT;
  config.shots = true;
  config.applyTheme = (page, name) => THEME_APPLIERS[name](page);
  mkdirSync(path.join(OUT, "shots"), { recursive: true });
  const all = new Map([...buildTours(), ...buildMoreTours()].map((tour) => [tour.id, tour]));
  const jobs = [];
  for (const theme of Object.keys(THEME_APPLIERS)) for (const id of TOURS) jobs.push({ tour: all.get(id), size: [1600, 900], dpr: 1, theme });
  const scenes = await runJobs(jobs, { workers: Number(opts.workers ?? 3), sandboxDir: path.resolve(UI, opts.sandbox ?? "dist-sandbox"), log: () => {} });
  const report = {};
  for (const theme of Object.keys(THEME_APPLIERS)) {
    const grouped = groupFindings(scenes.filter((scene) => scene.theme === theme));
    const count = (sev) => grouped.filter((g) => g.sev === sev).length;
    report[theme] = grouped;
    console.log(`${theme}: ${scenes.filter((scene) => scene.theme === theme).length} scenes, P0 ${count("P0")}, P1 ${count("P1")}, P2 ${count("P2")}`);
    for (const g of grouped.filter((x) => x.sev !== "P2")) console.log(`  ${line(g)}`);
  }
  console.log(`unreachable ${scenes.filter((scene) => scene.unreachable).length} of ${scenes.length}`);
  writeFileSync(path.join(OUT, "looks-grouped.json"), JSON.stringify(report, null, 1));
}

async function pack() {
  const folder = path.resolve(opts.pack);
  const deskDir = path.resolve(opts.desk);
  const looks = readdirSync(folder, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  const desk = await openDesk({ url: opts.url, secret: opts.secret, width: 1920, height: 1080 });
  const { page } = desk;
  const report = {};
  const views = [
    ["trading", async () => page.keyboard.press("F2")],
    ["ticket-more", async () => page.locator("[data-ticket-method-option='more']").first().click()],
    ["review", async () => (await page.keyboard.press("Escape"), page.keyboard.press("F3"))],
    ["automation", async () => page.keyboard.press("F4")],
    ["drawer", async () => (await page.keyboard.press("F2"), page.keyboard.press("Alt+KeyX"))],
    // the desk of 1.2.3 under the same look, to compare the two by eye (F2 brings the new desk back)
    ["classic", async () => (await page.locator("[data-desk-layout-menu]").click(), page.locator('[data-desk-layout-item="classic"]').click())],
  ];
  try {
    for (const look of looks) {
      const files = readdirSync(path.join(folder, look));
      const theme = parseToml(readFileSync(path.join(folder, look, "kerf-theme.toml"), "utf8"));
      // the picture first: the desk reads the folder when the theme file changes
      for (const file of files.filter((name) => name !== "kerf-theme.toml")) copyFileSync(path.join(folder, look, file), path.join(deskDir, file));
      copyFileSync(path.join(folder, look, "kerf-theme.toml"), path.join(deskDir, "kerf-theme.toml"));
      const canvas = theme.colors.canvas;
      const wanted = [1, 3, 5].map((i) => parseInt(canvas.slice(i, i + 2), 16)).join(", ");
      await page.waitForFunction((value) => document.documentElement.style.getPropertyValue("--k-canvas") === value, wanted, { timeout: 15_000 });
      await page.waitForTimeout(1_500);
      report[look] = {};
      for (const [name, go] of views) {
        await go();
        await page.waitForTimeout(900);
        await page.mouse.move(2, 2);
        const found = (await page.evaluate(probeAll, { kill: false, duplicates: false })).filter((f) => ["P0", "P1"].includes(severityOf(f, `looks/${name}`)));
        report[look][name] = found;
        await page.screenshot({ path: path.join(OUT, `pack-${look}-${name}-1920x1080.png`) });
        console.log(`${look} / ${name}: ${found.length} finding(s)`);
        for (const f of found.slice(0, 8)) console.log(`  ${f.kind} | ${f.hook} | ${f.text} | ${String(f.detail).slice(0, 140)}`);
        await page.keyboard.press("Escape");
      }
      await page.keyboard.press("F2");
      // the note that the classic desk leaves is gone before the next look is measured
      await page.waitForTimeout(6_000);
    }
  } finally {
    rmSync(path.join(deskDir, "kerf-theme.toml"), { force: true });
    await desk.close().catch(() => {});
  }
  writeFileSync(path.join(OUT, "pack-findings.json"), JSON.stringify(report, null, 1));
}

await (opts.pack ? pack() : palettes());
process.exit(0);
