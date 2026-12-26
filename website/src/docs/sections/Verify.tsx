// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Verify what you run: the hash of a download, what the binary says it is (`kerf build-info`), a build of your own, and the network.
// Read from .github/workflows/release.yml (the archives, SHA256SUMS.txt, the attestation), crates/kerf/src/app.rs (build_info), crates/kerf/src/config.rs
// (DEFAULT_BUILDER_ADDRESS, build_kind), crates/hl-core/src/endpoints.rs (the hosts), ui/src/components/setup/FeedsTab.tsx (the Connections card),
// docs/reproducible-build.md and Dockerfile.headless. tests/docs.test.mjs compares the printed build-info and the hosts with those files.

import { GITHUB_REPO_SLUG, GITHUB_REPO_URL, VERSION, repoFile } from "../../config";
import { matches, plain } from "../filter";
import { Blocks, blocksText, DocSection, Note, Rich, Steps, Sub, type Block } from "../parts";

interface VStep {
  blocks: Block[];
}

interface VGroup {
  id: string;
  title: string;
  lead: string;
  steps: VStep[];
  notes?: string[];
}

/** What `kerf build-info` prints for a release build (the lines are `key=value`, in this order). */
export const BUILD_INFO_EXAMPLE = [
  `version=${VERSION.replace(/^v/, "")}`,
  "kind=release build",
  "builder=0x27f19e0c90DB148f7033C94923aDcc835A4C3bDa",
  `repo=${GITHUB_REPO_URL}`,
  "window=native",
].join("\n");

/** The hosts the desk may contact: its two Hyperliquid hosts, and the reference feeds only when switched on. */
export const HYPERLIQUID_HOSTS = ["api.hyperliquid.xyz", "api.hyperliquid-testnet.xyz"];
export const REFERENCE_HOSTS = ["stream.binance.com", "data-stream.binance.vision", "fstream.binance.com", "ws-feed.exchange.coinbase.com", "stream.bybit.com", "ws.okx.com"];

const V = VERSION;

/** A text marked as code in the page's mini markup. */
const tick = (text: string): string => "`" + text + "`";

const GROUPS: VGroup[] = [
  {
    id: "verify-hash",
    title: "1. The hash of a download",
    lead: "The release lists `SHA256SUMS.txt`, computed on the build runner. Compare the SHA-256 of what you downloaded with its line.",
    steps: [
      {
        blocks: ["Windows, in PowerShell:", { code: `Get-FileHash .\\kerf-${V}-windows-x64.zip -Algorithm SHA256`, lang: "powershell" }],
      },
      {
        blocks: ["macOS:", { code: `shasum -a 256 kerf-${V}-macos-arm64.tar.gz`, lang: "sh" }],
      },
      {
        blocks: [
          "Linux, in the folder that holds the download and `SHA256SUMS.txt` (it checks only the files you have):",
          { code: "sha256sum -c --ignore-missing SHA256SUMS.txt", lang: "sh" },
        ],
      },
      {
        blocks: [
          "Any system with the GitHub CLI: the build attestation ties the file to the workflow run and the commit that built it.",
          { code: `gh attestation verify kerf-${V}-windows-x64.zip --repo ${GITHUB_REPO_SLUG}`, lang: "sh" },
          { link: repoFile(".github/workflows/release.yml"), label: "release.yml, the workflow that builds the release", external: true },
        ],
      },
    ],
    notes: ["A matching hash says the file is the one the release published. It does not say the file is safe: that is what the next checks and the source are for."],
  },
  {
    id: "verify-build-info",
    title: "2. What the binary says it is",
    lead: "`kerf build-info` prints what the binary carries, not what the source tree says. It runs whatever state `kerf.toml` is in.",
    steps: [
      {
        blocks: [
          "Run it in a terminal (on Windows `kerf-cli build-info`):",
          { code: "kerf build-info", lang: "sh" },
          "A release build prints:",
          { code: BUILD_INFO_EXAMPLE, lang: "text" },
        ],
      },
      {
        blocks: [
          "`kind` says `release build` only when the release gate let the binary through: optimized, no developer feature, a valid builder address compiled in. Anything else says `debug build`, `developer build` or `local test build`, and is not for distribution.",
          "`builder` is the address that receives the builder fee. Compare it with `DEFAULT_BUILDER_ADDRESS` in the source, and `repo` with the repository.",
          { link: repoFile("crates/kerf/src/config.rs"), label: "crates/kerf/src/config.rs", external: true },
          "`window` is `native` for a build with its own window (Windows, macOS) and `browser` for one that shows the desk in your browser (the Linux build).",
        ],
      },
    ],
  },
  {
    id: "verify-build",
    title: "3. A build of your own",
    lead: "The Linux build in `Dockerfile.headless` is set up to give the same bytes for the same commit and the same base images.",
    steps: [
      {
        blocks: [
          "In a git checkout of the commit you want to check, with Docker (BuildKit):",
          { code: "docker build -f Dockerfile.headless -o out .\ncat out/kerf.sha256\nsha256sum out/kerf", lang: "sh" },
          "The hash in `out/kerf.sha256` and the one `sha256sum` prints should be the same. The point is not to trust a number you were given, but to get the same one yourself from the source. Compare it with a second build of the same commit, made on another machine or with `--no-cache`.",
        ],
      },
      {
        blocks: [
          "What is not expected to match: the binaries of the GitHub release (they are built on GitHub's runners, without these flags, and verified by `SHA256SUMS.txt` and the attestation), the Windows and macOS builds, and a binary from your own `cargo build`. A local build:",
          { code: "./scripts/build.sh      # Linux, macOS\n./scripts/build.ps1     # Windows", lang: "sh" },
          "Both run `cargo build --release --locked -p kerf` after building the interface.",
          { link: repoFile("docs/reproducible-build.md"), label: "docs/reproducible-build.md", external: true },
        ],
      },
    ],
  },
  {
    id: "verify-network",
    title: "4. What it connects to",
    lead:
      `KERF connects to Hyperliquid directly: ${tick(HYPERLIQUID_HOSTS[0])} (mainnet) and ${tick(HYPERLIQUID_HOSTS[1])} (testnet), over https and wss. Redirects are off. ` +
      `There is no telemetry, no update check and no server in between. Three things are off until you switch them on. The read-only market feeds ` +
      `(Setup -> Feeds & MCP, or ${tick("--allow-reference-feeds")}) read the public data of ${REFERENCE_HOSTS.map(tick).join(", ")}. ` +
      `Top traders reads one public file from ${tick("stats-data.hyperliquid.xyz")}. Read endpoints are addresses you name yourself, for your bots' market reads.`,
    steps: [
      {
        blocks: [
          "Read what the desk says about itself: Setup -> Feeds & MCP, the card `Connections`. Its tag says `Self-check OK` or `Self-check failed`. Under `Technical details` it lists `Allowed hosts` and `Connected so far`, and, with the feeds on, the reference hosts apart. The top bar says `Ref prices on (read-only)` while they run.",
        ],
      },
      {
        blocks: ["That card is the desk checking itself, in its own process, and it says so. It is not an independent proof. The next steps are."],
      },
      {
        blocks: [
          "Look from outside. Use a tool that is not KERF and lists the connections of the `kerf` process, such as the connection log of a firewall. Expect the Hyperliquid host of the network you use, `127.0.0.1` for the desk's own page, and, only if you switched them on, the reference hosts, `stats-data.hyperliquid.xyz` and your own read endpoints.",
        ],
      },
      {
        blocks: [
          "Read the code that decides. Every outgoing URL is checked against the allow-list, and the signing code is one file with no I/O.",
          { link: repoFile("crates/hl-core/src/endpoints.rs"), label: "crates/hl-core/src/endpoints.rs", external: true },
          { link: repoFile("crates/hl-core/src/signing.rs"), label: "crates/hl-core/src/signing.rs", external: true },
        ],
      },
      {
        blocks: ["Run it where nothing else is: `kerf run --headless` on an isolated server with none of your wallets on it (see Getting started, your own server)."],
      },
    ],
  },
];

const stepText = (group: VGroup, step: VStep): string => plain(group.title, blocksText(step.blocks));
const noteText = (group: VGroup, note: string): string => plain(group.title, note);

/** What the filter counts in this section: every step and every note, each with the title of its group. */
export const VERIFY_UNITS: string[] = GROUPS.flatMap((group) => [...group.steps.map((step) => stepText(group, step)), ...(group.notes ?? []).map((note) => noteText(group, note))]);

export function Verify(props: { words: readonly string[] }) {
  const { words } = props;
  const shown = GROUPS.map((group) => ({
    group,
    steps: group.steps.map((step, index) => ({ step, n: index + 1 })).filter(({ step }) => matches(words, stepText(group, step))),
    notes: (group.notes ?? []).filter((note) => matches(words, noteText(group, note))),
  })).filter((entry) => entry.steps.length + entry.notes.length > 0);
  if (shown.length === 0) return null;
  return (
    <DocSection id="verify" title="Verify what you run" lead="Four checks, from the cheapest to the most thorough: the hash of the download, what the binary says it is, a build of your own, and what it connects to.">
      {shown.map(({ group, steps, notes }) => (
        <Sub key={group.id} id={group.id} title={group.title} lead={<Rich text={group.lead} />}>
          {steps.length > 0 && <Steps items={steps.map(({ step, n }) => ({ n, id: `${group.id}-${n}`, children: <Blocks blocks={step.blocks} /> }))} />}
          {notes.map((note) => (
            <Note key={note} unit label="Note">
              <Rich text={note} />
            </Note>
          ))}
        </Sub>
      ))}
    </DocSection>
  );
}
