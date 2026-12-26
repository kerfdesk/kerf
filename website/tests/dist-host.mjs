// The built site the way its host serves it: dist/ over HTTP on a local port, each answer with the headers dist/_headers gives its path
// (the Content-Security-Policy included), a path resolved as the host resolves it. For the browser tests of the built pages
// (tests/demo-sizes.test.mjs). Not a test by itself.
import { existsSync, readFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const SITE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
/** The build under test: dist/, or the folder KERF_SITE_DIST names. */
export const DIST = process.env.KERF_SITE_DIST ? path.resolve(process.env.KERF_SITE_DIST) : path.join(SITE, "dist");

const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".webp": "image/webp", ".png": "image/png", ".txt": "text/plain; charset=utf-8", ".json": "application/json", ".wasm": "application/wasm", ".woff2": "font/woff2", ".xml": "application/xml" };

/** `_headers`: a path pattern on a line of its own, the headers of that pattern indented below it. */
export function parseHeaders(text) {
  const rules = [];
  let rule = null;
  for (const raw of text.split(/\r?\n/)) {
    if (raw.trim() === "" || raw.trim().startsWith("#")) continue;
    if (/^\S/.test(raw)) {
      rule = { pattern: raw.trim(), headers: [] };
      rules.push(rule);
    } else if (rule) {
      // `! Name` takes off what an earlier rule set, as the host does
      if (raw.trim().startsWith("!")) {
        rule.headers.push([raw.trim().slice(1).trim(), null]);
        continue;
      }
      const colon = raw.indexOf(":");
      rule.headers.push([raw.slice(0, colon).trim(), raw.slice(colon + 1).trim()]);
    }
  }
  return rules;
}

const matchesPattern = (pattern, pathname) => new RegExp(`^${pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`).test(pathname);

export function headersFor(rules, pathname) {
  const out = new Map();
  for (const rule of rules) {
    if (!matchesPattern(rule.pattern, pathname)) continue;
    for (const [name, value] of rule.headers) if (value === null) out.delete(name.toLowerCase());
    else out.set(name.toLowerCase(), out.has(name.toLowerCase()) ? `${out.get(name.toLowerCase())}, ${value}` : value);
  }
  return out;
}

/** The file the host serves at a path: the file itself, `<path>.html`, `<path>/index.html` at a path that ends in a slash. */
export function resolveLikeTheHost(root, pathname) {
  const inside = (relative) => {
    const file = path.resolve(root, `.${relative}`);
    return file.startsWith(root) && existsSync(file) && !file.endsWith(path.sep) ? file : null;
  };
  if (pathname.endsWith("/")) return inside(`${pathname}index.html`);
  if (pathname.endsWith(".html")) return null;
  const exact = inside(pathname);
  if (exact && path.extname(exact) !== "") return exact;
  return inside(`${pathname}.html`);
}

/** Serves `root` on a free local port. A path that is no file answers 404 with 404.html (a page of the origin that runs nothing). */
export async function serveDist(root = DIST) {
  const rules = parseHeaders(readFileSync(path.join(root, "_headers"), "utf8"));
  const server = http.createServer((request, response) => {
    const pathname = decodeURIComponent(new URL(request.url, "http://x").pathname);
    const file = resolveLikeTheHost(root, pathname);
    const fields = Object.fromEntries(headersFor(rules, pathname));
    if (!file) {
      // Cloudflare Pages answers with the site's own 404.html, and with status 404
      const lost = path.join(root, "404.html");
      response.writeHead(404, { ...fields, "content-type": existsSync(lost) ? TYPES[".html"] : TYPES[".txt"] });
      return void response.end(existsSync(lost) ? readFileSync(lost) : "not found");
    }
    response.writeHead(200, { ...fields, "content-type": TYPES[path.extname(file)] ?? "application/octet-stream" });
    response.end(readFileSync(file));
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}
