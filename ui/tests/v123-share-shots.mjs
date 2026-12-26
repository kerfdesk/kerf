// The pictures of share mode for a person to look at (not a test): the four workspaces at 1600x900, and the main desk, the Scorecards, Setup and a
// pop-out at 1366x768 and 1920x1080, each with share mode on and off.   node tests/v123-share-shots.mjs [out dir]
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildSandboxHere } from "./v123-visual-lib.mjs";
import { walk } from "./v123-share-walk.mjs";

const out = path.resolve(process.argv[2] ?? path.join(tmpdir(), "kerf-shots"));
const sandboxDir = buildSandboxHere("kerf-share-shots-");
const rounds = [
  { size: [1600, 900], tours: /^ws-/ },
  { size: [1366, 768], tours: /^(ws-classic|ws-clean|setup$|share-scorecard|share-proposals|pop-positions|pop-chart|dialogs-header)$/ },
  { size: [1920, 1080], tours: /^(ws-classic|ws-clean|setup$|share-scorecard|share-proposals|pop-positions|pop-chart)$/ },
];
for (const share of ["1", "off"]) {
  for (const round of rounds) {
    const dir = path.join(out, share === "1" ? "on" : "off");
    mkdirSync(dir, { recursive: true });
    await walk({ share, tours: round.tours, size: round.size, workers: 2, sandboxDir, shots: dir, log: console.log });
  }
}
