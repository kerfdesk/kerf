// The hooks of a component are the same in every draw (React's rule): a hook after an early return, or behind `||`, `&&` or `?`, is called in one draw and
// not in the next, and the panel fails with "Rendered fewer hooks than expected" (v1.3.1: the Panels menu had one after `if (ws.root === null) return null`,
// the chart's tools one behind `useLabs() ||`). The project has no linter for it, so this reads the sources of the windows part: the workspace's
// components, the gallery, the Layout menu and the pop-out window. A rough reading by lines and braces, enough for how these files are written.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

const SRC = new URL("../src/", import.meta.url);
const FILES = [
  ...readdirSync(new URL("components/workspace/", SRC)).filter((name) => /\.tsx?$/.test(name)).map((name) => `components/workspace/${name}`),
  "components/desk/PanelGallery.tsx",
  "components/desk/LayoutMenu.tsx",
  "components/Popout.tsx",
  "components/PopButton.tsx",
];

const HOOK = /(?<![\w.])use[A-Z][A-Za-z0-9]*\s*(?:<[^()]*>)?\(|\.use\(\)/;
const START = /^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Z]\w*|use[A-Z]\w*)\s*[(<]|^(?:export\s+)?const\s+([A-Z]\w*|use[A-Z]\w*)\s*(?::[^=]+)?=\s*(?:memo\(|forwardRef\()?\s*(?:function\s*)?\(/;
/** A line without its comment and with its strings emptied: their braces are not the code's. */
const bare = (line) => line.replace(/\/\/.*$/, "").replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`/g, '""');

/** The hooks that stand after an early return of their component or hook, and the ones behind a condition, as "file:line: text". */
export function hooksOutOfOrder(file, text) {
  const lines = text.split("\n");
  const found = [];
  for (let i = 0; i < lines.length; ) {
    const start = START.exec(lines[i]);
    if (!start) {
      i += 1;
      continue;
    }
    let depth = 0;
    let paren = 0;
    let opened = false;
    let returned = -1;
    let j = i;
    for (; j < lines.length; j += 1) {
      const line = bare(lines[j]);
      const top = opened && depth === 1 && paren === 0;
      if (top && returned < 0 && j > i && /^\s*(if\s*\(.*\)\s*)?return\b/.test(line)) returned = j;
      else if (top && returned >= 0 && HOOK.test(line)) found.push(`${file}:${j + 1}: after the return of line ${returned + 1}: ${lines[j].trim().slice(0, 100)}`);
      if (opened && depth >= 1 && /(\|\||&&|\?|:)\s*use[A-Z][A-Za-z0-9]*\(/.test(line)) found.push(`${file}:${j + 1}: behind a condition: ${lines[j].trim().slice(0, 100)}`);
      for (const ch of line) {
        if (ch === "{") {
          depth += 1;
          opened = true;
        } else if (ch === "}") depth -= 1;
        else if (ch === "(" && opened && depth === 1) paren += 1;
        else if (ch === ")" && opened && depth === 1 && paren > 0) paren -= 1;
      }
      if (opened && depth <= 0) break;
    }
    i = j > i ? j : i + 1;
  }
  return found;
}

test("the reading finds a hook after an early return and one behind a condition, and leaves a hook above the return alone", () => {
  const bad = ["function Menu() {", "  const a = useThing();", "  if (!a) return null;", "  const b = useStore((s) => s.b);", "  return <div>{b}</div>;", "}"].join("\n");
  assert.deepEqual(hooksOutOfOrder("x.tsx", bad), ["x.tsx:4: after the return of line 3: const b = useStore((s) => s.b);"]);
  const behind = ["function Tools() {", "  const on = useLabs() || useSpread(0) !== null;", "  return <div>{on}</div>;", "}"].join("\n");
  assert.deepEqual(hooksOutOfOrder("x.tsx", behind), ["x.tsx:2: behind a condition: const on = useLabs() || useSpread(0) !== null;"]);
  const good = ["function Menu() {", "  const a = useThing();", "  const b = cell.use();", "  useEffect(() => {", "    if (!a) return;", "    run();", "  }, [a]);", "  if (!a) return null;", "  return <div onClick={() => { if (b) return; go(); }}>{b}</div>;", "}"].join("\n");
  assert.deepEqual(hooksOutOfOrder("x.tsx", good), []);
});

test("the windows part: no hook after an early return or behind a condition", () => {
  assert.ok(FILES.length >= 12, `the files are found (${FILES.length})`);
  const found = FILES.flatMap((file) => hooksOutOfOrder(file, readFileSync(new URL(file, SRC), "utf8")));
  assert.deepEqual(found, []);
});
