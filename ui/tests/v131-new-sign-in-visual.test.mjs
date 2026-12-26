// A tab that outlived its KERF (the live walk of 1.3.0, L-14). KERF quits, the tab shows "KERF stopped"; KERF is started again, with a new sign-in, and
// this tab is refused: its socket does not open and every request is a 401. The tab said "KERF stopped" and its Reconnect did nothing. It must say that
// KERF runs again and where the new sign-in comes from; once the browser has it, the same Reconnect brings the desk back.
// The page's transport is made to answer as the real desk does to a tab without the session: /api/health 200, anything else of the desk 401, no socket.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;
const SHOTS = process.env.KERF_SHOTS;

before(async () => {
  if (skip) return;
  desk = await startDesk("new-sign-in");
  if (SHOTS) mkdirSync(SHOTS, { recursive: true });
});

after(async () => {
  await desk?.stop();
});

const shot = async (name) => {
  if (!SHOTS) return;
  const { data } = await desk.page.cdp("Page.captureScreenshot", { format: "png" });
  writeFileSync(path.join(SHOTS, `${name}.png`), Buffer.from(data, "base64"));
};
const screen = () =>
  desk.page.evaluate(() => {
    const el = document.querySelector("[data-stopped-screen]");
    return el
      ? {
          state: el.getAttribute("data-stopped-state"),
          title: el.querySelector("[data-stopped-title]")?.innerText.trim() ?? "",
          words: el.querySelector("[data-stopped-words]")?.innerText.replace(/\s+/g, " ").trim() ?? "",
          reconnect: el.querySelector("[data-stopped-reconnect]") !== null,
          left: el.querySelector("[data-stopped-left]") !== null,
        }
      : null;
  });

/** The desk's address answers like a KERF that was started again: it is there (`/api/health`), and this tab is not let in. */
const refuseThisTab = () =>
  desk.page.evaluate(() => {
    const transport = window.__KERF_SANDBOX__.transport;
    window.__signIn = { socket: transport.socket, fetch: transport.fetch, tries: 0, asked: [] };
    transport.socket = () => {
      window.__signIn.tries += 1;
      const socket = { onopen: null, onclose: null, onmessage: null, close() {} };
      // refused: it ends without opening, as a WebSocket whose upgrade got a 401
      setTimeout(() => socket.onclose?.(new Event("close")), 0);
      return socket;
    };
    transport.fetch = async (route) => {
      window.__signIn.asked.push(route);
      if (route === "/api/health") return { status: 200, json: async () => ({ app: "kerf", version: "1.3.0", stopping: false }) };
      return { status: 401, json: async () => ({ ok: false, error: "not signed in: start KERF again (or run `kerf attach`), it opens the desk signed in (scripts use /api/ext/v1)" }) };
    };
  });

/** The browser got the new sign-in: the desk's address lets this tab in again. */
const letThisTabIn = () =>
  desk.page.evaluate(() => {
    const transport = window.__KERF_SANDBOX__.transport;
    transport.socket = window.__signIn.socket;
    transport.fetch = window.__signIn.fetch;
  });

test("after a quit the tab says KERF stopped; when KERF runs again and refuses the tab, Reconnect says so and names where the sign-in comes from; with the sign-in it brings the desk back", { skip }, async () => {
  await desk.open({ width: 1440, height: 900, desk: "modes", labs: false });
  await desk.post("/api/quit").catch(() => {});
  await desk.page.waitFor(() => document.querySelector("[data-stopped-reconnect]") !== null, { what: "the stopped screen after the quit" });
  const stopped = await screen();
  assert.equal(stopped.title, "KERF stopped");

  await refuseThisTab();
  await desk.page.click(() => document.querySelector("[data-stopped-reconnect]"));
  await desk.page.waitFor(() => document.querySelector("[data-stopped-screen]")?.getAttribute("data-stopped-state") === "signin", { what: "the screen that says KERF runs again with a new sign-in", timeout: 5_000 });
  const refused = await screen();
  assert.equal(refused.title, "This tab is signed out");
  assert.match(refused.words, /^KERF is running again with a new sign-in: open it from the app or run kerf attach\./);
  assert.doesNotMatch(`${refused.title} ${refused.words}`, /stopped|exited/i, "nothing says KERF is stopped: it runs");
  assert.equal(refused.reconnect, true, "Reconnect stays");
  assert.equal(refused.left, false, "what the tab last saw is the KERF before: not shown as what is open now");
  const asked = await desk.page.evaluate(() => window.__signIn.asked);
  assert.deepEqual(asked, ["/api/health", "/api/layouts"], "two requests told it, and nothing else was asked");
  // the page does not knock by itself: one try for the click, none after it
  const tries = await desk.page.evaluate(() => window.__signIn.tries);
  await new Promise((resolve) => setTimeout(resolve, 2_500));
  assert.equal(await desk.page.evaluate(() => window.__signIn.tries), tries, "no try without a person");
  await shot("signed-out-1440");

  // another refused look keeps the words
  await desk.page.click(() => document.querySelector("[data-stopped-reconnect]"));
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal((await screen()).state, "signin");

  await letThisTabIn();
  await desk.page.click(() => document.querySelector("[data-stopped-reconnect]"));
  await desk.page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelector("[data-stopped-screen]") === null, { what: "the desk back", timeout: 10_000 });
});

test("a tab whose KERF went away without a quit and came back with a new sign-in stops knocking and says the same", { skip }, async () => {
  await desk.open({ width: 1440, height: 900, desk: "modes", labs: false });
  await refuseThisTab();
  // the connection ends with no quit said: the page takes it for a break and tries again by itself
  await desk.page.evaluate(() => window.__KERF_SANDBOX__.dropSocket());
  await desk.page.waitFor(() => document.querySelector("[data-stopped-screen]")?.getAttribute("data-stopped-state") === "signin", { what: "the screen that says KERF runs again with a new sign-in", timeout: 8_000 });
  const refused = await screen();
  assert.match(refused.words, /^KERF is running again with a new sign-in: open it from the app or run kerf attach\./);
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  const tries = await desk.page.evaluate(() => window.__signIn.tries);
  await new Promise((resolve) => setTimeout(resolve, 2_500));
  assert.equal(await desk.page.evaluate(() => window.__signIn.tries), tries, "it does not knock once a second any more");
  await letThisTabIn();
  await desk.page.click(() => document.querySelector("[data-stopped-reconnect]"));
  await desk.page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelector("[data-stopped-screen]") === null, { what: "the desk back", timeout: 10_000 });
});
