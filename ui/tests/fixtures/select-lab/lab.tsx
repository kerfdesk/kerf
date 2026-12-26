// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// A page of the Select test (tests/v123-select.test.mjs), not part of the product: the primitive on its own, in the places the test needs it: the four corners of the window,
// a list of 120 rows, a list with a disabled row, a "dialog" that closes on Esc the way the desk's own dialogs do (in the capture phase), and a box that scrolls.
import { useState, type CSSProperties } from "react";
import { createRoot } from "react-dom/client";
import "../../../src/index.css";
import { Select, type SelectOption } from "../../../src/components/Select";

const LONG: SelectOption[] = Array.from({ length: 120 }, (_, i) => ({ value: `m${i}`, label: `${["Alpha", "Bravo", "Charlie", "Delta"][i % 4]} ${i}` }));
const FEW: SelectOption[] = [
  { value: "a", label: "One" },
  { value: "b", label: "Two", disabled: true, title: "Not today" },
  { value: "c", label: "Three" },
  { value: "d", label: "Four" },
];
const probe = (window as unknown as { __lab: { changes: string[]; dialogCloses: number } });
probe.__lab = { changes: [], dialogCloses: 0 };

function Lab() {
  const [few, setFew] = useState("a");
  const [long, setLong] = useState("m0");
  const [corner, setCorner] = useState<Record<string, string>>({ tl: "a", tr: "a", bl: "a", br: "a" });
  const [inDialog, setInDialog] = useState("a");
  const [open, setOpen] = useState(true);
  const say = (name: string) => (value: string) => probe.__lab.changes.push(`${name}=${value}`);
  const spot = (id: "tl" | "tr" | "bl" | "br", style: CSSProperties) => (
    <div style={{ position: "fixed", width: 170, ...style }}>
      <Select label={`Corner ${id}`} value={corner[id]} options={FEW} onChange={(v) => (setCorner({ ...corner, [id]: v }), say(id)(v))} data={{ corner: id }} />
    </div>
  );
  return (
    <div style={{ padding: 60 }} className="text-fg">
      <div style={{ display: "flex", gap: 12, alignItems: "center" }}>
        <button type="button" className="btn" data-before>
          Before
        </button>
        <div style={{ width: 200 }}>
          <Select label="Few" value={few} options={FEW} onChange={(v) => (setFew(v), say("few")(v))} data={{ lab: "few" }} />
        </div>
        <div style={{ width: 200 }}>
          <Select label="Long" size="sm" value={long} options={LONG} onChange={(v) => (setLong(v), say("long")(v))} data={{ lab: "long" }} />
        </div>
        <div style={{ width: 200 }}>
          <Select label="Empty" value="" options={FEW} placeholder="choose…" onChange={say("empty")} data={{ lab: "empty" }} />
        </div>
        <div style={{ width: 200 }}>
          <Select label="Off" value="a" disabled options={FEW} onChange={say("off")} data={{ lab: "off" }} />
        </div>
        <button type="button" className="btn" data-after>
          After
        </button>
      </div>
      {spot("tl", { left: 4, top: 4 })}
      {spot("tr", { right: 4, top: 4 })}
      {spot("bl", { left: 4, bottom: 4 })}
      {spot("br", { right: 4, bottom: 4 })}
      {open && (
        <div data-dialog style={{ position: "relative", marginTop: 40, width: 360, padding: 16, border: "1px solid #444" }}>
          <DialogEsc onEsc={() => (probe.__lab.dialogCloses += 1, setOpen(false))} />
          <Select label="In the dialog" value={inDialog} options={FEW} onChange={(v) => (setInDialog(v), say("dialog")(v))} data={{ lab: "dialog" }} />
          <button type="button" className="btn" data-dialog-button style={{ marginTop: 8 }}>
            Dialog button
          </button>
        </div>
      )}
      <div data-scroller style={{ marginTop: 40, width: 300, height: 120, overflow: "auto", border: "1px solid #444" }}>
        <div style={{ height: 60 }} />
        <div style={{ width: 200, margin: "0 auto" }}>
          <Select label="In the scroller" value="a" options={FEW} onChange={say("scroller")} data={{ lab: "scroller" }} />
        </div>
        <div style={{ height: 300 }} />
      </div>
    </div>
  );
}

/** a dialog's Esc, the way ui.tsx's Modal takes it: a listener of the capture phase on the window that stops the key */
function DialogEsc(props: { onEsc: () => void }) {
  useState(() => {
    window.addEventListener(
      "keydown",
      (event) => {
        if (event.key === "Escape") {
          event.stopImmediatePropagation();
          props.onEsc();
        }
      },
      true,
    );
    return 0;
  });
  return null;
}

createRoot(document.getElementById("root") as HTMLElement).render(<Lab />);
