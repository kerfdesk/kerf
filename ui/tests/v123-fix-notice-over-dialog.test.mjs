// v1.2.3, the notice of a proposal and an open dialog (the desk's own layers over a dialog). Found at 1280x720 with two proposals waiting: the notice lay
// over the Execution scorecard's first sort button, and a press there was a press "outside" the popover, which closed it. Two halves:
//
//   1. A press on one of the desk's own layers (the notice of a proposal, the toasts; src/deskLayer.ts) is not an outside press: the dialog under it
//      stays open and the layer's button does what it says. The notice stands over the dialogs' veils too (it was under them: dimmed, and a press on its
//      place was a press on the veil). Tested with the Execution scorecard (a popover that listens on the window), Setup (its own veil), the list of
//      hotkeys (the header's dialog shell) and the rule editor (the shell of ui.tsx): press Reject on the notice - the proposal is rejected, the dialog is
//      still there; and Dismiss on a toast over the scorecard.
//   2. The notice keeps off an open dialog's box where the window has the room (the toast lane's measuring, ProposalsToasts.tsx `place`), else off its
//      controls (it may lie on its text), else it stands where it would have. At 1280x720, 1366x768 and 1920x1080, with one and with two proposals waiting,
//      over the scorecard: no overlap with the dialog, or the overlap is with its text only, never with a control of it. The sizes print where they ended.
//
// On the simulated core as a real desk. Every test fails on any pageerror / console.error. Needs Chrome, Chromium or Edge (CHROME_PATH names another one).
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";
import { captureWorkspace, presetWorkspace, viewportClass } from "../src/workspaceTree.ts";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v123-notice-over-dialog");
});

after(async () => {
  await desk?.stop();
});

const errors = () => desk.page.errors.filter((e) => !/favicon/i.test(e));
const SCORECARD = '[role="dialog"][aria-label="Execution scorecard"]';

/** the Clean workspace with its positions panel on the PROPOSALS tab (where the scorecard was first seen over the notice), or the classic page */
const cleanPrefs = (height) => {
  const ws = presetWorkspace("clean", viewportClass(height));
  const walk = (node) => (node.type === "stack" ? (node.panels.includes("positions") ? (node.active = "positions") : 0) : node.children.forEach(walk));
  walk(ws.root);
  ws.panels.positions = { ...ws.panels.positions, tab: "proposals" };
  return { "kerf.hotkeys": "on", "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { workspace: { v: 1, current: captureWorkspace(ws), name: null } } }) };
};
async function open(size, clean = false) {
  await desk.open({ width: size[0], height: size[1], prefs: clean ? cleanPrefs(size[1]) : { "kerf.hotkeys": "on" }, labs: true, workspace: clean });
  await desk.asRealDesk();
  await desk.run(2);
  await desk.dismissToasts();
}
const propose = (spec) => desk.page.evaluate((s) => window.__KERF_SANDBOX__.propose(s), spec);
const COINS = ["BTC", "ETH", "SOL"];
/** n proposals that wait, a tick apart; returns their ids */
async function waiting(n) {
  const ids = [];
  for (let i = 0; i < n; i += 1) {
    ids.push((await propose({ coin: COINS[i], side: i % 2 ? "sell" : "buy", size_usd: 30 + i, reason: "the book leans one way", client: "claude-desktop", ttl_seconds: 300 })).id);
    await desk.run(1);
  }
  await desk.page.waitFor((n) => document.querySelector("[data-proposal-card]") !== null && document.querySelector("[data-proposal-stack]").getBoundingClientRect().left >= 0, { args: [n], what: "the notice, placed" });
  await desk.page.evaluate(() => document.querySelectorAll("button").forEach((b) => /^got it$/i.test(b.textContent.trim()) && b.click()));
  return ids;
}
/** the stack measures the page again on a resize: a test asks for it and waits for the frame, not for a timer */
const replace = async () => {
  await desk.page.evaluate(() => window.dispatchEvent(new Event("resize")));
  await desk.frame();
  await desk.frame();
};

const openScorecard = async () => {
  if (!(await desk.exists("[data-proposals-scorecard]"))) await desk.bottomTab("^Proposals");
  await desk.page.waitFor(() => document.querySelector("[data-proposals-scorecard]") !== null, { what: "the Agent scorecard button" });
  await desk.page.evaluate(() => document.querySelector("[data-proposals-scorecard]").scrollIntoView({ block: "center" }));
  await desk.page.click(() => document.querySelector("[data-proposals-scorecard]"));
  await desk.page.waitFor((sel) => document.querySelector(`${sel} [data-agents-tab]`) !== null, { args: [SCORECARD], what: "the Execution scorecard" });
  await desk.settled();
};
const openSetup = async () => {
  await desk.page.click(() => document.querySelector("header [data-setup-button]"));
  await desk.page.waitFor(() => document.querySelector("[data-setup]") !== null, { what: "Setup" });
  await desk.settled();
};
const openHotkeys = async () => {
  await desk.page.click(() => document.querySelector('header [aria-label="Help and hotkeys"]'));
  await desk.page.waitFor(() => document.querySelector("[data-hotkey-help]") !== null, { what: "the hotkey list" });
  await desk.settled();
};
const openRuleEditor = async () => {
  await desk.bottomTab("^Rules");
  await desk.page.click(() => document.querySelector("[data-rule-new]"));
  await desk.page.waitFor(() => document.querySelector("[data-rule-editor]") !== null, { what: "the rule editor" });
  await desk.settled();
};

const DIALOGS = [
  { name: "the Execution scorecard (a popover that listens on the window)", open: openScorecard, up: SCORECARD },
  { name: "Setup (its own veil)", open: openSetup, up: "[data-setup]" },
  { name: "the list of hotkeys (the header's dialog shell)", open: openHotkeys, up: "[data-hotkey-help]" },
  { name: "the rule editor (the shell of ui.tsx)", open: openRuleEditor, up: "[data-rule-editor]" },
];

for (const size of [
  [1366, 768],
  [1280, 720],
]) {
  const at = `${size[0]}x${size[1]}`;
  for (const dialog of DIALOGS) {
    test(`${at}: with ${dialog.name} open, Reject on the notice rejects the proposal and the dialog stays open`, { skip }, async () => {
      await open(size);
      const [id] = await waiting(1);
      await dialog.open();
      await replace();
      // the notice is over the dialog's veil: a press on its Reject is answered by the button
      const hit = await desk.page.evaluate(() => {
        const b = document.querySelector("[data-proposal-card] [data-proposal-reject]");
        const r = b.getBoundingClientRect();
        const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return top === b || b.contains(top);
      });
      assert.equal(hit, true, `${at}: nothing lies over the notice's Reject (the dialog's veil is under it)`);
      await desk.clearRequests();
      await desk.page.click(() => document.querySelector("[data-proposal-card] [data-proposal-reject]"));
      await desk.page.waitFor(() => document.querySelector("[data-proposal-card]") === null, { what: "the notice to go after Reject" });
      assert.equal((await desk.requests(`/api/proposals/${id}/reject`)).length, 1, `${at}: one reject was sent`);
      assert.equal(await desk.exists(dialog.up), true, `${at}: ${dialog.name} is still open after the press on the notice`);
      assert.deepEqual(errors(), []);
    });
  }

  test(`${at}: with the Execution scorecard open, Dismiss on a toast dismisses it and the scorecard stays open`, { skip }, async () => {
    await open(size);
    await waiting(1);
    // a blocked key raises an ordinary toast (the desk's keys are silent once a dialog has the focus, so before the scorecard is opened: a toast lives for seconds)
    await desk.chord("b", "KeyB", 3, 66);
    await desk.page.waitFor(() => document.querySelector("[data-toast-card]") !== null || document.querySelector("[data-toast-ticker]") !== null, { what: "an ordinary toast" });
    await openScorecard();
    await desk.settled();
    await desk.page.waitFor(() => document.querySelector("[data-toast-dismiss]") !== null, { what: "the toast still up, with its Dismiss button" });
    await desk.page.click(() => document.querySelector("[data-toast-dismiss]"));
    await desk.page.waitFor(() => document.querySelector("[data-toast-card]") === null && document.querySelector("[data-toast-ticker]") === null, { what: "the toast to go after Dismiss" });
    assert.equal(await desk.exists(SCORECARD), true, `${at}: the scorecard is still open after Dismiss`);
    assert.deepEqual(errors(), []);
  });
}

test("a press that is not on a layer still closes the popover (the marker is the exemption, not a hole in it)", { skip }, async () => {
  await open([1366, 768]);
  await waiting(1);
  await openScorecard();
  await desk.page.mouse("mouseMoved", 6, 400);
  await desk.page.mouse("mousePressed", 6, 400);
  await desk.page.mouse("mouseReleased", 6, 400);
  await desk.page.waitFor((sel) => document.querySelector(sel) === null, { args: [SCORECARD], what: "the scorecard to close on a press outside it" });
  assert.deepEqual(errors(), []);
});

/** where the notice's cards stand against the scorecard: whether they touch its box, and which of its controls they touch */
const overlapWithDialog = () =>
  desk.page.evaluate((sel) => {
    const dialog = document.querySelector(sel).getBoundingClientRect();
    const cut = (a, b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
    const cards = [...document.querySelector("[data-proposal-stack]").children].map((c) => c.getBoundingClientRect()).filter((r) => r.width > 0 && r.height > 0);
    const controls = [...document.querySelector(sel).querySelectorAll('button, a[href], input, select, textarea, [role="button"], [role="tab"]')].filter((el) => el.getBoundingClientRect().width > 0 && getComputedStyle(el).visibility !== "hidden");
    const stack = document.querySelector("[data-proposal-stack]").getBoundingClientRect();
    return {
      box: cards.some((c) => cut(c, dialog)),
      controls: controls.filter((el) => cards.some((c) => cut(c, el.getBoundingClientRect()))).map((el) => (el.getAttribute("aria-label") || el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 24)),
      inWindow: stack.left >= 0 && stack.top >= 0 && stack.right <= innerWidth && stack.bottom <= innerHeight,
      covers: document.querySelector("[data-proposal-stack]").getAttribute("data-proposal-covers"),
      at: [Math.round(stack.left), Math.round(stack.top), Math.round(stack.right), Math.round(stack.bottom)],
      dialog: [Math.round(dialog.left), Math.round(dialog.top), Math.round(dialog.right), Math.round(dialog.bottom)],
    };
  }, SCORECARD);

for (const size of [
  [1280, 720],
  [1366, 768],
  [1920, 1080],
]) {
  for (const [count, clean] of [[1, false], [2, false], [1, true], [2, true]]) {
    const at = `${size[0]}x${size[1]}${clean ? " Clean workspace" : ""}`;
    test(`${at}, ${count} waiting: the notice keeps off the Execution scorecard's box, or at least off its controls`, { skip }, async () => {
      await open(size, clean);
      await waiting(count);
      await openScorecard();
      await replace();
      const seen = await overlapWithDialog();
      const ended = !seen.box ? "clear of the dialog" : seen.controls.length === 0 ? "over the dialog's text only" : "over its controls";
      console.log(`NOTICE-OVER-DIALOG ${at} ${count} waiting: ${ended} (stack ${seen.at.join(",")} dialog ${seen.dialog.join(",")} covers=${seen.covers})`);
      assert.equal(seen.inWindow, true, `${at}: the stack is inside the window: ${JSON.stringify(seen)}`);
      assert.deepEqual(seen.controls, [], `${at}: the notice lies on no control of the dialog: ${JSON.stringify(seen)}`);
      if (size[0] === 1920) assert.equal(seen.box, false, `${at}: a window this size has the room: the notice is clear of the dialog altogether: ${JSON.stringify(seen)}`);
      // and the notice is pressable where it stands: its Reject answers at its centre
      const hit = await desk.page.evaluate(() => {
        const b = document.querySelector("[data-proposal-card] [data-proposal-reject]");
        const r = b.getBoundingClientRect();
        const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return top === b || b.contains(top);
      });
      assert.equal(hit, true, `${at}: the notice's Reject answers at its centre`);
      assert.deepEqual(errors(), []);
    });
  }
}
