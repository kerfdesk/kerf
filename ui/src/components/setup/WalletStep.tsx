// Setup, Account & Mode, step 1: Wallet. With an account bound it is a clean profile - its name, Connected, the short address
// with Copy, its type, what is available, the current VIP tier - with Switch and Add account; an account Hyperliquid refuses
// is one plain block with the reason and what to do (`WalletStep`, the card of the step). With none the way in is the one card at the top of the tab
// (AccountTab.tsx: the Connect Wallet wizard is its button); what the wizard does not cover is folded under it as `ManualConnect`, two ways: Connect Browser
// Wallet (1-Click) (the flow of ../../onboarding.ts, up to the saved account; the desk's own window opens its wallet page in the system browser) or Paste
// Public Address (0x...), checked while it is typed and looked up on Hyperliquid before it is saved. The card's foot, `ConnectFoot`, is always in view: that
// only the public address is needed, and one discreet link, Explore in PAPER Mode. Whatever goes wrong is said once, as one block that names the fix
// (setupSteps.ts `humanProblem`): never a mark for done and a mark for failed side by side.

import { useEffect, useReducer, useRef, useState } from "react";
import { switchAccount } from "../../deskActions";
import { blockInSandbox } from "../../demoLock";
import { explainError } from "../../errors";
import { TIER_NAMES, useFeeTier } from "../../feeTier";
import { cx, fmtUsd, shortAddr } from "../../format";
import { openWalletPage, sameAddress, walletPageNotice } from "../../onboarding";
import { NO_PREVIEW, PREVIEW_DELAY_MS, addressProblem, defaultAccountName, humanProblem, isAddress, mainLabel, previewLine, previewReduce, roleText, type Problem, type WizardFacts, type WalletPlace } from "../../setupSteps";
import { markWelcomed } from "../../setupTab";
import { post, useStore } from "../../store";
import { priorityNote } from "../../unifiedAccount";
import { toast } from "../../toast";
import type { AccountPreview, SavedAccount } from "../../types";
import { failureMessage, type OnboardingRun } from "../OnboardingFlow";
import { ActionButton } from "../ui";
import { AddressGlyph, ProblemBlock, RunWords, StatusPill, WalletGlyph } from "./look";
import { MAIN_BUTTON, SOFT_BUTTON } from "./shared";

export const KEY_STAYS = "Only the public address is needed - your private key never leaves your wallet.";

/** A problem and what the Retry next to it does. */
interface Shown {
  problem: Problem;
  retry: (() => void) | null;
}

/**
 * One field for a public address: what is wrong is said while it is typed; a whole address is looked up on Hyperliquid
 * (a moment after the last key, the latest one asked wins) and its type and balance are shown before anything is saved.
 * A look-up that fails, or a save that is refused, is handed to `onProblem` (the step shows it as its one block, with a Retry).
 * `kind`: "use" binds it as the account the desk trades (named Main), "add" saves it to the list under a name.
 */
function AddressForm(props: { kind: "use" | "add"; main: boolean; taken: readonly string[]; onSaved?: () => void; onProblem?: (shown: Shown | null) => void }) {
  const sandbox = useStore((s) => s.hello?.sandbox === true);
  const [text, setText] = useState("");
  const [name, setName] = useState("");
  const [preview, dispatch] = useReducer(previewReduce, NO_PREVIEW);
  const report = useRef(props.onProblem);
  report.current = props.onProblem;

  useEffect(() => {
    if (preview.status !== "waiting") return;
    const { seq, address } = preview;
    const timer = setTimeout(() => {
      post<AccountPreview>("/api/accounts/preview", { address }).then(
        (answer) => dispatch({ t: "answer", seq, answer }),
        (failed) => dispatch({ t: "failed", seq, error: explainError(failed).split("\n")[0] }),
      );
    }, PREVIEW_DELAY_MS);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [preview.seq, preview.status]);

  // a look-up that failed is the step's one block, with a Retry; any other state takes it away again
  useEffect(() => {
    if (preview.status === "failed") report.current?.({ problem: humanProblem(preview.error), retry: () => dispatch({ t: "retry" }) });
    else report.current?.(null);
  }, [preview.status, preview.error]);

  const typed = text.trim();
  const problem = addressProblem(typed);
  const whole = isAddress(typed);
  const shown = preview.status === "done" && preview.answer ? previewLine(preview.answer, sandbox) : null;
  const settled = preview.status === "done" || preview.status === "failed";
  const refused = shown?.bad ?? false;
  const change = (value: string) => {
    setText(value);
    dispatch({ t: "typed", text: value });
  };
  const save = async () => {
    if (props.kind === "use") {
      await post("/api/onboarding/account", { address: typed });
      toast(`Account connected: ${shortAddr(typed)}. The desk stays in PAPER until you go LIVE in step 3`, "ok");
    } else {
      const saved = name.trim() || defaultAccountName(props.taken);
      await post("/api/accounts/save", { name: saved, address: typed });
      toast(`Account saved as ${saved}: ${shortAddr(typed)}`, "ok");
    }
    change("");
    setName("");
    props.onSaved?.();
  };

  let line: { state: string; text: string; tone: string };
  if (typed === "") line = { state: "hint", text: "0x followed by 40 hex digits. It is public: anyone may know it.", tone: "text-fg-dim" };
  else if (problem) line = { state: "problem", text: problem, tone: "text-amber" };
  else if (!whole || preview.status === "waiting" || preview.status === "idle") line = { state: "checking", text: "Asking Hyperliquid about this address…", tone: "text-fg-dim" };
  else if (preview.status === "failed") line = { state: "failed", text: "Could not be checked: the address can still be used.", tone: "text-fg-dim" };
  else line = { state: refused ? "refused" : "preview", text: shown?.text ?? "", tone: refused ? "text-ask" : "text-fg" };

  return (
    <div className="space-y-2.5" data-address-form={props.kind}>
      {props.kind === "add" && <input className="field" placeholder="Name, e.g. Scalps" aria-label="Account name" maxLength={40} value={name} onChange={(event) => setName(event.target.value)} />}
      <input
        className={cx("field", (problem || refused) && typed !== "" && "field-bad")}
        placeholder={props.kind === "use" ? "Paste Public Address (0x...)" : "0x… public address"}
        aria-label="Account address"
        aria-invalid={Boolean(problem || refused) || undefined}
        spellCheck={false}
        autoComplete="off"
        data-address-field
        value={text}
        onChange={(event) => change(event.target.value.trim())}
      />
      <div className={cx("flex min-h-[18px] items-baseline gap-1.5 text-read leading-snug", line.tone)} data-address-line={line.state} aria-live="polite">
        {line.state === "preview" && (
          <span className="shrink-0 font-bold text-bid" aria-hidden>
            ✓
          </span>
        )}
        <span className={cx("min-w-0 break-words", line.state === "checking" && "pulse")}>{line.text}</span>
      </div>
      <ActionButton
        className={cx(props.main ? MAIN_BUTTON : SOFT_BUTTON, "w-full")}
        disabled={!whole || !settled || refused}
        title={!whole ? "Enter the whole address first" : !settled ? "Waiting for Hyperliquid's answer about this address" : refused ? "This address cannot be traded" : props.kind === "use" ? "Makes this the account the desk reads and trades for. Nothing is signed." : "Adds this account to the saved list. Nothing is signed."}
        onError={(message) => report.current?.({ problem: humanProblem(message), retry: () => void save().catch((failed) => report.current?.({ problem: humanProblem(explainError(failed)), retry: null })) })}
        onClick={save}
      >
        {props.kind === "use" ? mainLabel("connect", { network: "mainnet" }, "none") : "Save Account"}
      </ActionButton>
    </div>
  );
}

/** What the active account has available: the desk's own read once it is there, else what the preview of its address says. */
export function useAvailable(address: string): { available: number | null; collateral: number | null; label: string | null; note: string | null; ratio: number | null; read: boolean } {
  const account = useStore((s) => s.state?.account);
  const own = account && account.mode !== "unknown" && account.balance ? account : null;
  const [preview, setPreview] = useState<AccountPreview | null>(null);
  const has = own !== null;
  useEffect(() => {
    if (has) return;
    let alive = true;
    setPreview(null);
    post<AccountPreview>("/api/accounts/preview", { address }).then(
      (answer) => alive && setPreview(answer),
      () => {},
    );
    return () => {
      alive = false;
    };
  }, [address, has]);
  if (own?.balance) return { available: own.balance.available_usd, collateral: own.balance.collateral_usd, label: own.mode_label, note: own.balance.note, ratio: own.balance.portfolio_margin_ratio, read: true };
  if (preview?.balance) return { available: preview.balance.available_usd, collateral: preview.balance.collateral_usd, label: preview.mode_label, note: null, ratio: null, read: true };
  return { available: null, collateral: null, label: null, note: null, ratio: null, read: false };
}

/** The saved accounts as a small list under the profile: a pick goes through the desk's own account switch and its rules. */
function SwitchMenu(props: { others: SavedAccount[]; onClose: () => void; onError: (message: string) => void }) {
  const latest = useRef(props.onClose);
  latest.current = props.onClose;
  useEffect(() => {
    // the key closes the menu, not Setup behind it
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopImmediatePropagation();
      latest.current();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);
  return (
    <div className="divide-y divide-line rounded-ctl border border-line-strong bg-input" role="menu" aria-label="Saved accounts" data-switch-menu>
      {props.others.map((account) => (
        <ActionButton
          key={account.address}
          className="w-full justify-between rounded-none border-0 bg-transparent px-3 hover:bg-ink-800"
          title={`Show ${account.name}: it becomes the account on screen. The desk that leaves the screen goes on in the background while it has work.`}
          onError={props.onError}
          onClick={async () => {
            await switchAccount(account);
            props.onClose();
          }}
        >
          <span className="min-w-0 truncate text-read font-semibold normal-case tracking-normal text-fg-strong">{account.name}</span>
          <span className="num shrink-0 text-read font-normal normal-case tracking-normal text-fg-dim">{shortAddr(account.address)}</span>
        </ActionButton>
      ))}
    </div>
  );
}

/** The account the desk trades, as one clean profile (the step's panel is its card: no box inside the box). */
function AccountProfile(props: { facts: WizardFacts; main: boolean }) {
  const hello = useStore((s) => s.hello);
  const tier = useFeeTier();
  const address = props.facts.account ?? "";
  const balance = useAvailable(address);
  // (v1.2.2) what the desk has read of this account's mode: a Unified or Portfolio Margin account is told it has no mempool priority
  const priority = priorityNote(useStore((s) => s.state?.account));
  const [menu, setMenu] = useState(false);
  const [adding, setAdding] = useState(false);
  const [copied, setCopied] = useState(false);
  const [shown, setShown] = useState<Shown | null>(null);
  if (!hello) return null;
  const role = props.facts.role;
  const saved = hello.accounts.find((account) => sameAddress(account.address, address));
  const others = hello.accounts.filter((account) => !sameAddress(account.address, address));
  const refused = role.kind === "unsupported";
  const site = hello.network === "mainnet" ? "app.hyperliquid.xyz" : "app.hyperliquid-testnet.xyz";
  const refusal: Problem | null = refused ? { kind: "other", title: "Hyperliquid does not let this address trade", fix: `${role.reason}. Use the address of the account itself - a master account, or a sub-account you created at ${site}/subAccounts - by switching to a saved one or adding it below.`, detail: null, retry: false } : null;
  return (
    <div className="space-y-4" data-setup-control="account">
      <div data-account-card={address}>
        <div className="flex items-start gap-4">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2.5">
              <span className="min-w-0 truncate text-hero-sm font-semibold leading-tight text-fg-strong" title={saved?.name} data-account-name>
                {saved?.name ?? "Account"}
              </span>
              {refused ? (
                <span data-account-badge="refused">
                  <StatusPill status="action" word="Not tradable" />
                </span>
              ) : role.kind === "unknown" ? (
                <span data-account-badge="checking">
                  <StatusPill status="checking" word="Checking" />
                </span>
              ) : (
                <span data-account-badge="connected">
                  <StatusPill status="ready" word="Connected" />
                </span>
              )}
              {tier && !refused && (
                <button
                  type="button"
                  className="rounded-full bg-panel px-2 py-0.5 text-read font-semibold text-fg-dim hover:text-fg-strong"
                  title="Your VIP Fee Tier: KERF's own fee by your 14-day volume. Opens the card below."
                  data-account-tier={tier.tier}
                  onClick={() => document.querySelector("[data-fee-tier-card]")?.scrollIntoView({ block: "nearest", behavior: "smooth" })}
                >
                  {TIER_NAMES[tier.tier]} tier
                </button>
              )}
            </div>
            <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-read">
              <span className="num text-fg" title={address} data-account-address>
                {shortAddr(address)}
              </span>
              <button
                type="button"
                className="rounded-ctl px-1.5 text-read font-semibold text-fg-dim underline decoration-ink-600 underline-offset-2 hover:text-fg"
                title={`Copy the whole address: ${address}`}
                onClick={() =>
                  navigator.clipboard
                    .writeText(address)
                    .then(() => {
                      setCopied(true);
                      setTimeout(() => setCopied(false), 2500);
                    })
                    .catch((failed) => toast(`The address was not copied: ${explainError(failed)}`, "warn"))
                }
              >
                {copied ? "Copied" : "Copy"}
              </button>
              <span className="text-fg-dim" data-account-role title={role.kind === "sub" ? `Sub-account of ${role.master}` : undefined}>
                {roleText(role)}
              </span>
            </div>
          </div>
          <div className="shrink-0 text-right" data-setup-control="account-mode" title={balance.note ?? "What this account has available as collateral, and how its balances are held"}>
            <div className="num text-hero-sm font-semibold leading-tight text-fg-strong" data-account-available>
              {balance.read ? fmtUsd(balance.available) : "reading…"}
            </div>
            <div className="mt-0.5 text-read text-fg-faint">
              {balance.read ? (
                <>
                  available of {fmtUsd(balance.collateral)}
                  {balance.label && balance.label !== "unknown" ? ` · ${balance.label}` : ""}
                  {hello.sandbox ? " · simulated" : ""}
                  {balance.ratio != null && <span className={balance.ratio >= 0.8 ? "text-ask" : undefined}> · PM ratio {balance.ratio.toFixed(2)}</span>}
                </>
              ) : (
                "available balance"
              )}
            </div>
          </div>
        </div>
        {priority && (
          <p role="note" className="mt-2 text-read text-amber" title={priority.full} data-mode-priority>
            {priority.short}
          </p>
        )}
        {refusal && <ProblemBlock problem={refusal} className="mt-3" />}
        {refusal && <span hidden data-account-refusal />}
        <div className="mt-3.5 flex flex-wrap items-center gap-2">
          <button type="button" className={SOFT_BUTTON} aria-expanded={menu} disabled={others.length === 0} title={others.length === 0 ? "No other saved account: add one first" : "Switch to another saved account"} data-account-switch onClick={() => (setMenu(!menu), setAdding(false))}>
            Switch {menu ? "▴" : "▾"}
          </button>
          <button type="button" className={SOFT_BUTTON} aria-expanded={adding} title="Save another account or sub-account by its public address" data-account-add onClick={() => (setAdding(!adding), setMenu(false))}>
            Add account
          </button>
          <span className="min-w-0 flex-1 text-right text-read text-fg-faint">{hello.accounts.length > 1 ? `${hello.accounts.length} saved accounts, all of them under Advanced` : ""}</span>
        </div>
      </div>
      {menu && <SwitchMenu others={others} onClose={() => setMenu(false)} onError={(message) => setShown({ problem: humanProblem(message), retry: null })} />}
      {adding && (
        <div className="space-y-2 border-t border-line pt-3.5">
          <div className="text-read font-semibold text-fg">{refused ? "Use another account" : "Add an account"}</div>
          {refused ? <AddressForm kind="use" main={props.main} taken={hello.accounts.map((account) => account.name)} onSaved={() => setAdding(false)} onProblem={setShown} /> : <AddressForm kind="add" main={false} taken={hello.accounts.map((account) => account.name)} onSaved={() => setAdding(false)} onProblem={setShown} />}
          <p className="text-read text-fg-dim">{KEY_STAYS}</p>
        </div>
      )}
      {refused && !adding && props.main && (
        <button type="button" className={MAIN_BUTTON} onClick={() => (setAdding(true), setMenu(false))}>
          Use Another Account
        </button>
      )}
      {role.kind === "unknown" && props.main && (
        <button type="button" className={MAIN_BUTTON} disabled>
          {mainLabel("wait", props.facts, "none")}
        </button>
      )}
      {shown && <ProblemBlock problem={shown.problem} onRetry={shown.retry ?? undefined} />}
    </div>
  );
}

/** The card of the step once an account is bound: the profile. (With none bound the way in is the card at the top of the tab: `ManualConnect` and `ConnectFoot`.) */
export function WalletStep(props: { facts: WizardFacts; main: boolean }) {
  const hello = useStore((s) => s.hello);
  if (!hello) return null;
  return <AccountProfile facts={props.facts} main={props.main} />;
}

/**
 * The two ways in that are not the wizard, for the card at the top of the tab (folded under the wizard's button where a wallet is at hand, open where there is none to
 * press it for): Connect Browser Wallet (1-Click) and Paste Public Address. The wizard is the main button of the card, so neither is lime here, except the address form where
 * the address is the only way (`main`: no wallet extension in this page and not the desk's own window).
 */
export function ManualConnect(props: { facts: WizardFacts; place: WalletPlace; main: boolean; flow: OnboardingRun }) {
  const hello = useStore((s) => s.hello);
  const [notice, setNotice] = useState("");
  // the one block of the step: what the last thing that went wrong was, whichever way in it came from
  const [shown, setShown] = useState<(Shown & { from: "wallet" | "address" }) | null>(null);
  if (!hello) return null;

  const { place, flow } = props;
  const sandbox = hello.sandbox === true;
  const connect = async () => {
    setShown(null);
    if (place === "native") {
      const text = walletPageNotice(await openWalletPage(post));
      setNotice(text);
      toast(text, "ok");
      return;
    }
    if (await flow.run("account")) toast("Wallet connected and the account saved. Next: the trade-only agent (step 2)", "ok");
  };
  const walletFailed = (message: string) => setShown({ problem: humanProblem(message), retry: () => void connect().catch((failed) => walletFailed(explainError(failed))), from: "wallet" });
  // a failed run of the flow (a wallet that was closed, a wrong account) is the same block
  const flowProblem: Shown | null = flow.failure && place === "extension" ? { problem: humanProblem(failureMessage(flow.failure)), retry: () => void connect().catch((failed) => walletFailed(explainError(failed))) } : null;
  const block = shown ?? flowProblem;
  return (
    <div className="space-y-4" data-manual-connect>
      <div className="grid grid-cols-2 items-stretch gap-4" data-wallet-options>
        <div className="flex flex-col gap-2.5 rounded-card bg-panel p-4" data-wallet-connect={place}>
          <div className="flex items-center gap-2 text-fg-strong">
            <WalletGlyph className="text-fg-dim" />
            <h3 className="text-value font-semibold">Browser wallet</h3>
          </div>
          {place === "extension" ? (
            <p className="text-read leading-snug text-fg-dim">MetaMask or Rabby: one click reads your address and saves it. Nothing is signed in this step.</p>
          ) : place === "native" ? (
            <p className="text-read leading-snug text-fg-dim">Your wallet extension lives in your browser, not in this window. The button opens a one-time wallet page there; this window follows along.</p>
          ) : sandbox ? (
            <p className="text-read leading-snug text-fg-dim">There is no wallet to connect here. Paste any address: nothing is signed or sent.</p>
          ) : (
            <p className="text-read leading-snug text-fg-dim">No wallet extension in this browser. Paste the public address, or open Setup in the browser that has MetaMask or Rabby.</p>
          )}
          <div className="mt-auto pt-1">
            {place !== "none" ? (
              <ActionButton className={cx(SOFT_BUTTON, "w-full")} disabled={flow.running} busyLabel="Working…" onError={walletFailed} title={place === "native" ? "Opens the wallet page in your system browser, where your wallet extension lives" : `Reads the address from your wallet on ${hello.network.toUpperCase()}. Nothing is signed.`} onClick={connect}>
                {flow.failure && flow.failedLabel && place === "extension" ? `Retry: ${flow.failedLabel}` : mainLabel("connect", props.facts, place)}
              </ActionButton>
            ) : sandbox ? (
              <button type="button" className={cx(SOFT_BUTTON, "w-full")} title="The sandbox has no wallet extension: this opens a note on where to get the real desk" data-demo-wallet onClick={() => blockInSandbox("wallet")}>
                Connect Browser Wallet (1-Click)
              </button>
            ) : (
              <ActionButton
                className={cx(SOFT_BUTTON, "w-full")}
                onError={walletFailed}
                title="Opens this page in your system browser, where a wallet extension may live"
                onClick={async () => {
                  await post("/api/window/browser", { page: "setup" });
                  toast("Setup opened in your system browser", "ok");
                }}
              >
                Open Setup in Your Browser
              </ActionButton>
            )}
          </div>
        </div>
        <div className="flex flex-col gap-2.5 rounded-card bg-panel p-4" data-setup-control="account">
          {/* how the balances are held shows once an account is bound: the search still has a place for it here */}
          <span hidden data-setup-control="account-mode" />
          <div className="flex items-center gap-2 text-fg-strong">
            <AddressGlyph className="text-fg-dim" />
            <h3 className="text-value font-semibold">Public address</h3>
          </div>
          <AddressForm kind="use" main={props.main && place === "none"} taken={hello.accounts.map((account) => account.name)} onProblem={(next) => setShown((current) => (next ? { ...next, from: "address" } : current?.from === "address" ? null : current))} />
        </div>
      </div>
      {flow.steps && place === "extension" && <RunWords steps={flow.steps} upTo="account" />}
      {notice && (
        <p className="rounded-ctl bg-panel px-3 py-2 text-read font-semibold text-fg" data-connect-notice>
          {notice}
        </p>
      )}
      {block && <ProblemBlock problem={block.problem} onRetry={block.retry ?? undefined} />}
    </div>
  );
}

/** The foot of the entry card, always in view: what the desk needs (the public address, never the key) and the way to go on without a wallet, in PAPER. */
export function ConnectFoot(props: { close: () => void }) {
  const sandbox = useStore((s) => s.hello?.sandbox === true);
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2" data-connect-foot>
      <p className="min-w-0 flex-1 text-read text-fg-dim" data-key-stays>
        {KEY_STAYS}
      </p>
      <button
        type="button"
        className="target-sm shrink-0 rounded-ctl text-read text-fg-dim underline decoration-ink-600 underline-offset-2 hover:text-fg-strong"
        title="Closes Setup. The desk already trades in PAPER: simulated fills, nothing is sent to the exchange. Setup stays one click away in the top bar."
        data-skip-paper
        onClick={() => {
          markWelcomed();
          props.close();
          toast(sandbox ? "PAPER mode on the sandbox's simulated market: nothing is sent anywhere. Setup is in the top bar when you want it" : "PAPER mode on live market data: fills are simulated, nothing is sent to the exchange. Setup is in the top bar when you want to connect a wallet", "ok");
        }}
      >
        {sandbox ? "Explore in PAPER Mode" : "Explore in PAPER Mode (Live Data)"}
      </button>
    </div>
  );
}
