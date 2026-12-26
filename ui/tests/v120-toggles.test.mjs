// v1.2.0 in headless Chrome on the sandbox, at 1280x720 and 1920x1080: a switch looks the same everywhere. In the L2 Replay Lab (`Anti-snipe
// shield`, `Compare`) and in Setup, Risk & Execution (the three Anti-Snipe presets and `Armed for a live desk`) a switch that is ON has its knob on
// the RIGHT of a bright accent track (the KERF lime) and OFF its knob on the LEFT of a dark one, the same track and the same knob as the canonical switches of Setup
// (Unwind spot carry legs is ON by default, Instant Flatten OFF). Measured, not read: the knob's box against the track's, the track's computed
// background and border, the knob's colour, the size of both, in both states, for every switch.
//
// KERF_SHOTS=<folder> saves screenshots. Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v120-toggles");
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

/** One switch as the eye sees it: where the knob stands in the track, the colours, the sizes, how opaque. `find` returns the `role="switch"` button. */
const measure = (find, ...args) =>
  desk.page.evaluate(
    (code, ...a) => {
      const button = new Function(`return (${code})`)()(...a);
      if (!button) return null;
      const track = button.querySelector("span");
      const knob = track.querySelector("span");
      const t = track.getBoundingClientRect();
      const k = knob.getBoundingClientRect();
      const ts = getComputedStyle(track);
      return {
        label: button.getAttribute("aria-label") || button.textContent.replace(/\s+/g, " ").trim(),
        checked: button.getAttribute("aria-checked") === "true",
        disabled: button.getAttribute("aria-disabled") === "true",
        knobSide: k.left + k.width / 2 > t.left + t.width / 2 ? "right" : "left",
        knobInside: k.left >= t.left && k.right <= t.right && k.top >= t.top && k.bottom <= t.bottom,
        track: [Math.round(t.width), Math.round(t.height)],
        knob: [Math.round(k.width), Math.round(k.height)],
        bg: ts.backgroundColor,
        border: ts.borderTopColor,
        knobBg: getComputedStyle(knob).backgroundColor,
        opacity: Number(ts.opacity) * Number(getComputedStyle(button).opacity),
      };
    },
    String(find),
    ...args,
  );

const bySetting = (control) => (c) => document.querySelector(`[data-setup-control="${c}"] [role="switch"]`);

/** What a switch must look like in one state: the canonical switches of Setup are the reference. */
function expectLooks(got, reference, where) {
  assert.ok(got, `${where}: the switch is there`);
  assert.equal(got.knobSide, got.checked ? "right" : "left", `${where}: ${got.label} is ${got.checked ? "ON: the knob on the right" : "OFF: the knob on the left"}`);
  assert.equal(got.knobInside, true, `${where}: ${got.label}: the knob is inside its track`);
  const same = reference[got.checked ? "on" : "off"];
  assert.equal(got.bg, same.bg, `${where}: ${got.label}: the track's background is the canonical one for ${got.checked ? "ON" : "OFF"}`);
  assert.equal(got.border, same.border, `${where}: ${got.label}: the track's border`);
  assert.equal(got.knobBg, same.knobBg, `${where}: ${got.label}: the knob's colour`);
  assert.deepEqual([got.track, got.knob], [same.track, same.knob], `${where}: ${got.label}: the same track and knob size as Setup's`);
  if (!got.disabled) assert.equal(got.opacity, 1, `${where}: ${got.label}: an enabled switch is not dimmed`);
}

async function openSetupRisk() {
  await desk.press("^Setup$", "header");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-setup]")), { what: "Setup" });
  await desk.page.click(() => document.querySelector('[data-setup-tab-button="risk"]'));
  // the Anti-Snipe block is an Advanced one
  await desk.page.click(() => document.querySelector('[data-setup] [data-level="advanced"]'));
  await desk.page.waitFor(() => document.querySelector('[data-setup-control="anti-snipe"]') !== null && document.querySelector('[data-setup-control="flatten-unwind-spot"]') !== null, { what: "the Risk & Execution tab" });
  await desk.run(2);
}

async function openLab() {
  await desk.bottomTab("^Scripts$");
  await desk.page.waitFor(() => document.querySelectorAll("[data-library-item]").length > 0, { what: "the library" });
  await desk.press("^Backtest$", "[data-script-side]");
  await desk.page.waitFor(() => document.querySelector("[data-replay-lab]") !== null, { what: "the lab's block" });
  await desk.page.click(() => document.querySelector("[data-replay-lab-toggle]"));
  await desk.frame();
  await desk.page.waitFor(() => document.querySelector("[data-l2-form] [role='switch']") !== null, { what: "the lab's form" });
}

const flip = async (find, ...args) => {
  const before = (await measure(find, ...args)).checked;
  await desk.page.click(find, ...args);
  await desk.page.waitFor((code, a, was) => new Function(`return (${code})`)()(...a)?.getAttribute("aria-checked") === String(!was), { args: [String(find), args, before], what: "the switch to flip" });
  // the pointer leaves (an OFF switch under it has a lighter border on hover), and the track fades between its two colours: measure once it has arrived
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: 3, y: 3 });
  await desk.run(2);
  await desk.settled();
};

for (const size of SIZES) {
  const [width, height] = size;
  const at = `${width}x${height}`;

  test(`${at}: every switch of the L2 Replay Lab and of the Anti-Snipe block: ON is the knob on the right of the bright accent track, OFF the knob on the left of the dark one, as Setup's own`, { skip }, async () => {
    await desk.open({ width, height });
    await GOT_IT();

    // the Replay Lab, as it opens: the shield is on, Compare is off
    await openLab();
    const shield = (s) => [...document.querySelectorAll(`${s} [role="switch"]`)].find((b) => /^Anti-snipe shield/.test(b.getAttribute("aria-label") || b.textContent.trim()));
    const compare = (s) => [...document.querySelectorAll(`${s} [role="switch"]`)].find((b) => /^Compare/.test(b.getAttribute("aria-label") || b.textContent.trim()));
    const lab = "[data-l2-form]";
    const labBefore = [await measure(shield, lab), await measure(compare, lab)];
    assert.deepEqual(labBefore.map((s) => [s?.label.replace(/\s+/g, " "), s?.checked]), [["Anti-snipe shield", true], ["Compare 0 / 50 / 200 ms", false]], "the lab opens with the shield ON, Compare OFF");
    await shot(`v120-${at}-t1-lab-default`);
    await flip(shield, lab);
    await flip(compare, lab);
    const labAfter = [await measure(shield, lab), await measure(compare, lab)];
    assert.deepEqual(labAfter.map((s) => s.checked), [false, true], "both flipped");
    await shot(`v120-${at}-t2-lab-flipped`);

    // Setup: the canonical switches are the reference
    await openSetupRisk();
    const unwind = await measure(bySetting("flatten-unwind-spot"), "flatten-unwind-spot");
    const instant = await measure(bySetting("instant-flatten"), "instant-flatten");
    assert.ok(unwind?.checked === true && instant?.checked === false, "Unwind spot carry legs is ON and Instant Flatten OFF by default: the two references");
    assert.equal(unwind.knobSide, "right");
    assert.equal(instant.knobSide, "left");
    assert.notEqual(unwind.bg, instant.bg, "the two tracks differ");
    // the look itself: ON is the green of what is on (#21c392 since v1.3.1; lime is the screen's one button) with a white knob, OFF the canvas-dark track with a dim knob
    assert.equal(unwind.bg, "rgb(33, 195, 146)", "ON: the track is the green of what is on");
    assert.equal(unwind.knobBg, "rgb(255, 255, 255)", "ON: a white knob on the green track");
    assert.equal(instant.bg, "rgb(14, 16, 18)", "OFF: the dark track");
    assert.equal(instant.knobBg, "rgb(156, 162, 170)", "OFF: a dim knob");
    const reference = { on: unwind, off: instant };

    const block = '[data-setup-control="anti-snipe"]';
    const presets = ["BTC shock", "ETH shock", "Coinbase lead"];
    const preset = (name) => (s, n) => [...document.querySelectorAll(`${s} [role="switch"]`)].find((b) => (b.getAttribute("aria-label") ?? "").startsWith(n));
    const armed = (s) => [...document.querySelectorAll(`${s} [role="switch"]`)].find((b) => /^Anti-Snipe presets armed for live/.test(b.getAttribute("aria-label") ?? ""));
    await desk.page.evaluate((b) => document.querySelector(b).scrollIntoView({ block: "center" }), block);
    await desk.frame();
    for (const name of presets) expectLooks(await measure(preset(name), block, name), reference, `${at} OFF`);
    const armedOff = await measure(armed, block);
    assert.equal(armedOff.checked, false);
    assert.equal(armedOff.knobSide, "left", "Armed for a live desk, OFF (and disabled until a preset exists): the knob on the left");
    assert.equal(armedOff.disabled, true, "nothing to arm yet");
    await shot(`v120-${at}-t3-setup-off`);

    // every preset ON, then the arming switch ON
    for (const name of presets) {
      await flip(preset(name), block, name);
      expectLooks(await measure(preset(name), block, name), reference, `${at} ON`);
    }
    await flip(armed, block);
    const armedOn = await measure(armed, block);
    assert.equal(armedOn.checked, true);
    expectLooks(armedOn, reference, `${at} ON`);
    await desk.page.evaluate((b) => document.querySelector(b).scrollIntoView({ block: "center" }), block);
    await desk.frame();
    await shot(`v120-${at}-t4-setup-on`);

    // and OFF again: back to the dark track and the knob on the left
    await flip(armed, block);
    expectLooks(await measure(armed, block), reference, `${at} OFF again`);
    for (const name of presets) {
      await flip(preset(name), block, name);
      expectLooks(await measure(preset(name), block, name), reference, `${at} OFF again`);
    }
    await desk.press("^Close$", "[data-setup]");
    await desk.page.waitFor(() => !document.querySelector("[data-setup]"), { what: "Setup closed" });

    // the lab's switches, against the same reference, in both states
    for (const s of [...labBefore, ...labAfter]) expectLooks(s, reference, `${at} lab`);
    assert.deepEqual(errors(), [], "no console error");
  });
}
