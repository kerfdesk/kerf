// 1.3.0 RC7: the fields the layouts asked for, and what replaced the dashes.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { countWorlds, worldsText } from "../src/botWorlds.ts";

test("Desk Health: the bots gateway counts its bots by world, the MCP agent its waiting proposals", () => {
  const w = countWorlds([{ mode: "live" }, { mode: "paper" }, { mode: "paper" }, { mode: "replay" }, { mode: "live" }, {}]);
  assert.deepEqual(w, { live: 2, paper: 2, replay: 1 });
  assert.equal(worldsText(w), "2 live · 2 paper · 1 replay");
  assert.equal(worldsText({ live: 0, paper: 3, replay: 0 }), "3 paper");
  assert.equal(worldsText({ live: 0, paper: 0, replay: 0 }), null);
  const page = readFileSync(new URL("../src/components/header/DeskHealth.tsx", import.meta.url), "utf8");
  assert.match(page, /id="bots-gateway"/);
  assert.match(page, /id="mcp"/);
});

test("Setup Workspace: Large density, the text size and Reduce motion", async () => {
  const { parseTextSize, stepOf, parseMotion, TEXT_SIZES } = await import("../src/workspacePrefs.ts");
  const { DENSITIES, ROW_PX, CONTROL_PX, parseDensity } = await import("../src/density.ts");
  assert.deepEqual([...TEXT_SIZES], [12, 13, 14, 15]);
  assert.equal(parseTextSize({ v: 1, size: 14 }), 14);
  assert.equal(parseTextSize({ v: 1, size: 18 }), 12);
  assert.equal(parseTextSize(null), 12);
  assert.equal(stepOf(15), "3px");
  assert.equal(parseMotion(undefined, true), true, "starts as the system says");
  assert.equal(parseMotion({ v: 1, reduce: false }, true), false, "the switch wins");
  assert.equal(parseMotion({ v: 1, reduce: true }, false), true);
  assert.ok(DENSITIES.includes("large"));
  assert.equal(parseDensity({ v: 1, density: "large" }), "large");
  const css = readFileSync(new URL("../src/index.css", import.meta.url), "utf8");
  assert.match(css, new RegExp(`:root\\[data-density="large"\\] \\{[^}]*--row-ladder: ${ROW_PX.large.ladder}px;[^}]*--row-tape: ${ROW_PX.large.tape}px`));
  assert.match(css, new RegExp(`:root\\[data-density="large"\\] \\{[^}]*--ctl-h: ${CONTROL_PX.large.normal}px;[^}]*--ctl-h-sm: ${CONTROL_PX.large.small}px;[^}]*--ctl-h-row: ${CONTROL_PX.large.row}px`));
  assert.match(css, /:root\[data-reduce-motion="on"\] \*/);
  const tab = readFileSync(new URL("../src/components/setup/WorkspaceTab.tsx", import.meta.url), "utf8");
  for (const id of ["text-size", "reduce-motion"]) assert.match(tab, new RegExp(`id="${id}"`));
  const block = readFileSync(new URL("../src/components/setup/AppearanceBlock.tsx", import.meta.url), "utf8");
  assert.match(block, /Import kerf-theme\.toml/);
  assert.match(block, /href="\/api\/theme\/file"/);
});
