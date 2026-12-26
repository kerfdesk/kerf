// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The reads of the /check page: the browser asks Hyperliquid's public `info` endpoint itself. No server of ours is in between, the address
// goes nowhere else and is kept nowhere.

import { DAYS, DAY_MS, unique, type Fill } from "./calc.ts";

export const INFO_URL = "https://api.hyperliquid.xyz/info";
const PAGE = 2000;
/** Pages read of a busy account beyond its newest 2,000 fills: a page weighs 120 of the 1,200 a minute an IP address may ask. */
const MAX_PAGES = 5;

export interface Account {
  fills: Fill[];
  /** the maker fee as a fraction */
  makerRate: number;
  /** the month's volume as the exchange counts it */
  monthUsd: number;
  /** false: the account has more fills in the window than were read, and `fills` are its newest */
  whole: boolean;
}

export class ReadError extends Error {}

async function info<T>(body: object, signal: AbortSignal): Promise<T> {
  let answer: Response;
  try {
    answer = await fetch(INFO_URL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal, referrerPolicy: "no-referrer", credentials: "omit" });
  } catch (error) {
    if (signal.aborted) throw error;
    throw new ReadError("Hyperliquid did not answer. Check the connection and try again.");
  }
  if (answer.status === 429) throw new ReadError("Hyperliquid limits requests per minute and this connection is over the limit. Try again in a minute.");
  if (!answer.ok) throw new ReadError(`Hyperliquid answered with an error (HTTP ${answer.status}). Try again later.`);
  return (await answer.json()) as T;
}

export async function readAccount(user: string, now: number, signal: AbortSignal): Promise<Account> {
  const from = now - DAYS * DAY_MS;
  const [newest, fees, portfolio] = await Promise.all([
    info<Fill[]>({ type: "userFills", user, aggregateByTime: false }, signal),
    info<{ userAddRate?: string }>({ type: "userFees", user }, signal),
    info<Array<[string, { vlm?: string }]>>({ type: "portfolio", user }, signal),
  ]);
  let fills = newest;
  let whole = newest.length < PAGE || newest.some((fill) => fill.time < from);
  if (!whole) {
    // the rest of the window, oldest first, up to the fills already here
    const meets = newest.reduce((least, fill) => Math.min(least, fill.time), Infinity);
    let older: Fill[] = [];
    let start = from;
    for (let page = 0; page < MAX_PAGES && !whole; page++) {
      const got = await info<Fill[]>({ type: "userFillsByTime", user, startTime: start, aggregateByTime: false }, signal);
      older = older.concat(got);
      const last = got.reduce((most, fill) => Math.max(most, fill.time), start);
      whole = got.length < PAGE || last >= meets;
      if (last === start) break;
      start = last;
    }
    // a gap between the two would count some days and not others: then only the newest are used
    if (whole) fills = older.concat(newest);
  }
  const month = portfolio.find(([name]) => name === "month")?.[1].vlm;
  return { fills: unique(fills.filter((fill) => fill.time >= from)), makerRate: Number(fees.userAddRate ?? 0.00015), monthUsd: Number(month ?? 0), whole };
}
