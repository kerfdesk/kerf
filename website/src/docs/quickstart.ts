// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Reads docs/bots-quickstart.md for the Docs page, so that the quick start for a bot is written once. It knows the marks that document uses (headings,
// paragraphs, lists, tables, code blocks) and stops the build at a table or a code block that does not end. No React and no DOM: Node loads it as it is.
import { plain } from "./filter.ts";

export type MdBlock =
  | { kind: "text"; text: string }
  | { kind: "list"; ordered: boolean; items: string[] }
  | { kind: "table"; head: string[]; rows: string[][] }
  | { kind: "code"; lang: string; code: string };

export interface MdPart {
  id: string;
  /** empty for what stands before the first heading */
  title: string;
  /** 2 for `##`, 3 for `###` */
  level: 2 | 3;
  blocks: MdBlock[];
}

/** `**bold**`, `code` and `[words](address)` of a text, in the order they are read. */
export type MdInline = { kind: "text"; text: string } | { kind: "code"; text: string } | { kind: "bold"; parts: MdInline[] } | { kind: "link"; href: string; parts: MdInline[] };

export function inline(text: string): MdInline[] {
  const found: MdInline[] = [];
  let at = 0;
  for (const match of text.matchAll(/`([^`]+)`|\*\*(.+?)\*\*|\[((?:`[^`]*`|[^\]`])+)\]\(([^)\s]+)\)/g)) {
    if (match.index > at) found.push({ kind: "text", text: text.slice(at, match.index) });
    if (match[1] !== undefined) found.push({ kind: "code", text: match[1] });
    else if (match[2] !== undefined) found.push({ kind: "bold", parts: inline(match[2]) });
    else found.push({ kind: "link", href: match[4], parts: inline(match[3]) });
    at = match.index + match[0].length;
  }
  if (at < text.length) found.push({ kind: "text", text: text.slice(at) });
  return found;
}

const words = (parts: readonly MdInline[]): string => parts.map((part) => ("text" in part ? part.text : words(part.parts))).join("");

const slug = (title: string): string => `bot-${title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")}`;
const cells = (line: string): string[] => line.replace(/^\|\s*|\s*\|$/g, "").split(/\s*\|\s*/);

export function parseGuide(source: string): MdPart[] {
  const lines = source.replace(/\r\n/g, "\n").split("\n");
  const parts: MdPart[] = [{ id: "bot-worlds", title: "", level: 2, blocks: [] }];
  const add = (block: MdBlock) => parts[parts.length - 1].blocks.push(block);
  for (let i = 0; i < lines.length; ) {
    const line = lines[i];
    const heading = /^(#{1,3}) (.+)$/.exec(line);
    const item = /^(-|\d+\.) (.+)$/.exec(line);
    if (line.trim() === "") i += 1;
    else if (heading) {
      // the name of the document is the name of the section
      if (heading[1].length > 1) parts.push({ id: slug(heading[2]), title: heading[2], level: heading[1].length as 2 | 3, blocks: [] });
      i += 1;
    } else if (line.startsWith("```")) {
      const end = lines.indexOf("```", i + 1);
      if (end < 0) throw new Error(`the code block at line ${i + 1} does not end`);
      add({ kind: "code", lang: line.slice(3).trim(), code: lines.slice(i + 1, end).join("\n") });
      i = end + 1;
    } else if (line.startsWith("|")) {
      const rows: string[][] = [];
      for (; i < lines.length && lines[i].startsWith("|"); i += 1) rows.push(cells(lines[i]));
      if (rows.length < 3 || !rows[1].every((cell) => /^:?-+:?$/.test(cell))) throw new Error(`the table that ends at line ${i} has no head`);
      add({ kind: "table", head: rows[0], rows: rows.slice(2) });
    } else if (item) {
      const ordered = item[1] !== "-";
      const items: string[] = [];
      for (let next = item as RegExpExecArray | null; next && (next[1] !== "-") === ordered; next = /^(-|\d+\.) (.+)$/.exec(lines[i] ?? "")) {
        items.push(next[2]);
        i += 1;
      }
      add({ kind: "list", ordered, items });
    } else {
      const from = i;
      while (i < lines.length && lines[i].trim() !== "" && !/^(#{1,3} |```|\||- |\d+\. )/.test(lines[i])) i += 1;
      add({ kind: "text", text: lines.slice(from, i).join(" ") });
    }
  }
  return parts.filter((part) => part.title !== "" || part.blocks.length > 0);
}

/** The text of a part, for the filter of the page. */
export function partText(part: MdPart): string {
  const said = (text: string): string => words(inline(text));
  return plain(
    part.title,
    part.blocks.flatMap((block) => (block.kind === "text" ? [said(block.text)] : block.kind === "code" ? [block.code] : block.kind === "list" ? block.items.map(said) : [...block.head, ...block.rows.flat()].map(said))),
  );
}
