// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

import type { ReactNode } from "react";
import { DEMO_PATH, GITHUB_REPO_SLUG, GITHUB_REPO_URL, RELEASES_URL, RELEASE_STATUS, VERSION, repoFile } from "../config";
import { X_URL } from "../pages";
import { CodeBlock, Ext, SectionHead } from "./ui";

const Code = (props: { children: ReactNode }) => <span className="code-soft">{props.children}</span>;

const STEPS: Array<{ title: string; body: ReactNode }> = [
  {
    title: "Download and check it",
    body: (
      <>
        Take the archive for your platform from the{" "}
        <Ext href={RELEASES_URL} className="link">
          latest release
        </Ext>{" "}
        and compare its SHA-256 with <Code>SHA256SUMS.txt</Code>. Or build from source with <Code>./scripts/build.sh</Code>.
      </>
    ),
  },
  {
    title: "Start it in Paper mode",
    body: (
      <>
        Double-click. Real books and candles, with fills simulated locally. No wallet, no keys, and nothing is sent to the exchange. <Code>Ctrl+K</Code> opens the command palette and{" "}
        <Code>Ctrl+,</Code> opens Setup.
      </>
    ),
  },
  {
    title: "Go live on small size",
    body: (
      <>
        Connect a wallet (two signatures: the trade-only agent, then the builder fee), use an isolated <span className="num text-fg">$50-$200</span> sub-account, trade small, and read Review, Costs before you scale. A daily loss limit is one switch in Setup: the Tilt
        Guard is off until you turn it on.
      </>
    ),
  },
];

export function QuickStart() {
  return (
    <section id="quick-start" aria-labelledby="quick-start-title" className="screen pb-10 sm:pb-14">
      <div className="page">
        <SectionHead id="quick-start-title" title="Quick start">
          Three steps here. The full version, with the server and MCP paths and every command, is in the{" "}
          <a href="/docs#quick-start" className="link">
            docs
          </a>
          .
        </SectionHead>

        <ol className="mt-8 grid gap-3 lg:grid-cols-3">
          {STEPS.map((s, i) => (
            <li key={s.title} className="panel flex flex-col">
              <div className="panel-hd py-2">
                <h3 className="flex min-w-0 items-baseline gap-2 text-[15px] font-semibold leading-5 text-fg-strong">
                  <span className="num shrink-0 text-[14px] font-normal text-fg-faint">{i + 1}.</span>
                  <span className="min-w-0">{s.title}</span>
                </h3>
              </div>
              <p className="px-4 py-4 text-[15px] leading-6 text-fg-dim">{s.body}</p>
            </li>
          ))}
        </ol>

        <div className="mt-3 flex flex-col gap-3 sm:flex-row sm:items-center">
          <Ext href={RELEASES_URL} className="btn btn-main">
            Download Latest Release
          </Ext>
          <a href="/docs#quick-start" className="btn">
            Getting started in the docs
          </a>
        </div>

        <details data-release-status className="panel mt-6">
          <summary className="flex min-h-[44px] items-center gap-2 rounded-card px-4 text-[14px] font-semibold text-fg-strong hover:bg-ink-800">
            <span aria-hidden="true" className="caret text-fg-faint">
              &#9656;
            </span>
            Release status
          </summary>
          <p className="border-t border-line px-4 py-4 text-[15px] leading-6 text-fg-dim">{RELEASE_STATUS}</p>
        </details>

        <aside aria-labelledby="os-warning-title" className="panel mt-6">
          <div className="panel-hd py-2">
            <h3 id="os-warning-title" className="text-[15px] font-semibold leading-5 text-fg-strong">
              Windows SmartScreen and macOS Gatekeeper
            </h3>
          </div>
          <div className="grid gap-x-8 gap-y-4 px-4 py-4 text-[15px] leading-6 text-fg-dim lg:grid-cols-2">
            <div className="min-w-0 space-y-3">
              <p>
                KERF is source-available (BSL 1.1) and has no paid code-signing certificate. On first launch Windows SmartScreen or macOS Gatekeeper warns that the publisher is unknown. The warning says the file is not signed with a certificate the OS vendor recognizes. It does not
                say the file was examined and found harmful.
              </p>
              <p>You do not have to take the file on trust. Check that it is the one the public workflow built, or build your own.</p>
            </div>
            <div className="min-w-0 space-y-3">
              <div className="space-y-1.5">
                <div className="text-[14px] font-semibold text-fg-strong">Verify the SHA-256 and the build provenance</div>
                <CodeBlock
                  lang="sh"
                  label="Commands that verify a download"
                  text={`# Windows (PowerShell): compare with the line in SHA256SUMS.txt
Get-FileHash .\\<archive> -Algorithm SHA256
# macOS: compare the same way
shasum -a 256 <archive>
# Linux
sha256sum -c SHA256SUMS.txt
# any platform, with the GitHub CLI
gh attestation verify <archive> --repo ${GITHUB_REPO_SLUG}`}
                />
              </div>
              <div className="space-y-1.5">
                <div className="text-[14px] font-semibold text-fg-strong">Or rebuild locally with one command</div>
                <CodeBlock
                  lang="sh"
                  label="Commands that rebuild KERF locally"
                  text={`./scripts/build.sh      # Linux / macOS
./scripts/build.ps1     # Windows
# both build the UI, then run: cargo build --release --locked -p kerf`}
                />
                <p className="text-[15px] leading-6 text-fg-faint">
                  A local build does not match the published hash: the release is built on GitHub&rsquo;s runners, and the attestation ties each official file to the workflow run that built it (
                  <Ext href={repoFile(".github/workflows/release.yml")} className="link">
                    release.yml
                  </Ext>
                  ). The Linux build in a container (<Code>docker build -f Dockerfile.headless -o out .</Code>) is set up to repeat byte for byte: you confirm that by building twice.
                </p>
              </div>
            </div>
          </div>
        </aside>
      </div>
    </section>
  );
}

// The end of every page.
export function Footer() {
  return (
    <footer className="on-ink bg-ink-950 pb-14 pt-11 text-[15px] leading-6 text-fg-dim">
      <div className="page">
        <nav aria-label="Project links" className="flex flex-wrap items-center gap-x-7 gap-y-2.5">
          <span className="cut mr-1 text-[20px] tracking-[-0.02em] text-fg">KERF</span>
          {FOOTER_LINKS.map(({ href, label }) =>
            href.startsWith("/") ? (
              <a key={label} href={href} className="hover:text-fg">
                {label}
              </a>
            ) : (
              <Ext key={label} href={href} className="hover:text-fg">
                {label}
              </Ext>
            ),
          )}
        </nav>
        <p className="mt-6 text-[14px] text-fg-faint">{VERSION}. Not an exchange, not a signal service, no token. Independent, not affiliated with Hyperliquid. BSL 1.1 (source-available).</p>
      </div>
    </footer>
  );
}

const FOOTER_LINKS = [
  { href: "/docs", label: "Docs" },
  { href: "/features", label: "All features" },
  { href: DEMO_PATH, label: "Demo" },
  { href: "/check", label: "Fee check" },
  { href: repoFile("docs/fees.md"), label: "Fees" },
  { href: "/features#security", label: "Security" },
  { href: repoFile("CHANGELOG.md"), label: "Changelog" },
  { href: repoFile("docs/openapi.yaml"), label: "API" },
  { href: repoFile("TRADEMARK.md"), label: "Trademark" },
  { href: GITHUB_REPO_URL, label: "GitHub" },
  { href: X_URL, label: "X" },
] as const;
