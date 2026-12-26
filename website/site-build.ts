// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// What the build adds to the pages Vite makes, so that a reader that runs no scripts gets the site whole:
//  - the head of each page (title, description, canonical link, Open Graph, the data for search engines) from src/pages.ts and src/faq.ts;
//  - the text of each page, rendered by React into its file (src/prerender.tsx), which the browser then brings to life (src/mount.tsx);
//  - sitemap.xml, llms.txt and llms-full.txt (robots.txt is a file of public/);
//  - each page at both of its addresses.
// No package is added for it: React's own server renderer and Vite's own build.
import { copyFileSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import react from "@vitejs/plugin-react";
import { build, type Plugin } from "vite";
import { GITHUB_REPO_URL, RELEASES_URL, VERSION, repoFile } from "./src/config.ts";
import { FAQ } from "./src/faq.ts";
import { DEMO_TEXT, PAGES, PREVIEW, SITE_URL, X_URL, type PageHead } from "./src/pages.ts";
import { colour, hex } from "./src/tokens.ts";
import { AUDIENCE, IS_NOT, NAME, NOT_FOR, NOT_THE_OTHERS, NO_SERVER, ONE_LINE, SHORT } from "./src/words.ts";

const SITE = import.meta.dirname;

/** the page's own colour, for the browser's bar and for its light or dark controls: src/tokens.css says which */
const GROUND = colour(readFileSync(resolve(SITE, "src/tokens.css"), "utf8"), "page");
const SCHEME = GROUND.reduce((a, b) => a + b, 0) < 384 ? "dark" : "light";

const escape = (text: string): string => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
/** JSON inside a <script>: no `<` may close it */
const data = (value: object): string => `<script type="application/ld+json">${JSON.stringify(value).replace(/</g, "\\u003c")}</script>`;

/** The product, for search engines. No rating and no review: there is none to quote. */
export const SOFTWARE = {
  "@context": "https://schema.org",
  "@type": "SoftwareApplication",
  name: "KERF",
  alternateName: NAME,
  description: ONE_LINE,
  disambiguatingDescription: NOT_THE_OTHERS,
  applicationCategory: "FinanceApplication",
  operatingSystem: "Windows 10, Windows 11, macOS (Apple silicon), Linux (x86-64)",
  softwareVersion: VERSION.replace(/^v/, ""),
  offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
  url: `${SITE_URL}/`,
  downloadUrl: RELEASES_URL,
  license: repoFile("LICENSE"),
  image: `${SITE_URL}${PREVIEW.src}`,
  sameAs: [GITHUB_REPO_URL, X_URL],
};

export const FAQ_PAGE = {
  "@context": "https://schema.org",
  "@type": "FAQPage",
  mainEntity: FAQ.map(({ q, a }) => ({ "@type": "Question", name: q, acceptedAnswer: { "@type": "Answer", text: a } })),
};

function head(page: PageHead): string {
  const url = `${SITE_URL}${page.path}`;
  const property = (name: string, content: string | number) => `<meta property="${name}" content="${escape(String(content))}" />`;
  return [
    `<title>${escape(page.title)}</title>`,
    `<meta name="description" content="${escape(page.description)}" />`,
    `<link rel="canonical" href="${url}" />`,
    property("og:type", "website"),
    property("og:site_name", NAME),
    property("og:title", page.title),
    property("og:description", page.description),
    property("og:url", url),
    property("og:image", `${SITE_URL}${PREVIEW.src}`),
    property("og:image:width", PREVIEW.width),
    property("og:image:height", PREVIEW.height),
    property("og:image:alt", PREVIEW.alt),
    `<meta name="twitter:card" content="summary_large_image" />`,
    `<meta name="twitter:site" content="@kerfdesk" />`,
    ...(page.path === "/" ? [data(SOFTWARE)] : []),
    // the questions are on that page, and their data is where they are
    ...(page.path === "/features" ? [data(FAQ_PAGE)] : []),
  ].join("\n    ");
}

const sitemap = (): string =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${PAGES.map((page) => `  <url><loc>${SITE_URL}${page.path}</loc></url>`).join("\n")}\n</urlset>\n`;

const answer = (start: string): string => FAQ.find(({ q }) => q.startsWith(start))!.a;

/** llms.txt (llmstxt.org): what KERF is, in the words of the site, and where the rest is. */
function llms(): string {
  return `# ${NAME}

> ${ONE_LINE}

${SHORT}

## Who it is for

${AUDIENCE.map(({ who, body }, i) => `${i + 1}. ${who} ${body}`).join("\n")}

${NOT_FOR}

## What KERF is not

${IS_NOT.map((line) => `- ${line}`).join("\n")}

## Facts

- Systems: ${answer("Which systems")}
- Price: The program is free to download and use. KERF's own fee: ${answer("What does it cost").replace(/^N/, "n")}
- Can it withdraw your money: ${answer("Can it withdraw")} ${NO_SERVER}
- Does a bot need changes: ${answer("Does my Freqtrade")} The address a bot sends to is a URL on your own machine: the desk shows it when you connect the bot.
- Compared with the Hyperliquid website: ${answer("Why use it")}
- Is it related to KerfDesk: ${answer("Is it related to KerfDesk")}
- License: BSL 1.1. Free for live trading on your own accounts and on accounts you are authorised to trade, with the builder code left in place; not for selling KERF as a service. ${answer("Can I read the source").replace(/^Yes\. It is public/, "The source is public")}

## Docs

- [README](${repoFile("README.md")}): what it is, how to get it and the first five minutes
- [Connect a bot, the quick start](${repoFile("docs/bots-quickstart.md")}): Freqtrade, CCXT and the SDKs, from paper to live
- [Fees](${repoFile("docs/fees.md")}): what KERF charges, on which orders, by tier
- [Trust model](${repoFile("docs/trust-model.md")}): what the program can reach, what it signs with, and how to check it
- [All of the docs in one file](${SITE_URL}/llms-full.txt)

## Pages

${PAGES.map((page) => `- [${page.title}](${SITE_URL}${page.path})`).join("\n")}
- [Download](${RELEASES_URL}): the latest release on GitHub
`;
}

/** The documents a user of KERF reads, the first questions first. The API reference and what only a developer of KERF needs stay in the repository. */
const DOCS = ["overview", "getting-started", "bots-quickstart", "fees", "trust-model", "bots", "safety-and-recovery", "features", "workspaces", "commands", "hotkeys", "server", "themes", "kerf-script", "extensions-api", "verification"];

/** A document with its relative links made whole: they lead to the repository. */
function documentText(name: string): string {
  const base = repoFile("docs/");
  // the site names no AI program, and a document that gives one as an example says the same without it
  const text = readFileSync(resolve(SITE, `../docs/${name}.md`), "utf8").replace(/\r\n/g, "\n").replaceAll(" such as Cursor", "").trim();
  return text.replace(/\]\((?!https?:|mailto:)([^)\s]+)\)/g, (_, link: string) => `](${new URL(link.startsWith("#") ? `${name}.md${link}` : link, base).href})`);
}

const llmsFull = (): string => `${llms()}\n${DOCS.map((name) => `---\n\nSource: ${repoFile(`docs/${name}.md`)}\n\n${documentText(name)}\n`).join("\n")}`;

/** Loads src/prerender.tsx: built for Node next to the website's own packages, imported, and taken away. */
async function prerenderer(): Promise<{ files: string[]; render: (file: string) => string }> {
  const outDir = resolve(SITE, "node_modules/.kerf-prerender", String(process.pid));
  try {
    await build({
      configFile: false,
      root: SITE,
      publicDir: false,
      logLevel: "warn",
      plugins: [react()],
      resolve: { dedupe: ["react", "react-dom"] },
      build: { ssr: resolve(SITE, "src/prerender.tsx"), outDir, emptyOutDir: true, rollupOptions: { output: { entryFileNames: "prerender.mjs" } } },
    });
    return await import(pathToFileURL(resolve(outDir, "prerender.mjs")).href);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
}

export function siteBuild(): Plugin {
  let outDir = resolve(SITE, "dist");
  let building = false;
  return {
    name: "kerf-site-build",
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir);
      building = config.command === "build";
    },
    // the heads, on the dev server too
    transformIndexHtml: {
      order: "pre",
      handler(html, context) {
        const page = PAGES.find(({ file }) => context.path === `/${file}`);
        if (page) html = html.replace("<!--head-->", () => head(page));
        html = html.replace("%PAGE%", hex(GROUND)).replace("%SCHEME%", SCHEME);
        return html.replace("<!--demo-text-->", () => DEMO_TEXT.map((line) => `<p>${escape(line)}</p>`).join("\n        "));
      },
    },
    closeBundle: {
      sequential: true,
      async handler() {
        if (!building) return;
        const at = (file: string) => resolve(outDir, file);
        const { files, render } = await prerenderer();
        for (const file of files) {
          const html = readFileSync(at(file), "utf8");
          const root = '<div id="root"></div>';
          if (!html.includes(root)) throw new Error(`${file} has no empty root to write the page into`);
          writeFileSync(at(file), html.replace(root, () => `<div id="root">${render(file)}</div>`));
        }
        writeFileSync(at("sitemap.xml"), sitemap());
        writeFileSync(at("llms.txt"), llms());
        writeFileSync(at("llms-full.txt"), llmsFull());
        // Cloudflare Pages serves demo/index.html at /demo/ and demo.html at /demo, and the same for the others. With both files in the output
        // folder each address answers 200 itself, with no redirect between them. The folder is the build's own (dist/ by default), so a build
        // into another folder (--outDir) is complete there.
        for (const { path } of PAGES) if (path !== "/") copyFileSync(at(`${path.slice(1)}/index.html`), at(`${path.slice(1)}.html`));
      },
    },
  };
}
