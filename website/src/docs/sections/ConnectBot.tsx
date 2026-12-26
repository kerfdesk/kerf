// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Connect a bot: docs/bots-quickstart.md, word for word, read when the site is built (../quickstart.ts). The button of /bots leads here.
import { Fragment } from "react";
// @ts-expect-error a file read as text by Vite; the build stops if it is not there
import source from "../../../../docs/bots-quickstart.md?raw";
import { repoFile } from "../../config";
import { matches } from "../filter";
import { Code, DocSection, Ext, Sub, Steps, cx } from "../parts";
import { inline, parseGuide, partText, type MdBlock, type MdInline } from "../quickstart";

const PARTS = parseGuide(source as string);

/** what the document links to and this page has too */
const HERE: Record<string, string> = { "getting-started.md#start": "#qs-paper", "getting-started.md#going-live-safely": "#qs-live" };

function Words(props: { parts: MdInline[] }) {
  return (
    <>
      {props.parts.map((part, index) => {
        if (part.kind === "text") return <Fragment key={index}>{part.text}</Fragment>;
        if (part.kind === "code")
          return (
            <code key={index} className={part.text.length <= 30 ? "code whitespace-nowrap" : "code break-words"}>
              {part.text}
            </code>
          );
        const inside = <Words parts={part.parts} />;
        if (part.kind === "bold")
          return (
            <strong key={index} className="font-semibold text-fg-strong">
              {inside}
            </strong>
          );
        const here = HERE[part.href];
        return here ? (
          <a key={index} href={here} className="link">
            {inside}
          </a>
        ) : (
          <Ext key={index} href={/^https?:/.test(part.href) ? part.href : repoFile(new URL(part.href, "http://x/docs/").pathname.slice(1))} className="link">
            {inside}
          </Ext>
        );
      })}
    </>
  );
}
const Said = (props: { text: string }) => <Words parts={inline(props.text)} />;

function Block(props: { block: MdBlock }) {
  const { block } = props;
  if (block.kind === "code") return <Code code={block.code} lang={block.lang || undefined} />;
  if (block.kind === "text")
    return (
      <p className="max-w-[68ch] text-[15px] leading-6 text-fg">
        <Said text={block.text} />
      </p>
    );
  if (block.kind === "list")
    return block.ordered ? (
      <Steps unit={false} items={block.items.map((text, index) => ({ n: index + 1, children: <p className="max-w-[68ch]"><Said text={text} /></p> }))} />
    ) : (
      <ul className="max-w-[68ch] list-disc space-y-2 pl-5 text-[15px] leading-6 text-fg">
        {block.items.map((text) => (
          <li key={text}>
            <Said text={text} />
          </li>
        ))}
      </ul>
    );
  return (
    <div className="min-w-0 overflow-x-auto">
      <table className="w-full text-left text-[15px] leading-6 text-fg">
        <thead>
          <tr>
            {block.head.map((cell) => (
              <th key={cell} scope="col" className="border-b border-line py-2 pr-4 text-sm font-semibold text-fg-dim">
                <Said text={cell} />
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {block.rows.map((row) => (
            <tr key={row[0]}>
              {row.map((cell, index) => (
                <td key={index} className="border-b border-line/60 py-2.5 pr-4 align-top">
                  <Said text={cell} />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export const CONNECT_UNITS: string[] = PARTS.map(partText);

export function ConnectBot(props: { words: string[] }) {
  const shown = PARTS.filter((_, index) => matches(props.words, CONNECT_UNITS[index]));
  if (shown.length === 0) return null;
  return (
    <DocSection id="connect-a-bot" title="Connect a bot">
      {shown.map((part) => {
        const blocks = part.blocks.length > 0 && part.blocks.map((block, index) => <Block key={index} block={block} />);
        return (
          <div key={part.id} data-doc-unit className={cx("min-w-0", part.level === 3 && "sm:pl-6")}>
            {part.title ? (
              <Sub id={part.id} title={part.title}>
                {blocks}
              </Sub>
            ) : (
              <div className="space-y-4">{blocks}</div>
            )}
          </div>
        );
      })}
    </DocSection>
  );
}
