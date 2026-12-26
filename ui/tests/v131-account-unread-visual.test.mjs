// Before the first read of the account the desk does not say that there are no positions (v1.3.1): in a crowded minute that read can take a while, and
// "No open positions. Net exposure is flat." over an account with a position is a wrong word about money.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;
before(async () => {
  if (skip) return;
  desk = await startDesk("v131-account-unread");
});
after(async () => {
  await desk?.stop();
});

const as = async (mode, value) => {
  await desk.page.evaluate(
    (m, v) => {
      const box = window.__KERF_SANDBOX__;
      box.mangle = (message) => {
        if (message.t === "hello") return { ...message, exec_mode: m, mode: m, network: "mainnet", sandbox: false, account: `0x${"ab".repeat(20)}` };
        if (message.t === "state") return { ...message, positions: [], session: { ...message.session, account_value: v } };
        return message;
      };
      box.desk().send(box.desk().hello());
    },
    mode,
    value,
  );
  await desk.run(3);
};
const list = () => desk.page.evaluate(() => document.querySelector("[data-bottom-panel]")?.innerText.replace(/\s+/g, " ") ?? "");
const tile = (name) => desk.page.evaluate((n) => document.querySelector(`[data-account-tile="${n}"]`)?.textContent ?? "", name);

test("an account that is not read yet is not called flat; once it is read, it is", { skip }, async () => {
  await desk.open({ width: 1440, height: 900, desk: "modes", labs: false, coin: "HYPE" });
  await as("live", null);
  assert.match(await list(), /Reading your positions/);
  assert.doesNotMatch(await list(), /No open positions/);
  assert.match(await tile("equity"), /reading…/);
  assert.match(await tile("margin"), /—/);
  assert.match(await tile("unrealized"), /—/);
  await as("live", 250);
  assert.match(await list(), /No open positions/);
  assert.match(await tile("equity"), /\$250/);
  assert.match(await tile("margin"), /\$0/);
  // an account with nothing on it is read too: zero is an answer
  await as("live", 0);
  assert.match(await list(), /No open positions/);
  // on Paper the positions are the desk's own: only the value of the wallet is awaited
  await as("paper", null);
  assert.match(await list(), /No open positions/);
  assert.match(await tile("equity"), /reading…/);
});
