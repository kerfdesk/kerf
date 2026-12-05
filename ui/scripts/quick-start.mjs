// The Quick Start of Setup -> Feeds & MCP shows the Python client of the automation API as it ships in
// examples/extensions/kerf_client.py. The page cannot read that file, so its text is kept in src/quickStart.ts.
//
//   node scripts/quick-start.mjs          write src/quickStart.ts from the example
//   node scripts/quick-start.mjs --check  fail when the two differ (tests/quick-start.test.mjs runs it)

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ui = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const example = join(ui, "..", "examples", "extensions", "kerf_client.py");
const out = join(ui, "src", "quickStart.ts");

/** The module's text for a source of the example (line endings made equal on every system). */
export function moduleText(source) {
  const text = source.replace(/\r\n/g, "\n");
  if (text.includes("`") || text.includes("${")) throw new Error("kerf_client.py has a backtick or a ${ in it: the page keeps it in a template literal");
  return `// The Python client of Setup -> Feeds & MCP -> Quick Start, as examples/extensions/kerf_client.py has it.
// Written by scripts/quick-start.mjs: change the example, then run \`node scripts/quick-start.mjs\`.

/** What the Copy button puts on the clipboard. */
export const KERF_CLIENT_PY = String.raw\`${text}\`;
`;
}

export function check() {
  if (!existsSync(example)) return { ok: true, skipped: true };
  return { ok: existsSync(out) && readFileSync(out, "utf8").replace(/\r\n/g, "\n") === moduleText(readFileSync(example, "utf8")) };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--check")) {
    if (!check().ok) {
      console.error("src/quickStart.ts is not what examples/extensions/kerf_client.py says: run `node scripts/quick-start.mjs`");
      process.exit(1);
    }
  } else {
    writeFileSync(out, moduleText(readFileSync(example, "utf8")));
    console.log(`wrote ${out}`);
  }
}
