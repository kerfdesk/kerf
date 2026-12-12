// v1.2.3, the keyboard and the kill switches of the dialogs, in a real browser (UI audit rows 1, 4, 6 and 7):
//   - Setup is a modal dialog for the keyboard: role="dialog" and aria-modal, the focus moves in when it opens, Tab goes round its controls and then
//     CANCEL ALL and FLATTEN ALL, Esc closes it and the focus goes back to the SETUP button; the desk's hotkeys stay silent behind it;
//   - while a modal dialog is open the two kill switches are not under its veil: undimmed, hit-testable (five points) and a real click reaches the
//     core with the dialog still open; the FLATTEN ALL dialog and Quit keep the veil whole;
//   - the command palette holds the keyboard (Tab stays in, Esc closes wherever the focus is);
//   - popovers and menus take the focus when they open and give it back to their button on Esc (Desk Health, the Execution scorecard, the leverage
//     popover, the market list, the chart's Tools and Draw menu), also when Tab had walked out of them.
// On the simulated core as a real desk; at 1366x768 and 1280x720. Every test fails on any pageerror / console.error. Needs Chrome, Chromium or Edge.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v123-modal-keys");
});

after(async () => {
  await desk?.stop();
});

const SIZES = [
  [1366, 768],
  [1280, 720],
];
const errors = () => desk.page.errors.filter((e) => !/favicon/i.test(e));

/** The element that has the keyboard: its tag and what names it. */
const active = () =>
  desk.page.evaluate(() => {
    const a = document.activeElement;
    return a ? `${a.tagName.toLowerCase()} ${(a.getAttribute("aria-label") || a.innerText || a.value || "").replace(/\s+/g, " ").trim().slice(0, 30)}` : "none";
  });
const activeIn = (selector) => desk.page.evaluate((s) => Boolean(document.activeElement && document.querySelector(s)?.contains(document.activeElement)), selector);
const onKill = () => desk.page.evaluate(() => Boolean(document.activeElement?.closest("[data-kill-switches]")));
const press = async (key, code = key, vk = 0, modifiers = 0) => {
  await desk.page.cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", key, code, windowsVirtualKeyCode: vk, modifiers });
  await desk.page.cdp("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: vk, modifiers });
  await desk.frame();
};
const tab = (shift = false) => press("Tab", "Tab", 9, shift ? 8 : 0);
const escape = () => press("Escape", "Escape", 27);
/** How many of the five points of each kill switch (four corners and the middle) the button itself answers at. */
const killHits = () =>
  desk.page.evaluate(() =>
    [...document.querySelectorAll("[data-kill-switches] button")].map((b) => {
      const r = b.getBoundingClientRect();
      const points = [[r.left + 2, r.top + 2], [r.right - 2, r.top + 2], [r.left + 2, r.bottom - 2], [r.right - 2, r.bottom - 2], [r.left + r.width / 2, r.top + r.height / 2]];
      return points.filter(([x, y]) => {
        const top = document.elementFromPoint(x, y);
        return top === b || b.contains(top);
      }).length;
    }),
  );
/** The colour a kill switch is painted over: the veil must not dim it. */
const posted = (route) => desk.requests(route);
const open = async (size, options = {}) => {
  await desk.open({ width: size[0], height: size[1], labs: false, ...options });
  await desk.asRealDesk();
  await desk.dismissToasts();
};
const openSetup = async () => {
  await desk.page.click(() => document.querySelector("header [data-setup-button]"));
  await desk.page.waitFor(() => document.querySelector("[data-setup]") !== null, { what: "Setup" });
  await desk.settled();
};

for (const size of SIZES) {
  const at = `${size[0]}x${size[1]}`;

  test(`${at}: Setup is a modal dialog for the keyboard: role, focus in, Tab round the dialog and the two kill switches, Esc, focus back on SETUP, hotkeys silent`, { skip }, async () => {
    await open(size);
    await openSetup();
    const dialog = await desk.page.evaluate(() => {
      const el = document.querySelector("[data-setup] .modal");
      return { role: el.getAttribute("role"), modal: el.getAttribute("aria-modal"), label: el.getAttribute("aria-label") };
    });
    assert.deepEqual(dialog, { role: "dialog", modal: "true", label: "Setup" });
    assert.equal(await activeIn("[data-setup] .modal"), true, "the focus moved into Setup when it opened");
    assert.match(await active(), /^input Search Setup/);
    // the dialog sits below the bar, so its card does not lie over the two buttons
    const clear = await desk.page.evaluate(() => {
      const card = document.querySelector("[data-setup] .modal").getBoundingClientRect();
      const kill = document.querySelector("[data-kill-switches]").getBoundingClientRect();
      return card.top >= kill.bottom;
    });
    assert.equal(clear, true, "the Setup card starts below the bar");
    assert.deepEqual(await killHits(), [5, 5], "both kill switches answer at all five points over the veil");

    // Tab: round the dialog, then CANCEL ALL, then FLATTEN ALL, then the dialog again; never the page behind
    const stops = [];
    for (let i = 0; i < 80; i += 1) {
      await tab();
      const inside = await activeIn("[data-setup] .modal");
      const kill = await onKill();
      assert.ok(inside || kill, `Tab stayed in the dialog or on a kill switch (${await active()})`);
      stops.push(kill ? `kill:${await active()}` : "dialog");
      if (kill && stops.filter((s) => s.startsWith("kill:")).length === 2) {
        await tab();
        assert.equal(await activeIn("[data-setup] .modal"), true, "after FLATTEN ALL the focus goes round to the dialog");
        break;
      }
    }
    assert.deepEqual(stops.filter((s) => s !== "dialog").map((s) => s.toLowerCase()), ["kill:button cancel all", "kill:button flatten all"], "the two kill switches are the last two stops, in that order");
    // Shift+Tab from the first stop goes to the last one: FLATTEN ALL
    await desk.page.evaluate(() => document.querySelector("[data-setup-search]").focus());
    await tab(true);
    assert.match(await active(), /^button flatten all/i, "Shift+Tab from the search goes to FLATTEN ALL");

    // the hotkeys stay silent behind Setup: the key of the help list opens nothing (in the search field it is typed text, on a button it is no key of the desk)
    await desk.page.evaluate(() => document.querySelector("[data-setup-search]").focus());
    await desk.page.cdp("Input.insertText", { text: "?" });
    assert.equal(await desk.exists("[data-hotkey-help]"), false, "typing ? in the search opens no help");
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-setup-search]").value), "?");
    await desk.page.evaluate(() => (document.querySelector("[data-setup-search]").value = ""));
    await tab();
    await press("?", "Slash", 191, 8);
    assert.equal(await desk.exists("[data-hotkey-help]"), false, "? with the focus on a button of Setup opens no help");

    // Ctrl+K still opens the palette over Setup (Setup is a dialog, no question to answer); Esc closes the palette only and the keyboard goes back into Setup
    await desk.chord("k", "KeyK", 2, 75);
    await desk.page.waitFor(() => document.querySelector('[role="dialog"][aria-label="Search markets and commands"]') !== null, { what: "the palette over Setup" });
    await escape();
    await desk.page.waitFor(() => document.querySelector('[role="dialog"][aria-label="Search markets and commands"]') === null, { what: "the palette closed" });
    assert.equal(await desk.exists("[data-setup]"), true, "Setup is still open after the palette's Esc");
    assert.equal(await activeIn("[data-setup] .modal"), true, "the keyboard is back in Setup");

    // Esc closes Setup and the keyboard is back on the button that opened it
    await escape();
    await desk.page.waitFor(() => document.querySelector("[data-setup]") === null, { what: "Setup closed" });
    assert.match(await active(), /^button Setup/, "after Esc the focus is on SETUP");
    assert.equal(await desk.page.evaluate(() => document.activeElement.hasAttribute("data-setup-button")), true);
    assert.deepEqual(errors(), []);
  });

  test(`${at}: a click on CANCEL ALL over an open modal dialog reaches the core and the dialog stays; FLATTEN ALL takes its two clicks`, { skip }, async () => {
    await open(size, { labs: true });
    // Setup, the list of hotkeys (a Modal of the header), the palette (its own veil), the Connect Wallet wizard (its own veil), the rule editor (the Modal of ui.tsx)
    const dialogs = [
      { name: "Setup", open: openSetup, up: "[data-setup]" },
      {
        name: "hotkeys",
        open: async () => {
          await desk.page.click(() => document.querySelector('header [aria-label="Help and hotkeys"]'));
          await desk.page.waitFor(() => document.querySelector("[data-hotkey-help]") !== null, { what: "the hotkey list" });
        },
        up: "[data-hotkey-help]",
      },
      {
        name: "palette",
        open: async () => {
          await desk.palette("");
        },
        up: '[role="dialog"][aria-label="Search markets and commands"]',
      },
      {
        // the Connect Wallet wizard: its card stands below the bar even in a 720 px window, so the two buttons are not under it
        name: "connect wallet wizard",
        open: async () => {
          await desk.page.click(() => document.querySelector("[data-hdr-account]"));
          await desk.page.waitFor(() => document.querySelector("[data-connect-wizard]") !== null, { what: "the Connect Wallet wizard" });
        },
        up: "[data-connect-wizard]",
      },
      {
        name: "rule editor",
        open: async () => {
          await desk.bottomTab("^Rules");
          await desk.page.click(() => document.querySelector("[data-rule-new]"));
          await desk.page.waitFor(() => document.querySelector("[data-rule-editor]") !== null, { what: "the rule editor" });
        },
        up: "[data-rule-editor]",
      },
    ];
    for (const dialog of dialogs) {
      await dialog.open();
      await desk.settled();
      assert.equal(await desk.exists(dialog.up), true, `${dialog.name} is open`);
      assert.deepEqual(await killHits(), [5, 5], `${dialog.name}: both kill switches answer at all five points`);
      // not dimmed: the veil is cut open over them, so the pixel under the middle of the button is the button's own
      const dimmed = await desk.page.evaluate(() => {
        const b = document.querySelector("[data-kill-switches] button");
        const r = b.getBoundingClientRect();
        let n = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        while (n && n !== b) n = n.parentElement;
        return n !== b;
      });
      assert.equal(dimmed, false, `${dialog.name}: nothing lies over CANCEL ALL`);
      await desk.clearRequests();
      await desk.page.click(() => document.querySelector("[data-kill-switches] button"));
      await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path.split("?")[0] === "/api/cancel-all"), { what: `${dialog.name}: CANCEL ALL reaching the core` });
      assert.equal((await posted("/api/cancel-all")).length, 1, `${dialog.name}: one cancel-all`);
      assert.equal(await desk.exists(dialog.up), true, `${dialog.name} stays open after the click`);
      // FLATTEN ALL: the first click arms it (no request), the second sends it
      await desk.clearRequests();
      await desk.page.click(() => document.querySelectorAll("[data-kill-switches] button")[1]);
      assert.equal((await posted("/api/flatten-all")).length, 0, `${dialog.name}: the first click on FLATTEN ALL only arms it`);
      assert.match(await desk.page.evaluate(() => document.querySelectorAll("[data-kill-switches] button")[1].textContent.trim()), /confirm flatten/i);
      await desk.page.click(() => document.querySelectorAll("[data-kill-switches] button")[1]);
      await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path.split("?")[0] === "/api/flatten-all"), { what: `${dialog.name}: FLATTEN ALL reaching the core` });
      assert.equal(await desk.exists(dialog.up), true, `${dialog.name} stays open after FLATTEN ALL`);
      await escape();
      await desk.settled();
    }
    assert.deepEqual(errors(), []);
  });

  test(`${at}: the FLATTEN ALL dialog and Quit keep their veil whole (the two kill switches are under it, no extra stops)`, { skip }, async () => {
    await open(size);
    // Quit: the desk is leaving
    await desk.page.click(() => document.querySelector("header [data-quit-button]"));
    await desk.page.waitFor(() => document.querySelector("[data-quit-dialog]") !== null, { what: "the Quit dialog" });
    await desk.settled();
    assert.deepEqual((await killHits()).map((n) => n < 5), [true, true], "under the Quit veil");
    for (let i = 0; i < 6; i += 1) {
      await tab();
      assert.equal(await onKill(), false, "Quit has no kill-switch stops");
    }
    await escape();
    await desk.page.waitFor(() => document.querySelector("[data-quit-dialog]") === null, { what: "Quit closed" });
    // FLATTEN ALL's own question
    await desk.palette("flatten");
    await desk.page.evaluate(() => document.querySelector('[data-overlay] [data-command="flatten-all"]')?.click());
    await desk.page.waitFor(() => document.querySelector("[data-flatten-dialog]") !== null, { what: "the Flatten dialog" });
    await desk.settled();
    assert.deepEqual((await killHits()).map((n) => n < 5), [true, true], "under the veil of the FLATTEN ALL dialog");
    for (let i = 0; i < 8; i += 1) {
      await tab();
      assert.equal(await onKill(), false, "the FLATTEN ALL dialog has no kill-switch stops");
      assert.equal(await activeIn("[data-flatten-dialog] .modal"), true);
    }
    await escape();
    assert.deepEqual(errors(), []);
  });

  test(`${at}: the command palette holds the keyboard: Tab stays in (field, then the two kill switches), Esc closes wherever the focus is, the focus goes back`, { skip }, async () => {
    await open(size);
    await desk.page.evaluate(() => document.querySelector('header [aria-label="Help and hotkeys"]').focus());
    await desk.chord("k", "KeyK", 2, 75);
    await desk.page.waitFor(() => document.querySelector('[data-overlay] input[placeholder^="Search"]') !== null, { what: "the palette" });
    assert.equal(await activeIn('[role="dialog"][aria-label="Search markets and commands"]'), true, "the focus is in the palette field");
    const seen = [];
    for (let i = 0; i < 6; i += 1) {
      await tab();
      const inPalette = await activeIn('[role="dialog"][aria-label="Search markets and commands"]');
      const kill = await onKill();
      assert.ok(inPalette || kill, `Tab stays in the palette or on a kill switch (${await active()})`);
      seen.push(inPalette ? "palette" : await active());
    }
    assert.deepEqual(seen.slice(0, 3).map((s) => s.toLowerCase()), ["button cancel all", "button flatten all", "palette"], "field, CANCEL ALL, FLATTEN ALL, round");
    // the focus is on a kill switch now: Esc still closes the palette
    await tab();
    assert.equal(await onKill(), true);
    await escape();
    await desk.page.waitFor(() => document.querySelector('[data-overlay] input[placeholder^="Search"]') === null, { what: "the palette closed by Esc from a kill switch" });
    assert.match(await active(), /^button Help and hotkeys/, "the focus went back to where it was before the palette");
    assert.deepEqual(errors(), []);
  });

  test(`${at}: Desk Health and the Execution scorecard take the focus on opening and give it back to their button on Esc`, { skip }, async () => {
    await open(size);
    const health = '[role="dialog"][aria-label="Desk Health & Guardrails"]';
    await desk.page.click(() => document.querySelector("[data-desk-health]"));
    await desk.page.waitFor((s) => document.querySelector(s) !== null, { args: [health], what: "Desk Health" });
    await desk.page.waitFor((s) => document.querySelector(s)?.contains(document.activeElement), { args: [health], what: "the focus inside Desk Health" });
    // Tab walks out of the popover (it is no trap); Esc still closes it and brings the keyboard back to its button
    for (let i = 0; i < 40; i += 1) {
      await tab();
      if (!(await activeIn(health))) break;
    }
    await escape();
    await desk.page.waitFor((s) => document.querySelector(s) === null, { args: [health], what: "Desk Health closed" });
    assert.equal(await desk.page.evaluate(() => document.activeElement?.hasAttribute("data-desk-health")), true, "after Esc the focus is on the Desk Health button");

    // the scorecard, from the Fee savings row
    const card = '[role="dialog"][aria-label="Execution scorecard"]';
    await desk.page.click(() => document.querySelector("[data-desk-health]"));
    await desk.page.waitFor((s) => document.querySelector(s) !== null, { args: [health], what: "Desk Health again" });
    await desk.page.click(() => document.querySelector('[data-health-row="fees"]'));
    await desk.page.waitFor((s) => document.querySelector(s)?.contains(document.activeElement), { args: [card], what: "the focus inside the scorecard" });
    await escape();
    await desk.page.waitFor((s) => document.querySelector(s) === null, { args: [card], what: "the scorecard closed" });
    assert.equal(await desk.page.evaluate(() => document.activeElement?.hasAttribute("data-desk-health")), true, "after Esc the focus is on the Desk Health button, not on the body or on Setup");
    assert.deepEqual(errors(), []);
  });

  test(`${at}: the leverage popover, the market list, the chart's Tools and the Draw menu take the focus and give it back on Esc, also after Tab walked out`, { skip }, async () => {
    await open(size, { labs: true });
    await desk.page.click(() => document.querySelector('[data-cockpit-mode="clean"]'));
    await desk.page.waitFor(() => document.querySelector("[data-workspace]") !== null, { what: "the Clean workspace" });
    await desk.run(8);
    // the chart's first-use hints are no part of this
    await desk.page.evaluate(() => document.querySelectorAll("button").forEach((b) => (/^got it$/i.test(b.textContent.trim()) || b.hasAttribute("data-chart-hint-ok")) && b.click()));
    await desk.settled();
    const cases = [
      { name: "leverage popover", button: "[data-ticket] [data-leverage-button] > button", popover: "[data-leverage-popover]" },
      { name: "market list", button: "[data-market-switch]", popover: "[data-market-popover]" },
      { name: "chart Tools", button: "[data-chart-tools-toggle]", popover: "[data-chart-tools-over]" },
      { name: "chart Draw menu", button: '[data-strip-menu="draw"]', popover: '[data-strip-menu-list="draw"]' },
    ];
    for (const one of cases) {
      assert.equal(await desk.exists(one.button), true, `${one.name}: its button is on screen at ${at}`);
      await desk.page.click((s) => document.querySelector(s), one.button);
      await desk.page.waitFor((s) => document.querySelector(s) !== null, { args: [one.popover], what: one.name });
      await desk.page.waitFor((s) => document.querySelector(s)?.contains(document.activeElement), { args: [one.popover], what: `the focus inside the ${one.name}` });
      // Tab until the focus has left it (a menu is no trap), then Esc
      for (let i = 0; i < 60; i += 1) {
        await tab();
        if (!(await activeIn(one.popover))) break;
      }
      await escape();
      await desk.page.waitFor((s) => document.querySelector(s) === null, { args: [one.popover], what: `the ${one.name} closed by Esc` });
      assert.equal(await desk.page.evaluate((s) => document.activeElement === document.querySelector(s), one.button), true, `${one.name}: after Esc the focus is on its button (${await active()})`);
    }
    assert.deepEqual(errors(), []);
  });
}
