// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Getting started: four paths, each as numbered steps with commands to copy; the first two are docs/getting-started.md. Every label is the text of the v1.2.3 interface
// (ui/src/components/wizard/*, ui/src/connectWizard.ts, ui/src/components/setup/LiveStep.tsx and UnlockLiveDialog.tsx, ui/src/setupSteps.ts
// mainLabel, ui/src/components/header/ModeSwitch.tsx and AccountSelector.tsx); every command and file name was read from
// crates/kerf/src/app.rs, cli.rs, keystore.rs, .github/workflows/release.yml and Dockerfile.headless / docs/reproducible-build.md.

import { FEES, RELEASES_URL, VERSION } from "../../config";
import { matches, plain } from "../filter";
import { Blocks, blocksText, DocSection, Note, Rich, Steps, Sub, type Block } from "../parts";

interface QNote {
  label: "Note" | "Warning";
  text: string;
}

interface QStep {
  blocks: Block[];
}

interface QPath {
  id: string;
  title: string;
  lead: string;
  steps: QStep[];
  notes: QNote[];
}

const V = VERSION;

/** The five steps of docs/getting-started.md, word for word (tests/docs.test.mjs holds the two together). */
export const FIRST_TRADE = [
  "Look at the price of the order. In the Order panel, click the size and type yours, for example 100. Two prices stand side by side: Smart Maker waits for a better price, a market order fills right now.",
  "Buy. Press the green button: it says what it will buy. A Smart Maker order may take a minute to fill; the Order panel's Market fills at once.",
  "Set a stop. Your position gets a row under the chart. Press Set stop in that row: the stop closes the position by itself if the price goes against you.",
  "Close it. Close in the row ends one position. Flatten all in the top bar cancels the resting orders and closes every perp position: hold it for half a second. The stops and take-profits of those positions go with them.",
  "See what it cost. Review (F3) says what you made, and Costs says what you paid for it: the fee, the spread and the funding.",
] as const;

const PATHS: QPath[] = [
  {
    id: "qs-paper",
    title: "Start",
    lead: "KERF is a folder with one program: nothing is installed. It opens in Paper: live prices, simulated money, no wallet. Nothing is sent to Hyperliquid.",
    steps: [
      {
        blocks: [
          `Take the file for your system from the latest release: \`kerf-${V}-windows-x64.zip\`, \`kerf-${V}-macos-arm64.tar.gz\` (Apple silicon) or \`kerf-${V}-linux-x64.tar.gz\`.`,
          { link: RELEASES_URL, label: "Latest release on GitHub", external: true },
        ],
      },
      {
        blocks: [
          "Check it: the SHA-256 of the file is on its line in `SHA256SUMS.txt`, in the same release. On Windows, in PowerShell:",
          { code: `Get-FileHash .\\kerf-${V}-windows-x64.zip -Algorithm SHA256`, lang: "powershell" },
          { link: "#verify", label: "macOS, Linux and the build attestation: Verify what you run" },
        ],
      },
      {
        blocks: [
          "Unpack it and start it. Windows: right-click the file, Extract All, then double-click `kerf.exe` in the folder. macOS: double-click the file, then `kerf` in the folder. Linux (the desk opens in your browser):",
          { code: `tar -xzf kerf-${V}-linux-x64.tar.gz\ncd kerf-${V}-linux-x64\n./kerf`, lang: "sh" },
        ],
      },
      {
        blocks: ["A first start asks three short questions to pick your layout; Skip leaves the plain one."],
      },
    ],
    notes: [
      {
        label: "Note",
        text: "Your system may warn you: the program is not code-signed, so the system does not know who made it. Windows says `The publisher could not be verified`: press Run. If the screen is blue (SmartScreen, `Windows protected your PC`): More info, then Run anyway. macOS blocks the first start: open System Settings, Privacy & Security, find the line about `kerf` and press Open Anyway. Check the file first.",
      },
    ],
  },
  {
    id: "qs-first-trade",
    title: "Your first trade, on paper",
    lead: "Five steps on the Trading screen (F2). It opens on BTC.",
    steps: FIRST_TRADE.map((text) => ({ blocks: [text] })),
    notes: [
      { label: "Note", text: "The tour in the `...` menu points at the same buttons on the screen itself." },
      { label: "Note", text: "Paper is careful with limit orders: yours joins the back of the queue and fills when real trades reach it. It does not count your own market orders moving the price. It shows how the desk works; it is no forecast of what you will make." },
    ],
  },
  {
    id: "qs-live",
    title: "Live in two signatures",
    lead: "Live sends real orders. Start on a small account: an isolated sub-account with $50 to $200 is a sensible first one. The desk needs a trade-only agent key made on your machine, and two signatures from your main wallet.",
    steps: [
      {
        blocks: ["Open the Connect wallet wizard. The `Connect wallet` button in the top bar opens it, and so does the `Live` side of the mode switch while a wallet or the trading agent is missing. In Setup -> Account & Mode the same wizard is the button `Open the Connect wallet wizard`."],
      },
      { blocks: ["Step 1 of the wizard, `Choose how to start`: choose `Connect a Hyperliquid wallet`. The other cards are `Try Paper now` and `Watch an address`."] },
      {
        blocks: [
          "Step 2, `Wallet`: press `Connect in my browser`. A page opens there and takes the address from your wallet extension (MetaMask, Rabby), so there is nothing to type. `Copy link` is for another browser on this computer. The link works once, for 10 minutes. In a desk you opened in a browser that has the extension the button is `Connect wallet`, and the wallet is asked right there.",
          "For a sub-account, or a wallet that is not in this computer's browser, use `Or paste the address`: `0x` and 40 hex digits. KERF checks it while you type, asks Hyperliquid what kind of account it is (master or sub-account) and what is available, and `Continue` saves it. Nothing is signed here. A pasted private key is named as one and refused.",
        ],
      },
      {
        blocks: [
          "Step 3, `Approve`: the page shows the account the wallet is on and what is available on it. `Use another account` changes it. `Approve with this account` saves it, the desk makes a trade-only agent key on this machine, and the wallet asks for the signatures. The desk's window follows what happens on the page. With an account saved already the page has one button, `Connect wallet & approve`, and `Open in Chrome / Default Browser` opens it.",
          "If the page says `No deposits yet`, Hyperliquid would refuse the approval: choose another account or deposit first. It counts USDC only, so with money in another coin or on a HIP-3 exchange press `Approve anyway`.",
        ],
      },
      {
        blocks: [
          "Sign two things, in this order. The wizard counts them `1 of 2` and `2 of 2`:",
          "`1 of 2`, `approveAgent` (Approve the trading agent): lets the agent key place and cancel orders for your account. It can never withdraw: Hyperliquid enforces that for agent wallets.",
          `\`2 of 2\`, \`approveBuilderFee\` (Approve the builder fee): allows KERF's builder fee, up to ${FEES.builderCapPct} (${FEES.builderCapBps} bps). That is a ceiling, not a charge on every trade: it is taken on what the limit orders of a Passive TWAP fill, and when a bot asks KERF to work its order. Orders you send yourself cost $0 on top of Hyperliquid's fee.`,
        ],
      },
      {
        blocks: [
          "The wizard says `Waiting for your wallet…`, then `Agent approved` (1 of 2), `Builder fee approved` (2 of 2) and `Connected ✓`. The desk is still in Paper and the wizard stays on that step: `Go live` opens the last check, and `Done` closes the wizard. `Already approved? Check status` reads both approvals from Hyperliquid whenever you want.",
        ],
      },
      {
        blocks: [
          "Switch to Live with `Go live` in the wizard, with the `Live` side of the `Paper` / `Live` switch in the top bar, or with step 3, `Go live`, in Setup -> Account & Mode. On testnet one confirmation is enough. On mainnet the Live lock is closed until you open it: the `Live` side of the switch, `Go live` in the wizard and the button `Unlock & go live on mainnet` all lead to the last step of the Connect wallet window, with your account and what is available, the limits in force (Tilt Guard, the hotkey order cap, leverage), two ticks, and the word `LIVE` to type. No file to edit, no restart.",
        ],
      },
      {
        blocks: [
          "`Lock to Paper` in the same step closes the lock again in one click. From a terminal, with the desk not running:",
          { code: "kerf mainnet-live status\nkerf mainnet-live unlock\nkerf mainnet-live lock", lang: "sh" },
          "`unlock` asks you to type `LIVE`; `--yes` skips the question, for scripts. `status` works next to a running desk.",
        ],
      },
    ],
    notes: [
      { label: "Warning", text: "Live sends real orders signed by the agent key. The agent key cannot withdraw, but a leaked one can still lose funds through trades. Keep it in the system's credential store or on an isolated server." },
      { label: "Note", text: "Your main key never enters KERF. The only code that reads one is the pair of testnet helpers `approve-agent` and `approve-builder-fee`, from the `HL_MAIN_KEY` variable, and mainnet is refused without `--yes-mainnet`." },
    ],
  },
  {
    id: "qs-server",
    title: "Your own server",
    lead: "The engine can run on a server of your own. The agent key stays on that server and you reach the desk through an SSH tunnel. `Dockerfile.headless` builds the Linux binary: it is a build recipe, not a runtime image, and there is no `docker run` step.",
    steps: [
      {
        blocks: [
          "Build the Linux binary on a machine with Docker (BuildKit), in a git checkout of the commit you want. It leaves `out/kerf` and `out/kerf.sha256`:",
          { code: "docker build -f Dockerfile.headless -o out .", lang: "sh" },
          `Or take \`kerf-${V}-linux-x64.tar.gz\` from the release. It is built another way, so its hash is not the Docker build's: it is checked with \`SHA256SUMS.txt\` and the build attestation.`,
        ],
      },
      {
        blocks: ["Copy `out/kerf` to the server (x86_64, Debian 12 or later, Ubuntu 24.04 or later) and make it executable:", { code: "chmod +x kerf", lang: "sh" }],
      },
      {
        blocks: [
          "Give the key vault its password. Without a Secret Service (a server usually has none) the agent key goes into the encrypted vault `kerf-keys.vault` next to the config. The password has at least 12 characters, from `KERF_VAULT_PASSWORD` or from the first line of the file named by `KERF_VAULT_PASSWORD_FILE`, and is given again at every start. With neither, the key falls back to a plain file readable by your account only, and Setup says so.",
          { code: "export KERF_VAULT_PASSWORD_FILE=/path/to/vault-password", lang: "sh" },
        ],
      },
      {
        blocks: [
          "Start the desk with no window:",
          { code: "./kerf run --headless --paper", lang: "sh" },
          "It listens on `127.0.0.1:8787` only and writes its address to `kerf.log`. Add `--api` to switch the automation API on. Use `--live` only after the account is set up.",
        ],
      },
      {
        blocks: [
          "In a second shell on the server, with the same config folder, print the sign-in link. It is a secret: treat it like a password.",
          { code: "./kerf attach --print", lang: "sh" },
          "It prints `http://127.0.0.1:8787/?k=<secret>`.",
        ],
      },
      {
        blocks: [
          "On your own machine, forward the port. Use the same port on both sides: the desk refuses a page whose address carries another port.",
          { code: "ssh -N -L 8787:127.0.0.1:8787 user@vps", lang: "sh" },
        ],
      },
      {
        blocks: [
          "Open the link from the print step in the browser that has your wallet extension and press `Connect wallet`. Both signatures happen in that tab. Do not press `Open in Chrome / Default Browser` there: it would open a browser on the server, not on your machine. `Copy link` works.",
        ],
      },
      {
        blocks: ["To stop the desk, press `Ctrl+C` or send SIGTERM. It runs the same shutdown as `Quit engine`: the engines stop and the dead man's switch is disarmed."],
      },
    ],
    notes: [{ label: "Warning", text: "Never publish port 8787: no reverse proxy, no firewall rule, no public tunnel. The desk refuses any bind address that is not loopback. The SSH forward is the only way in." }],
  },
];

const stepText = (path: QPath, step: QStep): string => plain(path.title, blocksText(step.blocks));
const noteText = (path: QPath, note: QNote): string => plain(path.title, note.text);

/** What the filter counts in this section: every step and every note, each with the title of its path. */
export const QUICK_UNITS: string[] = PATHS.flatMap((path) => [...path.steps.map((step) => stepText(path, step)), ...path.notes.map((note) => noteText(path, note))]);

export function QuickStart(props: { words: readonly string[] }) {
  const { words } = props;
  const shown = PATHS.map((path) => ({
    path,
    steps: path.steps.map((step, index) => ({ step, n: index + 1 })).filter(({ step }) => matches(words, stepText(path, step))),
    notes: path.notes.filter((note) => matches(words, noteText(path, note))),
  })).filter((entry) => entry.steps.length + entry.notes.length > 0);
  if (shown.length === 0) return null;
  return (
    <DocSection
      id="quick-start"
      title="Getting started"
      lead="From nothing to risk: start on simulated money, make a first trade there, go live through two wallet signatures, or run the engine on a server of your own."
    >
      {shown.map(({ path, steps, notes }) => (
        <Sub
          key={path.id}
          id={path.id}
          title={path.title}
          lead={<Rich text={path.lead} />}
        >
          {steps.length > 0 && (
            <Steps
              items={steps.map(({ step, n }) => ({
                n,
                id: `${path.id}-${n}`,
                children: <Blocks blocks={step.blocks} />,
              }))}
            />
          )}
          {notes.map((note) => (
            <Note key={note.text} unit label={note.label}>
              <Rich text={note.text} />
            </Note>
          ))}
        </Sub>
      ))}
    </DocSection>
  );
}
