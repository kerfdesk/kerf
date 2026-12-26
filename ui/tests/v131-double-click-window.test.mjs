// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The live pass of RC10 (23.12): two clicks on Live, 60 to 300 ms apart, opened Connect wallet and closed it: the second press fell on the veil, and
// the screen looked as if nothing had happened. Every window that a press beside it closes leaves out the second press of a double click.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

const ROOT = new URL("../src/components/", import.meta.url);
const files = readdirSync(ROOT, { recursive: true }).map((name) => String(name).replaceAll("\\", "/")).filter((name) => name.endsWith(".tsx"));

test("a press on the veil closes a window, the second press of a double click on what opened it does not", () => {
  const veils = [];
  for (const name of files) {
    const text = readFileSync(new URL(name, ROOT), "utf8");
    // the veil's own handler: from its class to the first child
    for (const at of text.matchAll(/(modal-veil|fixed inset-0 z-\[60\])/g)) {
      const tag = text.slice(at.index, at.index + 700);
      const handler = tag.match(/onMouseDown=\{([\s\S]*?onClose[\s\S]*?)\n|onMouseDown=\{([^\n]*)/);
      if (!handler || !/onClose/.test(tag.slice(0, tag.indexOf("role=\"dialog\"") > 0 ? tag.indexOf("role=\"dialog\"") : 700))) continue;
      veils.push(name);
      assert.match(tag, /event\.detail < 2/, `${name}: a double click opens this window and closes it`);
    }
  }
  for (const name of ["ui.tsx", "SetupModal.tsx", "CommandPalette.tsx", "DemoLockModal.tsx", "header/Modal.tsx", "wizard/ConnectWizard.tsx", "desk/PanelGallery.tsx"]) assert.ok(veils.includes(name), `${name} is looked at: ${veils}`);
});
