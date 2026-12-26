// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The page's calls to the theme routes of the core (`GET / POST / DELETE /api/theme`: briefs/C3-contract.md). A core of 1.2.2 has none of them and
// answers an unknown path with the app's own HTML page at status 200, so an answer counts only when it is JSON with `ok: true` and a `theme` object
// in it; anything else leaves the desk on its default look.

import { del, get, post } from "../store.ts";
import type { ThemeFile, ThemeSaved } from "../types.ts";
import { readAnswer, receiveTheme } from "./themeStore.ts";

/** Asks the core for the theme (before the first paint, so a desk starts themed). True when the core has a theme file. */
export function loadTheme(): Promise<boolean> {
  // an older core (no such route: HTML, not JSON), or no core yet: the default look, and the push after the hello may still come
  return readAnswer(() => get<unknown>("/api/theme"));
}

/** Writes a theme as the person's kerf-theme.toml (a starter palette). The answer is applied at once; the push that follows says the same. */
export async function saveTheme(theme: ThemeFile): Promise<ThemeSaved> {
  const answer = await post<ThemeSaved>("/api/theme", { theme });
  receiveTheme(answer);
  return answer;
}

/** Import: the text of a kerf-theme.toml, checked by the core like the file and written as the desk's theme. */
export async function importTheme(text: string): Promise<ThemeSaved> {
  const answer = await post<ThemeSaved>("/api/theme", { theme_toml: text });
  receiveTheme(answer);
  return answer;
}

/** Back to the default look: the core renames the file to kerf-theme.toml.bak. */
export async function resetTheme(): Promise<ThemeSaved> {
  const answer = await del<ThemeSaved>("/api/theme");
  receiveTheme(answer);
  return answer;
}
