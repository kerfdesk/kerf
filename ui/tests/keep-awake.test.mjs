// Keep Awake: the top bar's chip, Setup's switch and the palette's rows. No DOM.
import assert from "node:assert/strict";
import { test } from "node:test";
import { AWAKE_HINT, SANDBOX_AWAKE, awakeChip, awakeCommands, awakeSetting } from "../src/keepAwake.ts";

const on = (patch = {}) => ({ on: true, display: false, active: true, method: "SetThreadExecutionState", error: null, ...patch });

test("the chip: nothing while it is off or in the sandbox, AWAKE while the system holds it, amber with the error when it does not", () => {
  assert.equal(awakeChip(undefined, false), null, "an older core sends none");
  assert.equal(awakeChip({ on: false, display: false, active: false, method: null, error: null }, false), null);
  assert.equal(awakeChip(on(), true), null, "a browser sandbox cannot keep a computer awake");
  const awake = awakeChip(on(), false);
  assert.equal(awake.label, "AWAKE");
  assert.equal(awake.tone, "ok");
  assert.match(awake.title, /keeps this computer awake while it runs \(SetThreadExecutionState\)\. Switch it off in Setup\.$/);
  const screen = awakeChip(on({ display: true, method: "systemd-inhibit" }), false);
  assert.equal(screen.label, "AWAKE · SCREEN");
  assert.match(screen.title, /\(systemd-inhibit\), and the screen on/);
  const failed = awakeChip(on({ active: false, method: null, error: "Windows refused SetThreadExecutionState" }), false);
  assert.deepEqual([failed.label, failed.tone], ["AWAKE?", "warn"]);
  assert.match(failed.title, /did not take it: Windows refused SetThreadExecutionState\./);
  assert.match(awakeChip(on({ active: false, method: null }), false).title, /did not take it\./, "no error text: no colon");
});

test("Setup's switch: its state, the sandbox's plain refusal and a note that follows the state", () => {
  assert.deepEqual(awakeSetting(undefined, true), { checked: false, displayChecked: false, disabled: true, note: SANDBOX_AWAKE });
  assert.equal(SANDBOX_AWAKE, "not available in the browser sandbox");
  assert.equal(awakeSetting(undefined, false).disabled, true);
  const off = awakeSetting({ on: false, display: false, active: false, method: null, error: null }, false);
  assert.deepEqual([off.checked, off.disabled], [false, false]);
  assert.match(off.note, /^off: the computer may go to sleep/);
  assert.equal(awakeSetting(on(), false).note, "active · SetThreadExecutionState");
  assert.equal(awakeSetting(on({ active: false, error: "no permission" }), false).note, "on, but not active: no permission");
  assert.equal(awakeSetting(on({ display: true }), false).displayChecked, true);
  assert.match(AWAKE_HINT, /Dead Man's Switch/);
});

test("the palette's rows say what a press does and why they are off", () => {
  const rows = awakeCommands({ on: false, display: false, active: false, method: null, error: null }, false);
  assert.equal(rows.toggle.label, "Keep this computer awake while KERF runs");
  assert.equal(rows.screen.label, "Keep the screen on too");
  assert.equal(rows.disabled, undefined);
  const now = awakeCommands(on({ display: true }), false);
  assert.equal(now.toggle.label, "Stop keeping this computer awake");
  assert.equal(now.screen.label, "Let the screen switch off again");
  assert.equal(awakeCommands(on(), true).disabled, SANDBOX_AWAKE);
  assert.match(awakeCommands(undefined, false).disabled, /older than Keep Awake/);
});
