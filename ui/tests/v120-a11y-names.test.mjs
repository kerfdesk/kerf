// v1.2.0, finding 15 of the live session: "the accessible name of the button `Capped IOC (safe)` comes from the caption next to it; the switch
// `Execution hotkeys` has no caption of its own". Tested through the browser's accessibility tree (Chrome's own computation of the names:
// `Accessibility.queryAXTree`), not through attributes:
//   - `Field` no longer wraps a group of buttons in a <label> (a label must wrap or point at ONE form control: around a group it named the first button
//     with the whole caption and passed a click on the caption to it); `Segmented` is a group named by the Field's caption, each button is named
//     by its own visible text;
//   - the switches of Setup, Risk & Execution carry their stable name (`Execution hotkeys`, `Unwind spot carry legs`, ...), the state is `aria-checked`.
//
// In headless Chrome on the sandbox at 1280x720 and 1920x1080, every test fails on any pageerror / console.error.
// KERF_SHOTS=<folder> saves screenshots. Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v120-a11y");
});

after(async () => {
  await desk?.stop();
});

const SIZES = [
  [1280, 720],
  [1920, 1080],
];
const SHOTS = process.env.KERF_SHOTS ? path.resolve(process.env.KERF_SHOTS) : null;
const shot = async (name) => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await desk.dismissToasts();
  await desk.settled();
  await desk.page.screenshot(path.join(SHOTS, `${name}.png`));
};
const errors = () => desk.page.errors.filter((e) => !/favicon/i.test(e));
const GOT_IT = () => desk.page.evaluate(() => document.querySelectorAll("button").forEach((b) => /^got it$/i.test(b.textContent.trim()) && b.click()));

/** The accessibility tree, asked like `getByRole(role, { name, exact: true })`: every node of the subtree (the document, or `within`'s backend node) with this role and exactly this name. */
async function byRole(role, name, within = null) {
  const cdp = desk.page.cdp;
  await cdp("DOM.enable");
  const subject = within ?? { nodeId: (await cdp("DOM.getDocument", { depth: 0 })).root.nodeId };
  const { nodes } = await cdp("Accessibility.queryAXTree", { ...subject, accessibleName: name, role });
  // a node of the tree that is not ignored, with the name asked for
  return nodes.filter((n) => !n.ignored && n.role?.value === role && n.name?.value === name);
}
const backendOf = (nodes) => ({ backendNodeId: nodes[0].backendDOMNodeId });

async function openSetupRisk(level = "advanced") {
  await desk.press("^Setup$", "header");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-setup]")), { what: "Setup" });
  await desk.page.click((l) => document.querySelector(`[data-level="${l}"]`), level);
  await desk.page.click(() => document.querySelector('[data-setup-tab-button="risk"]'));
  await desk.page.waitFor(() => document.querySelector('[data-setup-control="flatten-cap"]') !== null, { what: "the Risk & Execution tab" });
  await desk.settled();
}

for (const size of SIZES) {
  const [width, height] = size;
  const at = `${width}x${height}`;

  test(`${at}: Capped IOC (safe) is named by its own words inside the group named Close with; a click on the caption presses nothing`, { skip }, async () => {
    await desk.open({ width, height });
    await GOT_IT();
    await openSetupRisk();
    const groups = await byRole("group", "Close with");
    assert.equal(groups.length, 1, "exactly one group named Close with");
    const capped = await byRole("button", "Capped IOC (safe)", backendOf(groups));
    assert.equal(capped.length, 1, "exactly one button named Capped IOC (safe) inside it");
    assert.equal(capped[0].name.value, "Capped IOC (safe)", "named by its own text, not by the caption beside it");
    const escalating = await byRole("button", "Escalating IOC: 2% -> 5% -> 10%", backendOf(groups));
    assert.equal(escalating.length, 1, "and the other segment by its own text");
    // nothing else in the page has these names (the exact name, as getByRole(..., { exact: true }) would match)
    assert.equal((await byRole("button", "Capped IOC (safe)")).length, 1);
    // the group is not inside a <label>: a click on the caption must not press its first button
    assert.equal(await desk.page.evaluate(() => document.querySelectorAll("label .seg-group, label [role=group]").length), 0, "no group of buttons in a label anywhere on the page");
    await desk.post("/api/flatten/config", { mode: "escalating" });
    await desk.run(2);
    await desk.page.waitFor(() => window.__KERF_SANDBOX__.desk().state().flatten.mode === "escalating", { what: "escalating" });
    await desk.clearRequests();
    await desk.page.click(() => [...document.querySelectorAll('[data-setup-control="flatten-cap"] .label')].find((el) => el.textContent.trim() === "Close with"));
    await desk.run(2);
    assert.equal((await desk.requests("/api/flatten/config")).length, 0, "a click on the caption sent nothing");
    assert.equal(await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().state().flatten.mode), "escalating", "and the mode stayed");
    // the button itself still works, pressed state included
    await desk.page.click(() => [...document.querySelectorAll('[data-setup-control="flatten-cap"] button')].find((b) => b.textContent.trim() === "Capped IOC (safe)"));
    await desk.page.waitFor(() => window.__KERF_SANDBOX__.desk().state().flatten.mode === "capped", { what: "capped" });
    await desk.run(2);
    assert.equal(await desk.page.evaluate(() => [...document.querySelectorAll('[data-setup-control="flatten-cap"] button')].find((b) => b.textContent.trim() === "Capped IOC (safe)").getAttribute("aria-pressed")), "true");
    await shot(`e-${at}-14-close-with`);
    assert.deepEqual(errors(), [], "no console error");
  });

  test(`${at}: every segmented control of Setup, Risk & Execution is a group named by its caption, its buttons by their own words`, { skip }, async () => {
    await desk.open({ width, height });
    await GOT_IT();
    await openSetupRisk("advanced");
    // the Field + Segmented pairs of the tab, by the caption each stands under
    const pairs = [
      ["Size is given as", ["Notional $", "Size", "Risk $", "Risk % Eq."]],
      ["Close with", ["Capped IOC (safe)", "Escalating IOC: 2% -> 5% -> 10%"]],
    ];
    for (const [caption, buttons] of pairs) {
      const groups = await byRole("group", caption);
      assert.equal(groups.length, 1, `one group named ${caption}`);
      const names = await desk.page.evaluate((c) => {
        const span = [...document.querySelectorAll("[data-setup-body] .label")].find((el) => el.textContent.trim() === c);
        const group = span?.parentElement?.parentElement?.querySelector("[role=group]");
        return group ? [...group.querySelectorAll("button")].map((b) => b.textContent.trim()) : null;
      }, caption);
      assert.ok(names, `${caption}: the group follows its caption`);
      for (const text of names) {
        const found = await byRole("button", text, backendOf(groups));
        assert.equal(found.length, 1, `${caption} > ${text}: one button, named by its own text`);
      }
      if (buttons) assert.deepEqual(names.slice(0, buttons.length).map((n) => n.toLowerCase()), buttons.map((n) => n.toLowerCase()).slice(0, names.length));
    }
    // no group of buttons stands in a label on this tab
    assert.equal(await desk.page.evaluate(() => document.querySelectorAll("[data-setup-body] label .seg-group").length), 0);
    // a Field around one input is still a label: a click on its caption reaches the input
    assert.equal(await desk.page.evaluate(() => [...document.querySelectorAll("[data-setup-body] label")].some((l) => l.querySelector("input") && l.querySelector(".label"))), true, "Fields around one control keep their <label>");
    await shot(`e-${at}-15-risk-tab`);
    assert.deepEqual(errors(), [], "no console error");
  });

  test(`${at}: the switches of Risk & Execution are named Execution hotkeys, Unwind spot carry legs, ...: the name is stable, the state is aria-checked`, { skip }, async () => {
    await desk.open({ width, height });
    await GOT_IT();
    await openSetupRisk("advanced");
    for (const name of ["Execution hotkeys", "1-click trading", "Unwind spot carry legs", "Instant Flatten (no confirm)", "Execution sounds", "Dead man's switch"]) {
      const found = await byRole("switch", name);
      assert.equal(found.length, 1, `exactly one switch named ${name}`);
    }
    // no name of these switches carries its own state any more
    const names = await desk.page.evaluate(() => [...document.querySelectorAll('[data-setup-control="exec-hotkeys"] [role=switch], [data-setup-control="flatten-unwind-spot"] [role=switch], [data-setup-control="instant-flatten"] [role=switch], [data-setup-control="one-click"] [role=switch], [data-setup-control="sounds-fills"] [role=switch], [data-setup-control="dms"] [role=switch]')].map((el) => el.getAttribute("aria-label")));
    assert.equal(names.length, 6);
    assert.ok(names.every((n) => !/: (ON|OFF|LOCKED|UNLOCKED)$/i.test(n)), JSON.stringify(names));
    // Execution hotkeys: found by name, one click flips aria-checked; the visible ON / OFF word stays where it was
    const card = '[data-setup-control="exec-hotkeys"]';
    const state = () => desk.page.evaluate((c) => ({ checked: document.querySelector(`${c} [role=switch]`).getAttribute("aria-checked"), word: document.querySelector(`${c} [data-state]`).textContent.trim() }), card);
    assert.deepEqual(await state(), { checked: "false", word: "Off" }, "off by default");
    const hotkeys = await byRole("switch", "Execution hotkeys", null);
    assert.equal(hotkeys.length, 1);
    await desk.page.click((c) => document.querySelector(`${c} [role=switch]`), card);
    await desk.run(2);
    assert.deepEqual(await state(), { checked: "true", word: "On" }, "one click: aria-checked flips, the word follows");
    assert.equal((await byRole("switch", "Execution hotkeys")).length, 1, "the name did not change with the state");
    await desk.page.click((c) => document.querySelector(`${c} [role=switch]`), card);
    await desk.run(2);
    assert.deepEqual(await state(), { checked: "false", word: "Off" });
    // the saved default of FLATTEN ALL: the same
    const unwind = '[data-setup-control="flatten-unwind-spot"] [role=switch]';
    assert.equal(await desk.page.evaluate((s) => document.querySelector(s).getAttribute("aria-checked"), unwind), "true");
    await desk.page.click((s) => document.querySelector(s), unwind);
    await desk.page.waitFor(() => window.__KERF_SANDBOX__.desk().state().flatten.unwind_spot === false, { what: "the core keeps it off" });
    await desk.run(2);
    assert.equal(await desk.page.evaluate((s) => document.querySelector(s).getAttribute("aria-checked"), unwind), "false");
    assert.equal((await byRole("switch", "Unwind spot carry legs")).length, 1);
    await shot(`e-${at}-16-switches`);
    assert.deepEqual(errors(), [], "no console error");
  });
}
