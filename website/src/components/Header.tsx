import { DEMO_PATH, GITHUB_REPO_URL, RELEASES_URL } from "../config";
import { KerfLogo } from "./KerfLogo";
import { Ext } from "./ui";

/** The Docs page: a page of this site, next to the product page and the sandbox. */
export const DOCS_PATH = "/docs";

const LINKS = [
  { href: "#capabilities", label: "Capabilities" },
  { href: "#calculator", label: "Calculator" },
  { href: "#security", label: "Security" },
  { href: "#fees", label: "Fees" },
  { href: "#extensions", label: "Extensions" },
];

const DESKTOP_LINK = "rounded-ctl px-2 py-1.5 xl:px-2.5 text-xs font-semibold uppercase tracking-[0.08em] text-fg-dim hover:bg-ink-800 hover:text-fg";
const ROW_LINK = "shrink-0 rounded-ctl px-2.5 py-1.5 text-xs font-semibold uppercase tracking-[0.08em] text-fg-dim hover:text-fg";

// `page`: which page the header is on. On the product page the section links are anchors of that page; on the Docs page the same
// links lead back to the sections of the product page, and the Docs link is the page you are on. In the row of a phone Docs comes first,
// so that it is on screen without a swipe.
function Links(props: { className: string; page: "home" | "docs"; docsFirst?: boolean }) {
  const prefix = props.page === "docs" ? "/" : "";
  const docs = (
    <a href={DOCS_PATH} aria-current={props.page === "docs" ? "page" : undefined} className={`${props.className} ${props.page === "docs" ? "bg-ink-800 !text-fg-strong" : ""}`}>
      Docs
    </a>
  );
  return (
    <>
      {props.docsFirst && docs}
      {LINKS.map((l) => (
        <a key={l.href} href={`${prefix}${l.href}`} className={props.className}>
          {l.label}
        </a>
      ))}
      {!props.docsFirst && docs}
    </>
  );
}

export function Header(props: { page?: "home" | "docs" }) {
  const page = props.page ?? "home";
  return (
    <header className="sticky top-0 z-40 border-b border-line bg-ink-950/95 backdrop-blur">
      <div className="page flex h-14 items-center gap-3">
        <a href={page === "docs" ? "/" : "#top"} aria-label={page === "docs" ? "KERF - Microstructure Execution Desk, product page" : "KERF - Microstructure Execution Desk, top of the page"} className="rounded-ctl">
          <KerfLogo subtitle />
        </a>
        <nav aria-label="Sections" className="ml-4 hidden items-center gap-1 lg:flex xl:ml-6">
          <Links page={page} className={DESKTOP_LINK} />
        </nav>
        <div className="ml-auto flex items-center gap-2">
          <a href={DEMO_PATH} className="btn btn-strong whitespace-nowrap">
            Try Demo
          </a>
          <Ext href={GITHUB_REPO_URL} className="btn hidden sm:inline-flex">
            GitHub
          </Ext>
          <Ext href={RELEASES_URL} className="btn btn-lime">
            Download
          </Ext>
        </div>
      </div>
      {/* below 1024 px the section links get their own row, which scrolls sideways inside itself. The Docs page has its own row of
          sections below the header, so it does not repeat this one: the logo leads back to the product page */}
      {page === "home" && (
        <nav aria-label="Sections" className="border-t border-line lg:hidden">
          <div className="page flex gap-1 overflow-x-auto py-1">
            <Links page={page} className={ROW_LINK} docsFirst />
          </div>
        </nav>
      )}
    </header>
  );
}
