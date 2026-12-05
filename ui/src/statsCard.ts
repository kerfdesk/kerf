// The stats card as a picture and on the clipboard. Everything stays in this page: the card is
// drawn on a canvas and handed to the clipboard, nothing is sent anywhere. The drawing itself is
// `cardOps` (analytics.ts); this file only needs a browser.

import { CARD_HEIGHT, CARD_WIDTH, cardOps, cardText, type CardData } from "./analytics";

/** The card is drawn at twice its size, so it stays sharp when it is pasted. */
const SCALE = 2;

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

export type CopyResult = "image" | "text";

/**
 * Copies the card as a PNG. A browser that will not take an image gets the same numbers as text.
 * Rejects with the reason when neither works.
 */
export async function copyCard(card: CardData): Promise<CopyResult> {
  const clipboard = navigator.clipboard;
  if (!clipboard) throw new Error("this browser gives the page no clipboard");
  if (typeof ClipboardItem !== "undefined" && typeof clipboard.write === "function") {
    try {
      // the image is handed over as a promise, so the click that asked for it still counts
      const png = cardBlob(renderCard(card));
      await clipboard.write([new ClipboardItem({ "image/png": png })]);
      return "image";
    } catch {
      // the browser refused the image: the numbers go as text below
    }
  }
  await clipboard.writeText(cardText(card));
  return "text";
}
