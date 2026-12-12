// Quick start: three paths, each as numbered steps with commands to copy. Every label is the text of the v1.2.3 interface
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

const PATHS: QPath[] = [
  {
    id: "qs-paper",
    title: "Paper mode in one minute",
    lead: "No wallet and no keys. The engines run on live Hyperliquid market data and a local simulator answers their orders. Nothing is sent to the exchange.",
    steps: [
      {
        blocks: [
          `Download the archive for your system from the latest release: \`kerf-${V}-windows-x64.zip\`, \`kerf-${V}-macos-arm64.tar.gz\` (Apple silicon) or \`kerf-${V}-linux-x64.tar.gz\`. The release also lists \`SHA256SUMS.txt\`.`,
          { link: RELEASES_URL, label: "Latest release on GitHub", external: true },
        ],
      },
      {
        blocks: [
          "Check the SHA-256 of the file against its line in `SHA256SUMS.txt`. On Windows, in PowerShell:",
          { code: `Get-FileHash .\\kerf-${V}-windows-x64.zip -Algorithm SHA256`, lang: "powershell" },
          { link: "#verify", label: "macOS, Linux and the build attestation: Verify what you run" },
        ],
      },
      {
        blocks: [
          "Unpack it. On Windows, double-click `kerf.exe`: the desk opens in a window of its own, in PAPER. On macOS and Linux start it from a terminal (the Linux build shows the desk in your browser):",
          { code: `tar -xzf kerf-${V}-linux-x64.tar.gz\ncd kerf-${V}-linux-x64\n./kerf run --paper`, lang: "sh" },
          "In a Windows terminal type `kerf`: that runs `kerf.com`, the console build of the same program.",
        ],
      },
      {
        blocks: ["The first start shows the live PAPER desk at once, on BTC, with no dialog over it: real market data, no wallet. The lime `Connect Wallet` button in the top bar opens the wallet wizard when you want one."],
      },
      {
        blocks: [
          "Look around. `Ctrl+K` opens the command palette and `Ctrl+,` opens Setup. Edge Radar, Pairs / Spread, News-to-Trade and KERF Script are Labs modules: switch on `Experimental / Labs modules` in Setup -> Workspace, no restart.",
        ],
      },
    ],
    notes: [
      { label: "Note", text: "The paper simulator joins the back of the queue and fills on real trade prints, but it models neither latency nor market impact. It shows the mechanics, not a forecast." },
      { label: "Warning", text: "The binaries have no paid code-signing certificate, so Windows SmartScreen may warn that the publisher is unknown. The warning says the file is not signed with a certificate Windows recognises. It does not say the file was examined and found harmful. Check the hash first." },
    ],
  },
  {
    id: "qs-live",
    title: "Live in two signatures",
    lead: "LIVE sends real orders. Start on a small account: an isolated sub-account with $50 to $200 is a sensible first one. The desk needs a trade-only agent key made on your machine, and two signatures from your main wallet.",
    steps: [
      {
        blocks: ["Open the Connect Wallet wizard. The `Connect Wallet` button in the top bar opens it, and so does the `LIVE` side of the mode switch while a wallet or the trading agent is missing. In Setup -> Account & Mode the same wizard is the button `Open the Connect Wallet wizard`."],
      },
      { blocks: ["Step 1 of the wizard, `Start`: choose `Connect Hyperliquid Wallet`. The other card is `Try Paper Mode Now`."] },
      {
        blocks: [
          "Step 2, `Address`: paste the public address of the Hyperliquid account you trade with (`0x` and 40 hex digits). KERF checks it while you type, asks Hyperliquid what kind of account it is (master or sub-account) and what is available, and `Continue` saves it. Nothing is signed here. A pasted private key is named as one and refused.",
        ],
      },
      {
        blocks: [
          "Step 3, `Approve`: the desk makes a trade-only agent key on this machine. A wallet extension (MetaMask, Rabby) lives in your browser, not in the desk's own window, so the wizard offers `Open in Chrome / Default Browser`, or `Copy Link` for a browser of your choice. The link works once, for 10 minutes, and opens a page with one button, `Connect wallet & approve`. In a desk you opened in a browser that has the extension, that button is in the wizard itself.",
        ],
      },
      {
        blocks: [
          "Sign two things, in this order. The wizard counts them `1 of 2` and `2 of 2`:",
          "`1 of 2`, `approveAgent` (Approve the trading agent): lets the agent key place and cancel orders for your account. It can never withdraw: Hyperliquid enforces that for agent wallets.",
          `\`2 of 2\`, \`approveBuilderFee\` (Approve the builder fee): allows KERF's builder fee on your orders, up to ${FEES.builderCapPct} (${FEES.builderCapBps} bps). Without it Hyperliquid rejects them.`,
        ],
      },
      {
        blocks: [
          "The wizard says `Waiting for your wallet...`, then `1 of 2  Agent approved`, `2 of 2  Builder fee approved` and `Connected ✓`. The desk is still in PAPER and the wizard stays on that step: `Go LIVE` opens the last check, and `Done` closes the wizard. `Already approved? Check status` reads both approvals from Hyperliquid whenever you want.",
        ],
      },
      {
        blocks: [
          "Switch to LIVE with `Go LIVE` in the wizard, with the `LIVE` side of the `PAPER` / `LIVE` switch in the top bar, or with step 3, `Go Live`, in Setup -> Account & Mode. On testnet one confirmation is enough. On mainnet the LIVE lock is closed until you open it: the `LIVE` side of the switch, `Go LIVE` in the wizard and the button `Unlock & Go Live on Mainnet` all lead to the last step of the Connect Wallet window, with your account and what is available, the limits in force (Tilt Guard, the hotkey order cap, leverage), two ticks, and the word `LIVE` to type. No file to edit, no restart.",
        ],
      },
      {
        blocks: [
          "`Lock to PAPER` in the same step closes the lock again in one click. From a terminal, with the desk not running:",
          { code: "kerf mainnet-live status\nkerf mainnet-live unlock\nkerf mainnet-live lock", lang: "sh" },
          "`unlock` asks you to type `LIVE`; `--yes` skips the question, for scripts. `status` works next to a running desk.",
        ],
      },
    ],
    notes: [
      { label: "Warning", text: "LIVE sends real orders signed by the agent key. The agent key cannot withdraw, but a leaked one can still lose funds through trades. Keep it in the system's credential store or on an isolated server." },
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
          "Open the link from the print step in the browser that has your wallet extension and press `Connect Wallet`. Both signatures happen in that tab. Do not press `Open in Chrome / Default Browser` there: it would open a browser on the server, not on your machine. `Copy Link` works.",
        ],
      },
      {
        blocks: ["To stop the desk, press `Ctrl+C` or send SIGTERM. It runs the same shutdown as `QUIT ENGINE`: the engines stop and the dead man's switch is disarmed."],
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
      title="Quick start"
      lead="Three ways in, from nothing to risk: Paper on live market data, Live through two wallet signatures, and the engine on a server of your own."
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
