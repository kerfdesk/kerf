// Keeps one failing panel from taking the whole desk down: a render error in a panel shows what
// failed there, and everything else - above all CANCEL ALL, FLATTEN ALL and QUIT - keeps working.

import { Component, useState, type ErrorInfo, type ReactNode } from "react";
import { post, quitEngine } from "../store";

interface Props {
  /** what the panel is, for the card and the console */
  name: string;
  children: ReactNode;
  /** drawn instead of the default card while the panel is failed */
  fallback?: (error: Error, retry: () => void) => ReactNode;
}

export class PanelBoundary extends Component<Props, { error: Error | null }> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error): { error: Error } {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error(`KERF: the ${this.props.name} panel failed`, error, info.componentStack);
  }

  retry = () => this.setState({ error: null });

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    if (this.props.fallback) return this.props.fallback(error, this.retry);
    return (
      <div className="panel flex h-full min-h-[64px] flex-col items-start justify-center gap-2 p-3 text-xs" role="alert">
        <span className="break-words font-semibold text-ask">
          {this.props.name} failed: {error.message || String(error)}
        </span>
        <span className="text-fg-dim">The rest of the desk works. Try again, or reload the page.</span>
        <button type="button" className="btn px-2 py-0.5" onClick={this.retry}>
          Try again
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
    setNote(`${what}: sending...`);
    post(path)
      .then(() => setNote(`${what}: sent`))
      .catch((e: Error) => setNote(`${what} failed: ${e.message.replace("\n", " - ")}`))
      .finally(() => setSending(""));
  };
  // QUIT ENGINE goes the way of the dialog's button: one request, the other windows of the desk are told, the stopped screen takes this page
  const quit = () => {
    if (sending) return;
    setSending("/api/quit");
    setNote("Quit engine: sending...");
    quitEngine()
      .then(() => setNote("Quit engine: sent"))
      .catch((e: Error) => setNote(`Quit engine failed: ${e.message.replace("\n", " - ")}`))
      .finally(() => setSending(""));
  };
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-ask/40 bg-ask/15 px-3 py-1.5 text-xs" role="alert">
      <span className="font-semibold text-ask">The header failed ({props.error.message || String(props.error)}).</span>
      <button type="button" className="btn px-2 py-0.5" disabled={sending !== ""} onClick={() => send("/api/cancel-all", "Cancel all")}>
        CANCEL ALL
      </button>
      <button
        type="button"
        className="btn border-ask/70 px-2 py-0.5 text-ask"
        disabled={sending !== ""}
        onClick={() => {
          if (!armed) return setArmed(true);
          setArmed(false);
          send("/api/flatten-all", "Flatten all");
        }}
      >
        {armed ? "CONFIRM FLATTEN ALL" : "FLATTEN ALL"}
      </button>
      <button type="button" className="btn px-2 py-0.5" disabled={sending !== ""} onClick={quit}>
        QUIT ENGINE
      </button>
      <button type="button" className="btn px-2 py-0.5" onClick={props.retry}>
        Try again
      </button>
      {note && <span className="text-fg-dim">{note}</span>}
    </div>
  );
}
