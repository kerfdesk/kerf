// Setup's "Open for" link of the leverage line closed Setup and opened nothing while a ticket was on screen: only the order book's header answered it, and
// beside a ticket the header holds plain text (v1.3.1).
import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;
before(async () => {
  if (!skip) desk = await startDesk("setup-links");
});
after(async () => {
  await desk?.stop();
});

/** Setup, Account & Mode, the link of the leverage line. */
const press = async () => {
  await desk.palette("setup: account");
  await desk.page.waitFor(() => Boolean(document.querySelector('[data-command="setup:tab:account"]')), { what: "the Account row" });
  await desk.page.click(() => document.querySelector('[data-command="setup:tab:account"]'));
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-setup-leverage-open]")), { what: "the leverage line" });
  await desk.page.evaluate(() => document.querySelector("[data-setup-leverage-open]").scrollIntoView({ block: "center" }));
  await desk.page.click(() => document.querySelector("[data-setup-leverage-open]"));
};

test("the leverage link of Setup closes Setup and opens the leverage of the market", { skip }, async () => {
  await desk.open({ width: 1440, height: 900, desk: "modes", labs: false });
  await press();
  await desk.page.waitFor(() => document.querySelector("[data-leverage-popover]") !== null, { what: "the leverage control" });
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-setup]") === null), true, "Setup is closed");
  await desk.key("Escape", { windowsVirtualKeyCode: 27 });

  // Reduce only hides the leverage of the ticket: the link says where it is
  await desk.page.click(() => [...document.querySelectorAll('[role="switch"], input[type="checkbox"]')].find((el) => /reduce only/i.test(el.getAttribute("aria-label") ?? el.closest("label")?.textContent ?? "") && el.getClientRects().length > 0));
  await press();
  await desk.page.waitFor(() => /Leverage is on the Margin line of the Order panel/.test(document.body.innerText), { what: "the words in its place" });
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-leverage-popover]") === null), true);
  assert.deepEqual(desk.page.errors, []);
});
