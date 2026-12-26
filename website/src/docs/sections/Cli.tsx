// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// CLI and binaries: which file is which, where the config and the log live, then one table per group of commands.
// The data is src/docs/data/cli.ts; it was read from crates/kerf/src/app.rs, l2cli.rs, cli.rs and places.rs.

import { BINARIES, CLI_GROUPS, CONFIG_NOTE, CONFIG_ORDER, FILES, type CliCommand } from "../data/cli";
import { matches, plain } from "../filter";
import { AnchorGlyph, CopyButton, DocSection, DocTable, Note, Rich, Steps, Sub, Tag } from "../parts";

const binaryText = (b: (typeof BINARIES)[number]): string => plain("binaries", "which file is which", b.file, b.platform, b.what);
const orderText = (text: string): string => plain("where the config lives", "kerf.toml", text);
const fileText = (f: (typeof FILES)[number]): string => plain("files next to the config", f.file, f.what);
const commandText = (title: string, c: CliCommand): string => plain(title, "kerf", c.name, c.what, c.flags.flatMap((f) => [f.flag, f.default, f.what]), c.example);

/** What the filter counts in this section: a row of each table and each step of the config order. */
export const CLI_UNITS: string[] = [
  ...BINARIES.map(binaryText),
  ...CONFIG_ORDER.map(orderText),
  ...FILES.map(fileText),
  ...CLI_GROUPS.flatMap((group) => group.commands.map((command) => commandText(group.title, command))),
];

function Names(props: { command: CliCommand }) {
  const names = props.command.name.split(", ");
  return (
    <span className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
      {names.map((name) => (
        <code key={name} className="code whitespace-normal break-words text-[14px]">
          kerf {name}
        </code>
      ))}
      <AnchorGlyph target={props.command.id} label={`kerf ${props.command.name}`} />
    </span>
  );
}

/** One file name per line: "a, b" is two files. */
function FileNames(props: { names: string }) {
  return (
    <span className="flex flex-col items-start gap-1.5">
      {props.names.split(", ").map((name) => (
        <code key={name} className="code whitespace-normal break-all text-[14px]">
          {name}
        </code>
      ))}
    </span>
  );
}

function Flags(props: { command: CliCommand }) {
  const { flags } = props.command;
  if (flags.length === 0) return <span className="text-fg-faint">none</span>;
  return (
    <ul className="space-y-2">
      {flags.map((flag) => (
        <li key={flag.flag}>
          <code className="code whitespace-normal break-words">{flag.flag}</code>
          <span className="block text-[14px] leading-[21px] text-fg-dim">
            <Rich text={flag.what} />
            {flag.default && (
              <>
                {" "}
                <span className="text-fg-faint">Default:</span> <Rich text={flag.default} />
              </>
            )}
          </span>
        </li>
      ))}
    </ul>
  );
}

function Example(props: { text: string }) {
  return (
    <div className="flex min-w-0 flex-wrap items-start gap-2">
      <code className="code min-w-0 whitespace-pre-wrap break-all text-[12px] leading-5">{props.text}</code>
      <CopyButton text={props.text} what={props.text} />
    </div>
  );
}

export function Cli(props: { words: readonly string[] }) {
  const { words } = props;
  const binaries = BINARIES.filter((b) => matches(words, binaryText(b)));
  const order = CONFIG_ORDER.map((text, index) => ({ text, n: index + 1 })).filter(({ text }) => matches(words, orderText(text)));
  const files = FILES.filter((f) => matches(words, fileText(f)));
  const groups = CLI_GROUPS.map((group) => ({ group, commands: group.commands.filter((c) => matches(words, commandText(group.title, c))) })).filter((entry) => entry.commands.length > 0);
  if (binaries.length + order.length + files.length + groups.length === 0) return null;
  return (
    <DocSection
      id="cli"
      title="CLI and binaries"
      lead={
        <>
          Usage is always <code className="code">kerf</code>, whichever file was started. Every command takes <code className="code">--config &lt;file&gt;</code>; without it the config is found as described below.
        </>
      }
    >
      {binaries.length > 0 && (
        <Sub id="cli-binaries" title="Which file is which">
          <DocTable
            caption="The program files of a release"
            columns={[{ label: "File", className: "md:w-40" }, { label: "Platform", className: "md:w-44" }, { label: "What it is" }]}
            rows={binaries.map((b) => ({
              id: b.id,
              cells: [<code className="code text-[14px]">{b.file}</code>, <Tag>{b.platform}</Tag>, <Rich text={b.what} />],
            }))}
          />
        </Sub>
      )}
      {(order.length > 0 || files.length > 0) && (
        <Sub id="cli-config" title="Where the config and the log live" lead={<>One desk runs per config folder. The folder of the <code className="code">kerf.toml</code> in use holds every other file of the desk.</>}>
          {order.length > 0 && (
            <>
              <Steps items={order.map(({ text, n }) => ({ n, id: `cli-config-${n}`, children: <p><Rich text={text} /></p> }))} />
              <p className="text-[15px] leading-6 text-fg">
                <Rich text={CONFIG_NOTE} />
              </p>
            </>
          )}
          {files.length > 0 && (
            <DocTable
              caption="The files a desk keeps next to its kerf.toml"
              columns={[{ label: "File", className: "md:w-64" }, { label: "What it holds" }]}
              rows={files.map((f) => ({ id: f.id, cells: [<FileNames names={f.file} />, <Rich text={f.what} />] }))}
            />
          )}
        </Sub>
      )}
      {groups.map(({ group, commands }) => (
        <Sub key={group.id} id={`cli-${group.id}`} title={group.title} lead={<Rich text={group.lead} />}>
          <DocTable
            caption={`Commands: ${group.title}`}
            columns={[{ label: "Command", className: "md:w-40" }, { label: "What it does", className: "md:w-[38%]" }, { label: "Flags and defaults" }]}
            rows={commands.map((command) => ({
              id: command.id,
              cells: [
                <Names command={command} />,
                <div className="space-y-2.5">
                  <p>
                    <Rich text={command.what} />
                  </p>
                  <div>
                    <span className="mb-1 block font-sans text-2xs font-medium text-fg-faint">Example</span>
                    <Example text={command.example} />
                  </div>
                </div>,
                <Flags command={command} />,
              ],
            }))}
          />
          {commands.some((command) => command.id === "cmd-doctor") && (
            <Note label="Note">
              <Rich text="`kerf doctor` cannot trade. Its key is made on the spot, holds nothing and is known to no account, so every request it signs is refused by the exchange. The refusal is the test." />
            </Note>
          )}
        </Sub>
      ))}
    </DocSection>
  );
}
