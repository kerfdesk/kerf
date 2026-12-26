// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The result as a picture to share: shares and basis points only. No address, no dollar amount, no date of a trade.

export interface CardFigures {
  takerShare: number;
  feeBps: number;
  savingBps: number | null;
  group: { label: string; takerShare: number } | null;
}

export const pct = (share: number): string => `${Math.round(share * 100)}%`;
export const bps = (value: number): string => `${value.toFixed(2)} bps`;

/** The lines of the card, as text: what the picture says is tested without a canvas. */
export function cardLines(figures: CardFigures): Array<{ label: string; value: string; note: string }> {
  return [
    { label: "Taker share of volume", value: pct(figures.takerShare), note: figures.group ? `median ${pct(figures.group.takerShare)} at ${figures.group.label} a month` : "" },
    { label: "Fees paid", value: bps(figures.feeBps), note: "of the traded volume" },
    ...(figures.savingBps !== null && figures.savingBps > 0 ? [{ label: "Resting instead of taking", value: `~${bps(figures.savingBps)}`, note: "estimated saving, BTC ETH SOL" }] : []),
  ];
}

/** a colour of the site (src/tokens.css), for the canvas */
const token = (name: string): string => `rgb(${getComputedStyle(document.documentElement).getPropertyValue(`--${name}`).trim()})`;

export function drawCard(figures: CardFigures): Promise<Blob | null> {
  const canvas = document.createElement("canvas");
  canvas.width = 1200;
  canvas.height = 675;
  const g = canvas.getContext("2d");
  if (!g) return Promise.resolve(null);
  const [page, plane, lime, fg, dim, faint] = ["page", "plane", "lime", "fg", "dim", "faint"].map(token);
  g.fillStyle = page;
  g.fillRect(0, 0, 1200, 675);
  const shape = (color: string, ...points: Array<[x: number, y: number]>) => {
    g.fillStyle = color;
    g.beginPath();
    points.forEach(([x, y], i) => (i === 0 ? g.moveTo(x, y) : g.lineTo(x, y)));
    g.fill();
  };
  // the site's ink behind the line of its cut, 14 degrees, and the mark (components/KerfLogo.tsx)
  shape(plane, [1089, 0], [1200, 0], [1200, 675], [920, 675]);
  shape(lime, [1089, 0], [1097, 0], [928, 675], [920, 675]);
  g.fillStyle = token("tile");
  g.beginPath();
  g.roundRect(72, 62, 60, 60, 13);
  g.fill();
  const mark = (...points: Array<[number, number]>) => shape(lime, ...points.map(([x, y]): [number, number] => [72 + (x * 60) / 32, 62 + (y * 60) / 32]));
  mark([7, 7], [17, 7], [12.5, 25], [7, 25]);
  mark([20, 7], [25, 7], [25, 25], [15.5, 25]);
  const text = (value: string, x: number, y: number, font: string, color: string) => {
    g.font = font;
    g.fillStyle = color;
    g.fillText(value, x, y);
  };
  const sans = '"Inter", system-ui, sans-serif';
  const cut = '"Geologica", system-ui, sans-serif';
  text("Hyperliquid fee check", 154, 106, `700 38px ${cut}`, fg);
  cardLines(figures).forEach((line, i) => {
    const y = 210 + i * 145;
    text(line.label, 72, y, `500 26px ${sans}`, dim);
    text(line.value, 72, y + 68, `700 64px ${cut}`, fg);
    text(line.note, 440, y + 62, `400 26px ${sans}`, dim);
  });
  text("Last 30 days. Not affiliated with Hyperliquid. kerfdesk.app/check", 72, 630, `400 22px ${sans}`, faint);
  return new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
}
