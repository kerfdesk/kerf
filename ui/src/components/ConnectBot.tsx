// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Connect a bot: one question and one press (look-131: clear-connect4, clear-connect3, clear-cloud). The first screen says what
// connecting changes and why, and asks how the bot was made. An AI wrote it: a text is copied. Freqtrade: a file is saved. The
// person's own code: an address is copied. No bot yet: KERF's small bot trades. A press makes the bot's address at once (its name is
// bot-1, it may trade every market and has no limit) and the next screen is three steps: what the press did, what the person does,
// and the desk waiting for the bot. The limits are a line under the steps; the name, the markets and the limits are on the bot's
// card after that. A bot is made in Paper and moves from Bots.

import { useEffect, useRef, useState } from "react";
import { KERF_BOT_TS } from "../botClient";
import { KERF_CLIENT_PY } from "../quickStart";
import {
  assistantNote,
  botRequest,
  CLIENT_KINDS,
  clientGuide,
  closeConnectBot,
  CONNECT_LEAD,
  connectBotOpen,
  connectBotStart,
  connectSteps,
  downloadText,
  freqtradeFile,
  nextBotName,
  ONE_PRESS_LIMITS,
  pasteKeys,
  SAMPLE_MINUTES,
  sampleHeld,
  sampleHeldLine,
  sampleHeldPress,
  watchBot,
  type BotMade,
  type ClientKind,
  type ConnectScreen,
  type ConnectWay,
  type SampleHeld,
  type SampleMade,
} from "../connectBot";
import { botsApi } from "../botsDeskApi";
import { enterDeskMode } from "../deskShell";
import { RepeatedPress } from "../errors";
import { useShare } from "../shareMode";
import { ErrorLine, Modal } from "./ui";
import { AfterMade, CloudScreen, Code, ConnectAsk, CopyButton, copyLater, copyText, Icon, StepCard, tokenOf, useCloseHeld, type WayRefused } from "./bots/ConnectParts";
import { CHIP, PRESS, PRESS_LIME, PRESS_SM, SEG_GROUP } from "./bots/look";

// A text a person may read to its end (the message for an AI, a client's lines) is whole where the window has the height for it;
// in a short window it scrolls in its own box, so the step that waits for the bot stays on the screen.
const WHOLE_IF_TALL = "[@media(max-height:859px)]:max-h-[170px]";

const TITLE: Record<ConnectScreen, string> = {
  ask: "Connect a bot",
  ai: "Now paste it to your AI",
  freqtrade: "Now put the file next to your bot",
  code: "Now put the address into your bot",
  sample: "The sample bot",
  cloud: "Your bot runs somewhere else",
};

/** The clients of "My own code", one tab each. */
const CODE_KINDS = CLIENT_KINDS.filter((k) => k.id !== "freqtrade");

function ConnectBotPanel(props: { onClose: () => void; start: ConnectScreen }) {
  const [screen, setScreen] = useState<ConnectScreen>("ask");
  const [made, setMade] = useState<BotMade | null>(null);
  const [sample, setSample] = useState<SampleMade | null>(null);
  const [busy, setBusy] = useState<ConnectWay | null>(null);
  const [error, setError] = useState("");
  // the sample was refused beside the person's own Paper position: said in the sample's row, with the press that closes it and starts
  const [held, setHeld] = useState<SampleHeld | null>(null);
  const [closing, setClosing] = useState(false);
  const share = useShare();
  const hand = useCloseHeld();
  // what the press itself did: the text or the address is in the clipboard (a webview may refuse it), the file went to the downloads
  const [got, setGot] = useState<{ ai: boolean; code: boolean }>({ ai: false, code: false });
  // the bot is heard: its steps are done, and the one lime button of the screen is "Watch it" (lead 23.12)
  const [here, setHere] = useState(false);
  // what a step unfolds under itself: the text of the message, the file
  const [shown, setShown] = useState<{ ai: boolean; freqtrade: boolean }>({ ai: false, freqtrade: false });
  const [kind, setKind] = useState<ClientKind>("ccxt");
  // one bot a dialog: a second press, or another way after Back, takes the address already made
  const making = useRef<Promise<BotMade> | null>(null);
  const create = (): Promise<BotMade> => {
    making.current ??= (async () => {
      const taken = await botsApi
        .state()
        .then((state) => state.bots.map((b) => b.name))
        .catch(() => [] as string[]);
      // through the bots' requests: the desk answers /api/bots as it is, not { ok, data }
      const answer = await botsApi.create(
        botRequest({ name: nextBotName(taken), coins: "", ...ONE_PRESS_LIMITS, silence: "off" }),
      );
      setMade(answer);
      return answer;
    })().catch((e) => {
      making.current = null;
      throw e;
    });
    return making.current;
  };
  const choose = async (way: ConnectScreen) => {
    setError("");
    setHeld(null);
    if (way === "ask" || way === "cloud") return setScreen(way);
    if (busy) return;
    setBusy(way);
    try {
      if (way === "sample") {
        if (!sample) setSample(await botsApi.sample());
      } else {
        // the copy is asked for inside the press, before the desk has answered with the bot's address: "Copy the text" copies at once
        const making = create();
        if (way === "ai") {
          const ok = await copyLater(making.then((bot) => assistantNote(bot.base_url)));
          setGot((g) => ({ ...g, ai: ok }));
        }
        if (way === "code") {
          const ok = await copyLater(making.then((bot) => bot.base_url));
          setGot((g) => ({ ...g, code: ok }));
        }
        const bot = await making;
        if (way === "freqtrade") downloadText("kerf.json", freqtradeFile(bot.base_url));
      }
      setScreen(way);
    } catch (e) {
      // the second click of a double on "Show me": the first one's start stands, and nothing is said of the second
      if (e instanceof RepeatedPress) return;
      const status = (e as { status?: number }).status;
      const beside = way === "sample" ? sampleHeld(e as Error) : null;
      if (beside) return setHeld(beside);
      setError(
        way === "sample" && (status === 404 || status === 405)
          ? "This KERF cannot run the sample bot. Connect a bot of your own, or update KERF."
          : (e as Error).message,
      );
    } finally {
      setBusy(null);
    }
  };
  // "Close ETH and start": the person's Paper position on the sample's market is closed at the market, then the sample starts. The desk
  // refuses the sample this way in Paper only; a desk that is in Live by now closes nothing from here
  const closeAndStart = async () => {
    if (!held || closing) return;
    if (hand.deskLive) {
      setHeld(null);
      return setError(`The desk is in Live now: nothing was closed. Close ${held.coin} yourself, then start the sample.`);
    }
    setClosing(true);
    setError("");
    try {
      await hand.close(held.coin);
    } catch (e) {
      setClosing(false);
      return setError(`${held.coin} was not closed: ${(e as Error).message}`);
    }
    // the close is an order at the market: the desk's account is flat a moment after it is sent. The sample is asked for until the
    // desk no longer says the position is there, for five seconds at most; any other answer is said as it is
    for (let tries = 0; ; tries += 1) {
      try {
        setSample(await botsApi.sample());
        setHeld(null);
        setScreen("sample");
        break;
      } catch (e) {
        // the second click of a double: nothing was sent, and the row stays as it is for the next press
        if (e instanceof RepeatedPress) break;
        const still = sampleHeld(e as Error);
        if (still && tries < 10) {
          await new Promise((r) => setTimeout(r, 500));
          continue;
        }
        if (still) setHeld(still);
        else {
          setHeld(null);
          setError((e as Error).message);
        }
        break;
      }
    }
    setClosing(false);
  };
  const refused: WayRefused | null = held && {
    way: "sample",
    line: sampleHeldLine(held, share.on && share.amounts),
    press: { label: sampleHeldPress(held), title: `Closes your ${held.coin} position in Paper at the market, then starts the sample bot. Simulated money`, busy: closing, onPress: () => void closeAndStart() },
  };
  // a card pressed on the empty Bots screen: the dialog opens and does what the card does, once
  const started = useRef(false);
  useEffect(() => {
    if (started.current || props.start === "ask") return;
    started.current = true;
    void choose(props.start);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const watch = (id: number) => {
    watchBot.set(id);
    // a window of the list is on the bots already, and it leaves the desk's page where it is
    if (!new URLSearchParams(location.search).has("pop")) enterDeskMode("bots");
    props.onClose();
  };
  const url = made?.base_url ?? "";
  // what a screen says first, in the head under its title; the screens of steps say it in their steps
  const sub: Partial<Record<ConnectScreen, string>> = {
    ask: CONNECT_LEAD,
    sample: `KERF's own bot quotes ${sample?.coin ?? "ETH"} on both sides through the same address your bot would use. Simulated money: it stays in Paper and stops by itself after ${SAMPLE_MINUTES} minutes.`,
    cloud: "Put a second KERF next to it. Your AI can do it, or you can paste the commands.",
  };
  const paste = pasteKeys(typeof navigator === "undefined" ? "" : navigator.platform);
  const token = tokenOf(url);
  const host = url.replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  const guide = made && (screen === "code" || screen === "freqtrade") ? clientGuide(screen === "freqtrade" ? "freqtrade" : kind, url) : null;
  const note = made ? assistantNote(url) : "";
  return (
    <Modal
      // the first line of a screen stands in the head under its title (lead 23.12: no empty band there)
      title={TITLE[screen]}
      // the first sentence of a screen is the second line of the dialog's head (look 4cb2747: `sub`)
      sub={sub[screen] ? <span data-connect-sub>{sub[screen]}</span> : undefined}
      label="Connect a bot"
      onClose={props.onClose}
      busy={busy !== null}
      width={660}
      className="bv bv-modal"
      footer={
        <>
          {screen !== "ask" && (
            <button type="button" className={PRESS} onClick={() => void choose("ask")} data-connect-back>
              <Icon name="back" size={14} />
              Back
            </button>
          )}
          <span className="mr-auto min-w-0 text-read text-fg-faint" data-connect-bot="paper-first">
            {made && screen !== "cloud" && screen !== "sample"
              ? `${made.bot.name} · Paper. Its name, markets and limits are on its card in Bots.`
              : "Simulated money first. Nothing reaches Hyperliquid until you move a bot to Live yourself."}
          </span>
          <button type="button" className={PRESS} onClick={props.onClose} data-connect-done>
            {screen === "ask" ? "Close" : "Done"}
          </button>
        </>
      }
    >
      {screen === "ask" && (
        <div className="flex flex-col gap-3" data-connect-screen="ask">
          <ConnectAsk onWay={(way) => void choose(way)} busy={busy} refused={refused} />
          {error && <ErrorLine message={error} />}
        </div>
      )}
      {screen === "ai" && made && (
        <div className="flex flex-col gap-2.5" data-connect-screen="ai" data-connect-bot="made" data-connect-copied={got.ai ? "yes" : "no"}>
          <StepCard
            n={1}
            done={got.ai || here}
            {...connectSteps("ai", got.ai || here, paste)[0]}
            under={
              shown.ai && (
                <div className="flex flex-col gap-2">
                  <p className="m-0 text-read text-fg-faint" data-connect-secret>
                    The text holds your bot's address. Paste it to your AI only: do not post it anywhere.
                  </p>
                  <Code text={note} token={token} data="note" className={WHOLE_IF_TALL} />
                </div>
              )
            }
          >
            <button
              type="button"
              className={got.ai || here ? PRESS_SM : PRESS_LIME}
              onClick={() => void copyText(note, "the text for the AI").then((ok) => setGot((g) => ({ ...g, ai: ok || g.ai })))}
              data-connect-bot="copy"
            >
              <Icon name="copy" size={14} />
              {got.ai ? "Copy again" : "Copy the text"}
            </button>
            <button type="button" className={PRESS_SM} aria-expanded={shown.ai} onClick={() => setShown((o) => ({ ...o, ai: !o.ai }))} data-connect-show="ai">
              {shown.ai ? "Hide the text" : "Show the text"}
            </button>
          </StepCard>
          <StepCard n={2} done={here} {...connectSteps("ai", got.ai, paste)[1]} />
          <AfterMade id={made.bot.id} way="ai" n={3} host={host} onWatch={() => watch(made.bot.id)} onHere={setHere} />
        </div>
      )}
      {screen === "freqtrade" && made && guide && (
        <div className="flex flex-col gap-2.5" data-connect-screen="freqtrade" data-connect-bot="made">
          <StepCard
            n={1}
            done
            {...connectSteps("freqtrade", true, paste)[0]}
            under={
              shown.freqtrade && (
                <div className="flex flex-col gap-2">
                  <div className="flex justify-end">
                    <CopyButton text={guide.code} label="Copy the file" what="the file" small data="copy-file" />
                  </div>
                  <Code text={guide.code} token={token} data="snippet" className={WHOLE_IF_TALL} />
                </div>
              )
            }
          >
            <button type="button" className={PRESS_SM} onClick={() => downloadText("kerf.json", guide.code)} data-connect-bot="save-file">
              <Icon name="save" size={14} />
              Save again
            </button>
            <button
              type="button"
              className={PRESS_SM}
              aria-expanded={shown.freqtrade}
              onClick={() => setShown((o) => ({ ...o, freqtrade: !o.freqtrade }))}
              data-connect-show="freqtrade"
            >
              {shown.freqtrade ? "Hide the file" : "Show the file"}
            </button>
          </StepCard>
          <StepCard
            n={2}
            done={here}
            {...connectSteps("freqtrade", true, paste)[1]}
            under={
              <div className="flex items-center gap-2">
                <Code text={guide.command ?? ""} data="command" className="min-w-0 flex-1 !py-1.5" />
                <CopyButton text={guide.command ?? ""} label="Copy" what="the command" small data="copy-command" />
              </div>
            }
          />
          <AfterMade id={made.bot.id} way="freqtrade" n={3} host={host} hint="It shows up here by itself. Freqtrade needs about 40 s to start." onWatch={() => watch(made.bot.id)} onHere={setHere} />
        </div>
      )}
      {screen === "code" && made && guide && (
        <div className="flex flex-col gap-2.5" data-connect-screen="code" data-connect-bot="made" data-connect-copied={got.code ? "yes" : "no"}>
          <StepCard
            n={1}
            done={got.code || here}
            {...connectSteps("code", got.code || here, paste)[0]}
            under={<Code text={url} token={token} data="address" className="!py-1.5" />}
          >
            <CopyButton text={url} label={got.code ? "Copy again" : "Copy the address"} what="the address" small={got.code || here} lime={!got.code && !here} data="copy-address" onDone={(ok) => setGot((g) => ({ ...g, code: ok || g.code }))} />
          </StepCard>
          <StepCard
            n={2}
            done={here}
            {...connectSteps("code", got.code, paste)[1]}
            under={
              <div className="flex flex-col gap-2">
                <div className="flex items-center gap-2.5">
                  <div role="tablist" aria-label="Client" className={SEG_GROUP}>
                    {CODE_KINDS.map((k) => (
                      <button
                        key={k.id}
                        type="button"
                        role="tab"
                        aria-selected={kind === k.id}
                        className={CHIP}
                        onClick={() => setKind(k.id)}
                        data-client={k.id}
                      >
                        {k.label}
                      </button>
                    ))}
                  </div>
                  <span className="ml-auto">
                    <CopyButton text={guide.code} label="Copy" what="the lines" small data="copy-snippet" />
                  </span>
                </div>
                <span className="text-read text-fg-dim" data-connect-put>
                  {guide.put}
                </span>
                <Code text={guide.code} token={token} data="snippet" className={WHOLE_IF_TALL} />
                <div className="flex flex-wrap items-center gap-2 text-read text-fg-faint">
                  <span className="mr-auto">One-file clients, if you start from nothing:</span>
                  <button type="button" className={PRESS_SM} onClick={() => downloadText("kerf_client.py", KERF_CLIENT_PY)} data-connect-bot="download-py">
                    <Icon name="save" size={14} />
                    kerf_client.py
                  </button>
                  <button type="button" className={PRESS_SM} onClick={() => downloadText("kerf_bot.ts", KERF_BOT_TS)} data-connect-bot="download-ts">
                    <Icon name="save" size={14} />
                    kerf_bot.ts
                  </button>
                </div>
              </div>
            }
          />
          <AfterMade id={made.bot.id} way="code" n={3} host={host} hint={`${guide.wait.slice(0, 1).toUpperCase()}${guide.wait.slice(1)}.`} onWatch={() => watch(made.bot.id)} onHere={setHere} />
        </div>
      )}
      {screen === "sample" && sample && (
        <div className="flex flex-col gap-2.5" data-connect-screen="sample">
          <AfterMade id={sample.bot.id} way="sample" host="" since={sample.ends_ms - SAMPLE_MINUTES * 60_000} hint="Its first order shows here in a few seconds." onWatch={() => watch(sample.bot.id)} />
          <div className="flex justify-end">
            <button
              type="button"
              className={PRESS_SM}
              onClick={() => void botsApi.stop(sample.bot.id, { flatten: true, keep_reduce_only: false }).catch((e: Error) => setError(e.message))}
              data-connect-sample-stop
            >
              Stop the sample
            </button>
          </div>
          {error && <ErrorLine message={error} />}
        </div>
      )}
      {screen === "cloud" && <CloudScreen name={made?.bot.name ?? "bot-1"} />}
    </Modal>
  );
}

export function ConnectBotHost() {
  const open = connectBotOpen.use();
  const start = connectBotStart.use();
  return open ? <ConnectBotPanel onClose={closeConnectBot} start={start} /> : null;
}
