// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Setup, Workspace, Theme: the look of the desk is a text file (kerf-theme.toml next to the config) that the desk repaints from when it is saved.
// The section lists the default look and the eight starter palettes as nine tiles, each a small picture of a desk painted with that look's own colours (a
// click writes the palette to the file, after which the file is the person's to edit), says where the file is, and lists what is wrong in it: the core's
// lines (a value it left out, with its line number) and the page's (a colour name the desk does not have, a contrast the desk warns about). Everything that
// arrives is drawn as text.

import { useRef, useState } from "react";
import { explainError } from "../../errors";
import { cx } from "../../format";
import { replaceToast, toast } from "../../toast";
import { useStore, post } from "../../store";
import type { ThemeFile, ThemeProblem } from "../../types";
import type { PageNote } from "../../theme/apply";
import { parseChannels, toHex } from "../../theme/colorMath";
import { DEFAULTS } from "../../theme/defaults";
import { PALETTES, type Palette } from "../../theme/palettes";
import { importTheme, resetTheme, saveTheme } from "../../theme/themeApi";
import { problemCount, useThemeState, type ThemeState } from "../../theme/themeStore";
import { ActionButton, ErrorLine } from "../ui";
import { GroupHead } from "../Rows";
import { Block, HINT, NAME, Note, Tag } from "./shared";

/** The file's name alone: the row shows no path of this computer (owner 22.12); the whole path is the row's tooltip. */
const fileName = (file: string): string => file.split(/[\\/]/).filter(Boolean).pop() ?? file;

/**
 * The colours a tile paints its little desk with: the page, a card, a buy, a sale, the brand. They are read from the look's own theme (data, not a
 * literal of this file); a token the theme leaves out is the default look's. A sale is the side colour where the theme sets one apart from the loss
 * red (KERF Night: sky), else the ask.
 */
interface Preview {
  canvas: string;
  panel: string;
  bid: string;
  sell: string;
  lime: string;
}

interface Look {
  id: string;
  name: string;
  blurb: string;
  by: string;
  /** the small word after the name ("default") */
  tag: string;
  /** null: the default look (no file) */
  theme: ThemeFile | null;
  preview: Preview;
}

const defaultHex = (token: keyof typeof DEFAULTS): string => toHex(parseChannels(DEFAULTS[token]) ?? [255, 0, 255]);

function previewOf(theme: ThemeFile | null): Preview {
  const colors = theme?.colors ?? {};
  const read = (token: keyof typeof DEFAULTS): string => colors[token] ?? defaultHex(token);
  return { canvas: read("canvas"), panel: read("panel"), bid: read("bid"), sell: colors["side-sell"] ?? read("ask"), lime: read("lime") };
}

/** The tiles come in the order of the design: the default look, KERF Night, KERF Light, then the other palettes as PALETTES lists them. */
const FIRST = ["kerf-night", "kerf-light"];
const TAG: Record<string, string> = { default: "default", "kerf-night": "new" };

const ORDERED: readonly Palette[] = [...FIRST.flatMap((id) => PALETTES.filter((palette) => palette.id === id)), ...PALETTES.filter((palette) => !FIRST.includes(palette.id))];

/** The default look and the palettes, as the tiles show them. */
export const LOOKS: readonly Look[] = [
  { id: "default", name: "KERF", blurb: "Graphite with emerald, coral and lime.", by: "KERF", tag: TAG.default, theme: null, preview: previewOf(null) },
  ...ORDERED.map((palette: Palette): Look => ({
    id: palette.id,
    name: palette.name,
    blurb: palette.blurb,
    by: `${palette.author} · ${palette.licence}`,
    tag: TAG[palette.id] ?? "",
    theme: palette.theme,
    preview: previewOf(palette.theme),
  })),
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
          <span className="chip shrink-0 border-amber/50 bg-amber/[0.08] normal-case tracking-normal text-amber">Note</span> <span className="min-w-0 break-words">{entry.text}</span>
        </li>
      ))}
    </ul>
  );
}

/** The bars of a tile's little chart: [height, rise, up?]; a bar is a buy colour when it is up, a sale colour when it is not. */
const BARS: readonly (readonly [number, number, boolean])[] = [
  [14, 4, true],
  [20, 12, true],
  [12, 18, false],
  [18, 10, true],
  [24, 16, true],
  [10, 22, false],
  [16, 18, false],
  [22, 14, true],
  [26, 20, true],
];

/** The picture of a look: a chart card, a book card with four levels and a button, on the look's own page colour. */
function Picture(props: { colors: Preview }) {
  const { canvas, panel, bid, sell, lime } = props.colors;
  return (
    <span className="relative block h-[74px] overflow-hidden rounded-[8px] border border-mask/25" style={{ backgroundColor: canvas }} aria-hidden data-look-preview>
      <span className="absolute bottom-2 left-2 right-[46%] top-2 rounded-[5px]" style={{ backgroundColor: panel }}>
        {BARS.map(([height, rise, up], index) => (
          <span key={index} className="absolute w-[7%] rounded-[1px]" style={{ left: `${4 + index * 10.5}%`, bottom: rise, height, backgroundColor: up ? bid : sell }} />
        ))}
      </span>
      <span className="absolute right-2 top-2 h-[10px] w-[40%] rounded-[3px]" style={{ backgroundColor: panel }} />
      <span className="absolute right-2 top-6 flex w-[40%] flex-col gap-[3px]">
        <span className="h-1 w-[80%] rounded-[2px] opacity-75" style={{ backgroundColor: sell }} />
        <span className="h-1 w-[55%] rounded-[2px] opacity-50" style={{ backgroundColor: sell }} />
        <span className="h-1 w-[65%] rounded-[2px] opacity-75" style={{ backgroundColor: bid }} />
        <span className="h-1 w-[90%] rounded-[2px] opacity-50" style={{ backgroundColor: bid }} />
      </span>
      <span className="absolute bottom-2 right-2 h-3 w-[40%] rounded-[4px]" style={{ backgroundColor: lime }} />
    </span>
  );
}

function Tick() {
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden className="shrink-0 text-bid">
      <path d="M2 7.5L5.5 11L12 3.5" stroke="currentColor" strokeWidth="1.8" fill="none" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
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

  const importInput = useRef<HTMLInputElement>(null);

  // an engine without kerf-theme.toml (1.2.2 and older): the desk keeps its default look, and says why there is nothing to choose
  if (!current.supported) {
    return (
      <Block id="appearance" title="Theme" hint="Colours, fonts and shapes of the desk, from a theme file.">
        <Note>This engine has no theme file yet: update KERF to 1.2.3 or later to choose a look. The desk keeps its default look.</Note>
      </Block>
    );
  }

  const importFile = async (file: File) => {
    setBusy("import");
    setError("");
    try {
      const text = await file.text();
      await importTheme(text);
      toast(`Theme imported from ${file.name}`, "ok");
    } catch (failure) {
      setError(explainError(failure));
    } finally {
      setBusy("");
    }
  };

  const choose = async (look: Look) => {
    if (busy) return;
    setBusy(look.id);
    setError("");
    try {
      if (look.theme) await saveTheme(look.theme);
      else await resetTheme();
      replaceToast("look", look.theme ? `Look: ${look.name}` : "Back to the default look", "ok");
    } catch (failure) {
      setError(explainError(failure));
    } finally {
      setBusy("");
    }
  };

  return (
    <section data-setup-control="appearance" data-theme-section aria-label="Theme" className="space-y-3">
      <GroupHead
        as="h2"
        large
        note="Every window follows it at once"
      >
        <span data-setting-name>Theme</span>
        {count > 0 && (
          <span className="ml-2 font-normal">
            <Tag tone={errors > 0 ? "bad" : "amber"} title="What is wrong or changed in the theme file: listed below" data="theme-problems">
              {count} {count === 1 ? "line" : "lines"} to read
            </Tag>
          </span>
        )}
      </GroupHead>
      <ul className="grid grid-cols-3 gap-2" role="radiogroup" aria-label="Look" data-appearance-list>
        {LOOKS.map((look) => {
          const on = look.id === active;
          return (
            <li key={look.id} className="min-w-0">
              <button
                type="button"
                role="radio"
                aria-checked={on}
                disabled={busy !== ""}
                data-look={look.id}
                data-look-active={on ? "" : undefined}
                title={look.theme ? `Writes ${look.name} to kerf-theme.toml. ${look.blurb} ${look.by}` : "Removes the theme file: the desk's own colours"}
                className={cx("grp w-full p-2 text-left transition-colors disabled:cursor-wait", on ? "grp-on" : "hover:bg-ink-750")}
                onClick={() => void choose(look)}
              >
                <Picture colors={look.preview} />
                <span className="mt-2 flex items-center gap-1.5">
                  {/* the name is never cut: a long one takes a second line beside the tick */}
                  <span className="min-w-0 text-title font-semibold leading-tight text-fg">
                    {look.name}
                  </span>
                  {look.tag && <span className="shrink-0 font-mono text-caption text-fg-faint">{look.tag}</span>}
                  <span className="flex-1" />
                  {on && (
                    <>
                      <Tick />
                      <span className="sr-only">In use</span>
                    </>
                  )}
                </span>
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
      <div className="grp">
        <div className="set-row gap-y-2">
          <div className="min-w-[200px] flex-1">
            <h3 className={NAME}>Theme file</h3>
            <p className={HINT}>
              <span className="break-all" title={data?.file ? `The theme file: ${data.file}. It may not exist yet` : "The theme file, next to the config: it may not exist yet"} data-theme-path={data?.file ?? ""}>
                {fileName(data?.file || "kerf-theme.toml")}
              </span>
            </p>
          </div>
        <span className="flex shrink-0 flex-wrap items-center gap-2">
          {/* the sandbox keeps no files: nothing to import into or export from */}
          {!sandbox && (
          <>
          <input
            ref={importInput}
            type="file"
            accept=".toml,text/plain"
            className="hidden"
            aria-label="Import a theme file"
            data-theme-import-file
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = "";
              if (file) void importFile(file);
            }}
          />
          <ActionButton
            title="Reads a kerf-theme.toml you choose, checks it like the file and makes it the desk's theme (the file that was there is kept as kerf-theme.toml.bak)"
            disabled={busy !== ""}
            onClick={async () => {
              importInput.current?.click();
            }}
            data-theme-import
          >
            Import kerf-theme.toml
          </ActionButton>
          <a
            className={cx("btn shrink-0 px-2.5", data?.source !== "file" && "pointer-events-none opacity-50")}
            href="/api/theme/file"
            download="kerf-theme.toml"
            aria-disabled={data?.source !== "file"}
            title={data?.source === "file" ? "Downloads the theme file as it is" : "There is no theme file: the desk is in its default look"}
            data-theme-export
          >
            Export
          </a>
          </>
          )}
          {!sandbox && (
            <ActionButton
              title="Opens the folder of kerf-theme.toml (the config folder) in your file manager"
              onClick={async () => {
                await post("/api/config/open-folder", {});
              }}
              onError={setError}
              data={{ "theme-open-folder": "1" }}
            >
              Open folder
            </ActionButton>
          )}
          <ActionButton
            title={data?.source === "file" ? "Renames kerf-theme.toml to kerf-theme.toml.bak: the desk goes back to its default look" : "There is no theme file: the desk is in its default look"}
            disabled={data?.source !== "file" || busy !== ""}
            onClick={() => choose(LOOKS[0])}
          >
            Back to default
          </ActionButton>
        </span>
          <p className="mt-2 w-full text-read leading-snug text-fg-faint" data-theme-hint>
            {sandbox ? "The sandbox keeps the look in memory only." : "Edit the file in any editor and save it: every window of the desk repaints within a second. A line that is wrong is left out, and the last good look stays."}
          </p>
        </div>
      </div>
      <Lines problems={data?.problems ?? []} notes={current.notes} />
    </section>
  );
}
