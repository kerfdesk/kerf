// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Setup, Feeds & MCP: the switch of Top traders (X-Ray, opt-in). The same shape as the read-only market feeds' row: its name, one line of plain words, its state and
// a switch on the right. Switching it on asks first (the dialog names the host, src/components/setup/TopTradersConsent.tsx); switching it off is one click and asks
// nothing; started with --allow-top-traders it is on and locked (the command line wins). The words are in src/topTraders.ts.

import { useState } from "react";
import { explainError } from "../../errors";
import { useStore } from "../../store";
import { toast } from "../../toast";
import { TOP_FLAG_COMMAND, TOP_HOST, TOP_SWITCH_NAME, changeToast, switchWords } from "../../topTraders";
import { setTopSwitch, useTopSwitch } from "../../topTradersStore";
import { ErrorLine } from "../ui";
import { Block, CopyLine, Note, StateWord, Switch, Tag } from "./shared";
import { TopTradersConsent } from "./TopTradersConsent";

export function TopTradersBlock() {
  const hello = useStore((s) => s.hello);
  const { view, missing } = useTopSwitch();
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  if (!hello) return null;
  const zt = hello.zero_trust;
  // a desk that has no switch (older than it) still says whether it was started with the flag
  const facts = view ?? (missing ? (zt.top_traders === true ? { enabled: true, source: "cli" as const, restart_required: false } : null) : { enabled: zt.top_traders === true, source: zt.top_traders === true ? ("cli" as const) : ("off" as const), restart_required: false });
  const testnet = hello.network === "testnet";
  const words = switchWords(facts, testnet);
  const turnOff = async () => {
    setBusy(true);
    setError("");
    try {
      await setTopSwitch(false);
      toast(changeToast(false), "ok");
    } catch (failed) {
      setError(explainError(failed));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Block
      id="top-traders"
      title={TOP_SWITCH_NAME}
      tag={
        words.locked && facts?.source === "cli" ? (
          <Tag tone="quiet" title={words.lock ?? undefined} data="top-traders-locked">
            Set by the command line
          </Tag>
        ) : undefined
      }
      hint={words.hint}
      aside={
        <>
          <span data-top-traders-state={words.on ? "on" : "off"}>
            <StateWord on={words.on}>{words.state}</StateWord>
          </span>
          <Switch
            checked={words.on}
            label={TOP_SWITCH_NAME}
            disabled={words.locked || busy}
            title={words.lock ?? (words.on ? "Turn Top traders off: one click, in place" : "Turn Top traders on: asks first")}
            onChange={(next) => {
              setError("");
              if (next) setAsking(true);
              else void turnOff();
            }}
          />
        </>
      }
      detailsLabel="Technical details"
      details={
        <>
          <Note>
            While it is on the desk downloads one public file, Hyperliquid's leaderboard, from {TOP_HOST} (about 39 MB, once an hour or so, asked for every 20 minutes). The file is not part of Hyperliquid's documented API; nothing of yours is sent to that host, and the Hyperliquid allow-list does not
            change. The positions come from Hyperliquid's API, one account at a time, 40 request weight a minute.
          </Note>
          <Note>
            With Live fills on (the default; the switch is in the Top view of X-Ray) the desk also holds one more WebSocket connection to Hyperliquid, the host it already talks to, with a few public subscriptions to the fills of some of the traders (4 by default, 0 to 8).
          </Note>
          <Note>Host it opens: {TOP_HOST}.</Note>
          <Note>The pro way: start the desk with the flag. It wins over this switch, and the switch is then shown on and locked.</Note>
          <CopyLine text={TOP_FLAG_COMMAND} what="command" mark="top-traders-command" />
        </>
      }
    >
      {words.lock && (
        <p className="text-read leading-snug text-fg-dim" data-top-traders-lock>
          {words.lock}
        </p>
      )}
      <ErrorLine message={error} />
      <TopTradersConsent open={asking} onClose={() => setAsking(false)} />
    </Block>
  );
}
