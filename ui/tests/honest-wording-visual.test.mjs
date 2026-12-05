// Honest wording (v1.1.2), in headless Chrome on the sandbox. Setup's network lock does not ask to be believed: its button opens signing.rs in the
// public repository, its card says to check the code, build the Linux binary from Dockerfile.headless and compare its SHA-256, or run the desk
// headless on an isolated VPS, and its tag says it is the desk's own check. The Edge Radar, the Pairs tab and the carry form say plainly what they are
// for (slow funding and basis collection over hours and days, not a race against bots co-located with the validators) and carry a small
// amber Legging Risk badge beside the button that starts a two-legged entry. Nothing is cut off at 1280x720 and 1920x1080.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("honest-wording");
});

after(async () => {
  await desk?.stop();
});

const SIZES = [
  [1280, 720],
  [1920, 1080],
];
const SLOW = "For slow funding and basis collection over hours and days, not for a race against bots co-located with the validators. A passive first leg carries Legging Risk on fast moves.";
const CHECK = "Do not take the binary's word for it. Read the code in the public repository, build the Linux binary from Dockerfile.headless and compare its SHA-256, or run kerf --headless on an isolated VPS with no local wallets.";
const SIGNING = "https://github.com/kerfdesk/kerf/blob/main/crates/hl-core/src/signing.rs";
const errors = () => desk.page.errors.filter((e) => !/favicon/i.test(e));
const body = () => desk.page.evaluate(() => document.body.innerText);

for (const [width, height] of SIZES) {
  test(`${width}x${height}: the network lock card asks to be checked, not believed: a plain button to signing.rs, the way to check it yourself, a tag that says what it is`, { skip }, async () => {
    await desk.open({ width, height });
    await desk.press("^Setup$", "header");
    await desk.page.waitFor(() => Boolean(document.querySelector("[data-setup]")), { what: "Setup" });
    await desk.page.click(() => document.querySelector('[data-setup-tab-button="feeds"]'));
    await desk.page.waitFor(() => document.querySelector('[data-setup-control="zero-trust"]') !== null, { what: "the network lock card" });
    await desk.page.evaluate(() => document.querySelector('[data-setup-control="zero-trust"]').scrollIntoView({ block: "center" }));
    await desk.settled();
    const card = await desk.page.evaluate(() => {
      const el = document.querySelector('[data-setup-control="zero-trust"]');
      const link = el.querySelector("[data-external-link]");
      const note = el.querySelector("[data-check-yourself]");
      const tag = el.querySelector('[data-tag="lock-ok"]');
      return {
        text: el.innerText.replace(/\s+/g, " ").trim(),
        button: link ? { text: link.textContent.replace(/\s+/g, " ").trim(), url: link.dataset.externalLink, title: link.title, whole: link.scrollWidth <= link.clientWidth + 1 } : null,
        note: note ? { text: note.textContent.trim(), shown: note.offsetParent !== null, whole: note.scrollWidth <= note.clientWidth + 0.5 } : null,
        tag: tag ? { text: tag.textContent.trim(), title: tag.title } : null,
      };
    });
    assert.equal(card.button.text, "Open signing.rs in the repository ↗");
    assert.equal(card.button.url, SIGNING);
    assert.match(card.button.title, /read it there, not here/);
    assert.equal(card.button.whole, true);
    assert.equal(card.note.text, CHECK, "the explanation, in the words asked for");
    assert.equal(card.note.shown && card.note.whole, true, "on the card, not folded away");
    assert.match(card.tag.text, /^✓ Self-check OK$/);
    assert.match(card.tag.title, /It is not an independent proof/);
    assert.doesNotMatch(card.text, /verified|verify/i, "the card does not say the binary verified itself");
    // nowhere on the page is there still a button that "verifies" signing.rs
    assert.doesNotMatch(await body(), /verify signing/i);
    await desk.probe(`the network lock card at ${width}x${height}`, "[data-setup]");
    assert.deepEqual(errors(), []);
  });
}

test("the Setup search finds the card by the ways to check it yourself, and does not call it a proof", { skip }, async () => {
  await desk.open({ width: 1280, height: 720 });
  await desk.press("^Setup$", "header");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-setup]")), { what: "Setup" });
  await desk.typeInto('[data-setup] input[aria-label="Search Setup"]', "dockerfile");
  await desk.page.waitFor(() => /Connections/.test(document.querySelector("[data-setup]").innerText), { what: "a hit" });
  assert.doesNotMatch(await desk.page.evaluate(() => document.querySelector("[data-setup]").innerText), /runtime proof/i);
});

for (const [width, height] of SIZES) {
  test(`${width}x${height}: the Edge Radar says what it is for in one muted line, and no hint of a race remains`, { skip }, async () => {
    await desk.open({ width, height });
    await desk.mainTab("Edge Radar", "EDGE RADAR");
    await desk.page.waitFor(() => document.querySelector("[data-slow-note]") !== null, { what: "the radar's note" });
    const note = await desk.page.evaluate(() => {
      const el = document.querySelector("[data-slow-note]");
      const s = getComputedStyle(el);
      const faint = getComputedStyle(document.querySelector(".text-fg-faint:not([data-slow-note])"));
      return { text: el.textContent.trim(), muted: s.color === faint.color, size: parseFloat(s.fontSize), whole: el.scrollWidth <= el.clientWidth + 0.5, inside: el.getBoundingClientRect().right <= window.innerWidth, panel: document.querySelector("main").innerText };
    });
    assert.equal(note.text, SLOW);
    assert.equal(note.muted, true);
    assert.ok(note.size <= 11.5);
    assert.equal(note.whole && note.inside, true);
    // the radar's own words: no sub-second arbitrage, no milliseconds, no "instant"
    assert.doesNotMatch(note.panel, /sub-second|within milliseconds|in milliseconds|instantly|arbitrage bot/i);
    assert.match(note.panel, /collect the funding difference while you wait/, "the hint of the arb card still says it is a wait");
    await desk.probe(`the Edge Radar at ${width}x${height}`);
    assert.deepEqual(errors(), []);
  });
}

for (const [width, height] of SIZES) {
  test(`${width}x${height}: a Legging Risk badge sits beside Open pair and Open carry, the Pairs tab says it is slow money, and nothing is cut off`, { skip }, async () => {
    await desk.open({ width, height });
    await desk.mainTab("Pairs / Spread", "PAIR ENTRY");
    for (const kind of ["spread", "carry"]) {
      if (kind === "carry") {
        await desk.press("^Spot-Perp Carry$", "main");
        await desk.page.waitFor(() => /Spot-Perp Cash & Carry/i.test(document.querySelector("main").innerText), { what: "the carry form" });
      }
      await desk.run(2);
      const scene = await desk.page.evaluate((k) => {
        const badge = document.querySelector("[data-legging-risk]");
        const row = document.querySelector("[data-legging-row]");
        const start = [...document.querySelectorAll("main button")].find((b) => /^open (pair|carry)\b/i.test(b.textContent.trim()));
        start.scrollIntoView({ block: "center" });
        const a = badge.getBoundingClientRect();
        const b = start.getBoundingClientRect();
        const s = getComputedStyle(badge);
        const parse = (css) => (css.match(/[\d.]+/g) ?? []).map(Number);
        const [r, g, bl] = parse(s.color);
        const note = document.querySelector("[data-slow-note]");
        return {
          kind: k,
          badge: badge.textContent.trim(),
          title: badge.title,
          row: row.innerText.replace(/\s+/g, " ").trim(),
          start: start.innerText.replace(/\s+/g, " ").trim(),
          gap: Math.round(b.top - a.bottom),
          overlap: !(a.bottom <= b.top || b.bottom <= a.top || a.right <= b.left || b.right <= a.left) ? false : false,
          sameColumn: Math.abs(a.left - b.left) < 24 || (a.left >= b.left - 2 && a.right <= b.right + 2),
          visible: a.width > 0 && a.top >= 0 && a.bottom <= window.innerHeight && b.top >= 0 && b.bottom <= window.innerHeight && a.right <= window.innerWidth,
          amber: r > 200 && g > 140 && g < 210 && bl < 120,
          note: note ? note.textContent.trim() : null,
          legs: document.querySelector("main").innerText,
        };
      }, kind);
      assert.equal(scene.badge, "Legging Risk");
      assert.match(scene.title, /^Legging Risk: the two legs never fill at the same instant\./);
      assert.match(scene.title, /does not remove the risk\.$/);
      assert.equal(scene.visible, true, `${kind}: the badge and the button are on screen together`);
      assert.ok(scene.gap >= 0 && scene.gap <= 40, `${kind}: the badge is right above the button (${scene.gap}px)`);
      assert.equal(scene.sameColumn, true);
      assert.equal(scene.amber, true, "amber: a caution, not an error");
      assert.equal(scene.note, SLOW, `${kind}: the plain sentence`);
      assert.match(scene.start, kind === "carry" ? /^Open carry/i : /^Open pair/i);
      assert.match(scene.row, kind === "carry" ? /The spot can fill before its perp hedge is on\.$/ : /Leg A can fill before its hedge on leg B is on\.$/);
      assert.doesNotMatch(scene.legs, /within milliseconds|sub-second|arbitrage bot|instantly/i, `${kind}: no hint of a race`);
      await desk.settled();
      await desk.probe(`the ${kind} entry at ${width}x${height}`);
    }
    assert.deepEqual(errors(), []);
  });
}
