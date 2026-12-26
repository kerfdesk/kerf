// The parts of the visual gate that need no browser: the PNG reader and writer, the pixel comparison and its diff picture, the job list, and the list of
// known defects (what a finding is matched to, what is let through, what makes an entry stale).

import assert from "node:assert/strict";
import test from "node:test";
import { comparePictures, decodePng, diffPicture, encodePng } from "./v123-png.mjs";
import { GATE_SIZES, GATE_THEMES, KNOWN, SCREEN_TOURS, THEME_APPLIERS, THEME_TOURS, TOLERANCE, WORKSPACE_TOURS, classify, gateJobs, jobKey, staleKnown } from "./v123-visual-lib.mjs";

const picture = (width, height, paint) => {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) data.set([...paint(x, y), 255], (y * width + x) * 4);
  return { width, height, data };
};

test("a PNG written and read again is the same picture (every pixel, including the alpha)", () => {
  const one = picture(37, 23, (x, y) => [x * 6, y * 10, (x * y) % 256]);
  one.data[3] = 17; // an alpha that is not opaque
  const back = decodePng(encodePng(one));
  assert.equal(back.width, 37);
  assert.equal(back.height, 23);
  assert.deepEqual([...back.data], [...one.data]);
  assert.throws(() => decodePng(Buffer.from("not a png at all")), /not a PNG/);
});

test("the comparison: a channel over the tolerance counts, one under it does not, a picture of another size is all different", () => {
  const a = picture(40, 30, () => [10, 20, 30]);
  const b = picture(40, 30, () => [10, 20, 30]);
  assert.equal(comparePictures(a, b).same, true);
  // one pixel moved by 3 and another by 4 in one channel: with a tolerance of 3 only the second is a difference
  b.data[0] += 3;
  b.data[(5 * 40 + 7) * 4 + 1] += 4;
  const exact = comparePictures(a, b, { tolerance: 0 });
  assert.equal(exact.differing, 2);
  const loose = comparePictures(a, b, { tolerance: TOLERANCE.channel });
  assert.equal(loose.differing, 1);
  assert.equal(loose.maxDelta, 4);
  assert.deepEqual(loose.box, { x: 7, y: 5, w: 1, h: 1 });
  assert.ok(loose.ratio <= 1 / 1200 + 1e-9);
  const other = comparePictures(a, picture(41, 30, () => [10, 20, 30]));
  assert.equal(other.sizeDiffers, true);
  assert.equal(other.same, false);
  // the diff picture: the pixel that differs is red, the rest dim
  const diff = diffPicture(a, loose);
  const at = (5 * 40 + 7) * 4;
  assert.deepEqual([...diff.data.slice(at, at + 3)], [255, 0, 60]);
  assert.deepEqual([...diff.data.slice(0, 3)], [2, 5, 7]);
});

test("the gate's jobs: four workspaces at four sizes and at 1366x768 at 1.5 and 2, every other screen at 1366x768, each once", () => {
  const jobs = gateJobs();
  const keys = jobs.map(jobKey);
  assert.equal(new Set(keys).size, keys.length, "no job twice");
  for (const id of WORKSPACE_TOURS) {
    for (const size of GATE_SIZES) assert.ok(keys.includes(`${id}|${size.join("x")}|1|`), `${id} at ${size.join("x")}`);
    for (const dpr of [1.5, 2]) assert.ok(keys.includes(`${id}|1366x768|${dpr}|`), `${id} at ratio ${dpr}`);
  }
  for (const spec of SCREEN_TOURS) assert.ok(keys.some((k) => k.startsWith(`${spec.id}|`)), `${spec.id} is walked`);
  assert.ok(keys.includes("state-error|1280x720|1|"), "the refused order at 1280x720, where it shows");
  // the default look and the six starter palettes; each palette on the four workspaces, the bottom tabs and Setup at 1366x768, each with the function that applies it
  assert.deepEqual(GATE_THEMES, ["default", "catppuccin-mocha", "tokyo-night", "gruvbox-dark", "nord", "rose-pine", "dracula", "kerf-light", "kerf-night"]);
  for (const name of GATE_THEMES.filter((n) => n !== "default")) {
    assert.equal(typeof THEME_APPLIERS[name], "function", `${name} has its applier`);
    for (const id of THEME_TOURS) assert.ok(keys.includes(`${id}|1366x768|1|${name}`), `${id} under ${name}`);
  }
  assert.equal(gateJobs({ only: /^ws-clean$/ }).length, GATE_SIZES.length + 2 + (GATE_THEMES.length - 1));
});

test("the known defects: a finding is let through by name, an unknown one is not, a fixed one makes its entry stale", () => {
  const scene = (id, findings, size = [1366, 768]) => ({ id, tour: id.split("/")[0], view: id.split("/")[1], size, dpr: 1, findings });
  const overlap = { kind: "overlap", hook: "market-switch<market-chips<dom-card", text: "xyz:LONG", full: "xyz:LONG" };
  const covered = { kind: "kill-switch-modal", hook: "kill-switches", text: "CANCEL ALL" };
  const crash = { kind: "console-error", hook: "console", text: "boom" };
  const small = { kind: "text-ellipsis", hook: "chip", text: "abc" }; // a P2: let through whatever it is
  // the entries are a fixture of this test: the real list only shrinks (a fixed row's entry is deleted), so no real entry is held to stay
  const known = [
    { name: "long-market-name-runs-under-dom-head-controls", row: 2, scenes: /^state-long-names\/clean@/, match: (f, s) => /^state-long-names\/clean$/.test(s.id) && f.kind === "overlap" && /market-switch|dom-views|leverage-readout/.test(f.hook) },
    { name: "modal-veil-covers-kill-switches", row: 4, scenes: /^dialogs-header\/quit@/, match: (f) => f.kind === "kill-switch-modal" },
    { name: "keyboard-walk-of-the-accounts-window-varies", row: 7, flaky: true, scenes: /^dialogs-header\/accounts-window@/, match: (f, s) => /^dialogs-header\/accounts-window$/.test(s.id) && /^dialog-/.test(f.kind) },
  ];
  const scenes = [scene("state-long-names/clean", [overlap]), scene("dialogs-header/quit", [covered]), scene("ws-clean/empty", [crash, small])];
  const { loose, matched } = classify(scenes, known);
  assert.deepEqual([...matched].sort(), ["long-market-name-runs-under-dom-head-controls", "modal-veil-covers-kill-switches"]);
  assert.equal(loose.length, 1, "only the console error is unknown");
  assert.equal(loose[0].kind, "console-error");
  assert.equal(loose[0].severity, "P0");
  assert.deepEqual(loose[0].scenes.map((s) => s.id), ["ws-clean/empty"], "and says which screen to walk again");
  // an entry whose screens were walked and that matched nothing is stale; one whose screens were not walked is not
  assert.deepEqual(staleKnown(scenes, matched, known), [], "what matched is not stale, and the entries of screens that were not walked are not held to anything");
  const none = staleKnown([scene("ws-clean/empty", [])], new Set(), known);
  assert.deepEqual(none, [], "nothing of the known defects was walked, so nothing is held to reproduce");
  const fixed = staleKnown([scene("state-long-names/clean", [])], new Set(), known);
  assert.deepEqual(fixed, ["long-market-name-runs-under-dom-head-controls (audit row 2)"], "walked, not found: the entry is to go");
  // a flaky entry is never required
  assert.ok(known.filter((k) => k.flaky).every((k) => !staleKnown([scene("dialogs-header/accounts-window", [])], new Set(), known).some((s) => s.startsWith(k.name))));
});
