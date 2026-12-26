// Which fills of the desk's journal belong to which order of a measurement. Shared by paper-cost.mjs,
// paper-cost-report.mjs and the live calibration.
//
// A task's fills carry its name. A market order and a Chase HL order are both "manual" in the journal, so
// they are told apart by market, side, kind and time, and one fill belongs to ONE order: a market order
// takes fills in the order of time until its size is full, never after it ended. (Until 15.12 it took
// every taker fill of 15 s: the next order's, or the close of a leftover. 6 orders of 286 in live-1.)

const HEAD_MS = 3_000; // the two clocks may differ: a fill may read as earlier than its order
const TAKER_TAIL_MS = 3_000; // paper-cost.mjs ends a market order at the answer, its fill may come after
const CHASE_TAIL_MS = 2_000;

/** The fills of one order. `claimed` holds the rows other orders already have; a working order has no `ended` yet. */
export function fillsOf(rows, order, claimed = new Set(), now = Date.now()) {
  const free = rows.filter((row) => row.market === order.coin && !claimed.has(row));
  if (order.owner) return free.filter((row) => row.owner === order.owner);
  const ended = order.ended ?? now;
  const near = free
    .filter((row) => row.owner === "manual" && row.side.toLowerCase() === order.side)
    .map((row) => ({ row, t: Date.parse(row.time_utc), maker: row.liquidity.toLowerCase() === "maker" }))
    .sort((a, b) => a.t - b.t);
  if (order.method === "chase_hl") {
    // post-only: the maker fills of its side while it worked, all of them (an overfill is its own)
    return near.filter(({ t, maker }) => maker && t >= order.sent - 1_000 && t <= ended + CHASE_TAIL_MS).map(({ row }) => row);
  }
  const mine = [];
  let got = 0;
  for (const { row, t, maker } of near) {
    if (maker || t < order.sent - HEAD_MS || t > ended + TAKER_TAIL_MS) continue;
    if (order.size && got >= order.size * 0.985) break;
    mine.push(row);
    got += Number(row.size);
  }
  return mine;
}

/** The fills of every order of a run: order -> rows, no row twice. */
export function claimFills(rows, orders) {
  const claimed = new Set();
  const out = new Map();
  for (const order of [...orders].sort((a, b) => a.sent - b.sent)) {
    const mine = order.error ? [] : fillsOf(rows, order, claimed);
    for (const row of mine) claimed.add(row);
    out.set(order, mine);
  }
  return out;
}
