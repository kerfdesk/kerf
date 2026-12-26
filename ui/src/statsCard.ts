// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The stats card as a picture and on the clipboard. Everything stays in this page: the card is
// drawn on a canvas and handed to the clipboard, nothing is sent anywhere. The drawing itself is
// `cardOps` (analytics.ts); this file only needs a browser.

import { copyOut } from "./copyOut";
import { CARD_HEIGHT, CARD_WIDTH, cardOps, cardText, type CardData } from "./analytics";

/** The card is drawn at twice its size, so it stays sharp when it is pasted. */
const SCALE = 2;

/** The mark as the program's icon has it (scripts/make-icon.mjs), on a square of 32: the tile's ink and its lime are the brand's in every theme. */
const MARK = { ink: "#0b0d0f", lime: "#b8ff2c", radius: 7, bars: [[[7, 7], [17, 7], [12.5, 25], [7, 25]], [[20, 7], [25, 7], [25, 25], [15.5, 25]]] };

function drawMark(ctx: CanvasRenderingContext2D, x: number, y: number, size: number): void {
  const k = size / 32;
  ctx.fillStyle = MARK.ink;
  ctx.beginPath();
  ctx.roundRect(x, y, size, size, MARK.radius * k);
  ctx.fill();
  ctx.fillStyle = MARK.lime;
  for (const bar of MARK.bars) {
    ctx.beginPath();
    bar.forEach(([px, py], i) => (i === 0 ? ctx.moveTo(x + px * k, y + py * k) : ctx.lineTo(x + px * k, y + py * k)));
    ctx.fill();
  }
}

export function renderCard(card: CardData): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = CARD_WIDTH * SCALE;
  canvas.height = CARD_HEIGHT * SCALE;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("this browser has no canvas to draw the card on");
  ctx.scale(SCALE, SCALE);
  ctx.textBaseline = "alphabetic";
  for (const op of cardOps(card)) {
    if (op.op === "rect") {
      if (op.fill) {
        ctx.fillStyle = op.fill;
        ctx.fillRect(op.x, op.y, op.w, op.h);
      }
      if (op.stroke) {
        ctx.strokeStyle = op.stroke;
        ctx.lineWidth = 1;
        ctx.strokeRect(op.x, op.y, op.w, op.h);
      }
    } else if (op.op === "text") {
      ctx.font = op.font;
      ctx.fillStyle = op.fill;
      ctx.textAlign = op.align ?? "left";
      ctx.fillText(op.text, op.x, op.y);
    } else if (op.op === "mark") {
      drawMark(ctx, op.x, op.y, op.size);
    } else {
      ctx.beginPath();
      op.points.forEach(([x, y], i) => (i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)));
      ctx.strokeStyle = op.stroke;
      ctx.lineWidth = op.width;
      ctx.lineJoin = "round";
      ctx.setLineDash(op.dash ?? []);
      ctx.stroke();
      ctx.setLineDash([]);
    }
  }
  return canvas;
}

export function cardBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("the card could not be turned into an image"))), "image/png"));
}

export type CopyResult = "image" | "text" | "hand";

/**
 * Copies the card as a PNG. A browser that will not take an image gets the same numbers as text; a window that keeps the clipboard
 * closed gets them in the desk's dialog, to copy by hand ("hand": src/copyOut.ts has said it). Never rejects.
 */
export async function copyCard(card: CardData): Promise<CopyResult> {
  const clipboard = typeof navigator === "undefined" ? undefined : navigator.clipboard;
  if (clipboard && typeof ClipboardItem !== "undefined" && typeof clipboard.write === "function") {
    try {
      // the image is handed over as a promise, so the click that asked for it still counts
      const png = cardBlob(renderCard(card));
      await clipboard.write([new ClipboardItem({ "image/png": png })]);
      return "image";
    } catch {
      // the browser refused the image: the numbers go as text below
    }
  }
  return (await copyOut(cardText(card), "the card's text")) ? "text" : "hand";
}
