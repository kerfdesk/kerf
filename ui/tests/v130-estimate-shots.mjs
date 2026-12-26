// The frames of the 1.3 estimate on a running PAPER desk that has traded (scripts/measure/estimate-fact.mjs leaves one):
// the ticket's estimate line, the three ways opened, the receipt of a filled order, and the Leak Audit with its line of
// estimates against fills. A measuring tool like v130-screen.mjs, not a test file.
//
//   node tests/v130-estimate-shots.mjs --url http://127.0.0.1:8981 --secret <kerf-ui-8981.secret> --out <dir> [--usd 1000]

import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { openDesk, options } from "./v130-desk.mjs";

const opts = options();
if (!opts.url || !opts.out) throw new Error("--url and --out are required");
const OUT = opts.out;
mkdirSync(OUT, { recursive: true });
const USD = String(opts.usd ?? 1000);

const desk = await openDesk({ url: opts.url, secret: opts.secret ?? null });
const { page } = desk;
const notes = {};
const shot = async (name, locator) => {
  const file = path.join(OUT, `${name}.png`);
  if (locator) await locator.screenshot({ path: file });
  else await page.screenshot({ path: file });
  console.log("saved", file);
};

try {
  // 1. the line: a size in the ticket, and the estimate with its time and chance once the desk has read the tape
  const size = page.locator("[data-ticket-size] input");
  await size.click();
  await size.fill(USD);
  const line = page.locator("[data-ticket-estimate-line]");
  await line.waitFor({ state: "visible", timeout: 20_000 });
  await page.waitForFunction(() => /·/.test(document.querySelector("[data-ticket-estimate-line]")?.textContent ?? ""), null, { timeout: 90_000 }).catch(() => {});
  notes.line = (await line.textContent())?.trim();
  notes.title = await line.getAttribute("title");
  await shot("1-estimate-line", page.locator("[data-ticket-lean]"));
  await shot("1-estimate-line-desk");
  // 2. the three ways (the desk remembers whether they were open)
  if (!(await page.locator("[data-ticket-ways]").isVisible())) await line.click();
  await page.locator("[data-ticket-ways]").waitFor({ state: "visible", timeout: 5_000 });
  notes.ways = await page.locator("[data-ticket-way]").evaluateAll((rows) => rows.map((row) => row.textContent.replace(/\s+/g, " ").trim()));
  await shot("2-three-ways", page.locator("[data-ticket-lean]"));
  await line.click();
  // 3. the receipt, from a fill of the journal's log
  await page.locator('[data-desk-mode="review"]').first().click();
  await page.locator("[data-desk-review]").waitFor({ state: "visible", timeout: 10_000 });
  await page.locator('[data-desk-page="journal"]').click();
  await page.locator("[data-journal-log] [data-log-row]").first().waitFor({ state: "visible", timeout: 15_000 });
  const rows = page.locator("[data-journal-log] [data-log-row]");
  const count = Math.min(await rows.count(), 40);
  for (let i = 0; i < count; i++) {
    await rows.nth(i).click();
    const button = page.locator("[data-log-receipt]").first();
    if (await button.isVisible().catch(() => false)) {
      await button.click();
      break;
    }
    await rows.nth(i).click();
  }
  await page.locator("[data-receipt] [data-receipt-row]").first().waitFor({ state: "visible", timeout: 10_000 });
  notes.receipt = await page.locator("[data-receipt]").evaluate((node) => node.innerText.replace(/\n+/g, " | "));
  await shot("3-receipt", page.locator("[data-receipt]"));
  await shot("3-receipt-desk");
  await page.keyboard.press("Escape");
  // 4. Cost (the Leak Audit and the scorecard on one page): its lines, the estimates against the fills, the forecast against the fact
  await page.locator('[data-desk-page="cost"]').click();
  await page.locator("[data-leak-audit]").waitFor({ state: "visible", timeout: 10_000 });
  await page.waitForTimeout(2_500);
  notes.headline = await page.locator("[data-leak-headline]").textContent().catch(() => null);
  notes.estimates = await page.locator("[data-leak-estimates]").textContent().catch(() => null);
  notes.fit = await page.locator("[data-fit-headline]").textContent().catch(() => null);
  await shot("4-cost");
} finally {
  writeFileSync(path.join(OUT, "notes.json"), JSON.stringify(notes, null, 2));
  console.log(JSON.stringify(notes, null, 2));
  await desk.close();
}
