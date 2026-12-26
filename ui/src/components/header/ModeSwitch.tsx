// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The left island's one control: PAPER | LIVE · MAINNET. The network is part of the name of the live mode, and the choice between Mainnet and
// Testnet is in the small menu on the switch (a switch to mainnet asks first, as the old pair of buttons did). The lit segment is the
// state, the other one the way to the other mode. LIVE is amber, framed and carries a dot, and the whole bar wears an amber edge while it
// is LIVE (TopBar.tsx): the signal of a desk that sends real orders is never quiet. The sandbox keeps its own wording.

import { useEffect, useRef, useState } from "react";
import { cx } from "../../format";
import { postSession, type SessionRequest } from "../../deskActions";
import { explainError } from "../../errors";
import { sessionSwitches } from "../../notices";
import { blockInSandbox, SANDBOX_LIVE_TITLE } from "../../demoLock";
import { openLiveWay } from "../../setupTab";
import { factsOf, liveDoor, liveSwitchTitle } from "../../setupSteps";
import { goLiveRequest } from "../../modeLine";
import { useStore } from "../../store";
import { toast } from "../../toast";
import { openConnectWizard } from "../../wizardStore";
import type { ExecMode, Network } from "../../types";
import { useModeFacts } from "../ModeNotice";
import { GoLiveDialog } from "../GoLiveDialog";
import { ConfirmDialog } from "../ui";
import { CaretIcon } from "./icons";
import { usePopover, walkMenu } from "./usePopover";
import { useInsideWindow } from "../../placeMenu";
import { GroupHead, OnNow, Row, Rows } from "../Rows";

/** What a segment of the switch says. The live mode carries the network it would run on; the sandbox has none to name. */
export function modeLabel(mode: ExecMode, network: Network | null, sandbox: boolean, lit: boolean): string {
  if (mode === "paper") return "Paper";
  if (sandbox) return lit ? "Live · simulated" : "Live";
  return network ? `Live · ${network}` : "Live";
}

/**
 * The chip of the desk's bar: "Live · mainnet", "Paper · testnet". The sandbox has no network to name.
 */
export function leanModeLabel(
  mode: ExecMode,
  network: Network | null,
  sandbox: boolean,
): string {
  const word = mode === "live" ? "Live" : "Paper";
  if (sandbox) return mode === "live" ? "Live · simulated" : word;
  return network ? `${word} · ${network}` : word;
}

/** A switch that waits for the in-page confirmation; LIVE keeps the network it was asked on. */
type PendingSwitch = { kind: "mainnet" } | { kind: "live"; network: Network };

const NETWORKS: { value: Network; name: string; hint: string }[] = [
  { value: "mainnet", name: "Mainnet", hint: "The live exchange. Asks first." },
  { value: "testnet", name: "Testnet", hint: "Practice network with test funds." },
];

export function ModeSwitch(props: { onSetup: () => void; /** the v1.3 bar: one chip that says the mode; the other mode and the network are its menu */ lean?: boolean }) {
  const hello = useStore((s) => s.hello);
  const { facts: modeNow } = useModeFacts();
  const goLiveAsked = goLiveRequest.use();
  const [switching, setSwitching] = useState(false);
  const [pending, setPending] = useState<PendingSwitch | null>(null);
  const menu = usePopover();
  const menuBox = useRef<HTMLDivElement>(null);
  useInsideWindow(menu.open, menuBox);

  // nothing lit and nothing to click before the engine says which network and mode it runs: it may have been started LIVE, and a default of PAPER / TESTNET would say otherwise
  const { network, mode, ready } = sessionSwitches(hello);
  const shownMode = modeNow?.mode ?? mode;
  // the website's sandbox is one simulation in this page: no exchange network to choose
  const sandbox = hello?.sandbox === true;

  // the switch is dimmed while the core restarts
  async function sendSession(body: SessionRequest) {
    setSwitching(true);
    try {
      await postSession(body);
    } finally {
      setSwitching(false);
    }
  }

  function switchSession(body: { network?: Network; exec_mode?: ExecMode }) {
    if (!network) return;
    if (body.network === "mainnet" && network !== "mainnet") {
      setPending({ kind: "mainnet" });
      return;
    }
    if (body.exec_mode === "live") {
      setPending({ kind: "live", network });
      return;
    }
    sendSession(body).catch((e) => toast(explainError(e), "error", "Not switched"));
  }

  // "Go LIVE" of the palette asks in this dialog, once
  const askedBefore = useRef(goLiveAsked);
  useEffect(() => {
    if (goLiveAsked === askedBefore.current) return;
    askedBefore.current = goLiveAsked;
    if (network && modeNow?.mode === "paper" && modeNow.ready) setPending({ kind: "live", network });
  }, [goLiveAsked, network, modeNow]);
  useEffect(() => {
    if (menu.open) menuBox.current?.querySelector<HTMLElement>('[aria-checked="true"]')?.focus();
  }, [menu.open]);
  const goLive = pending?.kind === "live" ? pending : null;
  const off = switching || !ready;
  const live = shownMode === "live";

  const chooseMode = (value: ExecMode) => {
    if (value === shownMode) return;
    // the browser sandbox is a simulation with no way out: LIVE shows the lockdown modal and nothing else happens
    if (value === "live" && blockInSandbox("live")) return;
    // LIVE that is not one switch away has one door each: the Connect wallet wizard while the wallet or the trading agent is missing, the wizard's last step
    // (the check: two ticks and the word LIVE) when the mainnet lock is all that is left, Setup on the step that needs something else
    const door = value === "live" && hello ? liveDoor(factsOf(hello, { mode: modeNow?.mode, blockers: modeNow?.blockers })) : "switch";
    if (door === "switch") switchSession({ exec_mode: value });
    else if (door === "wizard") openConnectWizard();
    else if (door === "unlock") openConnectWizard("live");
    else {
      openLiveWay(door);
      props.onSetup();
    }
  };

  const segment = (value: ExecMode) => {
    const lit = value === shownMode;
    const title =
      value === "live"
        ? sandbox && mode !== "live"
          ? SANDBOX_LIVE_TITLE
          : mode === "live" || !hello
            ? "Live: every order is real, signed by your agent wallet and sent to the exchange"
            : liveSwitchTitle(factsOf(hello, { mode: modeNow?.mode, blockers: modeNow?.blockers }))
        : mode === "paper"
          ? `Paper: fills are simulated on real market data, nothing is sent to the exchange${modeNow?.reason ? `\n${modeNow.reason}` : ""}`
          : "Back to Paper: simulated fills, nothing is sent to the exchange";
    return (
      <button
        key={value}
        type="button"
        disabled={off}
        aria-pressed={lit}
        data-mode-chip={lit ? value : undefined}
        title={title}
        onClick={() => chooseMode(value)}
        className={cx(
          "inline-flex h-[calc(var(--ctl-h)-2px)] items-center gap-1.5 whitespace-nowrap rounded-[3px] border px-2 text-caption font-bold uppercase tracking-[0.12em] transition-colors",
          lit ? (value === "live" ? "border-amber bg-amber/15 text-amber" : "border-transparent bg-seg-on text-fg-strong") : "border-transparent text-fg-dim hover:text-fg",
        )}
      >
        {value === "live" && lit && <span aria-hidden="true" data-live-dot className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber" />}
        {modeLabel(value, network, sandbox, lit)}
      </button>
    );
  };

  return (
    <div ref={menu.root} className="relative shrink-0">
      {props.lean ? (
        <button
          ref={menu.trigger}
          type="button"
          disabled={off}
          aria-haspopup="menu"
          aria-expanded={menu.open}
          aria-label={`Execution mode: ${shownMode ?? "not known yet"}`}
          data-mode-switch
          data-mode-chip={shownMode ?? undefined}
          data-exec-mode={shownMode ?? undefined}
          data-network={sandbox ? undefined : (network ?? undefined)}
          title={
            live
              ? "Live: every order is real, signed by your agent wallet and sent to the exchange. Click for Paper and the network."
              : "Paper: fills are simulated on real market data, nothing is sent to the exchange. Click for Live and the network."
          }
          className={cx(
            "inline-flex h-8 shrink-0 cursor-pointer items-center gap-[7px] whitespace-nowrap rounded-ctl border px-3 text-value font-medium max-[1439px]:px-2.5",
            live ? "border-lime/50 bg-lime/10 text-lime hover:bg-lime/15" : "border-ink-600 bg-ctl text-fg-strong hover:border-ink-550 hover:bg-ink-650",
            off && "opacity-50",
          )}
          onClick={menu.toggle}
        >
          {live && <span aria-hidden="true" data-live-dot className="bv-pulse h-[7px] w-[7px] shrink-0 rounded-full bg-lime" />}
          <span className="num">
            {shownMode ? leanModeLabel(shownMode, sandbox ? network : null, sandbox) : "…"}
            {shownMode && !sandbox && network && <span data-mode-network>{` · ${network}`}</span>}
          </span>
          <CaretIcon size={12} className="shrink-0 opacity-70" />
        </button>
      ) : (
      <div
        className={cx("flex items-center gap-0.5 rounded-ctl border", live ? "border-amber/60 bg-amber/5" : "border-line-strong bg-ink-900", off && "opacity-50")}
        role="group"
        aria-label="Execution mode"
        data-exec-mode={shownMode ?? undefined}
        data-network={sandbox ? undefined : (network ?? undefined)}
        data-mode-switch
      >
        {(["paper", "live"] as ExecMode[]).map(segment)}
        {!sandbox && (
          <button
            ref={menu.trigger}
            type="button"
            disabled={off}
            data-network-menu
            aria-haspopup="menu"
            aria-expanded={menu.open}
            aria-label={`Network: ${network ?? "not known yet"}`}
            title={`Network: ${network ?? "not known yet"}. Click to choose Mainnet or Testnet.`}
            className="inline-flex h-[calc(var(--ctl-h)-2px)] w-6 items-center justify-center rounded-[3px] text-fg-dim hover:bg-ink-700 hover:text-fg"
            onClick={menu.toggle}
          >
            <CaretIcon size={12} />
          </button>
        )}
      </div>
      )}
      {menu.open && (
        <div
          ref={menuBox}
          data-overlay
          role="menu"
          aria-label="Network"
          className="menu-card absolute left-0 top-full z-50 mt-2 w-[330px] whitespace-normal"
          onKeyDown={(event) => walkMenu(event, menuBox.current)}
        >
          {props.lean && (
            <>
              <GroupHead>Mode</GroupHead>
              <Rows>
                {(["paper", "live"] as ExecMode[]).map((value) => {
                  const on = value === shownMode;
                  return (
                    <Row
                      key={value}
                      icon={value === "live" ? "pulse" : "docs"}
                      name={value === "live" ? "Live" : "Paper"}
                      hint={value === "live" ? "Real orders, signed by your agent wallet" : "Simulated fills on real market data"}
                      end={on && <OnNow />}
                      role="menuitemradio"
                      checked={on}
                      className={on ? "grp-on" : undefined}
                      data={{ "data-menu-item": "", "data-mode-option": value }}
                      onClick={() => {
                        menu.setOpen(false);
                        chooseMode(value);
                      }}
                    />
                  );
                })}
              </Rows>
            </>
          )}
          {!(props.lean && sandbox) && (
            <>
              <GroupHead>Network</GroupHead>
              <Rows>
                {NETWORKS.map((item) => {
                  const on = item.value === network;
                  return (
                    <Row
                      key={item.value}
                      icon="globe"
                      name={item.name}
                      hint={item.hint}
                      end={on && <OnNow />}
                      role="menuitemradio"
                      checked={on}
                      className={on ? "grp-on" : undefined}
                      data={{ "data-menu-item": "", "data-network-option": item.value }}
                      onClick={() => {
                        menu.setOpen(false);
                        if (!on) switchSession({ network: item.value });
                      }}
                    />
                  );
                })}
              </Rows>
            </>
          )}
        </div>
      )}
      {pending?.kind === "mainnet" && (
        <ConfirmDialog title="Switch to mainnet" confirmLabel="Switch network" network="mainnet" onClose={() => setPending(null)} onConfirm={() => sendSession({ network: "mainnet" })}>
          <p>
            Market data will come from <span className="font-semibold text-amber">Mainnet</span>.
          </p>
          <p>Execution stays in Paper mode unless you have explicitly unlocked mainnet live trading in the config.</p>
        </ConfirmDialog>
      )}
      {goLive && (
        <GoLiveDialog network={goLive.network} onClose={() => setPending(null)} onConfirm={sendSession} />
      )}
    </div>
  );
}
