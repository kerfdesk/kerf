// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The local API and MCP, rendered from src/docs/data/api.ts (another file: it holds the words, this file draws them).
// Local API: the security model as a compact two-column list, each route group as a table, the examples as code blocks with Copy.
// MCP: steps, then the tool table. Anchors: #api, #api-<group id>, #api-example-<id>, #mcp.

import { matches, plain } from "../filter";
import { API_EXAMPLES, MCP, ROUTE_GROUPS, SECURITY_MODEL, type ApiExample, type RouteDoc, type RouteGroup } from "../data/api";
import { AnchorGlyph, Blocks, Code, DocSection, DocTable, Rich, Steps, Sub, Tag, blocksText, type Block } from "../parts";

const AUTH: Record<RouteDoc["auth"], string> = {
  session: "Page session",
  read: "Read-Only token",
  trade: "Trade token",
  mcp: "MCP token",
  hmac: "HMAC secret",
};

const securityText = (item: { title: string; text: string }): string => plain("security model", item.title, item.text);
const routeText = (group: RouteGroup, route: RouteDoc): string => plain(group.title, route.method, route.path, AUTH[route.auth], route.auth, route.body, route.what);
const exampleText = (example: ApiExample): string => plain("example", example.title, example.lang, example.code, example.note);

/** What the filter counts in the API section: each line of the security model, each route, each example. */
export const API_UNITS: string[] = [...SECURITY_MODEL.map(securityText), ...ROUTE_GROUPS.flatMap((group) => group.routes.map((route) => routeText(group, route))), ...API_EXAMPLES.map(exampleText)];

const mcpStepBlocks = (step: (typeof MCP.steps)[number]): Block[] => (step.code ? [step.text, { code: step.code, lang: step.lang ?? "text" }] : [step.text]);
const mcpStepText = (step: (typeof MCP.steps)[number]): string => plain("mcp connect", blocksText(mcpStepBlocks(step)));
const toolText = (tool: (typeof MCP.tools)[number]): string => plain("mcp tool", tool.name, tool.what);

/** What the filter counts in the MCP section: each step and each tool. */
export const MCP_UNITS: string[] = [...MCP.steps.map(mcpStepText), ...MCP.tools.map(toolText)];

export function Api(props: { words: readonly string[] }) {
  const { words } = props;
  const security = SECURITY_MODEL.filter((item) => matches(words, securityText(item)));
  const groups = ROUTE_GROUPS.map((group) => ({ group, routes: group.routes.map((route, index) => ({ route, n: index + 1 })).filter(({ route }) => matches(words, routeText(group, route))) })).filter((entry) => entry.routes.length > 0);
  const examples = API_EXAMPLES.filter((example) => matches(words, exampleText(example)));
  if (security.length + groups.length + examples.length === 0) return null;
  return (
    <DocSection
      id="api"
      title="Local API"
      lead={
        <>
          Programs on this computer can read the desk's state, start its engines and receive its events over loopback. It is off by default: switch on <code className="code">Local automation API</code> in Setup -&gt; Feeds &amp; MCP, or start the desk with <code className="code">--api</code> for one run.
        </>
      }
    >
      {security.length > 0 && (
        <Sub id="api-security" title="Security model">
          <dl className="divide-y divide-line rounded-card border border-line bg-ink-850">
            {security.map((item) => (
              <div key={item.title} data-doc-unit className="grid gap-1 px-4 py-3 md:grid-cols-[220px_minmax(0,1fr)] md:gap-6">
                <dt className="text-[14px] font-semibold leading-6 text-fg">
                  <Rich text={item.title} />
                </dt>
                <dd className="min-w-0 text-[15px] leading-6 text-fg">
                  <Rich text={item.text} />
                </dd>
              </div>
            ))}
          </dl>
        </Sub>
      )}
      {groups.map(({ group, routes }) => (
        <Sub key={group.id} id={`api-${group.id}`} title={group.title} lead={<Rich text={group.lead} />}>
          <DocTable
            caption={`Routes: ${group.title}`}
            columns={[{ label: "Method", className: "md:w-24" }, { label: "Path", className: "md:w-[26%]" }, { label: "Auth", className: "md:w-36" }, { label: "Body or query" }, { label: "What it does", className: "md:w-[28%]" }]}
            rows={routes.map(({ route, n }) => ({
              id: `api-${group.id}-${n}`,
              cells: [
                <Tag>{route.method}</Tag>,
                <code className="code whitespace-normal break-all text-[14px]">{route.path}</code>,
                <span className="whitespace-nowrap text-[14px]">{AUTH[route.auth]}</span>,
                route.body ? <code className="code whitespace-pre-wrap break-all text-[12px] leading-5">{route.body}</code> : <span className="text-fg-faint">none</span>,
                <Rich text={route.what} />,
              ],
            }))}
          />
        </Sub>
      ))}
      {examples.length > 0 && (
        <Sub id="api-examples" title="Examples">
          <div className="space-y-6">
            {examples.map((example) => (
              <div key={example.id} id={`api-example-${example.id}`} data-doc-unit className="min-w-0 scroll-mt-4 space-y-2.5">
                <h4 className="flex items-baseline gap-1 text-[15px] font-semibold text-fg-strong">
                  {example.title}
                  <AnchorGlyph target={`api-example-${example.id}`} label={example.title} />
                </h4>
                <Code code={example.code} lang={example.lang} />
                <p className="text-[15px] leading-6 text-fg">
                  <Rich text={example.note} />
                </p>
              </div>
            ))}
          </div>
        </Sub>
      )}
    </DocSection>
  );
}

export function Mcp(props: { words: readonly string[] }) {
  const { words } = props;
  const steps = MCP.steps.map((step, index) => ({ step, n: index + 1 })).filter(({ step }) => matches(words, mcpStepText(step)));
  const tools = MCP.tools.filter((tool) => matches(words, toolText(tool)));
  if (steps.length + tools.length === 0) return null;
  return (
    <DocSection
      id="mcp"
      title="MCP"
      lead={
        MCP.lead.length > 0 ? (
          <div className="space-y-2">
            {MCP.lead.map((line, index) => (
              <p key={index}>
                <Rich text={line} />
              </p>
            ))}
          </div>
        ) : undefined
      }
    >
      {steps.length > 0 && (
        <Sub id="mcp-connect" title="Switch it on and connect a client">
          <Steps items={steps.map(({ step, n }) => ({ n, id: `mcp-connect-${n}`, children: <Blocks blocks={mcpStepBlocks(step)} /> }))} />
        </Sub>
      )}
      {tools.length > 0 && (
        <Sub id="mcp-tools" title="Tools">
          <DocTable
            caption="The tools of the MCP server"
            columns={[{ label: "Tool", className: "md:w-64" }, { label: "What it does" }]}
            rows={tools.map((tool) => ({ id: `mcp-tool-${tool.name}`, cells: [<code className="code whitespace-normal break-all text-[14px]">{tool.name}</code>, <Rich text={tool.what} />] }))}
          />
        </Sub>
      )}
    </DocSection>
  );
}
