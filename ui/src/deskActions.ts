// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// What the palette and the navigation hotkeys do on the desk that is more than a switch of the page:
// a request to the core and the toast that says how it went. A function that rejects leaves the
// toast to its caller (the palette); one that cannot reject says it itself.

import { copyOut } from "./copyOut";
import { candleIntervalPref } from "./deskPrefs";
import { blockInSandbox } from "./demoLock";
import { bugReportUrl, clientIssues, clientModeOf, diagnosticsText, reportInputOf, type ClientFacts } from "./diagnostics.ts";
import { copyRoleOf, deskName, parseGroupReport, switchNotes } from "./desks";
import { openExternal } from "./external";
import { reportHeadline, sameCopyConfig } from "./multiDesk.ts";
import { cancelMarketDone } from "./notices";
import { withPageParam } from "./pagePass.ts";
import { openPopout, SANDBOX_POP_TITLE, type PopRequest } from "./popout.ts";
import { withShareParam } from "./shareMode.ts";
import { openBottomTab } from "./openPanel";
import { createCell } from "./prefs";
import { openSetupOn } from "./setupTab";
import { get, getSnapshot, pageTokenNow, post, refreshDesks } from "./store";
import { toast, toastError } from "./toast";
import type { CopyConfig, ExecMode, GroupReport, Network, SavedAccount, SelectAnswer, SessionAnswer } from "./types";
import { featuresFor } from "./popPlaces";

export interface SessionRequest {
  network?: Network;
  exec_mode?: ExecMode;
  /** the network the page shows; the core refuses LIVE when its own differs ("network mismatch: ...") */
  expect_network?: Network;
  /** the account the page named when it asked to go Live; the core refuses the switch when the desk trades another one ("account mismatch: ...") */
  expect_account?: string;
}

/**
 * `POST /api/session`; rejects with the core's reason. The core can switch and still fail to save
 * the choice for the next start (`save_error`): the switch stands and a toast says so.
 */
export async function postSession(body: SessionRequest): Promise<SessionAnswer | null> {
  // the browser sandbox has no way out: LIVE is the lockdown modal, whoever asked (nothing is sent)
  if (body.exec_mode === "live" && blockInSandbox("live")) return null;
  const answer = await post<SessionAnswer | null>("/api/session", body);
  if (answer?.save_error) toast(`Switched, but the choice was not saved for the next start: ${answer.save_error}`, "warn");
  return answer ?? null;
}

/**
 * Makes `account` the one on screen. The desk that leaves the screen keeps running in the
 * background when it has work (engines, stops, protectors) or takes part in the copy, and a desk
 * of `account` that ran in the background comes back as it was: the toasts say which. Rejects with
 * the core's reason.
 */
export async function switchAccount(account: SavedAccount): Promise<SelectAnswer> {
  // the list as it stood: it names what the desk that leaves the screen was doing
  const before = getSnapshot().desks;
  const answer = await post<SelectAnswer>("/api/accounts/select", { address: account.address });
  const row = answer.left_running ? before?.desks.find((desk) => desk.address.toLowerCase() === answer.left_running?.toLowerCase()) : undefined;
  const left = row ? { name: deskName(row), active: "active" in row ? row.active : 0, copying: copyRoleOf(row.address, before?.copy ?? null) !== null } : null;
  for (const note of switchNotes(answer, account, left)) toast(note.text, note.tone);
  // the list follows the switch at once, not with the next push
  void refreshDesks().catch(() => {});
  return answer;
}

/** Something outside Setup asked for it to open (see `openAccountSetup`): the page opens it when the count changes. */
export const setupRequest = createCell(0);

/**
 * The step of Setup that gives `account` its agent: the account on screen is the one Setup edits, so the account is brought
 * to the screen first (its desk goes on in the background if it has work), and Setup opens on Account & Mode, step 2.
 */
export async function openAccountSetup(account: SavedAccount): Promise<void> {
  if (getSnapshot().hello?.account?.toLowerCase() !== account.address.toLowerCase()) await switchAccount(account);
  openSetupOn("account", "agent");
  setupRequest.set(setupRequest.get() + 1);
}

/** The palette's FLATTEN ALL ACCOUNTS asks the DESKS tab to open its confirmation (the tab reads it when it shows). */
export const flattenAccountsAsk = createCell(false);

/** The copy settings the core keeps for this network, as the Multi-Account Desk loaded or saved them (the emergency button names the group by them). */
export const savedCopyConfig = createCell<CopyConfig | null>(null);

/** When this page last took those settings from KERF (a read, or the answer of a save), by the page's clock: the list of FLATTEN ALL ACCOUNTS says as of when it is. */
export const savedCopyAt = createCell<number | null>(null);
savedCopyConfig.subscribe(() => savedCopyAt.set(Date.now()));

let readingGroup: Promise<void> | null = null;
/**
 * Reads the group's settings again, for the list FLATTEN ALL ACCOUNTS shows before it is pressed: the page read them when the tab opened, and
 * another window or a program may have changed the group since. One read at a time. It holds no button: the press goes to KERF, which
 * flattens the group it has; a read that fails leaves the list as it was, and the list says how old it is.
 */
export function refreshCopyGroup(): Promise<void> {
  readingGroup ??= get<{ config: CopyConfig | null }>("/api/copy")
    .then((answer) => {
      // the same settings: only the moment changes (a new object would reset nothing, but it would draw the whole tab again)
      if (sameCopyConfig(answer.config, savedCopyConfig.get())) savedCopyAt.set(Date.now());
      else savedCopyConfig.set(answer.config);
    })
    .catch(() => {})
    .finally(() => {
      readingGroup = null;
    });
  return readingGroup;
}

/** What FLATTEN ALL ACCOUNTS last reported, so the page can show it when no copy keeps it. */
export const lastGroupReport = createCell<GroupReport | null>(null);

/** The command palette's FLATTEN ALL ACCOUNTS: the DESKS tab opens and asks first; nothing is sent from here. */
export function requestFlattenAccounts(): void {
  openBottomTab("desks");
  flattenAccountsAsk.set(true);
}

/**
 * FLATTEN ALL ACCOUNTS: copying stops, then every desk of the group cancels and flattens, each through its own guards. Resolves
 * with the report, account by account, and says it in a toast; rejects with the core's reason.
 */
export async function flattenAllAccounts(): Promise<GroupReport> {
  const answer = await post<unknown>("/api/copy/flatten-all", {});
  const report = parseGroupReport(answer);
  if (!report) throw new Error("the desk's report of the flatten could not be read");
  lastGroupReport.set(report);
  const flat = report.accounts.filter((account) => account.settled).length;
  toast(reportHeadline(report), flat === report.accounts.length ? "ok" : "warn");
  void refreshDesks().catch(() => {});
  return report;
}

/** Ctrl+Alt+1..9: the saved account of that number. */
export async function selectSavedAccount(index: number): Promise<void> {
  const accounts = getSnapshot().hello?.accounts ?? [];
  const account = accounts[index];
  if (!account) {
    toast(`No saved account ${index + 1}: ${accounts.length === 0 ? "none is saved" : `${accounts.length} saved`}`, "warn");
    return;
  }
  if (getSnapshot().hello?.account?.toLowerCase() === account.address.toLowerCase()) {
    toast(`${account.name} is the active account already`, "info");
    return;
  }
  try {
    await switchAccount(account);
  } catch (error) {
    toastError(`Account ${account.name} not selected`, error);
  }
}

/** Cancels KERF's working orders on one market; exchange stops stay. Rejects with the core's reason. */
export async function cancelMarketOrders(coin: string): Promise<void> {
  const done = await post<{ engines: number; orders: number }>("/api/cancel-market", { coin });
  toast(cancelMarketDone(coin, getSnapshot().marketByCoin, done), "ok");
}

export async function runReconnectDrill(): Promise<void> {
  const answer = await post<{ hold_ms: number }>("/api/drill/reconnect", { hold_ms: 6000 });
  toast(`Reconnect drill: market data off for ${(answer.hold_ms / 1000).toFixed(0)} s - watch STALE DATA, then the re-sync`, "ok");
}

/** What the page says of itself in a report (src/diagnostics.ts): the version, the mode, the window, the connection and its recent errors; nothing of the account. */
function clientFacts(): ClientFacts {
  const { hello, link } = getSnapshot();
  return {
    version: hello?.version ?? "unknown",
    mode: clientModeOf(hello),
    width: window.innerWidth,
    height: window.innerHeight,
    pixelRatio: window.devicePixelRatio,
    userAgent: navigator.userAgent,
    link,
    issues: clientIssues(),
  };
}

/**
 * Copies the report for a bug ticket: the desk's own text (`/api/diagnostics`), then the page's `client:` section, the whole of it passed
 * through the sanitizer first. A desk that does not answer still gets the page's part copied, and the report says the desk's could not be read.
 * A window that keeps the clipboard closed gets the report in the desk's dialog, to copy by hand (src/copyOut.ts). Never rejects.
 */
export async function copyDiagnostics(): Promise<void> {
  let desk: string | null = null;
  try {
    const report = await post<{ text?: unknown } | null>("/api/diagnostics");
    if (typeof report?.text === "string") desk = report.text;
  } catch {
    // said in the report and in the toast below
  }
  if (!(await copyOut(diagnosticsText(desk, clientFacts()), "the diagnostics"))) return;
  if (desk === null) toast("Diagnostics copied without the desk's own part: the desk did not answer. The page's part is in it (no keys, addresses or balances)", "warn");
  else toast("Diagnostics copied to the clipboard (no keys, addresses or balances)", "ok");
}

/** The address of the bug form for the desk this page talks to (src/diagnostics.ts: the version, the mode, the OS and the browser, nothing else). */
export function bugReportLink(): string {
  return bugReportUrl(reportInputOf(getSnapshot().hello, navigator.userAgent));
}

/** Report bug: opens the repository's bug form, filled in with the version and the mode, in the system browser (nothing is fetched). */
export function reportBug(): void {
  if (!openExternal(bugReportLink())) toast("The bug form could not be opened: its address is not a plain https link", "warn");
}

/**
 * The one place the page opens a pop-out window (the test of src/external.ts allows window.open here and there only): the
 * window it gives back, or null when a browser blocked it or the desk's own window opened it and gave the page nothing.
 */
export function openPopWindow(url: string, name: string, features: string): Window | null {
  // the window is told which desk page it belongs to (src/pagePass.ts): its orders are answered as that page's, view-only with it
  return window.open(withPageParam(url, pageTokenNow()), name, features);
}

/** Opens a pop-out window. In a browser that blocks it, a toast says so; the sandbox has none. */
export function popOut(request: PopRequest): void {
  const hello = getSnapshot().hello;
  if (hello?.sandbox) {
    toast(SANDBOX_POP_TITLE, "warn");
    return;
  }
  // a window opened from a desk that has share mode on starts with it on: its first frame shows nothing the desk hides
  // v1.3.1: a window opens where it stood when it was last moved (src/popPlaces.ts); the size its panel asks for when it never stood anywhere
  const done = openPopout(request, { open: (url, name) => openPopWindow(withShareParam(url), name, featuresFor(request)), path: location.pathname, native: hello?.window?.shown === "native" });
  if (!done.ok) toast(done.error, "warn");
}

/** Alt+P: the main chart, the selected market at the main chart's timeframe. */
export function popOutMainChart(): void {
  const coin = getSnapshot().state?.selected.coin;
  if (!coin) {
    toast("No market is selected: there is no chart to pop out", "warn");
    return;
  }
  popOut({ panel: "chart", coin, interval: candleIntervalPref.get() });
}
