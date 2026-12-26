// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Keeps one failing panel from taking the whole desk down: a render error in a panel shows what
// failed there, and everything else - above all CANCEL ALL, FLATTEN ALL and QUIT - keeps working.

import { Component, useState, type ErrorInfo, type ReactNode } from "react";
import { recordClientIssue, withoutRecording } from "../diagnostics.ts";
import { isUpdateLoop, RESTART_AFTER_MS, restartsItself } from "../panelRestart.ts";
import { post, quitEngine } from "../store";
import { toast } from "../toast";

interface Props {
  /** what the panel is, for the card and the console */
  name: string;
  children: ReactNode;
  /** drawn instead of the default card while the panel is failed */
  fallback?: (error: Error, retry: () => void) => ReactNode;
}

export class PanelBoundary extends Component<Props, { error: Error | null; restarting: boolean }> {
  state: { error: Error | null; restarting: boolean } = { error: null, restarting: false };
  private restartedAt: number | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;

  static getDerivedStateFromError(error: Error): { error: Error } {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    // the report's ring gets one line that names the panel; the console line below is the same one as ever and is not recorded a second time
    recordClientIssue("error", `the ${this.props.name} panel failed: ${error.message || String(error)}`);
    withoutRecording(() => console.error(`KERF: the ${this.props.name} panel failed`, error, info.componentStack));
    // an update loop is put up again once, by itself (the demo's visitor saw a dead Smart Maker & Ladder tab in v1.2.1); anything else, and a second
    // loop, waits for a person
    if (!restartsItself(error, Date.now(), this.restartedAt)) return;
    this.restartedAt = Date.now();
    this.setState({ restarting: true });
    this.timer = setTimeout(() => {
      this.timer = null;
      this.setState({ error: null, restarting: false });
      toast(`${this.props.name} was restarted after a display error. Check its fields before you send an order.`, "warn");
    }, RESTART_AFTER_MS);
  }

  componentWillUnmount() {
    if (this.timer) clearTimeout(this.timer);
  }

  retry = () => {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.setState({ error: null, restarting: false });
  };

  render() {
    const { error, restarting } = this.state;
    if (!error) return this.props.children;
    if (this.props.fallback) return this.props.fallback(error, this.retry);
    if (restarting) {
      return (
        <div className="panel flex h-full min-h-[64px] items-center justify-center p-3 text-read text-fg-dim" role="status" data-panel-restarting>
          {this.props.name}: restarting after a display error…
        </div>
      );
    }
    // an update loop that came back after the automatic restart: the panel does not stay an empty place, it says what happened and has a
    // restart of its own (the automatic one is not tried again inside its minute: it did not help)
    const again = isUpdateLoop(error) && this.restartedAt !== null;
    return (
      <div className="panel flex h-full min-h-[64px] flex-col items-start justify-center gap-2 p-3 text-read" role="alert" data-panel-failed={again ? "again" : "once"}>
        <span className="break-words font-semibold text-ask">
          {this.props.name} failed: {error.message || String(error)}
        </span>
        <span className="text-fg-dim">
          {again ? "It was restarted once and stopped again on the same display error. The rest of the desk works. Restart the panel, or reload the page." : "The rest of the desk works. Try again, or reload the page."}
        </span>
        <button type="button" className="btn btn-sm px-2" onClick={this.retry} data-panel-restart>
          {again ? "Restart panel" : "Try again"}
        </button>
      </div>
    );
  }
}

/** The header's stand-in while the header itself is failed: the kill switches, straight to the engine. */
export function EmergencyBar(props: { error: Error; retry: () => void }) {
  const [armed, setArmed] = useState(false);
  const [note, setNote] = useState("");
  // the request on its way: its button takes no second press until the core has answered
  const [sending, setSending] = useState("");
  const send = (path: string, what: string) => {
    if (sending) return;
    setSending(path);
    setNote(`${what}: sending…`);
    post(path)
      .then(() => setNote(`${what}: sent`))
      .catch((e: Error) => setNote(`${what} failed: ${e.message.replace("\n", " - ")}`))
      .finally(() => setSending(""));
  };
  // QUIT ENGINE goes the way of the dialog's button: one request, the other windows of the desk are told, the stopped screen takes this page
  const quit = () => {
    if (sending) return;
    setSending("/api/quit");
    setNote("Quit engine: sending…");
    quitEngine()
      .then(() => setNote("Quit engine: sent"))
      .catch((e: Error) => setNote(`Quit engine failed: ${e.message.replace("\n", " - ")}`))
      .finally(() => setSending(""));
  };
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-ask/40 bg-ask/15 px-3 py-1.5 text-read" role="alert">
      <span className="font-semibold text-ask">The header failed ({props.error.message || String(props.error)}).</span>
      <button type="button" className="btn btn-sm px-2" disabled={sending !== ""} onClick={() => send("/api/cancel-all", "Cancel all")}>
        Cancel all
      </button>
      <button
        type="button"
        className="btn btn-sm border-ask/70 px-2 text-ask"
        disabled={sending !== ""}
        onClick={() => {
          if (!armed) return setArmed(true);
          setArmed(false);
          send("/api/flatten-all", "Flatten all");
        }}
      >
        {armed ? "Confirm flatten all" : "Flatten all"}
      </button>
      <button type="button" className="btn btn-sm px-2" disabled={sending !== ""} onClick={quit}>
        Quit engine
      </button>
      <button type="button" className="btn btn-sm px-2" onClick={props.retry}>
        Try again
      </button>
      {note && <span className="text-fg-dim">{note}</span>}
    </div>
  );
}
