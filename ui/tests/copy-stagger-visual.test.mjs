// The Multi-Account Desk's Copy Stagger (v1.1.2) and its honest hint, in headless Chrome on the sandbox's own desks: the field (ms, 0 to 100, empty
// is auto and goes out as null), what it sends and what the core keeps, what is refused before and after sending, the one muted hint about
// self-slippage and the shared IP request limit, and no clipping at 1280x720 and 1920x1080.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("copy-stagger");
});

after(async () => {
  await desk?.stop();
});

const SIZES = [
  [1280, 720],
  [1920, 1080],
];
const SANDBOX = "0x0000000000000000000000000000000000000000";
const FOLLOWER = "0x00000000000000000000000000000000000000b1";
const STAGGER = '[data-copy] input[aria-label="Copy Stagger in ms"]';
const HINT = "Followers copying into a thin book move the price against each other (self-slippage), and every account run from this machine shares one IP address's request limit (1200 weight a minute). Copy Stagger spreads that burst.";
const WORDS = "the Copy Stagger is a whole number of ms, 0 to 100, or empty for auto";
const errors = () => desk.page.errors.filter((e) => !/favicon/i.test(e));

/** picks an option of a select the way a user does: the value changes and the page hears it */
async function choose(selector, value) {
  const done = await desk.page.evaluate(
    (s, v) => {
      const el = document.querySelector(s);
      if (!el || ![...el.options].some((o) => o.value === v)) return false;
      el.value = v;
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    },
    selector,
    value,
  );
  assert.ok(done, `no such option ${value} in ${selector}`);
  await desk.frame();
}

async function openCopy(width, height) {
  await desk.open({ width, height });
  await desk.bottomTab("^Desks");
  await desk.page.waitFor(() => document.querySelector("[data-copy]") !== null, { what: "the Multi-Account Desk" });
  await desk.frame();
}

/** the leader and one follower, as the other copy tests set them */
async function pickGroup() {
  await choose('[data-copy] select[aria-label="Leader"]', SANDBOX);
  await desk.press("^Add follower$", "[data-copy]");
  await choose('[data-copy] select[aria-label="Account of follower 1"]', FOLLOWER);
}

const saves = async () => (await desk.requests("/api/copy/config")).filter((r) => r.method === "POST");
const saveAndWait = async (count) => {
  await desk.press("^Save$", "[data-copy]");
  await desk.page.waitFor((n) => window.__KERF_SANDBOX__.requests.filter((r) => r.path === "/api/copy/config" && r.method === "POST").length === n, { args: [count], what: `save number ${count}` });
};

for (const [width, height] of SIZES) {
  test(`${width}x${height}: the Copy Stagger field and the honest hint are there, whole and quiet`, { skip }, async () => {
    await openCopy(width, height);
    const field = await desk.page.evaluate((s) => {
      const el = document.querySelector(s);
      const label = el.closest("label");
      const r = el.getBoundingClientRect();
      return { value: el.value, placeholder: el.placeholder, type: el.type, min: el.min, step: el.step, label: label.querySelector(".label").textContent.trim(), title: label.title, width: r.width, visible: r.width > 0 && r.right <= window.innerWidth, clipped: el.scrollWidth > el.clientWidth + 1 };
    }, STAGGER);
    assert.deepEqual([field.value, field.placeholder, field.type, field.label], ["", "auto: 25 ms from 3 followers", "number", "Copy Stagger, ms"]);
    assert.equal(field.visible, true);
    assert.match(field.title, /^Copy Stagger: a pause, 0 to 100 ms, between one follower's order and the next/);
    assert.match(field.title, /Empty is auto: 25 ms from 3 enabled followers on, none below\.$/);
    // the placeholder is whole in the box (the text is wider than a short field would take)
    assert.equal(await desk.page.evaluate((s) => document.querySelector(s).clientWidth >= 150, STAGGER), true);
    // the hint: one muted paragraph of the Multi-Account Desk, in the words that say what is true
    const hint = await desk.page.evaluate(() => {
      const el = document.querySelector("[data-copy] [data-copy-hint]");
      const s = getComputedStyle(el);
      const faint = getComputedStyle(document.querySelector("[data-copy] .text-fg-faint:not([data-copy-hint])"));
      const parse = (css) => (css.match(/[\d.]+/g) ?? []).map(Number);
      const [r, g, b] = parse(s.color);
      return { text: el.textContent.trim(), color: s.color, mutedLike: s.color === faint.color, notWarning: !(r > 170 && g < 140 && b < 110) && s.backgroundColor === "rgba(0, 0, 0, 0)" && s.borderTopWidth === "0px", size: parseFloat(s.fontSize), whole: el.scrollWidth <= el.clientWidth + 0.5, inside: el.getBoundingClientRect().right <= window.innerWidth, lines: Math.round(el.getBoundingClientRect().height / parseFloat(s.lineHeight)) };
    });
    assert.equal(hint.text, HINT);
    assert.match(hint.text, /self-slippage/);
    assert.match(hint.text, /1200 weight a minute/);
    assert.equal(hint.mutedLike, true, `muted like the panel's other quiet words: ${hint.color}`);
    assert.equal(hint.notWarning, true, "no banner: no tint, no frame, no amber or red");
    assert.ok(hint.size <= 11.5, `small type: ${hint.size}px`);
    assert.equal(hint.whole && hint.inside, true);
    assert.ok(hint.lines <= 3, `${hint.lines} lines`);
    await desk.settled();
    await desk.probe(`the Multi-Account Desk at ${width}x${height}`, "[data-copy]");
    assert.deepEqual(errors(), []);
  });
}

test("the field round-trips through the sandbox: empty goes out as null, a number is kept and comes back, 0 is a choice, and the form follows the saved settings", { skip }, async () => {
  await openCopy(1280, 720);
  await pickGroup();
  // left empty: null (auto), the core keeps null
  await saveAndWait(1);
  const first = (await saves())[0];
  assert.equal(first.body.stagger_ms, null, "null when left empty");
  assert.equal("stagger_ms" in first.body, true, "and said, not left out");
  assert.equal(first.ok, true);
  assert.equal(await desk.page.evaluate((s) => document.querySelector(s).value, STAGGER), "");
  assert.equal(await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().request("GET", "/api/copy", {}).body.data.config.stagger_ms), null, "kept as auto");
  // the line beside the field says what auto comes to with one follower
  assert.equal(await desk.text("[data-stagger-line]"), "0 to 100 ms · auto: no pause with 1 follower (from 3: 25 ms)");
  // a number: the form is dirty until it is saved, the request carries the number, the saved config returns it
  await desk.typeInto(STAGGER, "40");
  assert.equal(await desk.text("[data-unsaved]"), "not saved");
  assert.equal(await desk.text("[data-stagger-line]"), "0 to 100 ms · 40 ms between followers' orders");
  await saveAndWait(2);
  assert.equal((await saves())[1].body.stagger_ms, 40);
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-unsaved]") !== null), false, "saved");
  assert.equal(await desk.page.evaluate((s) => document.querySelector(s).value, STAGGER), "40", "the form shows what the core kept");
  assert.equal(await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().request("GET", "/api/copy", {}).body.data.config.stagger_ms), 40);
  // the preview says what the copy would do with the pause
  await desk.press("^An example$", "[data-copy-preview]");
  await desk.press("^Show what each follower would do$", "[data-copy-preview]");
  await desk.page.waitFor(() => document.querySelector("[data-preview-stagger]") !== null, { what: "the preview" });
  assert.equal(await desk.text("[data-preview-stagger]"), "Copy Stagger: 40 ms between followers' orders");
  // 0 is a choice (no pause at all), not "auto"
  await desk.typeInto(STAGGER, "0");
  await saveAndWait(3);
  assert.equal((await saves())[2].body.stagger_ms, 0);
  assert.equal(await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().request("GET", "/api/copy", {}).body.data.config.stagger_ms), 0);
  assert.equal(await desk.text("[data-stagger-line]"), "0 to 100 ms · no pause between followers' orders");
  // emptied again: back to null
  await desk.typeInto(STAGGER, "");
  await saveAndWait(4);
  assert.equal((await saves())[3].body.stagger_ms, null);
  assert.deepEqual(errors(), []);
});

test("more than 100 ms, a fraction or a word is refused before anything is sent, in the core's words, and the core refuses the same", { skip }, async () => {
  await openCopy(1280, 720);
  await pickGroup();
  await desk.clearRequests();
  for (const text of ["101", "250", "12.5", "-1", "1e3"]) {
    await desk.typeInto(STAGGER, text);
    await desk.press("^Save$", "[data-copy]");
    await desk.page.waitFor((words) => (document.querySelector("[data-copy] [data-error-line]")?.textContent ?? "").includes(words), { args: [WORDS], what: `${text} refused` });
    assert.equal(await desk.text("[data-copy] [data-error-line]"), WORDS, text);
  }
  assert.deepEqual(await saves(), [], "nothing was sent for any of them");
  // the core's own answer, for a caller that is not the form
  const refused = (body) =>
    desk.page.evaluate((b) => {
      try {
        return Promise.resolve(window.__KERF_SANDBOX__.post("/api/copy/config", b)).then(() => null, (e) => String(e.message ?? e));
      } catch (e) {
        return String(e.message ?? e);
      }
    }, body);
  const group = { leader: SANDBOX, followers: [{ address: FOLLOWER, sizing: { mode: "equity" }, enabled: true }], slippage_bps: 30 };
  for (const stagger_ms of [101, -1, 12.5, 1000]) assert.equal(await refused({ ...group, stagger_ms }), WORDS, String(stagger_ms));
  assert.equal(await refused({ ...group, stagger_ms: "40" }), "the copy settings are not in the form the desk reads: a leader, a list of followers with their sizing, and the slippage cap in bps");
  assert.equal(await refused({ ...group, stagger_ms: 100 }), null, "100 is the largest");
  assert.equal(await refused({ ...group, stagger_ms: 0 }), null);
  assert.equal(await refused({ ...group }), null, "omitted is auto");
  assert.equal(await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().request("GET", "/api/copy", {}).body.data.config.stagger_ms), null, "omitted comes back as null");
  assert.deepEqual(errors().filter((e) => !/api\/copy\/config|Copy Stagger|copy settings/.test(e)), []);
});
