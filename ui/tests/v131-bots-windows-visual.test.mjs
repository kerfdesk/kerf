// v1.3.1, Bots: each of the three panels (the list, the card, the activity) lives in a window of its own (`?pop=panel&kind=bots-*`),
// and the Bots page gives the room of a panel that is in a window to the others, says which are out and takes them back. In a real
// browser on the desk's simulated core. The page of the test plays the other window on the desk's channel (`kerf-pop-<port>`): a
// window says "alive" every two seconds and "closed" when it goes.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";
import { flatPressables } from "./pressables.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("bots-windows");
});

after(async () => {
  await desk?.stop();
});

const SIZE = [1440, 900];

async function openBots() {
  await desk.open({ width: SIZE[0], height: SIZE[1], desk: "modes", labs: false, query: "&bots=1" });
  await desk.key("F8", { windowsVirtualKeyCode: 119 });
  await desk.page.waitFor(() => document.querySelector("[data-bots-page]") !== null && document.querySelector("[data-bots-loading]") === null, { what: "the BOTS mode" });
  await desk.frame();
}

const openWindow = (kind, size, query = "&bots=1") =>
  desk.open({ width: size[0], height: size[1], desk: "modes", labs: false, query: `${query}&pop=panel&kind=${kind}`, ready: () => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelector("[data-bots-pop]") !== null });

const panes = () => desk.page.evaluate(() => [...document.querySelectorAll("[data-bots-pane]")].map((el) => el.dataset.botsPane));
const note = () => desk.page.evaluate(() => document.querySelector("[data-bots-windows-note]")?.innerText.replace(/\s+/g, " ").trim() ?? null);
const click = (selector) => desk.page.click((s) => document.querySelector(s), selector);

/** another window of the desk says this on the desk's channel */
async function say(kind, panel) {
  await desk.page.evaluate(
    (kind, panel) => {
      const channel = new BroadcastChannel(`kerf-pop-${location.port.replace(/[^0-9]/g, "") || "0"}`);
      channel.postMessage({ kind, name: `kerf-pop-panel-bots-${panel}` });
      channel.close();
    },
    kind,
    panel,
  );
  await desk.frame();
}

const until = (fn, what, args = []) => desk.page.waitFor(fn, { what, args });

/** nothing of the page runs past the window's edge, and no text sits on another */
const fits = () =>
  desk.page.evaluate(() => {
    const root = document.querySelector("[data-bots-pop], [data-bots-page]");
    const box = root.getBoundingClientRect();
    return { right: Math.round(box.right), bottom: Math.round(box.bottom), width: innerWidth, height: innerHeight, scroll: document.documentElement.scrollWidth };
  });

test("a panel in a window of its own leaves the page: the others take its room, the page says which is out and takes it back", { skip }, async () => {
  await openBots();
  assert.deepEqual(await panes(), ["list", "log", "card"]);
  assert.equal(await note(), null, "nothing is said while every panel is here");

  // the card goes to a window: the list and the activity take the whole page
  await say("alive", "card");
  await until(() => document.querySelector("[data-bots-pane=card]") === null, "the card leaving the page");
  assert.deepEqual(await panes(), ["list", "log"]);
  assert.match(await note(), /^Bot card is in its own window ?· ?Put back$/);
  const wide = await desk.page.evaluate(() => {
    const list = document.querySelector("[data-bots-pane=list]").getBoundingClientRect();
    const page = document.querySelector("[data-bots-page]").getBoundingClientRect();
    return { right: Math.round(page.right - list.right), left: Math.round(list.left - page.left) };
  });
  assert.ok(wide.right <= 8 && wide.left <= 8, `the list runs to both edges of the page: ${JSON.stringify(wide)}`);
  assert.deepEqual(await desk.page.evaluate(flatPressables, "[data-bots-page]"), [], "what is pressed looks it");

  // the menu of the panels says so in the card's row, and the row brings it back
  await click("[data-bots-panels] button");
  await until(() => document.querySelector("[data-bots-panel-item=card][data-bots-panel-out]") !== null, "the card's row of the menu");
  assert.match(await desk.page.evaluate(() => document.querySelector("[data-bots-panel-item=card][data-bots-panel-out]").innerText.replace(/\s+/g, " ")), /Bot card.*in a window/);
  await desk.key("Escape");

  // the list goes too: the bar stays, the activity has the page
  await say("alive", "list");
  await until(() => document.querySelector("[data-bots-pane=list]") === null, "the list leaving the page");
  assert.deepEqual(await panes(), ["bar", "log"]);
  assert.match(await note(), /^Bots and Bot card are in their own windows/);

  // all three: the page keeps its buttons and offers each panel back
  await say("alive", "log");
  await until(() => document.querySelector("[data-bots-pane=none]") !== null, "the page with no panel");
  assert.deepEqual(await panes(), ["bar", "none"]);
  const none = await desk.page.evaluate(() => ({
    text: document.querySelector("[data-bots-pane=none]").innerText.replace(/\s+/g, " ").trim(),
    back: [...document.querySelectorAll("[data-bots-pane=none] [data-bots-put-back]")].map((b) => `${b.dataset.botsPutBack}: ${b.innerText.trim()}`),
  }));
  assert.match(none.text, /^Bots, Bot card and Activity are in their own windows\. The buttons above stay here\./);
  assert.deepEqual(none.back, ["list: Put Bots back", "card: Put Bot card back", "log: Put Activity back"]);
  assert.ok(await desk.has("^Connect a bot$", "[data-bots-page]"), "Connect a bot stays on the page");
  assert.deepEqual(await desk.page.evaluate(flatPressables, "[data-bots-page]"), []);
  assert.deepEqual(desk.page.errors, []);

  // Put back asks the window to close and shows the panel at once; a window closed by its own cross says so itself
  const asked = await desk.page.evaluate(
    () =>
      new Promise((done) => {
        const channel = new BroadcastChannel(`kerf-pop-${location.port.replace(/[^0-9]/g, "") || "0"}`);
        channel.onmessage = (e) => {
          if (e.data?.kind !== "close") return;
          channel.close();
          done(e.data);
        };
        document.querySelector("[data-bots-put-back=card]").click();
        setTimeout(() => done(null), 3_000);
      }),
  );
  assert.deepEqual(asked, { kind: "close", name: "kerf-pop-panel-bots-card" }, "the window is asked to close");
  await until(() => document.querySelector("[data-bots-pane=card]") !== null, "the card back on the page");
  await say("closed", "list");
  await until(() => document.querySelector("[data-bots-pane=list]") !== null, "the list back on the page");
  assert.deepEqual(await panes(), ["list", "card"]);
  assert.match(await note(), /^Activity is in its own window/);
  await click("[data-bots-put-back=all]");
  await until(() => document.querySelector("[data-bots-pane=log]") !== null, "the activity back on the page");
  assert.deepEqual(await panes(), ["list", "log", "card"]);
  assert.equal(await note(), null);
});

test("the window of each panel: the list with its bar, the chosen bot's card, the activity with its three views; all fit and what is pressed looks it", { skip }, async () => {
  // the list: the bar's buttons, the rows, and Connect a bot opens in this window
  await openWindow("bots-list", [900, 520]);
  await desk.run(30);
  await until(() => document.querySelectorAll("[data-bots-pop=list] [data-bot-row]").length === 5, "the five bots in the list's window");
  assert.ok(await desk.has("^Connect a bot$", "[data-bots-pop=list]"), "Connect a bot is in the list's window");
  assert.equal(await desk.exists("[data-bots-pop] [data-bots-panels]"), false, "the menu of the panels belongs to the page");
  let fit = await fits();
  assert.ok(fit.right <= fit.width && fit.bottom <= fit.height && fit.scroll <= fit.width, JSON.stringify(fit));
  assert.deepEqual(await desk.page.evaluate(flatPressables, "[data-bots-pop]"), []);
  await desk.press("^Connect a bot$", "[data-bots-pop]");
  await until(() => document.querySelector("[data-connect-screen=ask]") !== null, "Connect a bot in the list's window");
  await desk.key("Escape");
  // a bot chosen here is the one the card's window shows: the choice is kept for every window of the desk
  await click("[data-bot-row='3']");
  await until(() => localStorage.getItem("kerf.bots.chosen") === "3", "the chosen bot kept");
  assert.deepEqual(desk.page.errors, []);

  // the card: the bot chosen in another window, and it follows a new choice at once
  await openWindow("bots-card", [420, 760]);
  await desk.run(30);
  await until(() => document.querySelector("[data-bots-pop=card] [data-bot-card]") !== null, "a card in the card's window");
  const first = await desk.page.evaluate(() => document.querySelector("[data-bot-card]").dataset.botCard);
  await desk.page.evaluate(
    (other) => {
      localStorage.setItem("kerf.bots.chosen", other);
      window.dispatchEvent(new StorageEvent("storage", { key: "kerf.bots.chosen", newValue: other, storageArea: localStorage }));
    },
    first === "2" ? "4" : "2",
  );
  await until((was) => document.querySelector("[data-bot-card]")?.dataset.botCard !== was, "the card of the bot chosen in another window", [first]);
  fit = await fits();
  assert.ok(fit.right <= fit.width && fit.bottom <= fit.height && fit.scroll <= fit.width, JSON.stringify(fit));
  assert.deepEqual(await desk.page.evaluate(flatPressables, "[data-bots-pop]"), []);
  assert.deepEqual(desk.page.errors, []);

  // the activity: its three views as tabs of the window's head, each filling the window
  await openWindow("bots-log", [900, 520]);
  await desk.run(30);
  await until(() => document.querySelectorAll("[data-bots-pop=log] [role=tab]").length === 3, "the three views of the activity");
  const tabs = await desk.page.evaluate(() => [...document.querySelectorAll("[data-bots-pop=log] [role=tab]")].map((t) => `${t.innerText.replace(/\s+/g, " ").trim()}${t.getAttribute("aria-selected") === "true" ? " *" : ""}`));
  assert.match(tabs[0], /^Activity/);
  assert.match(tabs[1], /^Orders in flight/);
  assert.match(tabs[2], /^Refused/);
  assert.equal(tabs.filter((t) => t.endsWith(" *")).length, 1, JSON.stringify(tabs));
  await desk.page.click(() => [...document.querySelectorAll("[data-bots-pop=log] [role=tab]")].find((t) => t.getAttribute("aria-selected") !== "true"));
  await desk.frame();
  fit = await fits();
  assert.ok(fit.right <= fit.width && fit.bottom <= fit.height && fit.scroll <= fit.width, JSON.stringify(fit));
  assert.deepEqual(await desk.page.evaluate(flatPressables, "[data-bots-pop]"), []);
  assert.deepEqual(desk.page.errors, []);

  // no bot yet: the list's window says how one connects, with the same four cards and the row of a bot that runs somewhere else
  await openWindow("bots-list", [900, 520], "&bots=empty");
  await until(() => document.querySelector("[data-bots-pop=list] [data-bots-empty]") !== null, "the empty list's window");
  assert.deepEqual(
    await desk.page.evaluate(() => [...document.querySelectorAll("[data-bots-pop] [data-connect-press]")].map((b) => b.dataset.connectPress)),
    ["ai", "code", "freqtrade", "sample", "cloud"],
  );
  assert.deepEqual(desk.page.errors, []);
});
