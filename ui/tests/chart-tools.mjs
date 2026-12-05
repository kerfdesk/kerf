// How the chart tests press a drawing tool now that the toolbar's own row has six (H-Line / Ray, Trendline, Zone, AVWAP,
// Measure, R:R) and the rest are under More: a test keeps asking for a tool by the name it always had, and this says where it is
// now. Not a test file itself.

/** The tools that stayed in the row, under their new names. */
const MAIN = { "^─ Line$": "^─ Line/Ray$", "^╱ Trend$": "^╱ Trendline$", "^▭ Box$": "^▭ Zone$", "^Long$": "^R:R$" };

/** The tools that moved under More, under the names of its menu (each carries its check mark or dot before the name). */
const MARK = "^[·✓]\\s*";
const MORE = {
  "^Retr$": `${MARK}Fib retracement$`,
  "^Ext$": `${MARK}Fib extension$`,
  "^Channel$": `${MARK}Channel$`,
  "^Note$": `${MARK}Note$`,
  "^Short$": `${MARK}Short R:R box$`,
  "^FRVP$": `${MARK}Fixed range volume profile$`,
};

/** Opens the More menu of the chart's toolbar and waits for it. */
export async function openMore(page) {
  if (await page.evaluate(() => document.querySelector("[data-more-menu]") !== null)) return;
  await page.click((s) => document.querySelector(s), "[data-strip-more]");
  await page.waitFor(() => document.querySelector("[data-more-menu]") !== null, { what: "the More menu" });
}

/** Presses a tool by its old name: in the row, or in the More menu (which closes with the choice). */
export async function pressTool(page, findButton, pattern, scope = "main") {
  if (MAIN[pattern]) return page.click(findButton, MAIN[pattern], scope);
  if (MORE[pattern]) {
    await openMore(page);
    return page.click(findButton, MORE[pattern], "[data-more-menu]");
  }
  return page.click(findButton, pattern, scope);
}

/** Whether a tool of the More menu is armed (its menu is opened to read it and closed again). */
export async function moreChecked(page, label) {
  await openMore(page);
  const on = await page.evaluate((text) => [...document.querySelectorAll("[data-more-menu] button")].find((b) => b.textContent.replace(/^[·✓]\s*/, "").trim() === text)?.getAttribute("aria-checked") === "true", label);
  // closed with its own button: an Esc would also let go of the tool it is reporting on
  await page.click((s) => document.querySelector(s), "[data-strip-more]");
  await page.waitFor(() => document.querySelector("[data-more-menu]") === null, { what: "the More menu closed" });
  return on;
}
