// Setup, Account & Mode, Advanced: what daily trading does not need, below the three steps, each in a folded section with
// one line of what it is - every saved wallet and sub-account, rotating the agent key, the fee tier, where the key is
// kept, the leverage of the selected market, the mainnet lock as a plain switch with its kerf.toml name, the start flags as
// lines to copy, where the API and MCP tokens are, and the config file with its folder and the diagnostics.

import { useState } from "react";
import { blockInSandbox } from "../../demoLock";
import { copyDiagnostics } from "../../deskActions";
import { explainError } from "../../errors";
import { fmtCompact } from "../../format";
import { openSetupOn } from "../../setupTab";
import { post, useStore } from "../../store";
import { toast } from "../../toast";
import { openConnectWizard } from "../../wizardStore";
import type { OpenFolderAnswer } from "../../types";
import { AccountsPanel } from "../AccountsPanel";
import { LeverageButton } from "../MarketPanel";
import { ReportBugButton } from "../ReportBugButton";
import { SubAccountsBlock } from "../SubAccountsBlock";
import { ActionButton, ConfirmDialog, EmptyState, ErrorLine } from "../ui";
import { lockMainnet } from "./LiveStep";
import { Block, CopyLine, Fold, GROUPS_GAP, Group, Note, StateWord, Switch, type TabProps } from "./shared";

/** The flags `kerf run` takes, as docs/commands.md documents them. */
export const START_FLAGS: readonly { command: string; what: string }[] = [
  { command: "kerf run --network mainnet", what: "The network to start on (mainnet or testnet). Without it, the one you last chose in the desk." },
  { command: "kerf run --paper", what: "Start in PAPER, whatever the desk was in when it closed." },
  { command: "kerf run --allow-reference-feeds", what: "Also read the public market data of Binance, Bybit, OKX and Coinbase, read-only. The same as the switch in Feeds & MCP, and it wins over it." },
  { command: "kerf run --allow-top-traders", what: "Also read Hyperliquid's public leaderboard file (stats-data.hyperliquid.xyz, about 39 MB an hour) for Top traders in X-Ray, read-only. The same as the switch in Feeds & MCP, and it wins over it." },
  { command: "kerf run --browser", what: "Show the desk in the system browser instead of its own window." },
  { command: "kerf run --headless", what: "Show nothing: no window and no browser. `kerf attach` opens one at any time (`--print` prints the sign-in link)." },
  { command: "kerf run --headless --api --paper", what: "A daemon for bots: the local automation API is on for this run, with no click in Setup (`--mcp-server` does the same for MCP). The tokens stay mandatory." },
];

function SavedAccounts() {
  const hello = useStore((s) => s.hello);
  if (!hello) return null;
  const site = hello.network === "mainnet" ? "https://app.hyperliquid.xyz" : "https://app.hyperliquid-testnet.xyz";
  return (
    <Fold id="saved-accounts" title="Saved accounts and sub-accounts" hint="Switch, remove or add wallets, and find the sub-accounts of a master." aside={<span className="num text-read font-semibold text-fg">{hello.accounts.length}</span>}>
      <AccountsPanel notice={false} />
      <SubAccountsBlock />
      <Note>
        A sub-account is traded by its master's agent: the approvals of step 2 are signed by the master in your wallet. Create sub-accounts at {site}/subAccounts.
        {hello.network === "testnet" && ` Testnet funds: ${site}/drip.`}
      </Note>
    </Fold>
  );
}

function RotateAgent(props: TabProps) {
  const hello = useStore((s) => s.hello);
  const [asking, setAsking] = useState(false);
  if (!hello) return null;
  const site = hello.network === "mainnet" ? "app.hyperliquid.xyz" : "app.hyperliquid-testnet.xyz";
  return (
    <Fold id="rotate-agent" title="Rotate the agent key" hint="Makes a new trade-only key and drops the old one. Approve the new key in step 2.">
      <div className="flex items-center gap-3">
        <span className="min-w-0 flex-1 text-read leading-snug text-fg-dim">Nothing may be running while the key is replaced. Orders KERF has resting stay on the exchange.</span>
        <button type="button" className="btn shrink-0" disabled={!hello.agent} title={hello.agent ? "Replace the agent key" : "There is no agent key to rotate yet"} onClick={() => setAsking(true)}>
          Rotate agent key
        </button>
      </div>
      <Note>A private key is never imported through this page. To trade with another agent wallet, approve its address at {site}/API.</Note>
      {asking && (
        <ConfirmDialog
          title="Rotate the agent key"
          confirmLabel="Rotate"
          danger
          network={hello.network}
          onClose={() => setAsking(false)}
          onConfirm={async () => {
            try {
              await post("/api/onboarding/agent", { force: true });
              props.onError("");
            } catch (error) {
              props.onError(explainError(error));
              throw error;
            }
          }}
        >
          <p>A new trade-only key replaces the current one. The old key stops working for KERF at once; approve the new one in your wallet to trade again.</p>
          <p>Orders KERF has resting stay on the exchange; the engine restarts with the new key.</p>
        </ConfirmDialog>
      )}
    </Fold>
  );
}

function FeeTier() {
  const hello = useStore((s) => s.hello);
  if (!hello) return null;
  const fees = hello.fees;
  return (
    <Fold id="fee-tier" title="Fee tier in every estimate" hint="The taker and maker rates every estimate is priced with." aside={fees && <span className="num text-read text-fg-dim">{`${fees.taker_bps.toFixed(2)} / ${fees.maker_bps.toFixed(2)} bps`}</span>}>
      {fees ? (
        <p className="text-read text-fg-dim" data-testid="fee-tier">
          Fees in every estimate:{" "}
          <span className="num text-fg">
            taker {fees.taker_bps.toFixed(2)} / maker {fees.maker_bps.toFixed(2)} bps
          </span>
          {fees.source === "account"
            ? ` - your account's tier (14-day volume $${fmtCompact(fees.volume_14d)}${fees.staking_discount > 0 ? `, staking −${(fees.staking_discount * 100).toFixed(0)}%` : ""}${fees.referral_discount > 0 ? `, referral −${(fees.referral_discount * 100).toFixed(0)}%` : ""})`
            : " - base tier (set an account to use its own)"}
        </p>
      ) : (
        <Note>The fee rates are not read yet.</Note>
      )}
    </Fold>
  );
}

function KeyStorage() {
  const hello = useStore((s) => s.hello);
  if (!hello) return null;
  return (
    <Fold id="key-storage" title="Where the agent key is stored" hint="Where the trade-only key is kept, and whether it is encrypted.">
      {hello.agent && hello.agent_key_store ? (
        <p className="text-read text-fg-dim" data-testid="agent-key-store">
          Key kept in: <span className={hello.agent_key_encrypted ? "text-fg" : "text-amber"}>{hello.agent_key_store}</span>
          {!hello.agent_key_encrypted && " - set a credential store or KERF_VAULT_PASSWORD and restart to encrypt it"}
        </p>
      ) : (
        <EmptyState name="no-agent-key" title={hello.agent ? "The desk did not say where the key is kept" : "No agent key yet"} hint={hello.agent ? undefined : "The first one is made in step 2."} />
      )}
    </Fold>
  );
}

function Leverage() {
  const selected = useStore((s) => s.state?.selected);
  const market = useStore((s) => (selected ? s.marketByCoin.get(selected.coin) : undefined));
  const live = useStore((s) => s.hello?.exec_mode === "live");
  const sandbox = useStore((s) => s.hello?.sandbox === true);
  const spot = market?.kind === "spot";
  const name = selected ? market?.name || selected.coin : null;
  return (
    <Fold id="leverage" title="Leverage and margin mode" hint={name ? `For ${name}, the selected market: the same control as the order book's header.` : "For the selected market: the same control as the order book's header."}>
      {!selected ? (
        <EmptyState name="no-market" title="No market is selected" hint="Select a market to see its leverage." />
      ) : spot ? (
        <EmptyState name="spot-market" title={`${name} is a spot market`} hint="There is no leverage to set." />
      ) : (
        <div className="flex items-center gap-3">
          <LeverageButton coin={selected.coin} view={selected.leverage} live={live} />
          <span className="min-w-0 flex-1 text-read text-fg-dim">Leverage and cross or isolated margin. {live && !sandbox ? "Updates leverage on Hyperliquid for this market." : "Simulated in this paper session."}</span>
        </div>
      )}
    </Fold>
  );
}

function MainnetLock() {
  const hello = useStore((s) => s.hello);
  const [error, setError] = useState("");
  if (!hello) return null;
  const open = hello.allow_mainnet_live === true;
  const blocked = open ? null : hello.network !== "mainnet" ? "The mainnet lock is only unlocked on mainnet: switch the network to MAINNET first." : !hello.account ? "Bind an account before unlocking LIVE (step 1)." : null;
  return (
    <Block
      id="mainnet-lock"
      title="Mainnet LIVE lock"
      data={{ "mainnet-lock": open ? "open" : "locked" }}
      stripe={open ? "amber" : undefined}
      hint="Closed, a mainnet desk stays in PAPER. Open or close it here, with no restart."
      aside={
        <>
          <StateWord on={open} warn={open}>
            {open ? "Open" : "Locked"}
          </StateWord>
          <Switch
            checked={open}
            label="Mainnet LIVE lock open (allow_mainnet_live)"
            disabled={blocked !== null}
            title={blocked ?? (open ? "Close the mainnet lock" : "Open the mainnet lock: asks first")}
            onChange={(next) => {
              setError("");
              if (next) {
                // the same last check as Go LIVE, with the lock alone: the desk stays in PAPER
                if (!blockInSandbox("unlock")) openConnectWizard("live", { goLive: false });
              }
              else
                lockMainnet().then(
                  (answer) => toast(answer.exec_mode === "paper" ? "The mainnet lock is closed: the desk is in PAPER" : "The mainnet lock is closed", "ok"),
                  (failed) => setError(explainError(failed)),
                );
            }}
          />
        </>
      }
      details={
        <>
          <Note>{open ? "This desk may go LIVE on mainnet with the usual confirmation. Closing the lock brings a LIVE mainnet desk back to PAPER." : "Opening it asks for the same confirmation as step 3 and leaves the desk in PAPER. Step 3 opens it and goes LIVE in one go."}</Note>
          <Note>
            The setting is <code className="num text-fg">allow_mainnet_live = {open ? "true" : "false"}</code> in kerf.toml.
          </Note>
        </>
      }
    >
      {blocked && <Note>{blocked}</Note>}
      <ErrorLine message={error} />
    </Block>
  );
}

function StartFlags() {
  return (
    <Fold id="start-flags" title="Start flags" hint="Lines to copy for starting the desk. A flag is read at the start, it is not a switch of this page.">
      <ul className="space-y-2" data-start-flags>
        {START_FLAGS.map((flag) => (
          <li key={flag.command} className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)] items-center gap-3">
            <CopyLine text={flag.command} what="command" mark="flag" />
            <span className="text-read leading-snug text-fg-dim">{flag.what}</span>
          </li>
        ))}
      </ul>
    </Fold>
  );
}

function ApiTokens() {
  return (
    <Fold id="api-tokens" title="API and MCP tokens" hint="They live on the Feeds & MCP tab.">
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className="btn" onClick={() => openSetupOn("feeds", "extensions")}>
          Automation API tokens
        </button>
        <button type="button" className="btn" onClick={() => openSetupOn("feeds", "mcp")}>
          MCP server token
        </button>
        <span className="min-w-0 flex-1 text-read text-fg-dim">A token is shown, copied or rotated there. This tab holds none.</span>
      </div>
    </Fold>
  );
}

function ConfigFolder() {
  const hello = useStore((s) => s.hello);
  const [error, setError] = useState("");
  if (!hello) return null;
  return (
    <Fold id="config-folder" title="Config file and diagnostics" hint="Where the settings file is, and a report with no keys or balances for a bug ticket.">
      <div className="num break-all rounded-ctl border border-line-strong bg-input px-2.5 py-1.5 text-read text-fg-strong" title="The config file this desk reads and writes" data-config-path>
        {hello.config_path}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <ActionButton
          onError={setError}
          title="Opens the folder of kerf.toml in your file manager"
          onClick={async () => {
            const answer = await post<OpenFolderAnswer>("/api/config/open-folder", {});
            toast(`Opened ${answer.path}`, "ok");
          }}
        >
          Open config folder
        </ActionButton>
        <ActionButton onError={setError} title="Copies a report for a bug ticket: version, OS, network, connection state, the last engine errors. Never keys, addresses or balances." onClick={copyDiagnostics}>
          Copy sanitized diagnostics
        </ActionButton>
        <ReportBugButton />
      </div>
      <ErrorLine message={error} />
    </Fold>
  );
}

export function AccountAdvanced(props: TabProps) {
  return (
    <div className={GROUPS_GAP} data-account-advanced>
      <div className="flex items-center gap-3 border-t border-line pt-6 text-caption font-semibold uppercase tracking-[0.2em] text-fg-dim" data-advanced-divider>
        Advanced settings
      </div>
      <Group id="accounts-keys" title="Accounts & Keys" hint="Wallets, the agent key and where it lives.">
        <SavedAccounts />
        <RotateAgent {...props} />
        <KeyStorage />
      </Group>
      <Group id="trading" title="Trading" hint="Fees, leverage and the mainnet lock.">
        <FeeTier />
        <Leverage />
        <MainnetLock />
      </Group>
      <Group id="tools" title="Tools" hint="Start flags, tokens and the config file.">
        <StartFlags />
        <ApiTokens />
        <ConfigFolder />
      </Group>
    </div>
  );
}
