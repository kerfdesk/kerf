// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Connect to my server (look-131, part D): the address of the server, Connect, and the KERF installed there opens in
// the browser. One component: it stands on the "Your bot runs somewhere else" screen above the commands, and in a
// dialog of its own that the command palette opens. The desk does the work and holds the state (../connectServer.ts);
// closing the dialog ends nothing, Disconnect does.

import { copyOut } from "../copyOut";
import { useEffect, useId, useRef, useState } from "react";
import {
  addressOf,
  askAgainMs,
  closeConnectServer,
  connectServerOpen,
  fingerprintCommand,
  remoteBusy,
  remoteHeld,
  remoteWords,
  type RemoteTone,
  type RemoteTrouble,
  type RemoteView,
} from "../connectServer";
import { remoteApi } from "../connectServerApi";
import { cx } from "../format";
import { ActionButton, ErrorLine, Modal } from "./ui";

const TONE: Record<RemoteTone, string> = {
  quiet: "text-fg-faint",
  busy: "text-fg",
  good: "text-lime",
  warn: "text-amber",
  bad: "text-ask",
};

const CODE = "mono m-0 select-all whitespace-pre-wrap break-all rounded-ctl border border-line bg-input px-2 py-1.5 text-read text-fg-strong";

/** What the desk says of the connection: read when the component appears, and again while something is going on. */
function useRemote(): [RemoteView | null | undefined, (view: RemoteView | null) => void] {
  const [view, setView] = useState<RemoteView | null | undefined>(undefined);
  useEffect(() => {
    let live = true;
    const ask = () =>
      void remoteApi.view().then((next) => {
        if (live) setView(next);
      });
    const wait = view === undefined ? 0 : askAgainMs(view);
    const timer = view === undefined || wait > 0 ? setTimeout(ask, wait) : null;
    return () => {
      live = false;
      if (timer) clearTimeout(timer);
    };
  }, [view]);
  return [view, setView];
}

/** What went wrong, and the one thing to do about it. Commands are shown as they will be copied. */
function Trouble(props: { trouble: RemoteTrouble; again: () => Promise<unknown>; onError: (message: string) => void }) {
  const { action } = props.trouble;
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => void (timer.current && clearTimeout(timer.current)), []);
  const copy = async () => {
    // a clipboard that is closed: the desk's dialog has the commands, to copy by hand (this press threw an error nobody caught)
    if (!(await copyOut(action.copy ?? "", "the commands"))) return;
    setCopied(true);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), 2500);
  };
  return (
    <div className="flex flex-col gap-2" data-connect-server-trouble={props.trouble.code}>
      {action.kind === "copy" && action.copy && (
        <pre className={CODE} data-connect-server-commands>
          {action.copy}
        </pre>
      )}
      <div className="flex justify-end">
        <ActionButton
          className="btn-strong shrink-0 px-3"
          onClick={action.kind === "copy" ? copy : props.again}
          onError={props.onError}
          data={{ "connect-server-action": action.kind }}
        >
          {copied ? "Copied" : action.label}
        </ActionButton>
      </div>
    </div>
  );
}

export function ConnectServer(props: { className?: string }) {
  const [view, setView] = useRemote();
  const [typed, setTyped] = useState("");
  const [error, setError] = useState("");
  const go = useId();
  if (view === undefined) return <div className={cx("min-h-[60px]", props.className)} data-connect-server="loading" />;
  if (view === null) {
    return (
      <p className={cx("m-0 text-read text-fg-faint", props.className)} data-connect-server="none">
        Connecting to a server needs the KERF app on your computer. This page has no desk behind it.
      </p>
    );
  }
  if (view.here.server) {
    return (
      <p className={cx("m-0 text-read text-fg-faint", props.className)} data-connect-server="here">
        This is the KERF on your server: you are looking at it through your own SSH connection.
      </p>
    );
  }
  const address = addressOf(view, typed);
  const busy = remoteBusy(view);
  const words = remoteWords(view);
  const connect = async () => setView(await remoteApi.connect(address.trim()));
  const act = (request: () => Promise<RemoteView | null>) => async () => setView(await request());
  // a refusal changes nothing by itself: what the desk holds is read again, so the line under the field is true
  const failed = (message: string) => {
    setError(message);
    if (message) void remoteApi.view().then(setView);
  };
  return (
    <div className={cx("flex flex-col gap-2", props.className)} data-connect-server={view.state}>
      <div className="flex items-center gap-2">
        <input
          className="field min-w-0 flex-1"
          value={address}
          placeholder="user@host"
          aria-label="The address of your server, as you type it after ssh"
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          autoComplete="off"
          disabled={busy}
          data-connect-server-address
          onChange={(event) => {
            setTyped(event.target.value);
            setError("");
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.repeat) document.getElementById(go)?.click();
          }}
        />
        <ActionButton
          id={go}
          className="btn-lime shrink-0 px-4"
          onClick={connect}
          onError={failed}
          busy={busy}
          busyLabel="Connecting…"
          blocked={address.trim() ? null : "Type the address of your server first: user@host"}
          data={{ "connect-server-go": "" }}
        >
          Connect
        </ActionButton>
        {remoteHeld(view) && (
          <ActionButton className="shrink-0 px-3" onClick={act(remoteApi.disconnect)} onError={failed} data={{ "connect-server-stop": "" }}>
            {view.state === "connected" || view.state === "lost" ? "Disconnect" : "Cancel"}
          </ActionButton>
        )}
      </div>
      <p className={cx("m-0 text-read", TONE[words.tone])} role="status" data-connect-server-line>
        {words.text}
      </p>
      {view.state === "unknown_server" && view.fingerprint && (
        <div className="flex flex-col gap-1.5 rounded-ctl border border-amber/40 bg-amber/5 p-2" data-connect-server-unknown>
          <span className="text-read text-fg-faint">The fingerprint of its key:</span>
          <code className="mono select-all break-all text-value text-fg-strong" data-connect-server-fingerprint>
            {view.fingerprint}
          </code>
          <span className="text-read text-fg-faint">On the server itself, this prints the same line if it is your server:</span>
          <pre className={CODE}>{fingerprintCommand(view.key_kind)}</pre>
          <div className="flex justify-end">
            <ActionButton
              className="btn-lime shrink-0 px-4"
              onClick={act(() => remoteApi.trust(view.fingerprint ?? ""))}
              onError={failed}
              data={{ "connect-server-trust": "" }}
            >
              Trust and connect
            </ActionButton>
          </div>
        </div>
      )}
      {view.state === "failed" && view.error && <Trouble trouble={view.error} again={connect} onError={failed} />}
      {view.state === "connected" && (
        <div className="flex justify-end">
          <ActionButton
            className="shrink-0 px-3"
            onClick={act(remoteApi.open)}
            onError={failed}
            busy={view.opening}
            busyLabel="Opening…"
            data={{ "connect-server-open": "" }}
          >
            Open it again
          </ActionButton>
        </div>
      )}
      <ErrorLine message={error} />
    </div>
  );
}

/** The dialog the command palette opens. */
export function ConnectServerHost() {
  const open = connectServerOpen.use();
  if (!open) return null;
  return (
    <Modal title="Connect to my server" onClose={closeConnectServer} width={560} data={{ "connect-server-dialog": "" }}>
      <div className="flex flex-col gap-3">
        <p className="m-0 text-read text-fg-faint">
          Type the address of the server your second KERF runs on, the way you type it after <span className="mono">ssh</span>. KERF opens it here, in your
          browser.
        </p>
        <ConnectServer />
      </div>
    </Modal>
  );
}

/** The mark of a desk that `kerf server install` made: the page a person sees is the server's, not their computer's. */
export function ServerMark(props: { className?: string }) {
  const [server, setServer] = useState(false);
  useEffect(() => {
    let live = true;
    void remoteApi.view().then((view) => {
      if (live) setServer(view?.here.server === true);
    });
    return () => {
      live = false;
    };
  }, []);
  if (!server) return null;
  return (
    <span
      data-server-mark
      title="This KERF runs on your server. You see it through your own SSH connection."
      className={cx(
        "shrink-0 rounded-ctl border border-ink-600 px-2 font-sans text-read leading-[20px] text-fg-dim",
        props.className,
      )}
    >
      Server
    </span>
  );
}
