// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The pages as HTML text. The build (site-build.ts) loads this file with Node and writes each page into its file in dist/, so that a reader that
// runs no scripts, a search engine or an assistant among them, gets the whole text.
import { StrictMode, type ReactElement } from "react";
import { renderToStaticMarkup, renderToString } from "react-dom/server";
import { App } from "./App";
import { FeaturesApp } from "./features/FeaturesApp";
import { NotFound } from "./NotFound";
import { BotsApp } from "./bots/BotsApp";
import { CheckApp } from "./check/CheckApp";
import { DocsApp } from "./docs/DocsApp";

/** The pages the browser brings to life (src/mount.tsx), by the file of each. */
const LIVE: Record<string, () => ReactElement> = {
  "index.html": () => <App />,
  "features/index.html": () => <FeaturesApp />,
  "bots/index.html": () => <BotsApp />,
  "docs/index.html": () => <DocsApp />,
  "check/index.html": () => <CheckApp />,
};

export const files = [...Object.keys(LIVE), "404.html"];

export function render(file: string): string {
  if (file === "404.html") return renderToStaticMarkup(<NotFound />);
  return renderToString(<StrictMode>{LIVE[file]()}</StrictMode>);
}
