// The Docs page (/docs): the site's header, a title with the quick filter, a list of sections (a sticky column at the left, a row of
// chips on a phone) and the sections. One static page: no router, no search library, no request. The filter narrows every section to
// the entries whose text holds every word typed; the list shows how many each section keeps. `/` focuses the filter and `Esc` clears it.

import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Header } from "../components/Header";
import { KerfLogo } from "../components/KerfLogo";
import { DEMO_PATH, GITHUB_REPO_URL, RELEASES_URL, VERSION } from "../config";
import { FEATURE_UNITS, Features } from "./sections/Features";
import { API_UNITS, Api, MCP_UNITS, Mcp } from "./sections/Api";
import { CLI_UNITS, Cli } from "./sections/Cli";
import { HOTKEY_UNITS, Hotkeys } from "./sections/Hotkeys";
import { QUICK_UNITS, QuickStart } from "./sections/QuickStart";
import { VERIFY_UNITS, Verify } from "./sections/Verify";
import { countMatches, hashForQuery, parseQuery, queryFromHash } from "./filter";
import { Ext, cx } from "./parts";

interface SectionDef {
  id: string;
  title: string;
  /** the texts of its entries, as the filter counts them */
  units: string[];
  render: (words: string[]) => ReactNode;
}

// A section whose data is empty is not on the page and not in the list (the guide to the functions and the API reference are filled by their own data files).
const SECTIONS: SectionDef[] = (
  [
    { id: "quick-start", title: "Quick start", units: QUICK_UNITS, render: (words) => <QuickStart words={words} /> },
    { id: "features", title: "Functions", units: FEATURE_UNITS, render: (words) => <Features words={words} /> },
    { id: "cli", title: "CLI and binaries", units: CLI_UNITS, render: (words) => <Cli words={words} /> },
    { id: "hotkeys", title: "Hotkeys", units: HOTKEY_UNITS, render: (words) => <Hotkeys words={words} /> },
    { id: "api", title: "Local API", units: API_UNITS, render: (words) => <Api words={words} /> },
    { id: "mcp", title: "MCP", units: MCP_UNITS, render: (words) => <Mcp words={words} /> },
    { id: "verify", title: "Verify what you run", units: VERIFY_UNITS, render: (words) => <Verify words={words} /> },
  ] satisfies SectionDef[]
).filter((section) => section.units.length > 0);

const typingIn = (target: EventTarget | null): boolean => {
  const element = target as HTMLElement | null;
  return !!element && (element.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(element.tagName));
};

/** The section the reader is in: the first one on screen below the sticky bars. */
function useActiveSection(watch: string): string | null {
  const [active, setActive] = useState<string | null>(null);
  useEffect(() => {
    const elements = Array.from(document.querySelectorAll<HTMLElement>("[data-doc-section]"));
    if (elements.length === 0 || typeof IntersectionObserver === "undefined") return;
    const visible = new Set<string>();
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const id = (entry.target as HTMLElement).dataset.docSection ?? "";
          if (entry.isIntersecting) visible.add(id);
          else visible.delete(id);
        }
        const first = elements.find((element) => visible.has(element.dataset.docSection ?? ""));
        if (first) setActive(first.dataset.docSection ?? null);
      },
      { rootMargin: "-120px 0px -55% 0px" },
    );
    for (const element of elements) observer.observe(element);
    return () => observer.disconnect();
  }, [watch]);
  return active;
}

function DocsFooter() {
  return (
    <footer className="border-t border-line pb-10 pt-6">
      <div className="page">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <KerfLogo />
            <span className="num text-xs text-fg-faint">{VERSION} &middot; BSL 1.1 (Business Source License 1.1, source-available)</span>
          </div>
          <nav aria-label="Site links" className="flex flex-wrap gap-x-5 gap-y-2 text-[13px]">
            <a href="/" className="link">
              Product page
            </a>
            <a href={DEMO_PATH} className="link">
              Demo
            </a>
            <Ext href={GITHUB_REPO_URL} className="link">
              GitHub
            </Ext>
            <Ext href={RELEASES_URL} className="link">
              Releases
            </Ext>
          </nav>
        </div>
        <p className="mt-4 text-xs leading-[18px] text-fg-faint">Independent software, source-available under BSL 1.1. Not affiliated with Hyperliquid.</p>
      </div>
    </footer>
  );
}

export function DocsApp() {
  const [query, setQuery] = useState(() => queryFromHash(window.location.hash));
  const input = useRef<HTMLInputElement>(null);
  const queryRef = useRef(query);
  queryRef.current = query;
  const words = useMemo(() => parseQuery(query), [query]);
  const filtering = words.length > 0;

  const counts = useMemo(() => SECTIONS.map((section) => ({ section, count: countMatches(words, section.units) })), [words]);
  const total = counts.reduce((sum, entry) => sum + entry.count, 0);
  const active = useActiveSection(query);

  // the query lives in the address as #q=...; any other hash is an anchor and is left alone
  useEffect(() => {
    const hash = hashForQuery(query);
    if (hash) window.history.replaceState(null, "", hash);
    else if (window.location.hash.startsWith("#q=")) window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`);
  }, [query]);

  // an address typed or pasted with a query in it; and the keys of the page
  useEffect(() => {
    const onHash = () => {
      if (window.location.hash.startsWith("#q=")) setQuery(queryFromHash(window.location.hash));
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.key === "/" && !typingIn(event.target)) {
        event.preventDefault();
        input.current?.focus();
        input.current?.select();
      } else if (event.key === "Escape") {
        if (queryRef.current !== "") setQuery("");
        else if (document.activeElement === input.current) input.current?.blur();
      }
    };
    window.addEventListener("hashchange", onHash);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("hashchange", onHash);
      window.removeEventListener("keydown", onKey);
    };
  }, []);

  // /docs#feature-twap: the browser looked for the element before this page was drawn, so it is brought into view here
  useEffect(() => {
    let id = "";
    try {
      id = decodeURIComponent(window.location.hash.slice(1));
    } catch {
      return;
    }
    if (!id || id.startsWith("q=")) return;
    const frame = window.requestAnimationFrame(() => document.getElementById(id)?.scrollIntoView({ behavior: "instant", block: "start" }));
    return () => window.cancelAnimationFrame(frame);
  }, []);

  const clear = () => {
    setQuery("");
    input.current?.focus();
  };
  const shown = query.trim();

  return (
    <>
      <a href="#docs-main" className="btn sr-only focus:not-sr-only focus:absolute focus:left-3 focus:top-3 focus:z-50">
        Skip to content
      </a>
      <Header page="docs" />
      <div className="page pb-16 pt-10 sm:pt-14">
        <div>
          <p className="eyebrow">
            <span className="text-fg-dim">Docs</span> / <span className="normal-case">{VERSION}</span>
          </p>
          <h1 className="h2">KERF documentation</h1>
          <p className="mt-3 max-w-[68ch] text-[15px] leading-6 text-fg-dim">
            Start in Paper, go live with two wallet signatures, or run the engine on a server of your own. KERF is a local, non-custodial execution desk for Hyperliquid: the engine runs in native Rust on your machine or your own server, and the interface is a web page it
            serves on <span className="code">127.0.0.1</span>.
          </p>
          <div role="search" className="mt-6 max-w-[560px]">
            <label htmlFor="docs-filter" className="label">
              Filter the docs
            </label>
            <div className="relative mt-1.5">
              <input
                id="docs-filter"
                ref={input}
                data-docs-filter
                type="text"
                inputMode="search"
                autoComplete="off"
                autoCapitalize="off"
                spellCheck={false}
                value={query}
                onChange={(event) => setQuery(event.target.value.slice(0, 200))}
                placeholder="doctor, twap, Ctrl+Alt, SHA-256, --headless"
                className={cx("w-full rounded-ctl border border-line bg-ink-900 py-2.5 pl-3 pr-11 text-[15px] text-fg-strong placeholder:text-fg-faint", "focus:border-fg-faint focus:outline-none")}
              />
              {query !== "" && (
                <button type="button" data-docs-clear-x aria-label="Clear the filter" onClick={clear} className="absolute right-1.5 top-1/2 flex h-8 w-8 -translate-y-1/2 items-center justify-center rounded-ctl text-lg leading-none text-fg-dim hover:text-fg-strong">
                  <span aria-hidden="true">&times;</span>
                </button>
              )}
            </div>
            <p role="status" aria-live="polite" data-docs-status className="mt-1.5 min-h-[18px] text-xs leading-[18px] text-fg-faint">
              {filtering ? (total > 0 ? `${total} ${total === 1 ? "entry matches" : "entries match"} every word.` : "") : "Press / to focus this field, Esc to clear it."}
            </p>
          </div>
        </div>

        <div className="mt-6 lg:mt-8 lg:grid lg:grid-cols-[220px_minmax(0,1fr)] lg:gap-10">
          <nav
            aria-label="Docs sections"
            data-docs-nav
            className="sticky top-14 z-30 -mx-4 border-y border-line bg-ink-950/95 px-4 backdrop-blur sm:-mx-6 sm:px-6 lg:top-[72px] lg:mx-0 lg:max-h-[calc(100vh-96px)] lg:self-start lg:overflow-y-auto lg:border-0 lg:bg-transparent lg:px-0 lg:backdrop-blur-none"
          >
            <p className="label hidden pb-2 lg:block">On this page</p>
            <ul className="flex gap-1 overflow-x-auto py-1.5 lg:flex-col lg:gap-0.5 lg:overflow-visible lg:py-0">
              {counts.map(({ section, count }) => {
                const dead = filtering && count === 0;
                const current = active === section.id && !dead;
                const label = (
                  <>
                    <span>{section.title}</span>
                    {filtering && (
                      <span data-docs-count={section.id} className="num ml-2 text-fg-faint">
                        {count}
                      </span>
                    )}
                  </>
                );
                const base = "flex shrink-0 items-center whitespace-nowrap rounded-ctl px-3 py-2 text-xs font-semibold uppercase tracking-[0.08em] lg:py-1.5";
                return (
                  <li key={section.id} className="shrink-0">
                    {dead ? (
                      <span data-docs-nav-item={section.id} aria-disabled="true" className={cx(base, "cursor-default text-fg-faint/60")}>
                        {label}
                      </span>
                    ) : (
                      <a href={`#${section.id}`} data-docs-nav-item={section.id} aria-current={current ? "location" : undefined} className={cx(base, current ? "bg-ink-800 text-fg-strong" : "text-fg-dim hover:bg-ink-800 hover:text-fg")}>
                        {label}
                      </a>
                    )}
                  </li>
                );
              })}
            </ul>
          </nav>

          <main id="docs-main" tabIndex={-1} className="min-w-0 pt-6 outline-none lg:pt-0">
            {filtering && total === 0 ? (
              <div role="status" data-docs-empty className="panel px-6 py-10 text-center">
                <p className="text-[16px] text-fg-strong">{`Nothing matches "${shown}"`}</p>
                <p className="mt-1.5 text-[14px] text-fg-dim">Try one word, or part of a command, a key or a name.</p>
                <button type="button" className="btn mt-4" data-docs-clear onClick={clear}>
                  Clear
                </button>
              </div>
            ) : (
              SECTIONS.map((section) => <Fragment key={section.id}>{section.render(words)}</Fragment>)
            )}
          </main>
        </div>
      </div>
      <DocsFooter />
    </>
  );
}
