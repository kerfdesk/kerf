// v1.2.3, the control scale (design review DR-23): a control takes its height from its size class, never from the padding or the height written at the call site.
// `.btn`, `.field`, `.seg-group`, `.chip-act` and `.ws-btn` carry a min-height (src/index.css: --ctl-h, --ctl-h-sm, --ctl-h-row), and the class that picks the size is `btn-sm`,
// `btn-row`, `field-sm`, `seg-group-sm`, or none for the normal one (a tick-box is `Check`, whose row is --ctl-h-sm and, in a dense table, --ctl-h-row). A class string in src/ that holds one of those controls and also an `h-*`, a `min-h-*` or a `py-*` would
// fight the token (a min-height wins over a height, and a padding makes a height of its own that no density setting moves), so this fails on it. The allow-list below is the
// position row and the task cards, which are redesigned in the next wave (DR-05 and DR-08): their strings are named one by one with the reason, and a string that is no
// longer there fails too. The page itself is measured in tests/v123-control-scale.test.mjs.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { CONTROL_PX } from "../src/density.ts";

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src");
const walk = (dir) => readdirSync(dir).flatMap((name) => (statSync(path.join(dir, name)).isDirectory() ? walk(path.join(dir, name)) : /\.tsx$/.test(name) ? [path.join(dir, name)] : []));
const CONTROL = /^(btn|btn-[a-z]+|field|field-sm|seg|seg-group|seg-group-sm|seg-solo|chip-act|ws-btn)$/;
const SIZE = /^!?(h-|min-h-|py-)/;

/** Whole files that are the position row and its close cluster. */
const ALLOW_FILES = new Map([
  ["components/PositionActions.tsx", "the close shares, Chase Exit, Reverse and Keep stop of a position row (DR-05)"],
  ["components/PositionQuick.tsx", "the 25 / 50 / 75 / 100 % close cluster of a position row and of the DOM head (DR-05)"],
]);
/** Single strings in files that hold both a legacy part and a part that follows the scale: [file, the class string exactly, why]. */
const ALLOW_STRINGS = [
  ["components/BottomPanel.tsx", "btn px-1.5 py-0 text-read", "the Break-even, Protect and Move SL buttons of a position row (DR-05)"],
  ["components/ChasePanel.tsx", "btn btn-ghost px-1.5 py-0 text-read normal-case tracking-normal", "the toggle of a task card (DR-08)"],
  ["components/ChasePanel.tsx", "btn btn-ghost w-7 shrink-0 px-0 py-0.5", "the expand toggle of a task card (DR-08)"],
  ["components/ChasePanel.tsx", "btn-ask py-0.5", "Stop on a task card (DR-08)"],
  ["components/ChasePanel.tsx", "btn-ghost py-0.5", "Dismiss on a task card (DR-08)"],
];

function offenders() {
  const found = [];
  const used = new Set();
  for (const file of walk(SRC)) {
    const rel = path.relative(SRC, file).replace(/\\/g, "/");
    if (ALLOW_FILES.has(rel)) {
      used.add(rel);
      continue;
    }
    readFileSync(file, "utf8")
      .split("\n")
      .forEach((line, i) => {
        for (const match of line.matchAll(/(["'`])((?:\\.|(?!\1)[^\\])*)\1/g)) {
          const tokens = match[2].split(/\s+/).filter(Boolean);
          if (!tokens.some((t) => CONTROL.test(t))) continue;
          const sizes = tokens.filter((t) => SIZE.test(t));
          if (!sizes.length) continue;
          const allowed = ALLOW_STRINGS.findIndex(([f, text]) => f === rel && text === match[2]);
          if (allowed >= 0) used.add(`${rel}|${match[2]}`);
          else found.push(`${rel}:${i + 1}: ${sizes.join(" ")}  <- "${match[2].slice(0, 100)}"`);
        }
      });
  }
  return { found, used };
}

test("no control of the scale carries an h-*, a min-h-* or a py-* of its own", () => {
  assert.deepEqual(offenders().found, [], "pick the size with btn-sm / btn-row / field-sm / seg-group-sm (src/index.css), or none for the normal control, and drop the h-* and the py-*");
});

test("the allow-list is true: every file and string it names is still there", () => {
  const { used } = offenders();
  for (const rel of ALLOW_FILES.keys()) assert.ok(used.has(rel), `${rel} is allowed but not found`);
  for (const [rel, text] of ALLOW_STRINGS) assert.ok(used.has(`${rel}|${text}`), `${rel}: "${text}" is allowed but no longer carries a size`);
});

test("the CSS says what the scale is: three tokens, and every control class reads one", () => {
  const css = readFileSync(path.join(SRC, "index.css"), "utf8");
  for (const [name, px] of [["--ctl-h", 32], ["--ctl-h-sm", 24], ["--ctl-h-row", 20]]) assert.match(css, new RegExp(`:root,\\s*:root\\[data-density="comfortable"\\] \\{[^}]*${name}: ${px}px`), `${name} is ${px}px at the comfortable density`);
  assert.match(css, /:root\[data-density="compact"\] \{[^}]*--ctl-h: 30px;[^}]*--ctl-h-sm: 24px;[^}]*--ctl-h-row: 20px/, "compact density: 30 / 24 / 20");
  for (const [selector, token] of [[".btn {", "--ctl-h"], [".btn-sm {", "--ctl-h-sm"], [".btn-row {", "--ctl-h-row"], [".field {", "--ctl-h"], [".field-sm {", "--ctl-h-sm"], [".seg-group {", "--ctl-h"], [".seg-group-sm {", "--ctl-h-sm"], [".chip-act {", "--ctl-h-sm"], [".ws-btn {", "--ctl-h-sm"], [".seg-solo {", "--ctl-h"], [".target-sm {", "--ctl-h-sm"], [".target-md {", "--ctl-h"], [".check {", "--ctl-h-sm"], [".check-row {", "--ctl-h-row"]]) {
    const at = css.indexOf(`  ${selector}`);
    assert.ok(at >= 0, `${selector} is in index.css`);
    assert.match(css.slice(at, css.indexOf("}", at)), new RegExp(`min-(height|width): var\\(${token}\\)`), `${selector} takes its minimum from ${token}`);
  }
});

test("src/density.ts says the same control heights as the stylesheet, and the small and the row control do not move with the density", () => {
  const css = readFileSync(path.join(SRC, "index.css"), "utf8");
  const read = (selector) => {
    const at = css.indexOf(`  ${selector} {\n    --ctl-h:`);
    assert.ok(at >= 0, `no control block for ${selector}`);
    const text = css.slice(at, css.indexOf("}", at));
    return { normal: Number(/--ctl-h: (\d+)px/.exec(text)[1]), small: Number(/--ctl-h-sm: (\d+)px/.exec(text)[1]), row: Number(/--ctl-h-row: (\d+)px/.exec(text)[1]) };
  };
  assert.deepEqual(read(':root[data-density="comfortable"]'), CONTROL_PX.comfortable);
  assert.deepEqual(read(':root[data-density="compact"]'), CONTROL_PX.compact);
  assert.equal(CONTROL_PX.compact.small, CONTROL_PX.comfortable.small);
  assert.equal(CONTROL_PX.compact.row, CONTROL_PX.comfortable.row);
  // a segment of a seg-group is 6 px short of its group (2 px of padding and 1 px of frame each side): it must stay a click target
  assert.ok(CONTROL_PX.compact.normal - 6 >= 24 && CONTROL_PX.comfortable.normal - 6 >= 24);
});
