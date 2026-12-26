// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

import { GITHUB_REPO_URL, RELEASES_URL } from "../config";
import { KerfLogo } from "./KerfLogo";
import { Ext, cx } from "./ui";

/** The Docs page: a page of this site, next to the first page and the sandbox. */
export const DOCS_PATH = "/docs";
/** The page for bot builders */
export const BOTS_PATH = "/bots";
/** Everything KERF does */
export const FEATURES_PATH = "/features";
type SitePage = "home" | "features" | "docs" | "check" | "bots" | "lost";

const LINKS: { page?: SitePage; href: string; label: string; wide?: true }[] = [
  { page: "bots", href: BOTS_PATH, label: "Bots" },
  { page: "features", href: FEATURES_PATH, label: "Features", wide: true },
  { href: "/#fees", label: "Fees" },
  { page: "docs", href: DOCS_PATH, label: "Docs" },
];
const LINK = "rounded-[4px] py-1.5 text-[15px] text-fg underline-offset-[6px] hover:underline sm:text-[16px]";
/** on the first page its own parts are an anchor away */
const here = (href: string, page: SitePage): string => (page === "home" && href.startsWith("/#") ? href.slice(1) : href);

/** GitHub's own mark, in the colour of the words beside it */
const GitHubMark = () => (
  <svg width="18" height="18" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
    <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
  </svg>
);

/** The same row on every page; on the first one and on Bots it lies on the first screen itself, over the ink. */
export function Header(props: { page?: SitePage }) {
  const page = props.page ?? "home";
  const home = page === "home";
  const over = home || page === "bots";
  return (
    <header className={over ? "absolute inset-x-0 top-0 z-40" : "sticky top-0 z-40 border-b border-line bg-ink-950"}>
      <div className={cx("page flex items-center gap-4 lg:gap-11", over ? "h-[60px] sm:h-[72px]" : "h-[60px]")}>
        <a href={home ? "#top" : "/"} aria-label={home ? "KERF, a trading desk for Hyperliquid: top of the page" : "KERF, a trading desk for Hyperliquid: first page"} className="rounded-ctl max-[379px]:[&_.cut]:hidden">
          <KerfLogo />
        </a>
        <nav aria-label="Pages" className="flex items-center gap-3 min-[400px]:gap-4 sm:gap-[30px]">
          {LINKS.map((link) => (
            <a key={link.label} href={here(link.href, page)} aria-current={link.page === page ? "page" : undefined} className={cx(LINK, link.page === page && "font-semibold", link.wide && "max-[479px]:hidden")}>
              {link.label}
            </a>
          ))}
        </nav>
        <div className="ml-auto flex gap-2.5">
          <Ext href={GITHUB_REPO_URL} className={cx("btn max-md:hidden", over ? "min-h-[42px] px-4" : "btn-sm")}>
            <GitHubMark />
            GitHub
          </Ext>
          {/* the release itself, where a person sees every file of it; on a narrow phone it takes the place of Features, which the foot of the page has too */}
          <Ext href={RELEASES_URL} className={cx("btn btn-main max-sm:min-h-[36px] max-sm:px-2.5 max-sm:text-[14px]", over ? "min-h-[42px]" : "btn-sm")}>
            Download
          </Ext>
        </div>
      </div>
    </header>
  );
}
