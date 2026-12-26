// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The small picture of a layout in the Layout menu (owner 21.12, v130/design/live-layout.png): the boxes of its tree in a 56 x 36 frame, each
// box the colour of what it holds. Pure: the tree in, rectangles out. Erasable TypeScript only (the tests load it with Node's type stripping).

import type { PanelKind, Workspace } from "./workspaceTree.ts";

export interface SchemaBox {
  x: number;
  y: number;
  w: number;
  h: number;
  kind: PanelKind;
}

type Node = NonNullable<Workspace["root"]>;

/** The boxes of `ws` in a frame of `w` x `h`, `gap` between neighbours; a stack is drawn as its active panel. Rounded to the pixel. */
export function schemaBoxes(ws: Workspace, w: number, h: number, gap = 2): SchemaBox[] {
  const out: SchemaBox[] = [];
  const walk = (node: Node, x: number, y: number, bw: number, bh: number) => {
    if (node.type === "stack") {
      const kind = ws.panels[node.active]?.kind ?? ws.panels[node.panels[0]]?.kind;
      if (kind) out.push({ x: Math.round(x), y: Math.round(y), w: Math.max(1, Math.round(x + bw) - Math.round(x)), h: Math.max(1, Math.round(y + bh) - Math.round(y)), kind });
      return;
    }
    const row = node.dir === "row";
    const room = (row ? bw : bh) - gap * (node.children.length - 1);
    const total = node.sizes.reduce((sum, size) => sum + size, 0) || 1;
    let at = row ? x : y;
    node.children.forEach((child, index) => {
      const size = (room * node.sizes[index]) / total;
      if (row) walk(child as Node, at, y, size, bh);
      else walk(child as Node, x, at, bw, size);
      at += size + gap;
    });
  };
  if (ws.root) walk(ws.root as Node, 0, 0, w, h);
  return out;
}

/** The token colour a box of the picture takes: the chart and the flow panels slate, the book green, the ticket lime, the strip the quietest. */
export function schemaTone(kind: PanelKind): "chart" | "book" | "ticket" | "strip" | "other" {
  if (kind === "chart" || kind === "footprint") return "chart";
  if (kind === "dom") return "book";
  if (kind === "order") return "ticket";
  if (kind === "positions") return "strip";
  return "other";
}
