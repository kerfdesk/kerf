// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Links that leave the desk. The page has no anchor to an outside address at all: in the desk's own
// window a link is handed to the window over its IPC channel and opens in the system browser, so
// the webview never connects to the link's host (not even the preconnect Chromium starts for a
// link under the pointer or pressed). In a browser tab it opens in a new tab.

/** The IPC channel the desk's window gives its page (`window.ipc`); absent in a browser. */
export interface DeskIpc {
  postMessage(message: string): void;
}

export function windowIpc(): DeskIpc | null {
  const ipc = (globalThis as { ipc?: unknown }).ipc as DeskIpc | undefined;
  return ipc && typeof ipc.postMessage === "function" ? ipc : null;
}

/** An address the system browser may open: `https`, a host, no spaces or control characters (the window checks the same). */
export function isExternalUrl(url: string): boolean {
  if (url.length > 2048 || !url.startsWith("https://")) return false;
  const host = url.slice("https://".length).split(/[/?#]/)[0];
  return host.length > 0 && /^[\x21-\x7e]+$/.test(url);
}

export interface OpenDeps {
  ipc: DeskIpc | null;
  open: (url: string) => void;
}

const browserDeps = (): OpenDeps => ({
  ipc: windowIpc(),
  open: (url) => {
    window.open(url, "_blank", "noopener,noreferrer");
  },
});

/** Opens `url` outside the desk; false (and nothing opened) for an address that is not a plain https link. */
export function openExternal(url: string, deps: OpenDeps = browserDeps()): boolean {
  if (!isExternalUrl(url)) return false;
  if (deps.ipc) deps.ipc.postMessage(JSON.stringify({ open: url }));
  else deps.open(url);
  return true;
}

/**
 * The market on TradingView: its CRYPTO index chart (`CRYPTO:BTCUSD`) for the validator perps of
 * Hyperliquid's own dex; `kPEPE` is PEPE. HIP-3 markets and spot pairs have no such symbol.
 */
export function tradingViewUrl(coin: string): string | null {
  if (!coin || /[:@/]/.test(coin)) return null;
  const base = /^k[A-Z]+$/.test(coin) ? coin.slice(1) : coin;
  if (!/^[A-Z0-9]+$/.test(base)) return null;
  return `https://www.tradingview.com/chart/?symbol=${encodeURIComponent(`CRYPTO:${base}USD`)}`;
}
