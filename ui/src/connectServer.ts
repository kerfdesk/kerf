// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Connect to my server (look-131, part D): a person types the address of their server, presses Connect, and the KERF
// installed there opens in the browser. The desk does the work (crates/kerf/src/remote_desk.rs): it runs the system's
// ssh, asks for no password, keeps no key, shows the fingerprint of a server it has not met and waits for Trust, and
// never gives the sign-in link to this page. Here: the shape of what the desk says, and the words of each state.

import { createCell } from "./prefs.ts";

/**
 * The one switch of the Connect to my server form: off until its core half has been checked. The screen "Your bot runs somewhere else" keeps the
 * commands that do the same by hand; with it off the form is not loaded and the command palette has no row for it.
 */
export const CONNECT_SERVER = false as boolean;

/** Whether the Connect to my server dialog is open (the command palette opens it). */
export const connectServerOpen = createCell(false);

export function openConnectServer(): void {
  connectServerOpen.set(true);
}

export function closeConnectServer(): void {
  connectServerOpen.set(false);
}

export type RemoteState = "idle" | "asking" | "unknown_server" | "starting" | "connected" | "lost" | "failed";

/** The one thing a person can do about what went wrong. */
export interface RemoteAction {
  kind: "copy" | "retry" | "trust";
  label: string;
  /** `copy`: the commands */
  copy?: string;
}

export interface RemoteTrouble {
  code: string;
  text: string;
  action: RemoteAction;
}

/** What `GET /api/remote` answers. The sign-in link of the server's desk is never in it. */
export interface RemoteView {
  state: RemoteState;
  /** this desk: whether it is the one `kerf server install` made, and its port */
  here: { server: boolean; port: number };
  /** the server as it was typed: user@host[:port] */
  server?: string;
  /** the port of the server's desk, the same on both ends of the forward */
  port?: number;
  /** where the server's desk shows on this computer: http://localhost:<port> */
  address?: string;
  fingerprint?: string;
  key_kind?: string;
  /** `lost`: the next try, and how many there were */
  retry_in_ms?: number;
  tries?: number;
  error?: RemoteTrouble;
  /** the browser is being sent to the server's page this moment */
  opening?: boolean;
}

const STATES: readonly RemoteState[] = ["idle", "asking", "unknown_server", "starting", "connected", "lost", "failed"];

/** The desk's answer as a view. Anything else (the sandbox has no desk behind it, an older desk) is `null`: nothing to connect with. */
export function readRemote(answer: unknown): RemoteView | null {
  if (!answer || typeof answer !== "object") return null;
  const view = answer as Partial<RemoteView>;
  if (!STATES.includes(view.state as RemoteState)) return null;
  const here = view.here && typeof view.here === "object" ? view.here : { server: false, port: 0 };
  return { ...view, state: view.state as RemoteState, here: { server: here.server === true, port: Number(here.port) || 0 } };
}

export type RemoteTone = "quiet" | "busy" | "good" | "warn" | "bad";

/** In how many seconds, in words: "now", "in 1 s", "in 12 s". */
export function inSeconds(ms: number | undefined): string {
  const s = Math.ceil(Math.max(0, ms ?? 0) / 1000);
  return s <= 0 ? "now" : `in ${s} s`;
}

/** The line under the address: what is going on, in plain words. */
export function remoteWords(view: RemoteView): { tone: RemoteTone; text: string } {
  const server = view.server ?? "the server";
  switch (view.state) {
    case "idle":
      return { tone: "quiet", text: "KERF runs your computer's ssh for you. It asks for no password and keeps no key." };
    case "asking":
      return { tone: "busy", text: `Asking ${server} for its KERF…` };
    case "unknown_server":
      return { tone: "warn", text: `This computer has not connected to ${server} before. Check that this is your server, then trust it.` };
    case "starting":
      return { tone: "busy", text: `Opening the connection to ${server}…` };
    case "connected":
      return { tone: "good", text: `Connected to ${server}. Its KERF is at ${view.address ?? "localhost"} in your browser, for as long as this KERF runs.` };
    case "lost":
      return {
        tone: "warn",
        text: `The connection to ${server} is lost. KERF tries again ${inSeconds(view.retry_in_ms)}${(view.tries ?? 0) > 1 ? ` (try ${view.tries})` : ""}.`,
      };
    case "failed":
      return { tone: "bad", text: view.error?.text ?? `KERF could not connect to ${server}.` };
  }
}

/** How soon the page asks the desk again, in ms. 0: nothing changes by itself, it asks when something is pressed. */
export function askAgainMs(view: RemoteView | null): number {
  switch (view?.state) {
    case "asking":
    case "starting":
      return 400;
    case "lost":
      return 1000;
    case "connected":
      return 3000;
    default:
      return 0;
  }
}

/** Whether something is on its way: the address is held and Connect is not pressed twice. */
export function remoteBusy(view: RemoteView | null): boolean {
  return view?.state === "asking" || view?.state === "starting";
}

/** Whether there is something to disconnect from, or to stop. */
export function remoteHeld(view: RemoteView | null): boolean {
  const state = view?.state;
  return state === "asking" || state === "starting" || state === "connected" || state === "lost" || state === "unknown_server";
}

/** The command that prints a server's fingerprint, to compare with the one shown before Trust. */
export function fingerprintCommand(kind: string | undefined): string {
  const name = kind === "ssh-rsa" ? "rsa" : kind?.startsWith("ecdsa") ? "ecdsa" : "ed25519";
  return `ssh-keygen -lf /etc/ssh/ssh_host_${name}_key.pub`;
}

/** What the address field holds when the dialog opens: the server of the last connection, if the desk still names one. */
export function addressOf(view: RemoteView | null, typed: string): string {
  return typed || view?.server || "";
}
