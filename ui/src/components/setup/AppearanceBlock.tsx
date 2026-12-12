// Setup, Workspace, Appearance: the look of the desk is a text file (kerf-theme.toml next to the config) that the desk repaints from when it is saved.
// This card lists the default look and the six starter palettes with a small swatch each (a click writes the palette to the file, after which the file
// is the person's to edit), says where the file is, and lists what is wrong in it: the core's lines (a value it left out, with its line number) and
// the page's (a colour name the desk does not have, a contrast the desk warns about). Everything that arrives is drawn as text.

import { useState } from "react";
import { explainError } from "../../errors";
import { cx } from "../../format";
import { toast } from "../../toast";
import { useStore, post } from "../../store";
import type { ThemeFile, ThemeProblem } from "../../types";
import type { PageNote } from "../../theme/apply";
import { parseChannels, toHex } from "../../theme/colorMath";
import { DEFAULTS } from "../../theme/defaults";
import { PALETTES, type Palette } from "../../theme/palettes";
import { resetTheme, saveTheme } from "../../theme/themeApi";
import { problemCount, useThemeState, type ThemeState } from "../../theme/themeStore";
import { ActionButton, ErrorLine } from "../ui";
import { Block, Note, Tag } from "./shared";

/** The tokens a swatch shows, in order: the page, a card, the text, buy, sell, a warning, the accent. */
const SWATCH_TOKENS = ["canvas", "panel", "fg", "bid", "ask", "amber", "accent"] as const;

interface Look {
  id: string;
  name: string;
  blurb: string;
  by: string;
  /** null: the default look (no file) */
  theme: ThemeFile | null;
  swatches: string[];
}

const DEFAULT_SWATCHES = SWATCH_TOKENS.map((token) => toHex(parseChannels(DEFAULTS[token]) ?? [255, 0, 255]));

/** The default look and the six palettes, as the list shows them. */
export const LOOKS: readonly Look[] = [
  { id: "default", name: "KERF Default", blurb: "Graphite with emerald, coral and lime.", by: "KERF", theme: null, swatches: DEFAULT_SWATCHES },
  ...PALETTES.map(
    (palette: Palette): Look => ({
      id: palette.id,
      name: palette.name,
      blurb: palette.blurb,
      by: `${palette.author} · ${palette.licence}`,
      theme: palette.theme,
      swatches: SWATCH_TOKENS.map((token) => palette.theme.colors?.[token] ?? ""),
    }),
  ),
];

const sameColours = (a: ThemeFile, b: ThemeFile): boolean => JSON.stringify([a.colors ?? {}, a.chart ?? {}]) === JSON.stringify([b.colors ?? {}, b.chart ?? {}]);

/** Which look the file is: a palette (the same colours), the default (no file), or the person's own. */
export function activeLook(current: ThemeState): string {
  const data = current.data;
  if (!data || data.source === "default") return "default";
  const palette = PALETTES.find((candidate) => candidate.theme.name === data.theme.name && sameColours(candidate.theme, data.theme));
  return palette?.id ?? "custom";
}

function where(problem: ThemeProblem): string {
  const parts = [problem.line ? `line ${problem.line}` : "", problem.key, problem.value ? `"${problem.value}"` : ""].filter(Boolean);
  return parts.length ? `${parts.join(" · ")}: ` : "";
}

function Lines(props: { problems: ThemeProblem[]; notes: PageNote[] }) {
  const errors = props.problems.filter((problem) => problem.level === "error");
  const warnings = props.problems.filter((problem) => problem.level !== "error");
  if (errors.length + warnings.length + props.notes.length === 0) return null;
  return (
    <ul className="space-y-1" data-theme-problems>
      {errors.map((problem, index) => (
        <li key={`e${index}`} className="flex items-start gap-2 text-read leading-snug text-fg" data-theme-problem="error">
          <span className="chip shrink-0 border-ask/60 bg-ask/10 normal-case tracking-normal text-ask">Error</span>{" "}
          <span className="min-w-0 break-words">
            {where(problem)}
            {problem.why}
          </span>
        </li>
      ))}
      {warnings.map((problem, index) => (
        <li key={`w${index}`} className="flex items-start gap-2 text-read leading-snug text-fg" data-theme-problem="warning">
          <span className="chip shrink-0 border-amber/50 bg-amber/[0.08] normal-case tracking-normal text-amber">Note</span>{" "}
          <span className="min-w-0 break-words">
            {where(problem)}
            {problem.why}
          </span>
        </li>
      ))}
      {props.notes.map((entry, index) => (
        <li key={`n${index}`} className="flex items-start gap-2 text-read leading-snug text-fg" data-theme-note>
          <span className="chip shrink-0 border-amber/50 bg-amber/[0.08] normal-case tracking-normal text-amber">Note</span>{" "}
          <span className="min-w-0 break-words">{entry.text}</span>
        </li>
      ))}
    </ul>
  );
}

function Swatch(props: { colors: string[] }) {
  return (
    <span className="flex overflow-hidden rounded-[3px] border border-line-strong" aria-hidden data-swatch>
      {props.colors.map((color, index) => (
        <span key={index} className="h-4 flex-1" style={{ backgroundColor: color }} />
      ))}
    </span>
  );
}

export function AppearanceBlock() {
  const current = useThemeState();
  const sandbox = useStore((s) => s.hello?.sandbox === true);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const active = activeLook(current);
  const data = current.data;
  const count = problemCount(current);
  const errors = data?.problems.filter((problem) => problem.level === "error").length ?? 0;

  // an engine without kerf-theme.toml (1.2.2 and older): the desk keeps its default look, and says why there is nothing to choose
  if (!current.supported) {
    return (
      <Block id="appearance" title="Appearance" hint="Colours, fonts and shapes of the desk, from a theme file.">
        <Note>This engine has no theme file yet: update KERF to 1.2.3 or later to choose a look. The desk keeps its default look.</Note>
      </Block>
    );
  }

  const choose = async (look: Look) => {
    if (busy) return;
    setBusy(look.id);
    setError("");
    try {
      if (look.theme) await saveTheme(look.theme);
      else await resetTheme();
      toast(look.theme ? `Look: ${look.name}` : "Back to the default look", "ok");
    } catch (failure) {
      setError(explainError(failure));
    } finally {
      setBusy("");
    }
  };

  return (
    <Block
      id="appearance"
      title="Appearance"
      hint="Colours, fonts and shapes of the desk. Pick a look, or edit kerf-theme.toml: it repaints when you save."
      tag={
        count > 0 ? (
          <Tag tone={errors > 0 ? "bad" : "amber"} title="What is wrong or changed in the theme file: listed below" data="theme-problems">
            {count} {count === 1 ? "line" : "lines"} to read
          </Tag>
        ) : undefined
      }
      aside={
        <ActionButton
          className="btn-ghost"
          title={data?.source === "file" ? "Renames kerf-theme.toml to kerf-theme.toml.bak: the desk goes back to its default look" : "There is no theme file: the desk is in its default look"}
          disabled={data?.source !== "file" || busy !== ""}
          onClick={() => choose(LOOKS[0])}
        >
          Back to default
        </ActionButton>
      }
    >
      <ul className="grid grid-cols-3 gap-2" role="radiogroup" aria-label="Look" data-appearance-list>
        {LOOKS.map((look) => {
          const on = look.id === active;
          return (
            <li key={look.id}>
              <button
                type="button"
                role="radio"
                aria-checked={on}
                disabled={busy !== ""}
                data-look={look.id}
                data-look-active={on ? "" : undefined}
                title={look.theme ? `Writes ${look.name} to kerf-theme.toml. ${look.by}` : "Removes the theme file: the desk's own colours"}
                className={cx("flex w-full flex-col gap-1.5 rounded-ctl border bg-input px-2.5 py-2 text-left hover:border-ink-600 disabled:cursor-wait", on ? "border-accent" : "border-line-strong")}
                onClick={() => void choose(look)}
              >
                <Swatch colors={look.swatches} />
                <span className="flex items-center justify-between gap-2">
                  <span className="min-w-0 truncate text-read font-semibold text-fg-strong" title={look.name}>{look.name}</span>
                  {on && <span className="shrink-0 text-read font-semibold text-accent">In use</span>}
                </span>
                <span className="truncate text-read text-fg-dim" title={look.blurb}>{look.blurb}</span>
                <span className="truncate text-read text-fg-faint" title={look.by}>{look.by}</span>
              </button>
            </li>
          );
        })}
      </ul>
      {active === "custom" && (
        <p className="text-read text-fg" data-look-custom>
          The desk is using your own theme{data?.theme.name ? `: ${data.theme.name}` : ""}.
        </p>
      )}
      <ErrorLine message={error} />
      <div className="space-y-2">
        <div className="num break-all rounded-ctl border border-line-strong bg-input px-2.5 py-1.5 text-read text-fg-strong" title="The theme file: it may not exist yet" data-theme-path>
          {data?.file || "kerf-theme.toml"}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {!sandbox && (
            <ActionButton
              title="Opens the folder of kerf-theme.toml in your file manager"
              onClick={async () => {
                await post("/api/config/open-folder", {});
              }}
              onError={setError}
            >
              Open config folder
            </ActionButton>
          )}
          <span className="min-w-0 flex-1 text-read text-fg-dim" data-theme-hint>
            {sandbox ? "The sandbox keeps the look in memory only." : "Edit the file in any editor and save it: every window of the desk repaints within a second. A line that is wrong is left out, and the last good look stays."}
          </span>
        </div>
      </div>
      <Lines problems={data?.problems ?? []} notes={current.notes} />
    </Block>
  );
}
