// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// `import.meta.glob` of Vite, as far as the app uses it: the files a pattern finds when the page is built, each loaded when it is asked for.
interface ImportMeta {
  glob<T = unknown>(pattern: string): Record<string, () => Promise<T>>;
}
