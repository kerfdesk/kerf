// The TypeScript client of Connect a bot, as examples/bots/ts/kerf_bot.ts has it (the page cannot read that file).
//   node scripts/bot-client.mjs          write src/botClient.ts from the example
//   node scripts/bot-client.mjs --check  fail when the two differ (tests/bots.test.mjs runs it)
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ui = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const example = join(ui, "..", "examples", "bots", "ts", "kerf_bot.ts");
const out = join(ui, "src", "botClient.ts");

export function moduleText(source) {
  const text = source.replace(/\r\n/g, "\n");
  if (text.includes("`") || text.includes("${")) throw new Error("kerf_bot.ts has a backtick or a ${ in it: the page keeps it in a template literal");
  return `// The TypeScript client of Connect a bot, as examples/bots/ts/kerf_bot.ts has it.
// Written by scripts/bot-client.mjs: change the example, then run \`node scripts/bot-client.mjs\`.

/** What the download of the dialog saves as kerf_bot.ts. */
export const KERF_BOT_TS = String.raw\`${text}\`;
`;
}

export function check() {
  if (!existsSync(example)) return { ok: true, skipped: true };
  return { ok: existsSync(out) && readFileSync(out, "utf8").replace(/\r\n/g, "\n") === moduleText(readFileSync(example, "utf8")) };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--check")) {
    if (!check().ok) {
      console.error("src/botClient.ts is not what examples/bots/ts/kerf_bot.ts says: run `node scripts/bot-client.mjs`");
      process.exit(1);
    }
  } else {
    writeFileSync(out, moduleText(readFileSync(example, "utf8")));
    console.log(`wrote ${out}`);
  }
}
