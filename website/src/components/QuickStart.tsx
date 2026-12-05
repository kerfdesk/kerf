import type { ReactNode } from "react";
import { DEMO_PATH, GITHUB_REPO_SLUG, GITHUB_REPO_URL, RELEASES_URL, RELEASE_STATUS, VERSION, repoFile } from "../config";
import { KerfLogo } from "./KerfLogo";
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
        Connect a wallet (two signatures: the trade-only agent, then the builder fee), use an isolated <span className="num text-fg">$50-$200</span> sub-account, trade small, and read the Execution Leak Audit before you scale. A daily loss limit is one switch in Setup: the Tilt
        Guard is off until you turn it on.
      </>
    ),
  },
];

export function QuickStart() {
  return (
    <section id="quick-start" aria-labelledby="quick-start-title" className="screen pb-10 sm:pb-14">
      <div className="page">
        <SectionHead id="quick-start-title" index="07" eyebrow="Quick start" title="Quick start">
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
                  <span className="num shrink-0 text-[14px] font-normal text-fg-faint sm:text-[13px]">{i + 1}.</span>
                  <span className="min-w-0">{s.title}</span>
                </h3>
              </div>
              <p className="px-4 py-4 text-[14px] leading-[22px] text-fg-dim">{s.body}</p>
            </li>
          ))}
        </ol>

        <div className="mt-3 flex flex-col gap-3 sm:flex-row sm:items-center">
          <Ext href={RELEASES_URL} className="btn btn-lg btn-lime">
            Download Latest Release
          </Ext>
          <a href="/docs#quick-start" className="btn btn-lg">
            Quick start in the docs
          </a>
        </div>

        <details data-release-status className="panel mt-6">
          <summary className="flex min-h-[44px] items-center gap-2 rounded-card px-4 text-[14px] font-semibold text-fg-strong hover:bg-ink-800">
            <span aria-hidden="true" className="caret text-fg-faint">
              &#9656;
            </span>
            What was run with real orders, and what was not
          </summary>
          <p className="border-t border-line px-4 py-4 text-[14px] leading-[22px] text-fg-dim">{RELEASE_STATUS}</p>
        </details>

        <aside aria-labelledby="os-warning-title" className="panel mt-6">
          <div className="panel-hd py-2">
            <h3 id="os-warning-title" className="text-[15px] font-semibold leading-5 text-fg-strong">
              Windows SmartScreen and macOS Gatekeeper
            </h3>
          </div>
          <div className="grid gap-x-8 gap-y-4 px-4 py-4 text-[14px] leading-[22px] text-fg-dim lg:grid-cols-2">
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
                <p className="text-[14px] leading-[22px] text-fg-faint sm:text-[13px] sm:leading-5">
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

// The end of the page.
export function Footer() {
  return (
    <footer className="border-t border-line pb-10 pt-6">
      <div className="page">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <KerfLogo />
            <span className="num text-[14px] text-fg-faint sm:text-xs">
              {VERSION} &middot; BSL 1.1 (source-available)
            </span>
          </div>
          <nav aria-label="Project links" className="flex flex-wrap gap-x-5 gap-y-2 text-[14px] sm:text-[13px]">
            <Ext href={GITHUB_REPO_URL} className="link">
              GitHub
            </Ext>
            <a href="/docs" className="link">
              Docs
            </a>
            <a href={DEMO_PATH} className="link">
              Demo
            </a>
            <Ext href={repoFile("docs/openapi.yaml")} className="link">
              OpenAPI Spec
            </Ext>
            <Ext href={repoFile("TRADEMARK.md")} className="link">
              TRADEMARK.md
            </Ext>
          </nav>
        </div>
        <p className="mt-4 text-[14px] leading-[22px] text-fg-faint sm:text-xs sm:leading-[18px]">Independent source-available software. Not affiliated with Hyperliquid.</p>
      </div>
    </footer>
  );
}
