// Drives the desk's Select (src/components/Select.tsx) the way a person does, for the browser tests: a real click opens the list, a real click on an option picks it.
// The button carries `data-select` and the value it shows in `data-value`; the open list is `[data-select-list]` and its rows are `[role="option"][data-value]`.
// Not a test file itself.

const frame = (page) => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))));

/** The value a Select shows (the value of the option chosen, "" when none is). */
export const valueIn = (page, selector) => page.evaluate((s) => document.querySelector(s)?.dataset.value ?? null, selector);

/** Opens the list of the Select that `selector` finds (a click on its button) and waits for it. */
export async function openSelect(page, selector) {
  // the scroll that brings the button into view is told a frame later, and a list closes when its button scrolls: let it pass before the click
  await page.evaluate((s) => document.querySelector(s)?.scrollIntoView({ block: "center", inline: "center" }), selector);
  await frame(page);
  await page.click((s) => document.querySelector(s), selector);
  await page.waitFor(() => document.querySelector("[data-select-list]") !== null, { what: `the list of ${selector}` });
  await frame(page);
}

/** The options of a Select, as the list shows them: the list is opened to read them and closed again. */
export async function optionsIn(page, selector) {
  await openSelect(page, selector);
  const options = await page.evaluate(() => [...document.querySelectorAll('[data-select-list] [role="option"]')].map((o) => ({ value: o.dataset.value, label: o.innerText.replace(/[✓]/g, "").replace(/\s+/g, " ").trim(), disabled: o.getAttribute("aria-disabled") === "true", selected: o.getAttribute("aria-selected") === "true" })));
  await page.click((s) => document.querySelector(s), selector);
  await page.waitFor(() => document.querySelector("[data-select-list]") === null, { what: "the list to close" });
  return options;
}

/** Picks the option of that value: opens the list, clicks the row, waits for the list to go. Throws when the list has no such option. */
export async function chooseIn(page, selector, value) {
  await openSelect(page, selector);
  const has = await page.evaluate((v) => [...document.querySelectorAll('[data-select-list] [role="option"]')].some((o) => o.dataset.value === v), value);
  if (!has) {
    await page.click((s) => document.querySelector(s), selector);
    throw new Error(`no option ${JSON.stringify(value)} in ${selector}`);
  }
  await page.click((v) => [...document.querySelectorAll('[data-select-list] [role="option"]')].find((o) => o.dataset.value === v), value);
  await page.waitFor(() => document.querySelector("[data-select-list]") === null, { what: "the list to close after a pick" });
  await frame(page);
}
