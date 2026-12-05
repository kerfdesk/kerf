// Names for addresses in the X-Ray, in a real browser on the desk's simulated core: the tape, the WALLETS list and the dossier
// header show a label instead of the bare 0x... address - a name of the built-in list (public vaults and accounts, compiled into
// the page) or the user's own tag - with the address still in the title; the dossier's name field keeps a tag (on Enter or
// when it loses the focus), clearing it goes back to the usual name, and the tags live in the settings section `whale-tags`
// and come back after a reload. Nothing is requested for any of it. Needs Chrome, Chromium or Edge; skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { WHALE_BOOK_DATA } from "../src/whaleBookData.ts";
import { skip, sleep, startDesk } from "./desk-page.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("whale-names");
});

after(async () => {
  await desk?.stop();
});

const XRAY = { "kerf.domView": "xray" };
const [BOOK_ADDRESS, BOOK_LABEL] = WHALE_BOOK_DATA[1];
const URL_QUERY = "/?seed=42&frozen=1";

const savedTags = () => desk.page.evaluate(() => JSON.parse(localStorage.getItem("kerf.sandbox.prefs") || "{}").sections?.["whale-tags"] ?? null);
const waitSaved = async (check, what) => {
  for (let i = 0; i < 40; i += 1) {
    if (check(await savedTags())) return;
    await sleep(100);
  }
  assert.fail(`${what}: never saved`);
};
/** The desk at 1920x1080 with the X-Ray panel showing its wallets (`view` Tape or Wallets). */
async function openXray(view) {
  await desk.open({ width: 1920, height: 1080, prefs: XRAY });
  await desk.run(2400);
  await desk.page.waitFor(() => document.querySelectorAll("[data-xray-row]").length >= 6, { what: "rows on the X-Ray tape" });
  if (view === "Wallets") await desk.press("^Wallets$", "[data-xray-header]");
}
const watchBook = async () => {
  await desk.post("/api/xray/watch", { address: BOOK_ADDRESS, label: "", kind: "whale" });
  await desk.run(1200);
  await desk.press("^Wallets$", "[data-xray-header]");
  await desk.page.waitFor((a) => document.querySelector(`[data-xray-wallet="${a}"] [data-xray-wallet-open]`) !== null, { args: [BOOK_ADDRESS], what: "the watched address in WALLETS" });
};
const walletName = () => desk.page.evaluate((a) => document.querySelector(`[data-xray-wallet="${a}"] [data-xray-wallet-open]`).innerText.trim(), BOOK_ADDRESS);
const openDossier = async () => {
  await desk.page.click((a) => document.querySelector(`[data-xray-wallet="${a}"] [data-xray-wallet-open]`), BOOK_ADDRESS);
  await desk.page.waitFor(() => document.querySelector("[data-dossier]") !== null && document.querySelector("[data-dossier-label]") !== null, { what: "the dossier" });
  await desk.frame();
};
const closeDossier = async () => {
  await desk.key("Escape");
  await desk.page.waitFor(() => document.querySelector("[data-dossier]") === null, { what: "the dossier closed" });
};
/** Types a name into the dossier's field and presses Enter. */
const nameIt = async (text) => {
  await desk.typeInto("[data-dossier-label]", text);
  await desk.key("Enter");
  await desk.frame();
};

test("a built-in name stands in for the address in WALLETS and in the dossier header, and the address stays in the title; the built-in list is the one compiled into the page", { skip }, async () => {
  assert.ok(BOOK_LABEL && /^0x[0-9a-f]{40}$/.test(BOOK_ADDRESS), "the address is one of the list");
  await openXray();
  await watchBook();
  assert.equal(await walletName(), BOOK_LABEL, "the label of the list, not the bare address");
  assert.match(await desk.page.evaluate((a) => document.querySelector(`[data-xray-wallet="${a}"]`).title, BOOK_ADDRESS), new RegExp(BOOK_ADDRESS), "the whole address is still reachable");
  await openDossier();
  assert.equal(await desk.text("[data-dossier-name]"), BOOK_LABEL, "the dossier header says the name");
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-dossier-name]").title), BOOK_ADDRESS, "and the address is its title");
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-dossier-label]").value), BOOK_LABEL, "the name field starts from it");
  // leaving the field as it is keeps no tag of the user's: it is what the account is called anyway
  await desk.page.evaluate(() => {
    const field = document.querySelector("[data-dossier-label]");
    field.focus();
    field.blur();
  });
  await sleep(450);
  assert.equal(await savedTags(), null, "no tag was made");
  assert.deepEqual(desk.page.errors, []);
});

test("the dossier's name field keeps the user's tag: it wins over the built-in name everywhere, is saved in whale-tags, and clearing it goes back", { skip }, async () => {
  await openXray();
  await watchBook();
  await openDossier();
  await nameIt("  my   strategy  ");
  assert.equal(await desk.text("[data-dossier-name]"), "my strategy", "the header follows at once; spaces are tidied");
  await waitSaved((section) => section?.tags?.[BOOK_ADDRESS] === "my strategy", "the tag");
  assert.deepEqual(await savedTags(), { v: 1, tags: { [BOOK_ADDRESS]: "my strategy" } }, "versioned, by lowercase address");
  await closeDossier();
  assert.equal(await walletName(), "my strategy", "WALLETS shows the tag");
  assert.equal(await desk.page.evaluate((a) => document.querySelector(`[data-xray-wallet="${a}"] [data-xray-wallet-open]`).title.startsWith("0x"), BOOK_ADDRESS), true, "the address is in the title of the name");
  // a second window's change is the same prefs push: it is heard (the tag goes away from the settings, the built-in name is back)
  await openDossier();
  await nameIt("");
  assert.equal(await desk.text("[data-dossier-name]"), BOOK_LABEL, "an empty field is the usual name again");
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-dossier-label]").value), BOOK_LABEL);
  await waitSaved((section) => section !== null && Object.keys(section.tags).length === 0, "the tag removed");
  // Esc in the field puts back what was kept and keeps nothing
  await desk.typeInto("[data-dossier-label]", "typed and abandoned");
  await desk.key("Escape");
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-dossier-label]").value), BOOK_LABEL, "Esc puts the name back");
  assert.equal(await desk.exists("[data-dossier]"), true, "and the dossier stays");
  await sleep(450);
  assert.deepEqual((await savedTags()).tags, {}, "nothing was kept");
  assert.deepEqual(desk.page.errors, []);
});

test("a tag is kept through a reload, and shows on the tape too: the row's account is named by it", { skip }, async () => {
  await openXray("Tape");
  // the account of the first row on the tape
  const taker = await desk.page.evaluate(() => /0x[0-9a-f]{40}/.exec(document.querySelector("[data-xray-who]").title)[0]);
  const before = await desk.text("[data-xray-who]");
  await desk.page.click(() => document.querySelector("[data-xray-who]"));
  await desk.page.waitFor(() => document.querySelector("[data-dossier-label]") !== null, { what: "the dossier" });
  await nameIt("Desk Alpha");
  await waitSaved((section) => section?.tags?.[taker] === "Desk Alpha", "the tag");
  await closeDossier();
  const named = await desk.page.evaluate((a) => [...document.querySelectorAll("[data-xray-who]")].filter((el) => el.title.includes(a)).map((el) => [el.innerText.trim(), el.dataset.xrayNamed ?? null, el.title.split("\n")[0]]), taker);
  assert.ok(named.length >= 1, "the account is on the tape");
  for (const [text, kind, title] of named) {
    assert.deepEqual([text, kind, title], ["Desk Alpha", "mine", "Desk Alpha (your tag)"], "every row of the account says the tag");
  }
  assert.notEqual(before, "Desk Alpha");
  // the tag is in the browser's settings (the sandbox keeps them where a desk keeps its file); a page that is opened again reads it
  const kept = await savedTags();
  await desk.page.goto(`${desk.server.url}${URL_QUERY}`);
  await desk.page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]').length === 4, { what: "the desk again" });
  assert.deepEqual(await savedTags(), kept, "the tag survived the reload");
  // the panel is the X-Ray one again after a second reload; the account is watched afresh (the simulated core forgets it) and is named by the tag
  await desk.page.evaluate(() => localStorage.setItem("kerf.domView", "xray"));
  await desk.page.goto(`${desk.server.url}${URL_QUERY}`);
  await desk.page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelector("[data-xray-header]") !== null, { what: "the desk once more, on X-Ray" });
  await desk.post("/api/xray/watch", { address: taker, label: "", kind: "whale" });
  await desk.run(1200);
  await desk.press("^Wallets$", "[data-xray-header]");
  await desk.page.waitFor((a) => document.querySelector(`[data-xray-wallet="${a}"] [data-xray-wallet-open]`) !== null, { args: [taker], what: "the watched account" });
  assert.equal(await desk.page.evaluate((a) => document.querySelector(`[data-xray-wallet="${a}"] [data-xray-wallet-open]`).innerText.trim(), taker), "Desk Alpha", "named by the tag after the reload");
  assert.deepEqual(desk.page.errors, []);
});

test("names fit their places: the tape row, the WALLETS list and the dossier header at three sizes, with a long name, no clipped or overlapping element", { skip }, async () => {
  for (const [width, height] of [[1920, 1080], [1536, 864], [1280, 720]]) {
    const at = `${width}x${height}`;
    await desk.open({ width, height, prefs: XRAY });
    await desk.run(2400);
    await desk.page.waitFor(() => document.querySelectorAll("[data-xray-row]").length >= 6, { what: "rows on the X-Ray tape" });
    await desk.page.click(() => document.querySelector("[data-xray-who]"));
    await desk.page.waitFor(() => document.querySelector("[data-dossier-label]") !== null, { what: "the dossier" });
    await nameIt("A rather long name of a tag!");
    await desk.probe(`${at} · the dossier with a long tag`, "[data-xray]");
    await closeDossier();
    await desk.probe(`${at} · the tape with a long tag`, "[data-xray]");
    await watchBook();
    await desk.probe(`${at} · WALLETS with a built-in name`, "[data-xray]");
  }
});
